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
  ['/client.js', ['client.js', 'text/javascript; charset=utf-8']],
  ['/relay-client.js', ['relay-client.js', 'text/javascript; charset=utf-8']],
  ['/preview-board.jpg', ['preview-board.jpg', 'image/jpeg']],
  ['/preview-panels.jpg', ['preview-panels.jpg', 'image/jpeg']]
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
    res.writeHead(200, { 'Content-Type': contentType, 'Content-Length': stat.size });
    if (req.method === 'HEAD') res.end();
    else fs.createReadStream(filePath).pipe(res);
  });
});

const wss = new WebSocketServer({ server, maxPayload: 16 * 1024 });

function send(ws, message) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
}

function sendError(ws, message) {
  send(ws, { type: 'error', message });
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
    frames: game.replay.frames.map(serializeFrame)
  };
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

function makeRelayCode() {
  let code;
  do { code = String(crypto.randomInt(0, 1000000)).padStart(6, '0'); }
  while (rooms.has(code) || relayRooms.has(code));
  return code;
}

function relayIsWaiting(room) {
  return !room.clients.host || !room.clients.guest;
}

function relaySideOf(ws, room) {
  if (room.clients.host === ws) return 'blue';
  if (room.clients.guest === ws) return 'red';
  return null;
}

function relayBroadcastLog(room, text, cls) {
  const entry = { text, cls: cls || 'l-sys' };
  room.logs.push(entry);
  for (const ws of Object.values(room.clients)) send(ws, { type: 'log', ...entry });
}

function relayWelcome(room, side) {
  return {
    type: 'welcome',
    room: room.code,
    game: room.game,
    side,
    snapshot: room.snapshot,
    turn: room.turn,
    waiting: relayIsWaiting(room),
    logs: room.logs
  };
}

function relayPeerChanged(room, side, connected) {
  for (const ws of Object.values(room.clients)) {
    send(ws, { type: 'peer', side, connected, waiting: relayIsWaiting(room) });
  }
}

function relayCreate(ws, msg) {
  if (ws.room || ws.relay) return sendError(ws, '你已在一个房间中。');
  if (!msg.game || typeof msg.game !== 'string') return sendError(ws, '缺少游戏标识。');
  const room = {
    code: makeRelayCode(),
    game: msg.game,
    clients: { host: null, guest: null },
    snapshot: null,
    turn: null,
    logs: []
  };
  relayRooms.set(room.code, room);
  room.clients.host = ws;
  ws.relay = room;
  ws.side = 'blue';
  send(ws, relayWelcome(room, 'blue'));
  relayBroadcastLog(room, `房间 ${room.code} 已创建，等待另一名玩家加入。`);
}

function relayJoin(ws, room, msg) {
  if (ws.room || ws.relay) return sendError(ws, '你已在一个房间中。');
  let side = msg.side;
  if (side !== undefined && !['blue', 'red'].includes(side)) return sendError(ws, '玩家方无效。');
  if (!side) {
    if (!room.clients.host) side = 'blue';
    else if (!room.clients.guest) side = 'red';
    else return sendError(ws, '房间两名玩家都在线。');
  } else {
    const slot = side === 'blue' ? 'host' : 'guest';
    if (room.clients[slot]) return sendError(ws, side === 'blue' ? '房主仍在线，不能重复加入。' : '客人仍在线，不能重复加入。');
  }
  const slot = side === 'blue' ? 'host' : 'guest';
  room.clients[slot] = ws;
  ws.relay = room;
  ws.side = side;
  send(ws, relayWelcome(room, side));
  relayBroadcastLog(room, `${side === 'blue' ? '房主' : '客人'}已连接。`, 'l-good');
  relayPeerChanged(room, side, true);
}

function relaySnapshot(ws, room, msg) {
  if (relaySideOf(ws, room) !== 'blue') return sendError(ws, '只有房主能同步状态。');
  if (msg.state !== undefined) room.snapshot = msg.state;
  if (msg.turn !== undefined) room.turn = msg.turn;
  send(room.clients.guest, { type: 'snapshot', state: room.snapshot, turn: room.turn });
}

function relayAction(ws, room, msg) {
  const side = relaySideOf(ws, room);
  if (!side) return sendError(ws, '请先创建或加入房间。');
  if (relayIsWaiting(room)) return sendError(ws, '等待另一名玩家加入或重连。');
  if (room.turn && room.turn !== side) return sendError(ws, '现在不是你的回合。');
  send(room.clients.host, { type: 'action', action: msg.action, from: side });
}

function relayReset(ws, room) {
  const side = relaySideOf(ws, room);
  if (!side) return sendError(ws, '请先创建或加入房间。');
  send(room.clients.host, { type: 'reset', from: side });
}

function relayLeave(ws) {
  const room = ws.relay;
  if (!room) return;
  const side = relaySideOf(ws, room);
  if (!side) return;
  const slot = side === 'blue' ? 'host' : 'guest';
  if (room.clients[slot] !== ws) return;
  room.clients[slot] = null;
  ws.relay = null;
  relayBroadcastLog(room, `${side === 'blue' ? '房主' : '客人'}已断开，可用房码重连。`, 'l-warn');
  relayPeerChanged(room, side, false);
}

wss.on('connection', ws => {
  ws.room = null;
  ws.relay = null;
  ws.side = null;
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
    } else if (msg.type === 'join') {
      if (ws.room || ws.relay) return sendError(ws, '你已在一个房间中。');
      const code = String(msg.room || '');
      const relayRoom = relayRooms.get(code);
      if (relayRoom) {
        relayJoin(ws, relayRoom, msg);
      } else {
        const room = rooms.get(code);
        if (!room) return sendError(ws, '房间不存在；服务器重启后旧房间会被清空。');
        let side = msg.side;
        if (side !== undefined && !['blue', 'red'].includes(side)) return sendError(ws, '玩家方无效。');
        if (!side) side = !room.clients.red ? 'red' : (!room.clients.blue ? 'blue' : null);
        if (!side) return sendError(ws, '房间两名玩家都在线。');
        if (room.clients[side]) return sendError(ws, '该方仍在线，不能重复加入。');
        joinRoom(ws, room, side);
      }
    } else if (msg.type === 'snapshot') {
      if (ws.relay) relaySnapshot(ws, ws.relay, msg);
      else sendError(ws, '无效消息。');
    } else if (msg.type === 'action') {
      if (ws.relay) relayAction(ws, ws.relay, msg);
      else handleAction(ws, msg);
    } else if (msg.type === 'reset') {
      if (ws.relay) relayReset(ws, ws.relay);
      else sendError(ws, '无效消息。');
    } else if (msg.type === 'choice') {
      handleChoice(ws, msg);
    } else {
      sendError(ws, '未知消息类型。');
    }
  });
  ws.on('close', () => { leaveRoom(ws); relayLeave(ws); });
  ws.on('error', error => console.error('WebSocket error:', error.message));
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Twin Tin Bots server listening on ${PORT}`);
});

module.exports = { server, rooms };
