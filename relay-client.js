"use strict";
/* ============================================================
 * relay-client.js —— 房主权威中继的共享客户端（与具体游戏解耦）
 *
 * 用法：
 *   const client = new RelayClient({ game: 'my-game' });
 *   client.onWelcome = w => { ... };        // {room, game, side, snapshot, turn, waiting, logs}
 *   client.onSnapshot = s => { ... };       // {state, turn}
 *   client.onAction   = m => { ... };       // {action, from}   (仅房主会收到)
 *   client.onPeer     = p => { ... };       // {side, connected, waiting}
 *   client.onError    = msg => { ... };
 *   client.onClose    = () => { ... };
 *   client.create();                        // 建房
 *   client.join(roomCode);                  // 加房
 *   client.sendAction(action);              // 客人发送操作
 *   client.sendSnapshot(state, turn);       // 房主广播快照
 *   client.requestReset();                  // 请求重开（转发房主）
 *   client.reconnect();                     // 用原房码 + 原方重连
 *
 * 方映射：blue = 房主 / 先手；red = 客人 / 后手。游戏端自行映射到游戏内方。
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
      this.side = null;
      this._manualClose = false;
      this._openQueue = [];
      this._storageKey = STORAGE_PREFIX + (this.game || 'default');
      // 事件钩子（由使用方赋值）
      this.onWelcome = null;
      this.onSnapshot = null;
      this.onAction = null;
      this.onPeer = null;
      this.onError = null;
      this.onClose = null;
      this.onLog = null;
      this.onReset = null;
    }

    /* ---------- 连接与房码 ---------- */
    _wsUrl() {
      const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
      return `${scheme}://${location.host}`;
    }

    _isFileMode() {
      return !/^https?:$/.test(location.protocol);
    }

    _persist() {
      try {
        sessionStorage.setItem(this._storageKey, JSON.stringify({ room: this.room, side: this.side }));
      } catch (_) {}
    }
    _clearPersist() {
      try { sessionStorage.removeItem(this._storageKey); } catch (_) {}
    }

    tryRestore() {
      if (!this.autoReconnect) return false;
      let saved = null;
      try { saved = JSON.parse(sessionStorage.getItem(this._storageKey) || 'null'); } catch (_) {}
      if (saved && saved.room && saved.side) {
        this.room = saved.room;
        this.side = saved.side;
        this.reconnect();
        return true;
      }
      return false;
    }

    _open(onOpen) {
      if (this._isFileMode()) {
        this._fire('error', '当前为本地文件模式：联机请使用部署网址（http/https）。');
        return false;
      }
      if (this.socket && (this.socket.readyState === WebSocket.OPEN || this.socket.readyState === WebSocket.CONNECTING)) {
        if (onOpen) onOpen();
        return true;
      }
      this._manualClose = false;
      const ws = new WebSocket(this._wsUrl());
      this.socket = ws;
      ws.onopen = () => {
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
        if (this.socket === ws) this._fire('error', '连接服务器失败，请稍后重试。');
      };
      ws.onclose = () => {
        if (this.socket !== ws) return;
        this.socket = null;
        if (this._manualClose) { this._clearPersist(); return; }
        this._fire('close');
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
    create() {
      if (!this.game) { this._fire('error', '缺少游戏标识。'); return; }
      this._closeSocket(true);
      this.room = null; this.side = null; this._clearPersist();
      this._open(() => this._send({ type: 'create', game: this.game }));
    }

    join(room, side) {
      const code = String(room || '').trim();
      if (!/^\d{6}$/.test(code)) { this._fire('error', '请输入完整的 6 位数字房间码。'); return; }
      this._closeSocket(true);
      this.room = code;
      if (side) this.side = side;
      this._persist();
      this._open(() => {
        const msg = { type: 'join', room: code };
        if (this.side) msg.side = this.side; // 重连指定原方
        this._send(msg);
      });
    }

    reconnect() {
      if (!this.room) { this._fire('error', '没有可重连的房间。'); return; }
      this.join(this.room, this.side || undefined);
    }

    sendAction(action) {
      this._send({ type: 'action', action });
    }

    sendSnapshot(state, turn) {
      this._send({ type: 'snapshot', state, turn });
    }

    requestReset() {
      this._send({ type: 'reset' });
    }

    close() {
      this._manualClose = true;
      this._closeSocket(false);
      this.room = null; this.side = null;
      this._clearPersist();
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
          if (msg.room) this.room = msg.room;
          if (msg.side) this.side = msg.side;
          this._persist();
          this._fire('welcome', msg);
          if (Array.isArray(msg.logs)) msg.logs.forEach(l => this._fire('log', l));
          break;
        case 'snapshot':
          this._fire('snapshot', msg);
          break;
        case 'action':
          this._fire('action', msg);
          break;
        case 'peer':
          this._fire('peer', msg);
          break;
        case 'log':
          this._fire('log', msg);
          break;
        case 'reset':
          this._fire('reset', msg);
          break;
        case 'error':
          this._fire('error', msg.message || '操作无效。');
          break;
        default:
          break;
      }
    }

    _fire(name, payload) {
      const handler = this['on' + name.charAt(0).toUpperCase() + name.slice(1)];
      if (typeof handler === 'function') {
        try { handler(payload); } catch (e) { console.error('[relay] handler error:', e); }
      }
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
    .relay-btn{cursor:pointer;border:none;border-radius:8px;padding:9px 16px;font-size:14px;background:#2f6fed;color:#fff;}
    .relay-btn.secondary{background:#6b7280;}
    .relay-btn:disabled{opacity:.5;cursor:not-allowed;}
    .relay-status{margin-top:10px;font-size:13px;color:#555;min-height:18px;}
    .relay-status.bad{color:#c0392b;}
    .relay-status.good{color:#1e7e34;}
    .relay-bar{position:fixed;top:8px;right:8px;z-index:99998;background:rgba(20,20,20,.82);color:#eee;border-radius:10px;padding:8px 12px;font:13px/1.5 system-ui,"Microsoft YaHei",sans-serif;max-width:280px;display:none;}
    .relay-bar.show{display:block;}
    .relay-bar .rc{font-family:monospace;font-size:16px;letter-spacing:2px;}
    .relay-bar .rs{margin-top:3px;}
    .relay-bar .rs.bad{color:#ff8a80;}
    .relay-bar .rs.good{color:#a5d6a7;}
    .relay-bar button{margin-top:6px;}
  `;

  class RelayUI {
    constructor(client, opts) {
      opts = opts || {};
      this.client = client;
      this.title = opts.title || '联机对战';
      this.onSingle = opts.onSingle || null;   // 点“单机”回调
      this.container = opts.container || document.body;
      this._built = false;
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
      const ov = document.createElement('div');
      ov.className = 'relay-overlay';
      ov.innerHTML = `
        <div class="relay-modal">
          <h3>${this.title}</h3>
          <div class="relay-row">
            <label>房间码</label>
            <input class="relay-input" inputmode="numeric" maxlength="6" placeholder="000000">
          </div>
          <div class="relay-row">
            <button class="relay-btn relay-create">创建房间</button>
            <button class="relay-btn secondary relay-join">加入房间</button>
            <button class="relay-btn secondary relay-single" style="background:#9ca3af;">单机</button>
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

      // 状态栏
      const bar = document.createElement('div');
      bar.className = 'relay-bar';
      bar.innerHTML = `
        <div>房码 <span class="rc">------</span> · <span class="side">—</span></div>
        <div class="rs">未连接</div>
        <button class="relay-btn" style="font-size:12px;padding:5px 10px;">重连</button>`;
      this.container.appendChild(bar);
      this.bar = bar;
      this.barCode = bar.querySelector('.rc');
      this.barSide = bar.querySelector('.side');
      this.barState = bar.querySelector('.rs');
      this.barReconnect = bar.querySelector('button');

      // 事件
      this.input.addEventListener('input', e => { e.target.value = e.target.value.replace(/\D/g, '').slice(0, 6); });
      this.input.addEventListener('keydown', e => { if (e.key === 'Enter') this._doJoin(); });
      this.btnCreate.addEventListener('click', () => this._doCreate());
      this.btnJoin.addEventListener('click', () => this._doJoin());
      this.btnSingle.addEventListener('click', () => { this.hide(); if (this.onSingle) this.onSingle(); });
      this.barReconnect.addEventListener('click', () => this.client.reconnect());

      // 绑定客户端钩子（包装：保留外部也可设置）
      const c = this.client;
      c.onWelcome = w => this._onWelcome(w);
      c.onPeer = p => this._onPeer(p);
      c.onError = m => this._setStatus(m, 'bad');
      c.onClose = () => { this._setBarState('连接已断开，点击重连', 'bad'); };
      c.onSnapshot = c.onSnapshot || null; // 游戏端会覆盖
      c.onAction = c.onAction || null;

      if (c._isFileMode()) {
        this.btnCreate.disabled = true;
        this.btnJoin.disabled = true;
        this._setStatus('当前为本地文件模式：可直接单机；联机请使用部署网址。', 'bad');
      }
      this._built = true;
    }

    show() { this._build(); this.overlay.classList.add('show'); }
    hide() { this._build(); this.overlay.classList.remove('show'); this.input.value = ''; }

    _setStatus(text, kind) {
      this._build();
      this.statusEl.textContent = text;
      this.statusEl.className = 'relay-status' + (kind ? ' ' + kind : '');
    }
    _setBarState(text, kind) {
      this.barState.textContent = text;
      this.barState.className = 'rs' + (kind ? ' ' + kind : '');
    }

    _doCreate() {
      this._build();
      this.btnCreate.disabled = true; this.btnJoin.disabled = true;
      this._setStatus('正在创建房间…');
      this.client.create();
    }
    _doJoin() {
      this._build();
      const code = this.input.value.trim();
      if (!/^\d{6}$/.test(code)) { this._setStatus('请输入完整的 6 位数字房间码。', 'bad'); return; }
      this.btnCreate.disabled = true; this.btnJoin.disabled = true;
      this._setStatus('正在加入房间…');
      this.client.join(code);
    }

    _onWelcome(w) {
      this._build();
      this.bar.classList.add('show');
      this.barCode.textContent = w.room;
      this.barSide.textContent = w.side === 'blue' ? '房主(先手)' : '客人(后手)';
      if (w.waiting) this._setBarState('等待对方加入…', '');
      else this._setBarState('对方已连接', 'good');
      this.hide();
      // 同步外部 onWelcome（RelayUI 占用了钩子，这里转发）
      if (typeof this._extWelcome === 'function') this._extWelcome(w);
    }
    _onPeer(p) {
      this._setBarState(p.connected ? '对方已连接' : '对方已断开，可凭房码重连', p.connected ? 'good' : 'bad');
      if (typeof this._extPeer === 'function') this._extPeer(p);
    }

    // 游戏端若需要 welcome/peer，用这些 setter
    set onWelcome(fn) { this._extWelcome = fn; }
    set onPeer(fn) { this._extPeer = fn; }
    set onError(fn) { this.client.onError = fn; }
    set onSnapshot(fn) { this.client.onSnapshot = fn; }
    set onAction(fn) { this.client.onAction = fn; }
    set onReset(fn) { this.client.onReset = fn; }
    set onClose(fn) { this.client.onClose = fn; }

    destroy() {
      if (this.overlay) this.overlay.remove();
      if (this.bar) this.bar.remove();
      this._built = false;
    }
  }

  global.RelayClient = RelayClient;
  global.RelayUI = RelayUI;
})(typeof window !== 'undefined' ? window : this);
