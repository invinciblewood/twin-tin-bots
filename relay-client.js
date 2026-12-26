"use strict";
/* ============================================================
 * relay-client.js —— 房主权威中继的共享客户端（与具体游戏解耦）
 *
 * 用法：
 *   const client = new RelayClient({ game: 'my-game' });
 *   client.onWelcome = w => { ... };        // {room, game, seat, side, capacity, started,
 *                                           //  activeCount, aiCount, occupied, gameSeat,
 *                                           //  snapshot, turn, waiting, logs}
 *   client.onStarted = m => { ... };        // {activeCount, aiCount, occupied, gameSeats, seat, gameSeat}
 *   client.onSnapshot = s => { ... };       // {state, turn}
 *   client.onAction   = m => { ... };       // {action, from, seat, gameSeat}  (仅房主会收到)
 *   client.onPeer     = p => { ... };       // {seat, side, connected, waiting, capacity, started,
 *                                           //  activeCount, aiCount, occupied}
 *   client.onError    = msg => { ... };
 *   client.onClose    = () => { ... };
 *   client.onKicked   = m => { ... };       // {room, seat} 被房主移出房间
 *   client.create(4);                       // 建房（可指定人数 2–6）
 *   client.join(roomCode, seat);            // 加房 / 按座位重连
 *   client.sendStart(aiCount);              // 房主开始对局
 *   client.sendKick(seat);                  // 房主把某个座位的玩家移出房间
 *   client.sendAction(action);              // 客人发送操作
 *   client.sendSnapshot(state, turn);       // 房主广播快照（turn 可为座位号或 blue/red）
 *   client.requestReset();                  // 请求重开（转发房主）
 *   client.reconnect();                     // 用原房码 + 原座位重连
 *
 * 座位：0 = 房主 / 先手；1..5 = 其他玩家。2 人房沿用 blue/red 兼容旧游戏。
 * ============================================================ */
(function (global) {
  const STORAGE_PREFIX = 'relay:';

  class RelayClient {
    constructor(opts) {
      opts = opts || {};
      this.game = opts.game || null;
      this.autoReconnect = opts.autoReconnect !== false; // 刷新/瞬断后尝试恢复
      this.socket = null;
      this.room = null;
      this.seat = null;
      this.side = null;
      this.token = null;
      this.hostState = null;
      this.capacity = 2;
      this.started = false;
      this.occupied = [];
      this.activeCount = 0;
      this.aiCount = 0;
      this.gameSeat = 0;
      this._manualClose = false;
      this._openQueue = [];
      this._storageKey = STORAGE_PREFIX + (this.game || 'default');
      this._myTabId = null;
      this._leaseTimer = null;
      this._onPageHide = null;
      this.chatLog = [];
      this._listeners = {};
      this._reconnectTimer = null;
      this._reconnectAttempts = 0;
      this._wantReconnect = false;
      this._autoReconnecting = false;
      this._restoreTried = false;
      this._backupQueue = {};
      this._backupTimer = null;
      this._wakeInstalled = false;
      this.hostSeat = 0;
      // 房主掉线自动交接：默认开启，个别游戏可用 hostMigrate:false 关掉
      this.hostMigrate = opts.hostMigrate !== false;
      // 事件钩子（由使用方赋值）
      this.onWelcome = null;
      this.onStarted = null;
      this.onSnapshot = null;
      this.onAction = null;
      this.onPeer = null;
      this.onError = null;
      this.onClose = null;
      this.onLog = null;
      this.onReset = null;
      this.onKicked = null;
      this.onHostHandoff = null;   // 房主掉线后由服务器移交权威存档：{hostSeat,snapshot,hostState,seatSnapshots,...}
      this.onStatus = null;
    }

    /* ---------- 连接与房码 ---------- */
    _wsUrl() {
      const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
      return `${scheme}://${location.host}`;
    }

    _isFileMode() {
      return !/^https?:$/.test(location.protocol);
    }

    /* ---------- 房间身份（分标签页保存，避免同一浏览器多开标签页互相抢座位） ----------
     * sessionStorage：当前标签页自己的身份（刷新后仍在）。
     * localStorage：最近一次身份的备份，供关闭标签页后再打开时恢复；
     *   若备份所属标签页仍开着（心跳存活），新标签页不会冒用，而是作为新玩家加入。
     */
    _ls() { try { return typeof localStorage !== 'undefined' ? localStorage : null; } catch (_) { return null; } }
    _ss() { try { return typeof sessionStorage !== 'undefined' ? sessionStorage : null; } catch (_) { return null; } }
    _tabId() {
      if (this._myTabId) return this._myTabId;
      const ss = this._ss();
      let id = '';
      try { id = ss ? (ss.getItem('relay:tabid') || '') : ''; } catch (_) {}
      if (!id) {
        id = 't' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
        try { if (ss) ss.setItem('relay:tabid', id); } catch (_) {}
      }
      this._myTabId = id;
      return id;
    }
    _leaseKey(tabId) { return 'relay:alive:' + (this.game || 'default') + ':' + tabId; }
    _writeLease() {
      const ls = this._ls();
      if (!ls) return;
      try { ls.setItem(this._leaseKey(this._tabId()), JSON.stringify({ ts: Date.now() })); } catch (_) {}
    }
    _removeLease() {
      const ls = this._ls();
      if (!ls) return;
      try { ls.removeItem(this._leaseKey(this._tabId())); } catch (_) {}
    }
    _startLease() {
      if (this._leaseTimer) return;
      this._writeLease();
      this._leaseTimer = setInterval(() => { this._writeLease(); }, 2500);
      this._onPageHide = () => { this._flushHostBackup(); this._removeLease(); };
      try { window.addEventListener('pagehide', this._onPageHide); } catch (_) {}
    }
    _stopLease() {
      if (this._leaseTimer) { clearInterval(this._leaseTimer); this._leaseTimer = null; }
      if (this._onPageHide) {
        try { window.removeEventListener('pagehide', this._onPageHide); } catch (_) {}
        this._onPageHide = null;
      }
      this._removeLease();
    }
    _backupAlive(backup) {
      if (!backup || !backup.owner) return false;
      const ls = this._ls();
      if (!ls) return false;
      try {
        const lease = JSON.parse(ls.getItem(this._leaseKey(backup.owner)) || 'null');
        return !!(lease && Date.now() - Number(lease.ts || 0) < 8000);
      } catch (_) { return false; }
    }
    _readSaved() {
      const ss = this._ss();
      let own = null;
      try { own = JSON.parse((ss && ss.getItem(this._storageKey)) || 'null'); } catch (_) {}
      if (own && own.room) return own;
      const ls = this._ls();
      let backup = null;
      try { backup = JSON.parse((ls && ls.getItem(this._storageKey)) || 'null'); } catch (_) {}
      if (!backup || !backup.room) return null;
      if (this._backupAlive(backup)) return null; // 备份属于同浏览器中另一个还开着的标签页
      // 原标签页已关闭：接管备份身份（房主/客人都能凭原凭证回到原座位）
      const adopted = {
        room: backup.room, seat: backup.seat, side: backup.side, token: backup.token || null,
        owner: this._tabId(), updatedAt: Date.now()
      };
      try { if (ss) ss.setItem(this._storageKey, JSON.stringify(adopted)); } catch (_) {}
      try { if (ls) ls.setItem(this._storageKey, JSON.stringify(adopted)); } catch (_) {}
      this._startLease();
      return adopted;
    }
    _persist() {
      const identity = { room: this.room, seat: this.seat, side: this.side, token: this.token || null };
      const ss = this._ss();
      try { if (ss) ss.setItem(this._storageKey, JSON.stringify(identity)); } catch (_) {}
      const ls = this._ls();
      if (ls) {
        let backup = null;
        try { backup = JSON.parse(ls.getItem(this._storageKey) || 'null'); } catch (_) {}
        const ownedByOther = !!(backup && backup.room && backup.owner &&
          backup.owner !== this._tabId() && this._backupAlive(backup));
        if (!ownedByOther) {
          try {
            ls.setItem(this._storageKey, JSON.stringify({ ...identity, owner: this._tabId(), updatedAt: Date.now() }));
          } catch (_) {}
        }
      }
      this._startLease();
    }
    _clearPersist() {
      const ss = this._ss();
      try { if (ss) ss.removeItem(this._storageKey); } catch (_) {}
      const ls = this._ls();
      if (ls) {
        try {
          const backup = JSON.parse(ls.getItem(this._storageKey) || 'null');
          if (backup && backup.owner === this._tabId()) ls.removeItem(this._storageKey);
        } catch (_) {}
      }
      this._stopLease();
    }
    // 被房主移出过的房间：本端不再自动重连（刷新后也不会自己挤回去）
    _markKicked(code) {
      if (!code) return;
      const store = this._ls() || this._ss();
      if (!store) return;
      try {
        const list = JSON.parse(store.getItem('relay:kicked') || '[]');
        if (list.indexOf(String(code)) < 0) list.push(String(code));
        store.setItem('relay:kicked', JSON.stringify(list));
      } catch (_) {}
    }
    _isKicked(code) {
      const store = this._ls() || this._ss();
      if (!store) return false;
      try {
        const list = JSON.parse(store.getItem('relay:kicked') || '[]');
        return list.indexOf(String(code)) >= 0;
      } catch (_) { return false; }
    }

    tryRestore() {
      if (!this.autoReconnect) return false;
      if (this._isFileMode()) return false;
      const saved = this._readSaved();
      if (saved && saved.room) {
        this.room = saved.room;
        this.seat = saved.seat === undefined ? null : saved.seat;
        this.token = saved.token || null;
        this.reconnect();
        return true;
      }
      return false;
    }

    // 这一端是不是房主：房主掉线后可能已移交给别人，不能再写死“座位 0”
    _isHostNow() {
      return this.seat !== null && this.seat !== undefined && Number(this.seat) === Number(this.hostSeat);
    }

    /* ---------- 房主本地存档备份（服务器重启/部署后用于按原房间号恢复） ---------- */
    _backupKey(code) {
      return 'relay:backup:' + (this.game || 'default') + ':' + String(code || '');
    }
    _readHostBackup(code) {
      const ls = this._ls();
      if (!ls || !code) return null;
      const key = this._backupKey(code);
      if (this._backupQueue && this._backupQueue[key]) return this._backupQueue[key];
      try {
        const b = JSON.parse(ls.getItem(key) || 'null');
        return b && typeof b === 'object' ? b : null;
      } catch (_) { return null; }
    }
    _flushHostBackup() {
      if (this._backupTimer) { clearTimeout(this._backupTimer); this._backupTimer = null; }
      const ls = this._ls();
      if (!ls || !this._backupQueue) return;
      const keys = Object.keys(this._backupQueue);
      for (const key of keys) {
        try {
          ls.setItem(key, JSON.stringify(this._backupQueue[key]));
          this._pruneHostBackups(key);
        } catch (_) {}
      }
      this._backupQueue = {};
    }
    _pruneHostBackups(keepKey) {
      const ls = this._ls();
      if (!ls) return;
      try {
        const keys = [];
        for (let i = 0; i < ls.length; i++) {
          const k = ls.key(i);
          if (k && k.indexOf('relay:backup:') === 0 && k !== keepKey) keys.push(k);
        }
        // 只保留当前房间以及最近两个房间的备份，避免占满 localStorage
        const withTs = keys.map(k => {
          let ts = 0;
          try { ts = Number(JSON.parse(ls.getItem(k) || '{}').updatedAt) || 0; } catch (_) {}
          return { k, ts };
        }).sort((a, b) => b.ts - a.ts);
        withTs.slice(2).forEach(item => { try { ls.removeItem(item.k); } catch (_) {} });
      } catch (_) {}
    }
    _writeHostBackup(patch, code) {
      const ls = this._ls();
      const room = code || this.room;
      if (!ls || !room) return;
      const key = this._backupKey(room);
      const cur = this._readHostBackup(room) || {};
      const next = Object.assign({}, cur, patch || {}, { updatedAt: Date.now() });
      next.room = String(room);
      if (!next.game) next.game = this.game || null;
      if (!this._backupQueue) this._backupQueue = {};
      this._backupQueue[key] = next;
      // 节流写入 localStorage，避免每次渲染大对象都同步写导致卡顿
      if (!this._backupTimer) {
        this._backupTimer = setTimeout(() => { this._flushHostBackup(); }, 350);
      }
    }
    _clearHostBackup(code) {
      const ls = this._ls();
      const room = code || this.room;
      if (!ls || !room) return;
      const key = this._backupKey(room);
      if (this._backupQueue) delete this._backupQueue[key];
      try { ls.removeItem(key); } catch (_) {}
    }
    // 与服务器 relayStateFinished 保持一致：已分出胜负的对局不再允许用本地存档恢复
    _looksFinishedState(state) {
      if (!state || typeof state !== 'object') return false;
      if (state.winner !== undefined && state.winner !== null && state.winner !== false &&
          state.winner !== '' && state.winner !== -1) return true;
      if (state.over === true || state.gameover === true) return true;
      if (state.gameover && typeof state.gameover === 'object') return true;
      if (state.finished === true) return true;
      if (state.phase === 'gameover' || state.phase === 'over') return true;
      return false;
    }
    _restoreRoomFromBackup() {
      const saved = this._readSaved();
      if (!saved || !this.room || String(saved.room) !== String(this.room)) return false;
      if (Number(saved.seat) !== Number(this.hostSeat)) return false; // 只有房主端能按原房间号重建房间
      const b = this._readHostBackup(this.room);
      if (!b || !b.game || ((b.snapshot === null || b.snapshot === undefined) && (b.hostState === null || b.hostState === undefined))) return false;
      if (b.finished) return false;
      this._restoreTried = true;
      this._fire('status', '检测到房间已从服务器丢失，正在用本机存档恢复房间…');
      return this._send({
        type: 'restore',
        room: this.room,
        game: b.game,
        token: this.token || saved.token || null,
        backup: {
          game: b.game,
          capacity: b.capacity || this.capacity,
          requiresStart: !!b.requiresStart,
          hostMigrate: !!b.hostMigrate,
          selfSeat: Number(saved.seat) || 0,
          started: !!b.started,
          activeCount: b.activeCount || 0,
          aiCount: b.aiCount || 0,
          gameSeats: b.gameSeats || null,
          turn: b.turn === undefined ? null : b.turn,
          snapshot: b.snapshot === undefined ? null : b.snapshot,
          hostState: b.hostState === undefined ? null : b.hostState
        }
      });
    }

    _clearReconnectTimer() {
      if (this._reconnectTimer) {
        clearTimeout(this._reconnectTimer);
        this._reconnectTimer = null;
      }
    }
    _scheduleReconnect() {
      if (!this._wantReconnect || this._manualClose || !this.room || this._isFileMode()) return;
      if (this._reconnectTimer) return;
      const delay = Math.min(8000, Math.round(1000 * Math.pow(1.6, Math.min(this._reconnectAttempts, 6))));
      this._reconnectAttempts++;
      this._reconnectTimer = setTimeout(() => {
        this._reconnectTimer = null;
        if (!this._wantReconnect || this._manualClose || !this.room) return;
        this.reconnect(true);
      }, delay);
    }

    // 网络恢复 / 切回标签页时立刻补一次重连（后台标签页定时器会被浏览器节流）
    _installWake() {
      if (this._wakeInstalled || typeof window === 'undefined') return;
      this._wakeInstalled = true;
      const wake = () => {
        if (this._manualClose || !this._wantReconnect || !this.room || this.socket) return;
        this._clearReconnectTimer();
        this.reconnect(true);
      };
      try {
        window.addEventListener('online', wake);
        window.addEventListener('focus', wake);
        document.addEventListener('visibilitychange', () => { if (!document.hidden) wake(); });
      } catch (_) {}
    }

    _open(onOpen) {
      if (this._isFileMode()) {
        this._fire('error', '当前为本地文件模式：联机请使用部署网址（http/https）。');
        return false;
      }
      this._installWake();
      if (this.socket && (this.socket.readyState === WebSocket.OPEN || this.socket.readyState === WebSocket.CONNECTING)) {
        if (onOpen) onOpen();
        return true;
      }
      this._manualClose = false;
      const ws = new WebSocket(this._wsUrl());
      this.socket = ws;
      ws.onopen = () => {
        if (this.socket === ws) {
          this._reconnectAttempts = 0;
          this._autoReconnecting = false;
        }
        const queue = this._openQueue;
        this._openQueue = [];
        queue.forEach(fn => { try { fn(); } catch (_) {} });
        if (onOpen) onOpen();
      };
      ws.onmessage = e => {
        let msg;
        try { msg = JSON.parse(e.data); } catch (_) { return; }
        this._handle(msg);
      };
      ws.onerror = () => {
        if (this.socket === ws && !this._autoReconnecting) this._fire('error', '连接服务器失败，请稍后重试。');
      };
      ws.onclose = () => {
        if (this.socket !== ws) return;
        this.socket = null;
        if (this._manualClose) { this._clearPersist(); return; }
        this._fire('close');
        this._scheduleReconnect();
      };
      return true;
    }

    _send(obj) {
      if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
        this._fire('error', '尚未连接到服务器。');
        return false;
      }
      this.socket.send(JSON.stringify(obj));
      return true;
    }

    /* ---------- 公开方法 ---------- */
    create(capacity) {
      if (!this.game) { this._fire('error', '缺少游戏标识。'); return; }
      this._clearReconnectTimer();
      this._wantReconnect = true;
      this._autoReconnecting = false;
      this._restoreTried = false;
      this._closeSocket(true);
      this.room = null; this.seat = null; this.side = null; this.token = null; this.hostState = null; this.started = false;
      this.hostSeat = 0;
      this._clearPersist();
      this.chatLog = [];
      this._fire('chatReset', []);
      const cap = Number(capacity);
      const hasCap = Number.isFinite(cap);
      this.capacity = hasCap ? Math.max(2, Math.min(6, Math.floor(cap))) : 2;
      this._open(() => {
        const msg = { type: 'create', game: this.game };
        if (hasCap) msg.capacity = this.capacity;
        if (this.hostMigrate) msg.hostMigrate = true;
        this._send(msg);
      });
    }

    join(room, seat, opts) {
      const code = String(room || '').trim();
      if (!/^\d{6}$/.test(code)) { this._fire('error', '请输入完整的 6 位数字房间码。'); return; }
      if (this._isKicked(code)) { this._fire('error', '你已被房主移出该房间，无法再次加入。'); return; }
      opts = opts || {};
      this._clearReconnectTimer();
      this._wantReconnect = true;
      this._autoReconnecting = !!opts.auto;
      this._restoreTried = false;
      this._closeSocket(true);
      this.chatLog = [];
      this._fire('chatReset', []);
      const saved = this._readSaved();
      const sameRoom = !!(saved && String(saved.room) === code);
      this.room = code;
      if (seat !== undefined && seat !== null && seat !== '') {
        this.seat = Number(seat);
      } else if (sameRoom && saved.seat !== undefined && saved.seat !== null) {
        this.seat = Number(saved.seat);
      } else {
        this.seat = null;
      }
      // 同房间重进/重连时带上原座位凭证，服务器据此把原座位还给自己
      this.token = sameRoom ? (saved.token || null) : null;
      this._persist();
      this._open(() => {
        const msg = { type: 'join', room: code };
        if (this.seat !== null && this.seat !== undefined && Number.isFinite(Number(this.seat))) {
          msg.seat = Number(this.seat);
        }
        if (this.token) msg.token = this.token;
        this._send(msg);
      });
    }

    reconnect(auto) {
      if (!this.room) { this._fire('error', '没有可重连的房间。'); return false; }
      const saved = this._readSaved();
      if (saved && String(saved.room) === String(this.room)) {
        if (this.token === null || this.token === undefined) this.token = saved.token || null;
        if ((this.seat === null || this.seat === undefined) && saved.seat !== undefined && saved.seat !== null) this.seat = saved.seat;
      }
      this.join(this.room, this.seat === null ? undefined : this.seat, { auto: !!auto });
      return true;
    }

    sendStart(aiCount) {
      this._send({ type: 'start', aiCount: Number(aiCount) || 0 });
    }

    // 房主把某个座位的玩家移出房间（座位随即空出，其他人可凭房码加入）
    sendKick(seat) {
      this._send({ type: 'kick', seat: Number(seat) });
    }

    sendAction(action) {
      this._send({ type: 'action', action });
    }

    sendSnapshot(state, turn) {
      if (this._isHostNow() && this.room) {
        if (this._looksFinishedState(state)) this._clearHostBackup(this.room);
        else this._writeHostBackup({ snapshot: state, turn: turn === undefined ? null : turn });
      }
      this._send({ type: 'snapshot', state, turn });
    }

    // 按座位下发（手牌等私有信息：只有该座位能收到）
    sendSnapshotTo(state, seat, turn) {
      this._send({ type: 'snapshot', state, turn, to: Number(seat) });
    }

    // 房主上传完整权威存档：保存在服务器，房主重连时发回房主恢复整局
    sendHostState(state, turn) {
      if (this._isHostNow() && this.room) {
        if (this._looksFinishedState(state)) this._clearHostBackup(this.room);
        else this._writeHostBackup({ hostState: state, turn: turn === undefined ? null : turn });
      }
      this._send({ type: 'hostState', state, turn });
    }

    // 房间文字聊天
    sendChat(text) {
      const t = String(text == null ? '' : text)
        .replace(/[\u0000-\u001f\u007f]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 240);
      if (!t) return false;
      return this._send({ type: 'chat', text: t });
    }

    requestReset() {
      this._send({ type: 'reset' });
    }

    close() {
      this._manualClose = true;
      this._wantReconnect = false;
      this._autoReconnecting = false;
      this._clearReconnectTimer();
      if (this.room) this._clearHostBackup(this.room);
      this._closeSocket(false);
      this.room = null; this.seat = null; this.side = null; this.token = null; this.hostState = null; this.started = false;
      this.hostSeat = 0;
      this._clearPersist();
      this.chatLog = [];
      this._fire('chatReset', []);
      this._fire('leave', null);
    }

    _closeSocket(manual) {
      if (manual) this._manualClose = true;
      if (this.socket) {
        try { this.socket.close(); } catch (_) {}
        this.socket = null;
      }
    }

    /* ---------- 消息分发 ---------- */
    _handle(msg) {
      switch (msg.type) {
        case 'welcome':
          this._autoReconnecting = false;
          this._reconnectAttempts = 0;
          this._restoreTried = false;
          this._clearReconnectTimer();
          this._wantReconnect = true;
          if (msg.room) this.room = msg.room;
          if (msg.seat !== undefined) this.seat = msg.seat;
          if (msg.side) this.side = msg.side;
          if (msg.token !== undefined) this.token = msg.token || null;
          if (msg.hostState !== undefined) this.hostState = msg.hostState;
          if (msg.capacity !== undefined) this.capacity = msg.capacity;
          if (msg.hostSeat !== undefined && msg.hostSeat !== null) this.hostSeat = Number(msg.hostSeat);
          else if (msg.seat === 0) this.hostSeat = 0;
          this.started = !!msg.started;
          this.occupied = Array.isArray(msg.occupied) ? msg.occupied.slice() : this.occupied;
          this.activeCount = msg.activeCount || 0;
          this.aiCount = msg.aiCount || 0;
          this.gameSeat = (typeof msg.gameSeat === 'number') ? msg.gameSeat : this._seatFallback();
          if (this._isHostNow() && this.room) {
            if (msg.finished || this._looksFinishedState(msg.snapshot) || this._looksFinishedState(msg.hostState)) {
              // 对局已结束：服务器存档已清除，本地备份也一并清掉，避免误恢复旧局
              this._clearHostBackup(this.room);
            } else {
              const patch = {
                game: this.game,
                capacity: this.capacity,
                requiresStart: !!msg.requiresStart,
                started: !!msg.started,
                activeCount: this.activeCount,
                aiCount: this.aiCount,
                gameSeats: msg.gameSeats || null,
                hostMigrate: !!this.hostMigrate,
                hostSeat: Number(this.hostSeat) || 0,
                selfSeat: Number(this.seat) || 0,
                turn: msg.turn === undefined ? null : msg.turn
              };
              const cur = this._readHostBackup(this.room);
              if (!cur || cur.snapshot === undefined) { if (msg.snapshot !== undefined) patch.snapshot = msg.snapshot; }
              if (!cur || cur.hostState === undefined) { if (msg.hostState !== undefined) patch.hostState = msg.hostState; }
              this._writeHostBackup(patch);
            }
          }
          const chatHistory = Array.isArray(msg.chat) ? msg.chat.slice(-60) : [];
          this.chatLog = chatHistory;
          this._fire('chatReset', chatHistory);
          this._persist();
          this._fire('welcome', msg);
          if (Array.isArray(msg.logs)) msg.logs.forEach(l => this._fire('log', l));
          break;
        case 'started':
          this.started = true;
          if (typeof msg.activeCount === 'number') this.activeCount = msg.activeCount;
          if (typeof msg.aiCount === 'number') this.aiCount = msg.aiCount;
          if (Array.isArray(msg.occupied)) this.occupied = msg.occupied.slice();
          if (msg.gameSeats && this.seat !== null && msg.gameSeats[this.seat] !== undefined) {
            this.gameSeat = msg.gameSeats[this.seat];
          }
          if (this._isHostNow() && this.room) {
            this._writeHostBackup({
              started: true,
              activeCount: this.activeCount,
              aiCount: this.aiCount,
              gameSeats: msg.gameSeats || (this._readHostBackup(this.room) || {}).gameSeats || null
            });
          }
          this._fire('started', msg);
          break;
        case 'snapshot':
          this._fire('snapshot', msg);
          break;
        case 'hostHandoff':
          // 房主掉线，服务器把房主移交给我：先更新房主座位，再交给游戏端恢复权威存档
          if (msg.hostSeat !== undefined && msg.hostSeat !== null) this.hostSeat = Number(msg.hostSeat);
          if (msg.seat !== undefined && msg.seat !== null) this.seat = Number(msg.seat);
          if (msg.hostState !== undefined) this.hostState = msg.hostState;
          if (msg.started) this.started = true;
          if (Array.isArray(msg.occupied)) this.occupied = msg.occupied.slice();
          // 接任房主后把收到的权威存档写进本地备份：接任者刷新页面也能按原房间号恢复
          if (this._isHostNow() && this.room) {
            this._writeHostBackup({
              started: !!this.started,
              capacity: this.capacity,
              hostSeat: Number(this.hostSeat) || 0,
              selfSeat: Number(this.seat) || 0,
              gameSeats: msg.gameSeats || null,
              snapshot: msg.snapshot === undefined ? null : msg.snapshot,
              hostState: msg.hostState === undefined ? null : msg.hostState
            });
          }
          this._fire('hostHandoff', msg);
          break;
        case 'action':
          this._fire('action', msg);
          break;
        case 'peer':
          if (msg.started) this.started = true;
          if (Array.isArray(msg.occupied)) this.occupied = msg.occupied.slice();
          if (typeof msg.capacity === 'number') this.capacity = msg.capacity;
          if (msg.hostSeat !== undefined && msg.hostSeat !== null) this.hostSeat = Number(msg.hostSeat);
          if (this._isHostNow() && this.room) {
            this._writeHostBackup({
              started: !!this.started,
              capacity: this.capacity,
              hostSeat: Number(this.hostSeat) || 0,
              selfSeat: Number(this.seat) || 0
            });
          }
          this._fire('peer', msg);
          break;
        case 'log':
          this._fire('log', msg);
          break;
        case 'chat': {
          const entry = {
            from: msg.from !== undefined ? msg.from : (msg.side || null),
            label: msg.label || '',
            text: msg.text || '',
            ts: msg.ts || Date.now()
          };
          if (entry.text) {
            this.chatLog.push(entry);
            if (this.chatLog.length > 60) this.chatLog.shift();
            this._fire('chat', entry);
          }
          break;
        }
        case 'reset':
          this._fire('reset', msg);
          break;
        case 'kicked':
          this._manualClose = true;
          this._wantReconnect = false;
          this._autoReconnecting = false;
          this._clearReconnectTimer();
          this._clearHostBackup(msg.room || this.room);
          this._markKicked(msg.room || this.room);
          this._clearPersist();
          this._closeSocket(true);
          this.room = msg.room || this.room;
          this.hostSeat = 0;
          this.seat = null;
          this.side = null;
          this.token = null;
          this.hostState = null;
          this.started = false;
          this.occupied = [];
          this.chatLog = [];
          this._fire('chatReset', []);
          this._fire('kicked', msg);
          break;
        case 'error':
          if (msg.code === 'room_not_found' && this.room && !this._restoreTried) {
            if (this._restoreRoomFromBackup()) break;
          }
          if (msg.code === 'room_exists' && this.room && !this._manualClose) {
            // 恢复请求与已有房间撞车（例如重复触发）：直接按原身份重新加入，不再报错
            this._restoreTried = false;
            this.reconnect(true);
            break;
          }
          if (msg.code === 'room_not_found' || msg.code === 'restore_failed') {
            this._wantReconnect = false;
            this._clearReconnectTimer();
          }
          this._fire('error', msg.message || '操作无效。');
          break;
        default:
          break;
      }
    }

    _seatFallback() {
      const index = this.occupied.indexOf(this.seat);
      return index >= 0 ? index : 0;
    }

    addListener(name, fn) {
      if (typeof fn !== 'function') return () => {};
      (this._listeners[name] = this._listeners[name] || []).push(fn);
      return () => this.removeListener(name, fn);
    }
    removeListener(name, fn) {
      const list = this._listeners && this._listeners[name];
      if (!list) return;
      const i = list.indexOf(fn);
      if (i >= 0) list.splice(i, 1);
    }

    _fire(name, payload) {
      const handler = this['on' + name.charAt(0).toUpperCase() + name.slice(1)];
      if (typeof handler === 'function') {
        try { handler(payload); } catch (e) { console.error('[relay] handler error:', e); }
      }
      const list = this._listeners && this._listeners[name];
      if (list && list.length) {
        list.slice().forEach(fn => {
          try { fn(payload); } catch (e) { console.error('[relay] listener error:', e); }
        });
      }
    }
  }

  /* ============================================================
   * 复制房间号工具 & 房间聊天浮窗（可独立于 RelayUI 使用）
   * ============================================================ */
  function relayCopyText(text) {
    const t = String(text == null ? '' : text);
    return new Promise(resolve => {
      const fallback = () => {
        try {
          const ta = document.createElement('textarea');
          ta.value = t;
          ta.setAttribute('readonly', '');
          ta.style.position = 'fixed';
          ta.style.left = '-9999px';
          ta.style.top = '0';
          document.body.appendChild(ta);
          ta.select();
          ta.setSelectionRange(0, ta.value.length);
          const ok = document.execCommand('copy');
          document.body.removeChild(ta);
          resolve(!!ok);
        } catch (_) { resolve(false); }
      };
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(t).then(() => resolve(true)).catch(fallback);
        } else fallback();
      } catch (_) { fallback(); }
    });
  }

  const CHAT_STYLE = `
    .relay-chat-btn{position:fixed;right:12px;bottom:12px;z-index:100000;border:0;border-radius:999px;background:#2f6fed;color:#fff;font:600 13px/1 system-ui,"Microsoft YaHei",sans-serif;padding:9px 14px;box-shadow:0 6px 20px rgba(0,0,0,.25);cursor:pointer;display:none;}
    .relay-chat-btn.show{display:block;}
    .relay-chat-btn .dot{display:inline-block;min-width:16px;height:16px;line-height:16px;padding:0 4px;margin-left:5px;border-radius:999px;background:#ff4d4f;color:#fff;font-size:11px;text-align:center;vertical-align:1px;box-sizing:border-box;}
    .relay-chat-btn .dot[hidden]{display:none;}
    .relay-chat-panel{position:fixed;right:12px;bottom:54px;z-index:100000;width:280px;max-width:calc(100vw - 24px);height:340px;max-height:calc(100vh - 84px);background:#fff;border-radius:14px;box-shadow:0 16px 44px rgba(0,0,0,.32);display:none;flex-direction:column;overflow:hidden;font-family:system-ui,"Segoe UI","Microsoft YaHei",sans-serif;color:#222;}
    .relay-chat-panel.show{display:flex;}
    .relay-chat-head{display:flex;align-items:center;justify-content:space-between;padding:9px 12px;background:#2f6fed;color:#fff;font-size:13px;font-weight:700;}
    .relay-chat-close{border:0;background:transparent;color:#fff;font-size:18px;line-height:1;cursor:pointer;padding:0 2px;}
    .relay-chat-list{flex:1;overflow:auto;padding:8px 10px;background:#f6f8fb;font-size:13px;line-height:1.5;}
    .relay-chat-empty{color:#8a94a6;font-size:12px;text-align:center;padding:18px 6px;}
    .relay-chat-msg{margin:5px 0;word-break:break-word;white-space:pre-wrap;}
    .relay-chat-msg .who{font-weight:700;color:#2f6fed;margin-right:4px;}
    .relay-chat-msg.me .who{color:#1e7e34;}
    .relay-chat-form{display:flex;gap:6px;padding:7px;border-top:1px solid #e5e7eb;background:#fff;}
    .relay-chat-input{flex:1;min-width:0;border:1px solid #cbd5e1;border-radius:8px;padding:7px 9px;font-size:13px;outline:none;}
    .relay-chat-input:focus{border-color:#2f6fed;}
    .relay-chat-send{border:0;border-radius:8px;background:#2f6fed;color:#fff;font-size:13px;padding:7px 12px;cursor:pointer;}
    .relay-chat-send:disabled{opacity:.5;cursor:not-allowed;}
  `;

  class RelayChat {
    constructor(client, opts) {
      opts = opts || {};
      this.client = client;
      this.title = opts.title || '房间聊天';
      this.container = opts.container || document.body;
      this._built = false;
      this._open = false;
      this._unread = 0;
      this._onChat = msg => this._append(msg, true);
      this._onReset = list => this._reset(list);
      this._onWelcome = () => this.show();
      this._onKicked = () => this.hide();
      this._onLeave = () => this.hide();
      if (client && client.addListener) {
        client.addListener('chat', this._onChat);
        client.addListener('chatReset', this._onReset);
        client.addListener('welcome', this._onWelcome);
        client.addListener('kicked', this._onKicked);
        client.addListener('leave', this._onLeave);
      }
      if (client && client.room) this.show();
    }
    _ensureStyle() {
      if (document.getElementById('relay-chat-style')) return;
      const s = document.createElement('style');
      s.id = 'relay-chat-style';
      s.textContent = CHAT_STYLE;
      document.head.appendChild(s);
    }
    _build() {
      if (this._built) return;
      this._ensureStyle();
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'relay-chat-btn';
      btn.innerHTML = '💬 聊天<span class="dot" hidden>0</span>';
      this.container.appendChild(btn);
      const panel = document.createElement('div');
      panel.className = 'relay-chat-panel';
      panel.innerHTML = `
        <div class="relay-chat-head"><span class="relay-chat-title"></span><button type="button" class="relay-chat-close" title="收起">×</button></div>
        <div class="relay-chat-list"></div>
        <form class="relay-chat-form">
          <input class="relay-chat-input" maxlength="200" placeholder="输入消息，按回车发送" autocomplete="off">
          <button type="submit" class="relay-chat-send">发送</button>
        </form>`;
      this.container.appendChild(panel);
      this.btn = btn;
      this.panel = panel;
      this.dot = btn.querySelector('.dot');
      this.listEl = panel.querySelector('.relay-chat-list');
      this.form = panel.querySelector('.relay-chat-form');
      this.input = panel.querySelector('.relay-chat-input');
      panel.querySelector('.relay-chat-title').textContent = this.title;
      btn.addEventListener('click', () => { if (!this.client || !this.client.room) { this.hide(); return; } this._toggle(); });
      panel.querySelector('.relay-chat-close').addEventListener('click', () => this._toggle(false));
      this.form.addEventListener('submit', e => {
        e.preventDefault();
        this._sendInput();
      });
      this._built = true;
      this._renderAll();
    }
    _renderAll() {
      if (!this._built) return;
      const log = (this.client && Array.isArray(this.client.chatLog)) ? this.client.chatLog : [];
      this.listEl.innerHTML = '';
      if (!log.length) {
        const empty = document.createElement('div');
        empty.className = 'relay-chat-empty';
        empty.textContent = '还没有消息，发一句打个招呼吧';
        this.listEl.appendChild(empty);
      } else {
        log.forEach(m => this._appendDom(m, false));
      }
      this.listEl.scrollTop = this.listEl.scrollHeight;
    }
    _appendDom(msg, scroll) {
      if (!this._built) return;
      const empty = this.listEl.querySelector('.relay-chat-empty');
      if (empty) empty.remove();
      const div = document.createElement('div');
      const mine = this.client && msg.from === this.client.seat;
      div.className = 'relay-chat-msg' + (mine ? ' me' : '');
      const who = document.createElement('span');
      who.className = 'who';
      who.textContent = (msg.label || '玩家') + '：';
      const txt = document.createElement('span');
      txt.textContent = msg.text || '';
      div.appendChild(who);
      div.appendChild(txt);
      this.listEl.appendChild(div);
      if (scroll) this.listEl.scrollTop = this.listEl.scrollHeight;
    }
    _append(msg, incoming) {
      if (!this._built) this._build();
      this._appendDom(msg, true);
      if (incoming && !this._open) {
        this._unread++;
        if (this.dot) {
          this.dot.hidden = false;
          this.dot.textContent = String(this._unread);
        }
      }
    }
    _reset(list) {
      if (!this._built) return;
      this.listEl.innerHTML = '';
      (list || []).forEach(m => this._appendDom(m, false));
      this.listEl.scrollTop = this.listEl.scrollHeight;
      this._unread = 0;
      if (this.dot) this.dot.hidden = true;
    }
    _toggle(force) {
      this._build();
      this._open = (force === undefined) ? !this._open : !!force;
      this.panel.classList.toggle('show', this._open);
      if (this._open) {
        this._unread = 0;
        if (this.dot) this.dot.hidden = true;
        this.listEl.scrollTop = this.listEl.scrollHeight;
        setTimeout(() => { try { this.input.focus(); } catch (_) {} }, 30);
      }
    }
    _sendInput() {
      const text = String(this.input.value || '').trim();
      if (!text) return;
      if (!this.client || !this.client.room) { this.hide(); return; }
      const ok = this.client.sendChat(text);
      if (ok) { this.input.value = ''; try { this.input.focus(); } catch (_) {} }
    }
    show() {
      this._build();
      if (!this.client || !this.client.room) return;
      this.btn.classList.add('show');
    }
    hide() {
      if (this._built) {
        this.btn.classList.remove('show');
        if (this._open) this._toggle(false);
      }
    }
    destroy() {
      if (this.client && this.client.removeListener) {
        this.client.removeListener('chat', this._onChat);
        this.client.removeListener('chatReset', this._onReset);
        this.client.removeListener('welcome', this._onWelcome);
        this.client.removeListener('kicked', this._onKicked);
        this.client.removeListener('leave', this._onLeave);
      }
      if (this.btn && this.btn.parentNode) this.btn.parentNode.removeChild(this.btn);
      if (this.panel && this.panel.parentNode) this.panel.parentNode.removeChild(this.panel);
      this._built = false;
    }
  }

  /* ============================================================
   * RelayUI —— 默认建房/加房模态与联机状态栏（可选）
   * 与游戏解耦；游戏端可只用 RelayClient 自行绘制 UI。
   * ============================================================ */
  const UI_STYLE = `
    .relay-overlay{position:fixed;inset:0;background:rgba(0,0,0,.55);display:none;align-items:center;justify-content:center;z-index:99999;font-family:system-ui,"Segoe UI","Microsoft YaHei",sans-serif;}
    .relay-overlay.show{display:flex;}
    .relay-modal{background:#fff;border-radius:14px;padding:22px 24px;min-width:300px;max-width:92vw;box-shadow:0 12px 40px rgba(0,0,0,.3);color:#222;}
    .relay-modal h3{margin:0 0 12px;font-size:18px;}
    .relay-row{display:flex;gap:8px;margin:10px 0;align-items:center;flex-wrap:wrap;}
    .relay-row label{font-size:14px;color:#555;}
    .relay-input{font-size:22px;letter-spacing:6px;text-align:center;padding:8px 10px;width:150px;border:1px solid #bbb;border-radius:8px;font-family:monospace;}
    .relay-select{font-size:14px;padding:6px 8px;border:1px solid #bbb;border-radius:8px;background:#fff;color:#222;}
    .relay-btn{cursor:pointer;border:none;border-radius:8px;padding:9px 16px;font-size:14px;background:#2f6fed;color:#fff;}
    .relay-btn.secondary{background:#6b7280;}
    .relay-btn:disabled{opacity:.5;cursor:not-allowed;}
    .relay-status{margin-top:10px;font-size:13px;color:#555;min-height:18px;}
    .relay-status.bad{color:#c0392b;}
    .relay-status.good{color:#1e7e34;}
    .relay-roomcode{font-size:14px;color:#444;margin:2px 0 8px;}
    .relay-roomcode b{font-family:monospace;font-size:22px;letter-spacing:3px;color:#111;}
    .relay-roominfo{font-size:13px;color:#555;margin-bottom:6px;}
    .relay-view[hidden]{display:none !important;}
    .relay-bar{position:fixed;top:8px;right:8px;z-index:99998;background:rgba(20,20,20,.82);color:#eee;border-radius:10px;padding:8px 12px;font:13px/1.5 system-ui,"Microsoft YaHei",sans-serif;max-width:300px;display:none;}
    .relay-bar.show{display:block;}
    .relay-bar .rc{font-family:monospace;font-size:16px;letter-spacing:2px;}
    .relay-bar .rs{margin-top:3px;}
    .relay-bar .rs.bad{color:#ff8a80;}
    .relay-bar .rs.good{color:#a5d6a7;}
    .relay-bar .relay-seats{display:flex;flex-wrap:wrap;gap:4px;margin-top:5px;}
    .relay-bar .relay-seat{display:inline-flex;align-items:center;gap:4px;background:rgba(255,255,255,.12);border-radius:999px;padding:2px 8px;font-size:12px;}
    .relay-bar .relay-seat.me{background:rgba(47,111,237,.45);}
    .relay-bar .relay-seat .relay-kick{margin:0;cursor:pointer;border:none;background:rgba(255,255,255,.16);color:#ffb4a8;border-radius:999px;width:16px;height:16px;line-height:1;font-size:11px;padding:0;}
    .relay-bar .relay-seat .relay-kick:hover{background:#c0392b;color:#fff;}
    .relay-bar button{margin-top:6px;}
    .relay-bar .relay-copy-bar{margin:0 0 0 5px;padding:1px 7px;font-size:11px;line-height:1.5;border:0;border-radius:999px;background:rgba(255,255,255,.18);color:#fff;cursor:pointer;vertical-align:1px;}
    .relay-bar .relay-copy-bar:hover{background:rgba(255,255,255,.32);}
    .relay-roomcode .relay-copy{margin-left:8px;font-size:12px;padding:4px 10px;vertical-align:3px;}
  `;

  class RelayUI {
    constructor(client, opts) {
      opts = opts || {};
      this.client = client;
      this.title = opts.title || '联机对战';
      this.onSingle = opts.onSingle || null;   // 点“单机/退出房间”回调
      this.allowStart = !!opts.allowStart;     // 是否由房主手动开始对局
      this.minPlayers = Math.max(2, Number(opts.minPlayers) || 2);
      this.maxPlayers = Math.max(this.minPlayers, Math.min(6, Number(opts.maxPlayers) || 2));
      this.maxTotal = Math.max(this.maxPlayers, Math.min(6, Number(opts.maxTotal) || this.maxPlayers));
      this.container = opts.container || document.body;
      this._built = false;
      this._extWelcome = null;
      this._extPeer = null;
      this._extStarted = null;
      this._extError = null;
      this._extClose = null;
      this._extKicked = null;
    }

    _ensureStyle() {
      if (document.getElementById('relay-ui-style')) return;
      const s = document.createElement('style');
      s.id = 'relay-ui-style';
      s.textContent = UI_STYLE;
      document.head.appendChild(s);
    }

    _build() {
      if (this._built) return;
      this._ensureStyle();
      const capOptions = [];
      for (let i = this.minPlayers; i <= this.maxPlayers; i++) {
        capOptions.push(`<option value="${i}"${i === this.minPlayers ? ' selected' : ''}>${i} 人</option>`);
      }
      const capRow = this.maxPlayers > this.minPlayers
        ? `<div class="relay-row relay-caprow"><label>房间人数</label><select class="relay-select relay-cap">${capOptions.join('')}</select></div>`
        : '';
      const ov = document.createElement('div');
      ov.className = 'relay-overlay';
      ov.innerHTML = `
        <div class="relay-modal">
          <h3>${this.title}</h3>
          <div class="relay-view relay-lobby">
            ${capRow}
            <div class="relay-row">
              <label>房间码</label>
              <input class="relay-input" inputmode="numeric" maxlength="6" placeholder="000000">
            </div>
            <div class="relay-row">
              <button class="relay-btn relay-create">创建房间</button>
              <button class="relay-btn secondary relay-join">加入房间</button>
              <button class="relay-btn secondary relay-single" style="background:#9ca3af;">单机</button>
            </div>
          </div>
          <div class="relay-view relay-room" hidden>
            <div class="relay-roomcode">房间码 <b class="rr-code">------</b><button type="button" class="relay-btn secondary relay-copy">复制房间号</button></div>
            <div class="relay-roominfo">—</div>
            <div class="relay-row relay-airow">
              <label>AI 玩家</label>
              <select class="relay-select relay-ai"></select>
            </div>
            <div class="relay-row">
              <button class="relay-btn relay-start">开始对局</button>
              <button class="relay-btn secondary relay-leave">退出房间</button>
            </div>
          </div>
          <div class="relay-status"></div>
        </div>`;
      this.container.appendChild(ov);
      this.overlay = ov;
      this.input = ov.querySelector('.relay-input');
      this.statusEl = ov.querySelector('.relay-status');
      this.btnCreate = ov.querySelector('.relay-create');
      this.btnJoin = ov.querySelector('.relay-join');
      this.btnSingle = ov.querySelector('.relay-single');
      this.lobbyView = ov.querySelector('.relay-lobby');
      this.roomView = ov.querySelector('.relay-room');
      this.rrCode = ov.querySelector('.rr-code');
      this.rrInfo = ov.querySelector('.relay-roominfo');
      this.aiRow = ov.querySelector('.relay-airow');
      this.aiSelect = ov.querySelector('.relay-ai');
      this.btnStart = ov.querySelector('.relay-start');
      this.btnLeave = ov.querySelector('.relay-leave');
      this.capSelect = ov.querySelector('.relay-cap');
      this.btnCopy = ov.querySelector('.relay-copy');

      // 状态栏
      const bar = document.createElement('div');
      bar.className = 'relay-bar';
      bar.innerHTML = `
        <div>房码 <span class="rc">------</span><button type="button" class="relay-copy-bar" title="复制房间号">复制</button> · <span class="side">—</span></div>
        <div class="rs">未连接</div>
        <div class="relay-seats"></div>
        <button class="relay-btn" style="font-size:12px;padding:5px 10px;">重连</button>`;
      this.container.appendChild(bar);
      this.bar = bar;
      this.barCode = bar.querySelector('.rc');
      this.barCopy = bar.querySelector('.relay-copy-bar');
      this.barSide = bar.querySelector('.side');
      this.barState = bar.querySelector('.rs');
      this.seatList = bar.querySelector('.relay-seats');
      this.barReconnect = bar.querySelector('button:last-child');

      // 事件
      this.input.addEventListener('input', e => { e.target.value = e.target.value.replace(/\D/g, '').slice(0, 6); });
      this.input.addEventListener('keydown', e => { if (e.key === 'Enter') this._doJoin(); });
      this.btnCreate.addEventListener('click', () => this._doCreate());
      this.btnJoin.addEventListener('click', () => this._doJoin());
      this.btnSingle.addEventListener('click', () => { this.hide(); if (this.onSingle) this.onSingle(); });
      this.btnStart.addEventListener('click', () => {
        const total = (this.client.occupied || []).length + (Number(this.aiSelect.value) || 0);
        if (total < 2) { this._setStatus('至少需要 2 名玩家（真人或 AI）。', 'bad'); return; }
        this.btnStart.disabled = true;
        this._setStatus('正在开始对局…');
        this.client.sendStart(Number(this.aiSelect.value) || 0);
      });
      this.btnLeave.addEventListener('click', () => this._leaveRoom());
      this.barReconnect.addEventListener('click', () => {
        this._setBarState('正在重连…', '');
        if (!this.client.reconnect()) this._setBarState('没有可重连的房间', 'bad');
      });
      this.btnCopy.addEventListener('click', () => this._copyRoomCode(this.btnCopy));
      this.barCopy.addEventListener('click', () => this._copyRoomCode(this.barCopy));
      this.chat = new RelayChat(this.client, { container: this.container });

      // 绑定客户端钩子（内部处理后再转发给外部）
      const c = this.client;
      c.onStatus = m => { this._setBarState(m, ''); if (this._extStatus) this._extStatus(m); };
      c.onWelcome = w => { this._onWelcome(w); if (this._extWelcome) this._extWelcome(w); };
      c.onPeer = p => { this._onPeer(p); if (this._extPeer) this._extPeer(p); };
      c.onStarted = m => { this._onStarted(m); if (this._extStarted) this._extStarted(m); };
      c.onError = m => {
        this._setStatus(m, 'bad');
        if (this.btnCreate) this.btnCreate.disabled = false;
        if (this.btnJoin) this.btnJoin.disabled = false;
        if (this.btnStart) this.btnStart.disabled = false;
        if (this._extError) this._extError(m);
      };
      c.onClose = () => {
        this._setBarState('连接已断开，正在自动重连…（也可点「重连」）', 'bad');
        if (this._extClose) this._extClose();
      };
      // 被房主移出房间：清空座位列表并收起状态栏
      c.onKicked = m => {
        this._refreshSeats([]);
        this.bar.classList.remove('show');
        this.overlay.classList.remove('show');
        this._setStatus('你已被房主移出房间。', 'bad');
        // 游戏端没单独处理时，按“掉线”处理：退出联机回本地
        if (this._extKicked) this._extKicked(m);
        else if (this._extClose) this._extClose();
      };
      c.onSnapshot = c.onSnapshot || null; // 游戏端会覆盖
      c.onAction = c.onAction || null;

      if (c._isFileMode()) {
        this.btnCreate.disabled = true;
        this.btnJoin.disabled = true;
        this._setStatus('当前为本地文件模式：可直接单机；联机请使用部署网址。', 'bad');
      }
      this._built = true;
    }

    show() {
      this._build();
      if (this.client.room) {
        if (this.client.started) { this.bar.classList.add('show'); return; }
        if (this.allowStart) {
          this._openRoomView({
            room: this.client.room,
            occupied: this.client.occupied,
            capacity: this.client.capacity
          });
          return;
        }
      }
      this.lobbyView.hidden = false;
      this.roomView.hidden = true;
      this.overlay.classList.add('show');
    }

    hide() {
      this._build();
      this.overlay.classList.remove('show');
      this.input.value = '';
    }

    _setStatus(text, kind) {
      this._build();
      this.statusEl.textContent = text;
      this.statusEl.className = 'relay-status' + (kind ? ' ' + kind : '');
    }

    _copyRoomCode(btn) {
      const code = String(this.client.room || '').trim();
      if (!/^\d{6}$/.test(code)) return;
      const origin = btn.textContent;
      relayCopyText(code).then(ok => {
        btn.textContent = ok ? '已复制 ✓' : '复制失败';
        setTimeout(() => { btn.textContent = origin; }, 1400);
        if (!ok) this._setStatus('复制失败，请手动记下房间码 ' + code, 'bad');
      });
    }
    _setBarState(text, kind) {
      this.barState.textContent = text;
      this.barState.className = 'rs' + (kind ? ' ' + kind : '');
    }

    _hostSeat() {
      const hs = Number(this.client && this.client.hostSeat);
      return Number.isInteger(hs) && hs >= 0 ? hs : 0;
    }
    _seatLabel(seat) {
      if (typeof seat === 'number' && seat >= 0 && seat === this._hostSeat()) return '房主';
      if (typeof seat === 'number' && seat >= 0) return '玩家 ' + (seat + 1);
      return '—';
    }

    // 房间状态栏里的座位列表：房主可对别人的座位点 ✕ 把人移出（座位随即空出）
    _refreshSeats(occupied) {
      if (!this.seatList) return;
      const list = Array.isArray(occupied) ? occupied : [];
      const isHost = this.client.seat !== null && this.client.seat !== undefined && this.client.seat === this._hostSeat();
      this.seatList.innerHTML = '';
      list.forEach(seat => {
        const chip = document.createElement('span');
        chip.className = 'relay-seat' + (seat === this.client.seat ? ' me' : '');
        chip.textContent = this._seatLabel(seat);
        if (isHost && seat !== this._hostSeat()) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'relay-kick';
          btn.textContent = '✕';
          btn.title = '把该玩家移出房间';
          btn.addEventListener('click', () => {
            if (!window.confirm('确定把' + this._seatLabel(seat) + '移出房间？移出后该座位可由其他人凭房码加入。')) return;
            this.client.sendKick(seat);
          });
          chip.appendChild(btn);
        }
        this.seatList.appendChild(chip);
      });
    }

    _doCreate() {
      this._build();
      this.btnCreate.disabled = true; this.btnJoin.disabled = true;
      this._setStatus('正在创建房间…');
      this.client.create(this.capSelect ? Number(this.capSelect.value) : undefined);
    }
    _doJoin() {
      this._build();
      const code = this.input.value.trim();
      if (!/^\d{6}$/.test(code)) { this._setStatus('请输入完整的 6 位数字房间码。', 'bad'); return; }
      this.btnCreate.disabled = true; this.btnJoin.disabled = true;
      this._setStatus('正在加入房间…');
      this.client.seat = null;
      this.client.join(code);
    }

    _leaveRoom() {
      try { this.client.close(); } catch (_) {}
      this.overlay.classList.remove('show');
      this.bar.classList.remove('show');
      this.lobbyView.hidden = false;
      this.roomView.hidden = true;
      this._setStatus('');
      if (this.onSingle) this.onSingle();
    }

    _openRoomView(w) {
      this.lobbyView.hidden = true;
      this.roomView.hidden = false;
      this.overlay.classList.add('show');
      this.rrCode.textContent = w.room || this.client.room || '------';
      this._refreshRoom(w);
    }

    _refreshRoom(w) {
      const isHost = this.client.seat !== null && this.client.seat !== undefined && this.client.seat === this._hostSeat();
      const occupied = (w && Array.isArray(w.occupied)) ? w.occupied : this.client.occupied;
      const capacity = (w && w.capacity) ? w.capacity : this.client.capacity;
      const count = occupied.length;
      this.rrInfo.textContent = '已入座 ' + count + ' / ' + capacity + ' 人 · ' +
        (isHost ? '你是房主，可添加 AI 并开始' : '等待房主开始对局');
      this.aiRow.hidden = !isHost;
      this.btnStart.hidden = !isHost;
      this._refreshAi(count);
    }

    _refreshAi(humanCount) {
      const maxAi = Math.max(0, this.maxTotal - Math.max(1, humanCount));
      const prev = Number(this.aiSelect.value) || 0;
      let html = '';
      for (let i = 0; i <= maxAi; i++) html += '<option value="' + i + '">' + i + ' 个 AI</option>';
      this.aiSelect.innerHTML = html;
      this.aiSelect.value = String(Math.min(prev, maxAi));
    }

    _onWelcome(w) {
      this._build();
      this.bar.classList.add('show');
      this.barCode.textContent = w.room || this.client.room || '------';
      this.barSide.textContent = this._seatLabel(w.seat);
      this._refreshSeats(w.occupied);
      const started = !!w.started || this.client.started;
      if (started) {
        this.overlay.classList.remove('show');
        this.roomView.hidden = true;
        const n = w.activeCount || this.client.activeCount;
        const ai = w.aiCount || this.client.aiCount;
        this._setBarState('对局进行中 · ' + n + ' 人' + (ai ? ' + ' + ai + ' AI' : ''), 'good');
      } else if (this.allowStart) {
        this._openRoomView(w);
      } else {
        this.hide();
        this._setBarState(w.waiting ? '等待对方加入…' : '对方已连接', w.waiting ? '' : 'good');
      }
    }

    _onStarted(m) {
      this._build();
      this.bar.classList.add('show');
      this.barSide.textContent = this._seatLabel(this.client.seat);
      this._refreshSeats(m.occupied);
      const ai = m.aiCount || 0;
      this._setBarState('对局进行中 · ' + (m.activeCount || 1) + ' 人' + (ai ? ' + ' + ai + ' AI' : ''), 'good');
      this.overlay.classList.remove('show');
    }

    _onPeer(p) {
      const hs = (typeof p.hostSeat === 'number') ? p.hostSeat : this._hostSeat();
      const meHost = this.client.seat !== null && this.client.seat !== undefined && this.client.seat === hs;
      let text, kind = '';
      if (p.connected === false && meHost) {
        text = '房主已移交给你，对局继续';
        kind = 'good';
      } else if (p.connected === false) {
        text = (p.seat === hs ? '房主' : '有玩家') + '已断开，可凭房码重连';
        kind = 'bad';
      } else if (p.started || this.client.started) {
        text = '对局进行中';
        kind = 'good';
      } else {
        text = '已入座 ' + ((p.occupied || []).length) + ' 人';
      }
      this._setBarState(text, kind);
      if (this.barSide) this.barSide.textContent = this._seatLabel(this.client.seat);
      this._refreshSeats(p.occupied);
      if (this.allowStart && !p.started && this.roomView && !this.roomView.hidden) {
        this._refreshRoom(p);
      }
    }

    // 游戏端若需要 welcome/started/peer 等，用这些 setter
    set onWelcome(fn) { this._extWelcome = fn; }
    set onStarted(fn) { this._extStarted = fn; }
    set onPeer(fn) { this._extPeer = fn; }
    set onError(fn) { this._extError = fn; }
    set onClose(fn) { this._extClose = fn; }
    set onKicked(fn) { this._extKicked = fn; }
    set onStatus(fn) { this._extStatus = fn; }
    set onSnapshot(fn) { this.client.onSnapshot = fn; }
    set onAction(fn) { this.client.onAction = fn; }
    set onReset(fn) { this.client.onReset = fn; }

    destroy() {
      if (this.chat) { try { this.chat.destroy(); } catch (_) {} this.chat = null; }
      if (this.overlay) this.overlay.remove();
      if (this.bar) this.bar.remove();
      this._built = false;
    }
  }

  global.RelayClient = RelayClient;
  global.RelayUI = RelayUI;
  global.RelayChat = RelayChat;
  global.RelayCopyText = relayCopyText;
})(typeof window !== 'undefined' ? window : this);
