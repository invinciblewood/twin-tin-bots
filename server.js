"use strict";

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { WebSocketServer, WebSocket } = require('ws');
const { Game, TILES } = require('./game-engine');

const PORT = Number(process.env.PORT) || 3000;
const ROOT = __dirname;
const rooms = new Map();
const FORCED_ACTIONS = ['forward1', 'turnLeft', 'turnRight', 'load', 'unload'];

const PUBLIC_FILES = new Map([
  ['/', ['lobby.html', 'text/html; charset=utf-8']],
  ['/lobby.html', ['lobby.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/dice-football.html', ['dice-football.html', 'text/html; charset=utf-8']],
  ['/spotlight.html', ['spotlight.html', 'text/html; charset=utf-8']],
  ['/glyph-chess.html', ['glyph-chess.html', 'text/html; charset=utf-8']],
  ['/century-spice-road.html', ['century-spice-road.html', 'text/html; charset=utf-8']],
  ['/somino.html', ['somino.html', 'text/html; charset=utf-8']],
  ['/penguin-go.html', ['penguin-go.html', 'text/html; charset=utf-8']],
  ['/war-chest.html', ['war-chest.html', 'text/html; charset=utf-8']],
  ['/opera-phantom.html', ['opera-phantom.html', 'text/html; charset=utf-8']],
  ['/shazai-qishi.html', ['shazai-qishi.html', 'text/html; charset=utf-8']],
  ['/kof-quiz/index.html', ['kof-quiz/index.html', 'text/html; charset=utf-8']],
  ['/kof-quiz/style.css', ['kof-quiz/style.css', 'text/css; charset=utf-8']],
  ['/kof-quiz/js/art.js', ['kof-quiz/js/art.js', 'text/javascript; charset=utf-8']],
  ['/kof-quiz/js/bank.js', ['kof-quiz/js/bank.js', 'text/javascript; charset=utf-8']],
  ['/kof-quiz/js/audio.js', ['kof-quiz/js/audio.js', 'text/javascript; charset=utf-8']],
  ['/kof-quiz/js/fighters.js', ['kof-quiz/js/fighters.js', 'text/javascript; charset=utf-8']],
  ['/kof-quiz/js/game.js', ['kof-quiz/js/game.js', 'text/javascript; charset=utf-8']],
  ['/client.js', ['client.js', 'text/javascript; charset=utf-8']],
  ['/relay-client.js', ['relay-client.js', 'text/javascript; charset=utf-8']],
  ['/preview-board.jpg', ['preview-board.jpg', 'image/jpeg']],
  ['/preview-panels.jpg', ['preview-panels.jpg', 'image/jpeg']],
  ['/player-a.png', ['player-a.png', 'image/png']],
  ['/opera-assets/room_dome.jpg', ['opera-assets/room_dome.jpg', 'image/jpeg']],
  ['/opera-assets/room_props.jpg', ['opera-assets/room_props.jpg', 'image/jpeg']],
  ['/opera-assets/room_wings.jpg', ['opera-assets/room_wings.jpg', 'image/jpeg']],
  ['/opera-assets/room_stage.jpg', ['opera-assets/room_stage.jpg', 'image/jpeg']],
  ['/opera-assets/room_rehearsal.jpg', ['opera-assets/room_rehearsal.jpg', 'image/jpeg']],
  ['/opera-assets/room_office.jpg', ['opera-assets/room_office.jpg', 'image/jpeg']],
  ['/opera-assets/room_loge.jpg', ['opera-assets/room_loge.jpg', 'image/jpeg']],
  ['/opera-assets/room_lake.jpg', ['opera-assets/room_lake.jpg', 'image/jpeg']],
  ['/opera-assets/room_stairs.jpg', ['opera-assets/room_stairs.jpg', 'image/jpeg']],
  ['/opera-assets/room_audit.jpg', ['opera-assets/room_audit.jpg', 'image/jpeg']],
  ['/1.mp3', ['1.mp3', 'audio/mpeg']],
  ['/2.mp3', ['2.mp3', 'audio/mpeg']],
  ['/3.mp3', ['3.mp3', 'audio/mpeg']],
  ['/44.mp3', ['44.mp3', 'audio/mpeg']]
]);

const server = http.createServer((req, res) => {
  const pathname = new URL(req.url, 'http://localhost').pathname;
  if (pathname === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('ok');
    return;
  }
  const publicFile = PUBLIC_FILES.get(pathname);
  if (!publicFile || !['GET', 'HEAD'].includes(req.method)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
    return;
  }
  const [filename, contentType] = publicFile;
  const filePath = path.join(ROOT, filename);
  fs.stat(filePath, (error, stat) => {
    if (error || !stat.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': contentType, 'Content-Length': stat.size, 'Cache-Control': 'no-store' });
    if (req.method === 'HEAD') res.end();
    else fs.createReadStream(filePath).pipe(res);
  });
});

// 放宽单条消息上限：联机快照会随牌局增长，16KB 容易在中后期被 1009 切断连接
const wss = new WebSocketServer({ server, maxPayload: 64 * 1024 });

function send(ws, message) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
}

function sendError(ws, message, code) {
  const payload = { type: 'error', message };
  if (code) payload.code = code;
  send(ws, payload);
}

function serializeState(state) {
  return JSON.parse(JSON.stringify(state, (key, value) => {
    if (['ui', 'renderer', 'frameRecorder', 'cellMap'].includes(key)) return undefined;
    return value;
  }));
}

function serializeFrame(frame) {
  return { state: serializeState(frame.state), ms: frame.ms, fx: frame.fx || null };
}

function isWaiting(room) {
  return !room.clients.blue || !room.clients.red;
}

function gamePayload(room) {
  const game = room.game;
  return {
    state: serializeState(game.state),
    phase: game.phase,
    modsLeft: game.modsLeft,
    doubleUsedThisTurn: game.doubleUsedThisTurn,
    undoCount: game.undoStack.length,
    undoStack: game.undoStack,
    waiting: isWaiting(room)
  };
}

function broadcastState(room, extra = {}) {
  if (room.initializing) return;
  const message = { type: 'state', ...gamePayload(room), ...extra };
  for (const ws of Object.values(room.clients)) send(ws, message);
}

function broadcastLog(room, text, cls = 'l-sys', meta = {}) {
  const game = room.game;
  const frame = Number.isInteger(meta.frame) ? meta.frame : game.replay.frames.length - 1;
  const entry = { text, cls, frame: Math.max(0, frame) };
  room.logs.push(entry);
  for (const ws of Object.values(room.clients)) send(ws, { type: 'log', ...entry });
}

function welcomePayload(room, side) {
  const game = room.game;
  return {
    type: 'welcome',
    room: room.code,
    side,
    ...gamePayload(room),
    logs: room.logs,
    chat: Array.isArray(room.chat) ? room.chat.slice(-60) : [],
    frames: game.replay.frames.map(serializeFrame)
  };
}

function cleanChatText(raw) {
  return String(raw == null ? '' : raw)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
}

// 经典房间（Twin Tin Bots）文字聊天：在房间内广播，并随 welcome 补发最近记录
function handleLegacyChat(ws, msg) {
  const room = ws.room;
  if (!room || !ws.side || room.clients[ws.side] !== ws) return sendError(ws, '请先创建或加入房间。');
  const text = cleanChatText(msg.text);
  if (!text) return;
  if (!Array.isArray(room.chat)) room.chat = [];
  const label = ws.side === 'blue' ? '蓝方' : '红方';
  const entry = { side: ws.side, label, text, ts: Date.now() };
  room.chat.push(entry);
  if (room.chat.length > 60) room.chat.splice(0, room.chat.length - 60);
  for (const client of Object.values(room.clients)) {
    if (client) send(client, { type: 'chat', ...entry });
  }
}

function sendChoice(room, pending) {
  const ws = room.clients[pending.owner];
  send(ws, { type: 'choice', requestId: pending.requestId, ...pending.data });
}

function requestChoice(room, owner, data) {
  return new Promise(resolve => {
    const pending = { requestId: crypto.randomUUID(), owner, data, resolve };
    room.pendingChoice = pending;
    sendChoice(room, pending);
  });
}

function installAdapters(room) {
  const game = room.game;
  const state = game.state;
  state.ui = {
    isHuman: () => true,
    log: (text, cls, meta) => broadcastLog(room, text, cls, meta),
    refresh: () => broadcastState(room),
    chooseForcedAction: (owner, target) => requestChoice(room, owner, {
      kind: 'forced', targetId: target.id, actions: FORCED_ACTIONS
    }),
    chooseSpawnCell: (cells, owner) => requestChoice(room, owner, {
      kind: 'spawn', cells, owner
    })
  };
  state.renderer = {
    sync: () => {
      const frameIndex = game.replay.frames.length - 1;
      const frame = game.replay.frames[frameIndex];
      broadcastState(room, frameIndex >= 0 ? { frameIndex, frame: serializeFrame(frame) } : {});
    },
    setActive: robotId => broadcastState(room, { activeRobot: robotId }),
    highlightSlot: (robotId, slot) => broadcastState(room, {
      execHighlight: slot >= 0 ? { robotId, slot } : null
    }),
    flashZap: () => {}
  };
  game.ui = state.ui;
}

function createGame(room) {
  room.initializing = true;
  room.pendingChoice = null;
  room.game = new Game();
  room.game.online = true;
  room.game.newGame();
  installAdapters(room);
  room.game.beginTurn();
  room.initializing = false;
}

function makeRoom() {
  let code;
  do { code = String(crypto.randomInt(0, 1000000)).padStart(6, '0'); } while (rooms.has(code));
  const room = {
    code,
    clients: { blue: null, red: null },
    logs: [],
    chat: [],
    game: null,
    pendingChoice: null,
    busy: false,
    initializing: false
  };
  rooms.set(code, room);
  createGame(room);
  broadcastLog(room, `房间 ${code} 已创建，等待另一名玩家加入。`);
  return room;
}

function resetRoom(room) {
  room.logs = [];
  createGame(room);
  broadcastLog(room, '新对局开始。', 'l-good');
  for (const [side, ws] of Object.entries(room.clients)) {
    send(ws, { ...welcomePayload(room, side), type: 'reset' });
  }
}

function peerChanged(room, side, connected) {
  for (const ws of Object.values(room.clients)) {
    send(ws, { type: 'peer', side, connected, waiting: isWaiting(room) });
  }
  broadcastState(room);
}

function joinRoom(ws, room, side) {
  ws.room = room;
  ws.side = side;
  room.clients[side] = ws;
  send(ws, welcomePayload(room, side));
  if (room.pendingChoice && room.pendingChoice.owner === side) sendChoice(room, room.pendingChoice);
  broadcastLog(room, `${side === 'blue' ? '蓝方' : '红方'}已连接。`, 'l-good');
  peerChanged(room, side, true);
}

function leaveRoom(ws) {
  const room = ws.room;
  if (!room || room.clients[ws.side] !== ws) return;
  room.clients[ws.side] = null;
  broadcastLog(room, `${ws.side === 'blue' ? '蓝方' : '红方'}已断开，可用房间码重连。`, 'l-warn');
  ws.room = null;
  peerChanged(room, ws.side, false);
}

function validRobotAction(ws, room, side, msg) {
  if (!['place', 'swap', 'remove', 'reset'].includes(msg.action)) return true;
  const robot = room.game.state.robots.find(r => r.id === msg.robotId);
  if (!robot || robot.owner !== side) {
    sendError(ws, '只能操作己方的两台机器人。');
    return false;
  }
  return true;
}

async function handleAction(ws, msg) {
  const room = ws.room;
  if (!room) return sendError(ws, '请先创建或加入房间。');
  if (room.busy) return sendError(ws, '当前操作尚未完成，请稍候。');
  if (typeof msg.action !== 'string') return sendError(ws, '无效操作。');
  if (msg.action === 'restart') {
    if (!['modify', 'gameover'].includes(room.game.phase)) return sendError(ws, '执行期间不能重新开始。');
    resetRoom(room);
    return;
  }
  if (isWaiting(room)) return sendError(ws, '等待另一名玩家加入或重连。');
  if (room.game.phase !== 'modify') return sendError(ws, '程序执行期间不能修改。');
  if (room.game.state.currentPlayer !== ws.side) return sendError(ws, '现在不是你的回合。');
  if (!validRobotAction(ws, room, ws.side, msg)) return;

  const game = room.game;
  room.busy = true;
  try {
    switch (msg.action) {
      case 'place':
        if (!Number.isInteger(msg.slot) || typeof msg.tile !== 'string' || !TILES[msg.tile]) {
          sendError(ws, '无效的槽位或指令。'); return;
        }
        game.doPlaceMod(msg.robotId, msg.slot, msg.tile, ws.side);
        break;
      case 'swap':
        if (!Number.isInteger(msg.a) || !Number.isInteger(msg.b)) {
          sendError(ws, '无效的交换槽位。'); return;
        }
        game.doSwapMod(msg.robotId, msg.a, msg.b, ws.side);
        break;
      case 'remove':
        if (!Number.isInteger(msg.slot)) return sendError(ws, '无效的槽位。');
        game.doRemoveMod(msg.robotId, msg.slot, ws.side);
        break;
      case 'reset':
        game.onResetRobot(msg.robotId, ws.side);
        break;
      case 'undo':
        game.onUndoMod(ws.side);
        break;
      case 'double':
        game.onDoubleMod(ws.side);
        break;
      case 'pass':
        game.onPassMod(ws.side);
        break;
      case 'execute':
        await game.onExecuteTurn(ws.side);
        break;
      default:
        sendError(ws, '未知操作。');
    }
  } catch (error) {
    console.error('Action failed:', error);
    sendError(ws, '服务器执行操作失败，请重试。');
  } finally {
    room.busy = false;
  }
}

function handleChoice(ws, msg) {
  const room = ws.room;
  const pending = room && room.pendingChoice;
  if (!pending || pending.requestId !== msg.requestId || pending.owner !== ws.side) {
    return sendError(ws, '该选择已失效或不属于当前玩家。');
  }
  let value;
  if (pending.data.kind === 'forced') {
    if (!pending.data.actions.includes(msg.value)) {
      sendError(ws, '无效的强制动作，请重新选择。');
      sendChoice(room, pending);
      return;
    }
    value = msg.value;
  } else if (pending.data.kind === 'spawn') {
    const cell = pending.data.cells.find(c => c.row === msg.value?.row && c.col === msg.value?.col);
    if (!cell) {
      sendError(ws, '无效的水晶落点，请重新选择。');
      sendChoice(room, pending);
      return;
    }
    value = cell;
  } else {
    return sendError(ws, '未知选择类型。');
  }
  room.pendingChoice = null;
  pending.resolve(value);
}

/* ============================================================
   中继房间（房主权威）—— 与具体游戏解耦
   房主端运行规则，服务器只负责：房间、玩家身份、回合归属校验、消息转发。
   ============================================================ */
const relayRooms = new Map();
const RELAY_MAX_SEATS = 6;

/* ============================================================
   房间存档：与房间号绑定，房主/客人掉线后凭房码和座位凭证恢复，
   直到对局分出胜负才清除存档。
   ============================================================ */
const RELAY_SAVE_FILE = process.env.RELAY_SAVE_FILE || path.join(ROOT, 'relay-saves.json');
let relaySaveTimer = null;
let relaySaveLoading = false;

function relayNewToken() {
  return crypto.randomBytes(16).toString('hex');
}

function relaySaveRecord(room) {
  return {
    code: room.code,
    game: room.game,
    capacity: room.capacity,
    requiresStart: !!room.requiresStart,
    hostMigrate: !!room.hostMigrate,
    hostSeat: relayHostSeat(room),
    started: !!room.started,
    activeCount: room.activeCount || 0,
    aiCount: room.aiCount || 0,
    gameSeats: room.gameSeats || null,
    snapshot: room.snapshot === undefined ? null : room.snapshot,
    seatSnapshots: room.seatSnapshots || {},
    hostState: room.hostState === undefined ? null : room.hostState,
    turn: room.turn === undefined ? null : room.turn,
    logs: Array.isArray(room.logs) ? room.logs.slice(-200) : [],
    seatTokens: room.seatTokens || {},
    everSeated: Array.from(room.everSeated || []),
    updatedAt: room.updatedAt || Date.now()
  };
}

function flushRelaySaves() {
  if (relaySaveLoading) return;
  const list = [];
  for (const room of relayRooms.values()) {
    if (room.finished) continue; // 分出胜负后存档消失
    list.push(relaySaveRecord(room));
  }
  try {
    const tmp = RELAY_SAVE_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, savedAt: Date.now(), rooms: list }));
    fs.renameSync(tmp, RELAY_SAVE_FILE);
  } catch (error) {
    console.error('保存房间存档失败:', error.message);
  }
}

function scheduleSave() {
  if (relaySaveLoading || relaySaveTimer) return;
  relaySaveTimer = setTimeout(() => {
    relaySaveTimer = null;
    flushRelaySaves();
  }, 300);
  if (relaySaveTimer.unref) relaySaveTimer.unref();
}

function loadRelaySaves() {
  relaySaveLoading = true;
  let raw;
  try {
    raw = fs.readFileSync(RELAY_SAVE_FILE, 'utf8');
  } catch (_) {
    relaySaveLoading = false;
    return;
  }
  let data = null;
  try { data = JSON.parse(raw); } catch (_) {}
  const list = data && Array.isArray(data.rooms) ? data.rooms : [];
  for (const rec of list) {
    if (!rec || !/^\d{6}$/.test(String(rec.code))) continue;
    if (relayRooms.has(rec.code)) continue;
    // 未开局的空房间最多保留 24 小时；已开局未分胜负的房间一直保留到分出胜负
    if (!rec.started && rec.updatedAt && Date.now() - Number(rec.updatedAt) > 24 * 60 * 60 * 1000) continue;
    let capacity = Number(rec.capacity);
    if (!Number.isInteger(capacity)) capacity = 2;
    capacity = Math.max(2, Math.min(RELAY_MAX_SEATS, capacity));
    const seatTokens = {};
    if (rec.seatTokens && typeof rec.seatTokens === 'object') {
      for (const key of Object.keys(rec.seatTokens)) {
        if (rec.seatTokens[key]) seatTokens[key] = String(rec.seatTokens[key]);
      }
    }
    relayRooms.set(rec.code, {
      code: rec.code,
      game: rec.game || '',
      capacity,
      requiresStart: !!rec.requiresStart,
      hostMigrate: !!rec.hostMigrate,
      hostSeat: (Number.isInteger(Number(rec.hostSeat)) && Number(rec.hostSeat) >= 0 && Number(rec.hostSeat) < capacity)
        ? Number(rec.hostSeat) : 0,
      seats: new Array(capacity).fill(null),
      seatTokens,
      everSeated: new Set(Array.isArray(rec.everSeated) ? rec.everSeated : []),
      started: !!rec.started,
      activeCount: rec.activeCount || 0,
      aiCount: rec.aiCount || 0,
      gameSeats: rec.gameSeats || null,
      snapshot: rec.snapshot === undefined ? null : rec.snapshot,
      seatSnapshots: rec.seatSnapshots && typeof rec.seatSnapshots === 'object' ? rec.seatSnapshots : {},
      hostState: rec.hostState === undefined ? null : rec.hostState,
      turn: rec.turn === undefined ? null : rec.turn,
      logs: Array.isArray(rec.logs) ? rec.logs.slice(-200) : [],
      chat: [],
      finished: false,
      updatedAt: rec.updatedAt || Date.now()
    });
  }
  relaySaveLoading = false;
  for (const room of relayRooms.values()) {
    if (!room.started) relayScheduleSweep(room.code);
  }
  if (relayRooms.size) console.log(`已从存档恢复 ${relayRooms.size} 个联机房间。`);
}

function relayTokenSeat(room, token) {
  if (!token || typeof token !== 'string' || !room.seatTokens) return -1;
  for (const key of Object.keys(room.seatTokens)) {
    if (room.seatTokens[key] === token) return Number(key);
  }
  return -1;
}

function relayStateFinished(state) {
  if (!state || typeof state !== 'object') return false;
  if (state.winner !== undefined && state.winner !== null && state.winner !== false &&
      state.winner !== '' && state.winner !== -1) return true;
  if (state.over === true) return true;
  if (state.gameover === true) return true;
  if (state.gameover && typeof state.gameover === 'object') return true;
  if (state.finished === true) return true;
  if (state.phase === 'gameover' || state.phase === 'over') return true;
  return false;
}

function relayNoteFinished(room, state) {
  const over = relayStateFinished(state);
  if (over && !room.finished) {
    room.finished = true;
    room.finishedAt = Date.now();
    relayBroadcastLog(room, '对局已分出胜负，本房间存档已清除。', 'l-good');
    flushRelaySaves();
  } else if (!over && room.finished) {
    // 再来一局：重新开始存档
    room.finished = false;
    room.finishedAt = null;
    scheduleSave();
  }
  room.updatedAt = Date.now();
}

function makeRelayCode() {
  let code;
  do { code = String(crypto.randomInt(0, 1000000)).padStart(6, '0'); }
  while (rooms.has(code) || relayRooms.has(code));
  return code;
}

/* 座位 0 = 房主；1..5 为其他玩家。2 人房继续用 blue/red 兼容旧客户端。 */
function relaySideForSeat(seat) {
  if (seat === 0) return 'blue';
  if (seat === 1) return 'red';
  return 's' + seat;
}

function relaySeatFromSide(side) {
  if (side === 'blue') return 0;
  if (side === 'red') return 1;
  const match = /^s(\d)$/.exec(String(side || ''));
  return match ? Number(match[1]) : -1;
}

function relayOccupied(room) {
  const list = [];
  room.seats.forEach((client, index) => { if (client) list.push(index); });
  return list;
}

/* 当前房主座位：默认 0；房主掉线时可在开启 hostMigrate 的房间里移交给其他人 */
function relayHostSeat(room) {
  const seat = Number(room.hostSeat);
  if (Number.isInteger(seat) && seat >= 0 && seat < room.capacity) return seat;
  return 0;
}

function relayIsHost(room, ws) {
  return !!ws && room.seats[relayHostSeat(room)] === ws;
}

function relayGameSeat(room, ws) {
  const index = room.seats.indexOf(ws);
  if (index < 0) return -1;
  if (room.gameSeats && room.gameSeats[index] !== undefined) {
    return room.gameSeats[index];
  }
  const order = relayOccupied(room).indexOf(index);
  return order >= 0 ? order : index;
}

function relaySeatLabel(room, seat) {
  return seat === relayHostSeat(room) ? '房主' : ('玩家 ' + (seat + 1));
}

function relayIsWaiting(room) {
  const occupied = relayOccupied(room);
  if (room.started) return false;
  if (room.requiresStart) return true; // 新房协议：房主点“开始对局”前一直等待
  if (room.capacity <= 2) return occupied.length < 2;
  return true;
}

function relayTurnSeat(turn) {
  if (turn === null || turn === undefined) return null;
  if (typeof turn === 'number') return turn;
  const seat = relaySeatFromSide(turn);
  return seat >= 0 ? seat : null;
}

function relayBroadcastLog(room, text, cls) {
  const entry = { text, cls: cls || 'l-sys' };
  room.logs.push(entry);
  for (const ws of room.seats) send(ws, { type: 'log', ...entry });
}

// 中继房间文字聊天：仅房间内可见，随 welcome 补发最近记录（刷新/重连不丢）
function relayChat(ws, room, msg) {
  const seat = room.seats.indexOf(ws);
  if (seat < 0) return;
  const text = cleanChatText(msg.text);
  if (!text) return;
  if (!Array.isArray(room.chat)) room.chat = [];
  const entry = { from: seat, label: relaySeatLabel(room, seat), text, ts: Date.now() };
  room.chat.push(entry);
  if (room.chat.length > 60) room.chat.splice(0, room.chat.length - 60);
  const payload = { type: 'chat', ...entry };
  for (const client of room.seats) if (client) send(client, payload);
}

function relayWelcome(room, ws, seat) {
  return {
    type: 'welcome',
    room: room.code,
    game: room.game,
    seat,
    side: relaySideForSeat(seat),
    token: (room.seatTokens && room.seatTokens[seat]) || null,
    capacity: room.capacity,
    requiresStart: !!room.requiresStart,
    hostMigrate: !!room.hostMigrate,
    hostSeat: relayHostSeat(room),
    isHost: seat === relayHostSeat(room),
    started: room.started,
    activeCount: room.activeCount,
    aiCount: room.aiCount,
    occupied: relayOccupied(room),
    gameSeats: room.gameSeats || null,
    gameSeat: relayGameSeat(room, ws),
    snapshot: (room.seatSnapshots && room.seatSnapshots[seat] !== undefined) ? room.seatSnapshots[seat] : room.snapshot,
    hostState: (seat === relayHostSeat(room) && room.hostState !== undefined) ? room.hostState : null,
    finished: !!room.finished,
    turn: room.turn,
    waiting: relayIsWaiting(room),
    logs: room.logs,
    chat: Array.isArray(room.chat) ? room.chat.slice(-60) : []
  };
}

function relayPeerChanged(room, seat, connected) {
  const occupied = relayOccupied(room);
  for (const ws of room.seats) {
    if (!ws) continue;
    send(ws, {
      type: 'peer',
      seat,
      side: seat === null || seat === undefined ? null : relaySideForSeat(seat),
      connected,
      waiting: relayIsWaiting(room),
      capacity: room.capacity,
      started: room.started,
      activeCount: room.activeCount,
      aiCount: room.aiCount,
      occupied,
      hostSeat: relayHostSeat(room),
      hostMigrate: !!room.hostMigrate
    });
  }
}

function relayCreate(ws, msg) {
  if (ws.room || ws.relay) return sendError(ws, '你已在一个房间中。');
  if (!msg.game || typeof msg.game !== 'string') return sendError(ws, '缺少游戏标识。');
  let capacity = Number(msg.capacity);
  if (!Number.isInteger(capacity)) capacity = 2;
  capacity = Math.max(2, Math.min(RELAY_MAX_SEATS, capacity));
  const requiresStart = Number.isInteger(Number(msg.capacity));
  const room = {
    code: makeRelayCode(),
    game: msg.game,
    capacity,
    requiresStart,
    hostMigrate: !!msg.hostMigrate,
    hostSeat: 0,
    seats: new Array(capacity).fill(null),
    seatTokens: {},
    everSeated: new Set(),
    started: false,
    activeCount: 0,
    aiCount: 0,
    gameSeats: null,
    snapshot: null,
    seatSnapshots: {},
    hostState: null,
    turn: null,
    logs: [],
    chat: [],
    finished: false,
    updatedAt: Date.now()
  };
  relayRooms.set(room.code, room);
  room.seats[0] = ws;
  room.seatTokens[0] = relayNewToken();
  room.everSeated.add(0);
  ws.relay = room;
  ws.seatIndex = 0;
  send(ws, relayWelcome(room, ws, 0));
  relayBroadcastLog(room, `房间 ${room.code} 已创建（最多 ${capacity} 人），等待其他玩家加入。`);
  scheduleSave();
}

function relayJoin(ws, room, msg) {
  if (ws.room || ws.relay) return sendError(ws, '你已在一个房间中。');
  let requestedSeat = -1;
  if (msg.seat !== undefined && msg.seat !== null && msg.seat !== '') {
    requestedSeat = Number(msg.seat);
    if (!Number.isInteger(requestedSeat)) return sendError(ws, '座位无效。');
  } else if (msg.side !== undefined && msg.side !== null && msg.side !== '') {
    requestedSeat = relaySeatFromSide(msg.side);
    if (requestedSeat < 0) return sendError(ws, '玩家方无效。');
  }
  const tokenSeat = relayTokenSeat(room, msg.token);
  let seat = -1;
  let byToken = false;
  if (tokenSeat >= 0) {
    // 原座位凭证：无论座位是否已被掉线残留的连接占着，都归还给本人
    seat = tokenSeat;
    byToken = true;
    if (seat >= room.capacity) return sendError(ws, '座位无效。');
    if (room.started && !(room.gameSeats && room.gameSeats[seat] !== undefined)) {
      return sendError(ws, '对局已经开始，该座位不是本局玩家。');
    }
  } else if (requestedSeat >= 0) {
    seat = requestedSeat;
    if (seat >= room.capacity) return sendError(ws, '座位无效。');
    const activeSeat = room.started && room.gameSeats && room.gameSeats[seat] !== undefined;
    if (room.started && !activeSeat) {
      return sendError(ws, '对局已经开始，只有本局玩家可以凭房码重连。');
    }
  } else if (room.started) {
    // 没带凭证（换了设备/清了缓存）：只允许接管当前离线的本局座位，
    // 优先非房主座位，避免客人先回来时误占房主位。
    const offline = [];
    for (let i = 0; i < room.capacity; i++) {
      if (!room.seats[i] && room.gameSeats && room.gameSeats[i] !== undefined) offline.push(i);
    }
    if (!offline.length) {
      return sendError(ws, '对局已经开始，请用原来的浏览器/设备打开以恢复座位。');
    }
    offline.sort((a, b) => (a === 0 ? 1 : 0) - (b === 0 ? 1 : 0) || a - b);
    seat = offline[0];
  } else {
    const free = [];
    for (let i = 0; i < room.capacity; i++) if (!room.seats[i]) free.push(i);
    if (!free.length) return sendError(ws, '房间已满员。');
    seat = free[0];
  }
  if (room.seats[seat]) {
    // 同座位重连：旧连接（刷新或掉线残留）让位给新连接
    const stale = room.seats[seat];
    room.seats[seat] = null;
    try {
      stale.relay = null;
      stale.seatIndex = null;
      if (stale.readyState === 1) stale.close(4000, 'seat-taken');
      else if (typeof stale.terminate === 'function') stale.terminate();
    } catch (_) {}
    relayBroadcastLog(room, `${relaySeatLabel(room, seat)}重新连接，已接管座位。`, 'l-good');
  }
  if (!(byToken && room.seatTokens[seat])) {
    room.seatTokens[seat] = relayNewToken();
  }
  room.everSeated.add(seat);
  room.seats[seat] = ws;
  ws.relay = room;
  ws.seatIndex = seat;
  send(ws, relayWelcome(room, ws, seat));
  relayBroadcastLog(room, `${relaySeatLabel(room, seat)}已连接。`, 'l-good');
  relayPeerChanged(room, seat, true);
  scheduleSave();
}

function relayStart(ws, room, msg) {
  if (!relayIsHost(room, ws)) return sendError(ws, '只有房主能开始对局。');
  if (room.started) {
    // 已开局后再次点“开始”：只把开局信息重发一遍，不再报错（房主重连后需要）
    const occ = relayOccupied(room);
    for (const seatIndex of occ) {
      const client = room.seats[seatIndex];
      if (client && room.gameSeats && room.gameSeats[seatIndex] !== undefined) {
        send(client, {
          type: 'started',
          activeCount: room.activeCount,
          aiCount: room.aiCount,
          occupied: occ,
          gameSeats: room.gameSeats,
          seat: seatIndex,
          gameSeat: room.gameSeats[seatIndex]
        });
      }
    }
    return;
  }
  const occupied = relayOccupied(room);
  if (!occupied.length) return sendError(ws, '房间内还没有玩家。');
  let aiCount = Number(msg.aiCount);
  if (!Number.isFinite(aiCount)) aiCount = 0;
  aiCount = Math.floor(aiCount);
  aiCount = Math.max(0, Math.min(RELAY_MAX_SEATS - occupied.length, aiCount));
  if (occupied.length + aiCount < 2) return sendError(ws, '至少需要 2 名玩家（真人或 AI）。');
  room.started = true;
  room.activeCount = occupied.length;
  room.aiCount = aiCount;
  room.gameSeats = {};
  occupied.forEach((seatIndex, order) => { room.gameSeats[seatIndex] = order; });
  const base = {
    type: 'started',
    activeCount: room.activeCount,
    aiCount,
    occupied,
    gameSeats: room.gameSeats
  };
  for (const seatIndex of occupied) {
    const client = room.seats[seatIndex];
    if (client) send(client, { ...base, seat: seatIndex, gameSeat: room.gameSeats[seatIndex] });
  }
  relayBroadcastLog(room, `对局开始：${room.activeCount} 名玩家${aiCount ? `、${aiCount} 个 AI` : ''}。`, 'l-good');
  relayPeerChanged(room, null, true);
  scheduleSave();
}

function relayKick(ws, room, msg) {
  if (!relayIsHost(room, ws)) return sendError(ws, '只有房主可以移出玩家。');
  const seat = Number(msg.seat);
  if (!Number.isInteger(seat) || seat < 0 || seat >= room.capacity) return sendError(ws, '座位无效。');
  if (seat === relayHostSeat(room)) return sendError(ws, '不能移出房主。');
  const target = room.seats[seat];
  const wasPlayer = !!target || (room.started && room.gameSeats && room.gameSeats[seat] !== undefined);
  if (!wasPlayer) return sendError(ws, '该座位没有玩家。');
  if (target) {
    room.seats[seat] = null;
    try {
      target.relay = null;
      target.seatIndex = null;
      send(target, { type: 'kicked', room: room.code, seat });
      if (target.readyState === 1) target.close(4001, 'kicked');
      else if (typeof target.terminate === 'function') target.terminate();
    } catch (_) {}
  }
  // 座位彻底释放：即使是开局后的座位，也允许其他人凭房码坐进来
  delete room.seatTokens[seat];
  relayBroadcastLog(room, `${relaySeatLabel(room, seat)}被房主移出了房间，该座位已空出。`, 'l-warn');
  relayPeerChanged(room, seat, false);
  scheduleSave();
}

function relaySnapshot(ws, room, msg) {
  if (!relayIsHost(room, ws)) return sendError(ws, '只有房主能同步状态。');
  // msg.to 存在时只发给该座位（手牌等私有信息）；否则按公开快照广播
  const targeted = msg.to !== undefined && msg.to !== null;
  if (!targeted) {
    if (msg.state !== undefined) room.snapshot = msg.state;
    if (msg.turn !== undefined) room.turn = msg.turn;
  }
  const payload = {
    type: 'snapshot',
    state: msg.state !== undefined ? msg.state : room.snapshot,
    turn: msg.turn !== undefined ? msg.turn : room.turn
  };
  if (msg.state !== undefined && !targeted) relayNoteFinished(room, msg.state);
  if (targeted) {
    const seatNum = Number(msg.to);
    if (msg.state !== undefined) {
      if (!room.seatSnapshots) room.seatSnapshots = {};
      room.seatSnapshots[seatNum] = msg.state;
      relayNoteFinished(room, msg.state);
    }
    room.updatedAt = Date.now();
    if (!room.finished) scheduleSave();
    const client = room.seats[seatNum];
    if (client && client !== ws) send(client, payload);
    return;
  }
  room.updatedAt = Date.now();
  if (!room.finished) scheduleSave();
  for (const client of room.seats) {
    if (client && client !== ws) send(client, payload);
  }
}

// 房主上传完整权威存档（含双方手牌等私有信息），只保存在服务器；
// 房主重连时原样发回给房主，其他座位只能拿到各自受限快照。
function relayHostState(ws, room, msg) {
  if (!relayIsHost(room, ws)) return sendError(ws, '只有房主能同步存档。');
  if (msg.state !== undefined) room.hostState = msg.state;
  if (msg.turn !== undefined) room.turn = msg.turn;
  relayNoteFinished(room, msg.state);
  if (!room.finished) scheduleSave();
}

function relayAction(ws, room, msg) {
  const seat = room.seats.indexOf(ws);
  if (seat < 0) return sendError(ws, '请先创建或加入房间。');
  if (relayIsWaiting(room)) return sendError(ws, '等待其他玩家加入或重连。');
  const gameSeat = relayGameSeat(room, ws);
  const turnSeat = relayTurnSeat(room.turn);
  // 悔棋 / 「不死」选择不受“当前回合”限制：非当前回合的一方也可能需要应答
  const isUndo = msg.action && msg.action.g === 'undo';
  const isNecroChoice = msg.action && msg.action.g === 'necroChoice';
  if (!isUndo && !isNecroChoice && turnSeat !== null && turnSeat !== gameSeat) return sendError(ws, '现在不是你的回合。');
  const host = room.seats[relayHostSeat(room)];
  if (!host) return sendError(ws, '房主不在线，暂时无法操作。');
  send(host, {
    type: 'action',
    action: msg.action,
    from: relaySideForSeat(seat),
    seat,
    gameSeat
  });
}

function relayReset(ws, room) {
  const seat = room.seats.indexOf(ws);
  if (seat < 0) return sendError(ws, '请先创建或加入房间。');
  const host = room.seats[relayHostSeat(room)];
  if (!host) return sendError(ws, '房主不在线，无法重新开始。');
  send(host, { type: 'reset', from: relaySideForSeat(seat), seat });
}

const RELAY_EMPTY_TTL = 24 * 60 * 60 * 1000;
function relayScheduleSweep(code) {
  setTimeout(() => {
    const room = relayRooms.get(code);
    // 未开局的空房间保留 24 小时后清理；已开局未分胜负的房间存档一直保留
    if (room && !room.started && !relayOccupied(room).length && (!room.updatedAt || Date.now() - room.updatedAt >= RELAY_EMPTY_TTL)) {
      relayRooms.delete(code);
      flushRelaySaves();
    }
  }, RELAY_EMPTY_TTL).unref?.();
}

// 服务器重启/重新部署后，允许原房主用浏览器里的本地存档按原房间号重建房间
function relayRestore(ws, msg) {
  if (ws.room || ws.relay) return sendError(ws, '你已在一个房间中。');
  const code = String(msg.room || '');
  if (!/^\d{6}$/.test(code)) return sendError(ws, '房间号格式无效。', 'bad_room');
  if (relayRooms.has(code)) return sendError(ws, '房间已经存在，请直接输入房间号加入。', 'room_exists');
  const b = (msg.backup && typeof msg.backup === 'object') ? msg.backup : null;
  if (!b) return sendError(ws, '缺少本地存档，无法恢复房间。', 'restore_failed');
  if (b.finished) return sendError(ws, '该房间对局已结束，存档已清除。', 'restore_failed');
  if (relayStateFinished(b.hostState) || relayStateFinished(b.snapshot)) {
    return sendError(ws, '该房间对局已结束，存档已清除。', 'restore_failed');
  }
  const game = String(b.game || msg.game || '').slice(0, 80);
  if (!game) return sendError(ws, '缺少游戏标识，无法恢复房间。', 'restore_failed');
  if ((b.snapshot === null || b.snapshot === undefined) && (b.hostState === null || b.hostState === undefined)) {
    return sendError(ws, '本地存档里还没有可恢复的对局数据。', 'restore_failed');
  }
  let capacity = Number(b.capacity);
  if (!Number.isInteger(capacity)) capacity = 2;
  capacity = Math.max(2, Math.min(RELAY_MAX_SEATS, capacity));
  let gameSeats = (b.gameSeats && typeof b.gameSeats === 'object') ? b.gameSeats : null;
  const started = !!b.started;
  if (started && !gameSeats) {
    gameSeats = {};
    for (let i = 0; i < capacity; i++) gameSeats[i] = i;
  }
  const selfSeatNum = Number(b.selfSeat);
  const fromSeat = (Number.isInteger(selfSeatNum) && selfSeatNum >= 0 && selfSeatNum < capacity) ? selfSeatNum : 0;
  if (gameSeats && fromSeat !== 0) {
    // 恢复者是半路接手的房主：把他换到 0 号位，其余座位对角交换，保证各自的游戏内身份不变
    const remapped = {};
    for (const key of Object.keys(gameSeats)) {
      const oldSeat = Number(key);
      if (!Number.isInteger(oldSeat)) continue;
      const newSeat = oldSeat === fromSeat ? 0 : (oldSeat === 0 ? fromSeat : oldSeat);
      remapped[newSeat] = gameSeats[key];
    }
    gameSeats = remapped;
  }
  const room = {
    code,
    game,
    capacity,
    requiresStart: !!b.requiresStart,
    hostMigrate: !!b.hostMigrate,
    hostSeat: 0,
    seats: new Array(capacity).fill(null),
    seatTokens: {},
    everSeated: new Set(),
    started,
    activeCount: Number(b.activeCount) || 0,
    aiCount: Number(b.aiCount) || 0,
    gameSeats,
    snapshot: b.snapshot === undefined ? null : b.snapshot,
    seatSnapshots: {},
    hostState: b.hostState === undefined ? null : b.hostState,
    turn: b.turn === undefined ? null : b.turn,
    logs: [],
    chat: [],
    finished: false,
    updatedAt: Date.now()
  };
  relayRooms.set(code, room);
  room.seats[0] = ws;
  room.seatTokens[0] = relayNewToken();
  room.everSeated.add(0);
  ws.relay = room;
  ws.seatIndex = 0;
  send(ws, relayWelcome(room, ws, 0));
  relayBroadcastLog(room, `房间 ${code} 已由房主的本地存档恢复，等待其他玩家重新加入。`, 'l-good');
  scheduleSave();
  flushRelaySaves();
}

function relayLeave(ws) {
  const room = ws.relay;
  if (!room) return;
  const seat = room.seats.indexOf(ws);
  if (seat < 0) return;
  room.seats[seat] = null;
  ws.relay = null;
  const wasHost = seat === relayHostSeat(room);
  relayBroadcastLog(room, `${relaySeatLabel(room, seat)}已断开，可用房码重连。`, 'l-warn');
  // 房主掉线：开启 hostMigrate 的房间把房主移交给仍在房间里的玩家，避免整局作废
  if (wasHost && room.hostMigrate && !room.finished) {
    const candidates = relayOccupied(room);
    if (candidates.length) {
      const nextHost = candidates[0];
      room.hostSeat = nextHost;
      if (!room.gameSeats) {
        room.gameSeats = {};
        for (let i = 0; i < room.capacity; i++) room.gameSeats[i] = i;
      }
      if (!room.started) room.activeCount = candidates.length;
      relayBroadcastLog(room, `房主掉线，房主已移交给 玩家 ${nextHost + 1}，对局继续。`, 'l-good');
      // 把权威存档交给新上任的房主（旧房主重连后仍可凭房码回到原座位）
      const promoted = room.seats[nextHost];
      if (promoted) {
        send(promoted, {
          type: 'hostHandoff',
          room: room.code,
          hostSeat: nextHost,
          seat: nextHost,
          turn: room.turn === undefined ? null : room.turn,
          started: !!room.started,
          snapshot: room.snapshot === undefined ? null : room.snapshot,
          hostState: room.hostState === undefined ? null : room.hostState,
          seatSnapshots: room.seatSnapshots || {},
          gameSeats: room.gameSeats || null,
          activeCount: room.activeCount || 0,
          aiCount: room.aiCount || 0,
          capacity: room.capacity,
          occupied: candidates
        });
      }
    }
  }
  relayPeerChanged(room, seat, false);
  if (!relayOccupied(room).length) {
    if (room.finished) {
      // 已分出胜负，最后一人离开后房间与存档一起消失
      relayRooms.delete(room.code);
      flushRelaySaves();
      return;
    }
    if (!room.started) relayScheduleSweep(room.code);
  }
  scheduleSave();
}

wss.on('connection', ws => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.room = null;
  ws.relay = null;
  ws.side = null;
  ws.seatIndex = null;
  ws.on('message', data => {
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch (_) {
      return sendError(ws, '消息格式无效。');
    }
    if (!msg || typeof msg.type !== 'string') return sendError(ws, '消息类型无效。');
    if (msg.type === 'create') {
      if (msg.game) {
        relayCreate(ws, msg);
      } else {
        if (ws.room) return sendError(ws, '你已在一个房间中。');
        const room = makeRoom();
        joinRoom(ws, room, 'blue');
      }
    } else if (msg.type === 'restore') {
      relayRestore(ws, msg);
    } else if (msg.type === 'join') {
      if (ws.room || ws.relay) return sendError(ws, '你已在一个房间中。');
      const code = String(msg.room || '');
      const relayRoom = relayRooms.get(code);
      if (relayRoom) {
        relayJoin(ws, relayRoom, msg);
      } else {
        const room = rooms.get(code);
        if (!room) return sendError(ws, '房间不存在或已过期（无人在线时房间保留 24 小时；房主重连可用本地存档恢复）。', 'room_not_found');
        let side = msg.side;
        if (side !== undefined && !['blue', 'red'].includes(side)) return sendError(ws, '玩家方无效。');
        if (!side) side = !room.clients.red ? 'red' : (!room.clients.blue ? 'blue' : null);
        if (!side) return sendError(ws, '房间两名玩家都在线。');
        if (room.clients[side]) return sendError(ws, '该方仍在线，不能重复加入。');
        joinRoom(ws, room, side);
      }
    } else if (msg.type === 'start') {
      if (ws.relay) relayStart(ws, ws.relay, msg);
      else sendError(ws, '无效消息。');
    } else if (msg.type === 'snapshot') {
      if (ws.relay) relaySnapshot(ws, ws.relay, msg);
      else sendError(ws, '无效消息。');
    } else if (msg.type === 'hostState') {
      if (ws.relay) relayHostState(ws, ws.relay, msg);
      else sendError(ws, '无效消息。');
    } else if (msg.type === 'action') {
      if (ws.relay) relayAction(ws, ws.relay, msg);
      else handleAction(ws, msg);
    } else if (msg.type === 'kick') {
      if (ws.relay) relayKick(ws, ws.relay, msg);
      else sendError(ws, '无效消息。');
    } else if (msg.type === 'reset') {
      if (ws.relay) relayReset(ws, ws.relay);
      else sendError(ws, '无效消息。');
    } else if (msg.type === 'chat') {
      if (ws.relay) relayChat(ws, ws.relay, msg);
      else handleLegacyChat(ws, msg);
    } else if (msg.type === 'choice') {
      handleChoice(ws, msg);
    } else {
      sendError(ws, '未知消息类型。');
    }
  });
  ws.on('close', () => { leaveRoom(ws); relayLeave(ws); });
  ws.on('error', error => console.error('WebSocket error:', error.message));
});

const relayHeartbeat = setInterval(() => {
  wss.clients.forEach(client => {
    if (client.isAlive === false) {
      try { client.terminate(); } catch (_) {}
      return;
    }
    client.isAlive = false;
    try { client.ping(); } catch (_) {}
  });
}, 20000);
if (relayHeartbeat.unref) relayHeartbeat.unref();

loadRelaySaves();

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Twin Tin Bots server listening on ${PORT}`);
});

module.exports = { server, rooms };
