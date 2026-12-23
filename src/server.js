const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { WebSocketServer } = require('ws');
const { GameRoom, PHASES, MAX_PLAYERS, DEFAULT_SERIES_LENGTH, normalizeSeriesLength } = require('./game');
const { RoomChat, ChatError } = require('./chat');
const { BOT_NAMES, BotDriver } = require('./bot');

function validateOptions(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid room options');
  const options = { handCardCount: 2, handUsageRule: 'any', historyVisibility: 'all', includeJokers: false, spectatorSlots: 0, seriesLength: DEFAULT_SERIES_LENGTH };
  for (const key of Object.keys(input)) {
    if (!Object.prototype.hasOwnProperty.call(options, key)) throw new Error(`Unknown room option: ${key}`);
    options[key] = input[key];
  }
  if (![2, 3].includes(options.handCardCount)) throw new Error('handCardCount must be 2 or 3');
  if (!['any', 'all-hole'].includes(options.handUsageRule)) throw new Error('Invalid handUsageRule');
  if (!['all', 'self', 'none'].includes(options.historyVisibility)) throw new Error('Invalid historyVisibility');
  if (typeof options.includeJokers !== 'boolean') throw new Error('includeJokers must be a boolean');
  if (!Number.isInteger(options.spectatorSlots) || options.spectatorSlots < 0 || options.spectatorSlots > 8) throw new Error('spectatorSlots must be between 0 and 8');
  options.seriesLength = normalizeSeriesLength(options.seriesLength);
  return options;
}

function playerName(value) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 32) throw new Error('Player name must contain 1 to 32 characters');
  return value.trim();
}

class RoomManager {
  constructor({ chatOptions } = {}) {
    this.rooms = new Map();
    this.chatOptions = chatOptions;
  }
  create(options = {}) {
    options = validateOptions(options);
    let id;
    do { id = crypto.randomBytes(3).toString('hex').toUpperCase(); } while (this.rooms.has(id));
    const room = {
      id,
      hostId: null,
      clients: new Map(),
      seats: new Map(),
      spectators: [],
      game: null,
      bots: [],
      botDriver: null,
      options,
      chat: new RoomChat(this.chatOptions)
    };
    this.rooms.set(id, room);
    return room;
  }
  get(id) { return this.rooms.get(id); }
}

// Audio players (including Safari) can probe a few bytes or seek into a
// track. Stream only the requested bytes without blocking the game loop.
function serveMusic(req, res, file) {
  const { size } = fs.statSync(file);
  const headers = {
    'Content-Type': 'audio/mpeg', 'Accept-Ranges': 'bytes',
    'Cache-Control': 'public, max-age=300, must-revalidate', 'X-Content-Type-Options': 'nosniff'
  };
  const range = /^bytes=(\d*)-(\d*)$/i.exec(req.headers.range || '');
  let start = 0, end = size - 1;
  const partial = range && (range[1] || range[2]);
  if (partial) {
    if (range[1]) {
      start = Number(range[1]);
      if (range[2]) end = Math.min(end, Number(range[2]));
    } else start = Math.max(0, size - Number(range[2]));
    if (start > end) {
      res.writeHead(416, { ...headers, 'Content-Range': 'bytes */' + size });
      return res.end();
    }
    headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
  }
  res.writeHead(partial ? 206 : 200, { ...headers, 'Content-Length': end - start + 1 });
  if (req.method === 'HEAD') return res.end();
  const stream = fs.createReadStream(file, { start, end });
  res.on('close', () => stream.destroy());
  stream.on('error', () => res.destroy());
  stream.pipe(res);
}

const seatEffects = new Set(['cappuccino', 'egg', 'slipper']);
const isTomato = type => type === 'THROW_TOMATO' || type === 'TOMATO_THROW';
function createServer({ port = 0, host = '127.0.0.1', manager = new RoomManager(), heartbeatIntervalMs = 25000, reconnectGraceMs = 300000, botOptions = {} } = {}) {
  const httpServer = http.createServer((req, res) => {
    if (req.url === '/health' || req.url === '/api/health') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ service: 'cooperative-poker', status: 'ok' })); }
    const requestUrl = new URL(req.url, 'http://localhost');
    const requested = requestUrl.pathname === '/' ? '/index.html' : requestUrl.pathname;
    const file = path.join(__dirname, '..', 'public', requested.replace(/^\//, ''));
    if (!file.startsWith(path.join(__dirname, '..', 'public'))) { res.writeHead(400); return res.end('Bad request'); }
    try {
      if (file.endsWith('.mp3')) return serveMusic(req, res, file);
      const content = fs.readFileSync(requested === '/vendor/qrcode.js' ? require.resolve('qrcode-generator') : file);
      const type = ({ '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
        '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
        '.webp': 'image/webp', '.gif': 'image/gif', '.wav': 'audio/wav',
        '.ogg': 'audio/ogg' })[path.extname(file).toLowerCase()] || 'application/octet-stream';
      const cacheControl = file.endsWith('.html') || file.endsWith('app.js') || file.endsWith('.css')
        ? 'no-cache, must-revalidate'
        : 'public, max-age=300, must-revalidate';
      res.writeHead(200, {
        'content-type': `${type}; charset=utf-8`,
        'cache-control': cacheControl,
        'x-content-type-options': 'nosniff'
      });
      res.end(content);
    }
    catch { res.writeHead(404); res.end('Not found'); }
  });
  const wss = new WebSocketServer({ server: httpServer, maxPayload: 16 * 1024 });
  // Protocol ping frames keep idle games alive through HTTP reverse proxies.
  // Browsers answer pong automatically, even while players make no moves.
  const heartbeat = setInterval(() => {
    for (const client of wss.clients) {
      if (client.readyState !== 1) continue;
      if (client.isAlive === false) { client.terminate(); continue; }
      client.isAlive = false;
      client.ping(error => { if (error) client.terminate(); });
    }
  }, heartbeatIntervalMs);
  heartbeat.unref();
  wss.on('close', () => clearInterval(heartbeat));
  const send = (ws, type, payload = {}) => { if (ws.readyState === 1) ws.send(JSON.stringify({ type, ...payload })); };
  const paused = room => [...room.seats.values()].some(seat => seat.until);
  const botsCanRun = room => !paused(room) && (Boolean(room.game.lastResult) ||
    [...room.seats.values()].every(seat => seat.readyRound === room.game.roundId));
  const state = (room, viewer) => ({
    roomId: room.id, hostId: room.hostId, options: room.options, maxPlayers: MAX_PLAYERS,
    handOptions: room.game?.handOptions || null,
    roundId: room.game?.roundId || 0,
    lastHandId: room.game?.lastHand?.roundId || 0,
    offlinePlayers: [...room.seats].filter(([, seat]) => seat.until)
      .map(([id, seat]) => ({ id, remainingMs: Math.max(0, seat.until - Date.now()) })),
    phase: room.game?.phase || PHASES.WAITING,
    successCount: room.game?.successCount || 0, failureCount: room.game?.failureCount || 0,
    rematchConfirmed: room.game ? [...room.game.rematchConfirmed] : [],
    comparisonSkip: room.game?.comparisonSkip || false,
    comparisonSkipVotes: room.game ? [...room.game.comparisonSkipVotes] : [],
    players: room.game ? room.game.players.map(p => ({ id: p.id, currentCoin: p.currentCoin })) : lobbyPlayerIds(room).map(id => ({ id, currentCoin: null, coinHistory: [] })),
    // The lobby roster needs bot names only for the host's add/remove controls.
    // Keeping it out of other clients also keeps the wire state free of any
    // human/bot distinction for everyone else at the table.
    bots: viewer && viewer.id === room.hostId ? room.bots.slice() : [],
    seriesHistory: room.game ? room.game.seriesHistory.map(entry => ({ round: entry.round, success: entry.success, playerScores: entry.playerScores.map(score => ({ ...score })) })) : [],
    lifetimeStats: room.game ? room.game.players.map(player => {
      const stats = room.game.lifetimeStats.get(player.id) || { correct: 0, wrong: 0 };
      return { playerId: player.id, correct: stats.correct, wrong: stats.wrong };
    }) : [],
    spectators: room.spectators
  });
  const viewFor = (room, client) => {
    const game = room.game;
    const own = client.role === 'PLAYER' && game?.players.find(p => p.id === client.id);
    // Spectators are explicitly allowed to see the complete table. Keep this
    // payload scoped to the spectator branch: player views must continue to
    // expose only their own hole cards (until final reveal), and the shared
    // top-level state must never contain private cards.
    const spectator = client.role === 'SPECTATOR' && game;
    const publicHistory = (game?.handOptions || room.options).historyVisibility === 'all';
    const reveal = game && [PHASES.FINAL_REVEAL, PHASES.SETTLEMENT, PHASES.GAME_OVER].includes(game.phase);
    const privateView = own ? game.getPlayerView(client.id) : spectator ? {
      communityCards: game.communityCards.slice(), ownHoleCards: [], ownEstimatedHand: null, coinHistory: [],
      players: game.players.map(p => ({
        id: p.id,
        currentCoin: p.currentCoin,
        coinHistory: publicHistory ? p.coinHistory.slice() : [],
        holeCards: p.holeCards.slice()
      }))
    } : {
      communityCards: game?.communityCards || [], ownHoleCards: [], ownEstimatedHand: null, coinHistory: [],
      ...(game ? { players: game.players.map(p => ({ id: p.id, currentCoin: p.currentCoin, coinHistory: publicHistory ? p.coinHistory.slice() : [] })) } : {})
    };
    return { ...state(room, client), ...privateView,
      finalHands: reveal ? game.players.map(p => ({ playerId: p.id, coin: p.currentCoin, holeCards: p.holeCards, hand: p.finalHand })) : [],
      roundActions: reveal && publicHistory ? (game.lastHand?.roundActions || []).map(actions => actions.map(action => ({ ...action }))) : [],
      result: game?.lastResult || null
    };
  };
  const broadcast = (room, type, payload = {}, except = null) => {
    room.clients.forEach(client => {
      if (client === except || client.readyState !== 1) return;
      const message = { ...payload, state: viewFor(room, client) };
      // Recovery credentials are private to one connection, never in the shared snapshot or replay.
      if (type === 'GAME_STARTED' && client.role === 'PLAYER') message.resumeToken = room.seats.get(client.id).token;
      send(client, type, message);
    });
    room.botDriver?.sync();
  };
  const humanPlayerIds = room => [...room.clients.values()].filter(c => c.role === 'PLAYER').map(c => c.id);
  const lobbyPlayerIds = room => [...humanPlayerIds(room), ...room.bots];
  // Social actions (tomato and any future ones) resolve targets here so
  // server-side bot seats are first-class players, not fake WebSocket clients.
  const isRoomPlayer = (room, id) => {
    const client = room.clients.get(id);
    if (client) return client.role === 'PLAYER';
    if (room.game) return room.game.players.some(player => player.id === id);
    return room.bots.includes(id);
  };
  const detach = ws => { ws.room = null; ws.id = null; ws.role = null; };
  const closeRoom = (room, reason) => {
    if (manager.get(room.id) !== room) return;
    for (const seat of room.seats.values()) clearTimeout(seat.timer);
    room.seats.clear();
    room.botDriver?.stop();
    room.botDriver = null;
    room.bots = [];
    for (const client of room.clients.values()) {
      send(client, 'ROOM_ENDED', { roomId: room.id, reason });
      room.chat.forget(client);
      detach(client);
    }
    room.clients.clear();
    room.spectators = [];
    manager.rooms.delete(room.id);
  };
  const leaveRoom = (ws, explicit = false) => {
    const room = ws.room;
    if (!room || room.clients.get(ws.id) !== ws) return;
    const id = ws.id;
    const wasPlayer = ws.role === 'PLAYER';
    room.chat.forget(ws);
    room.clients.delete(id);
    room.spectators = room.spectators.filter(spectator => spectator !== id);
    detach(ws);
    if (explicit) send(ws, 'ROOM_LEFT', { roomId: room.id });
    if (room.game && wasPlayer) {
      const seat = room.seats.get(id);
      if (explicit || !seat) return closeRoom(room, explicit ? 'PLAYER_LEFT' : 'PLAYER_DISCONNECTED');
      seat.readyRound = null;
      seat.until = Date.now() + reconnectGraceMs;
      seat.timer = setTimeout(() => {
        if (seat.until) closeRoom(room, 'RECONNECT_TIMEOUT');
      }, reconnectGraceMs);
      seat.timer.unref();
      return broadcast(room, 'ROOM_STATE');
    }
    if (room.hostId === id) room.hostId = humanPlayerIds(room)[0] || null;
    if (!room.hostId) return closeRoom(room, 'NO_PLAYERS');
    broadcast(room, 'ROOM_STATE');
  };
  function resumeRoom(ws, room, msg) {
    const seat = room?.seats.get(msg.playerId);
    if (ws.room || !seat || seat.token !== msg.resumeToken || (seat.until && Date.now() >= seat.until)) {
      return send(ws, 'RESUME_REJECTED');
    }
    // On refresh the new socket can arrive before the old socket closes.
    // Detach the previous owner first so its close event cannot pause this seat.
    const old = room.clients.get(msg.playerId);
    if (old) {
      send(old, 'SESSION_REPLACED');
      room.chat.forget(old);
      detach(old);
      old.close();
    }
    clearTimeout(seat.timer);
    seat.until = null;
    seat.timer = null;
    seat.readyRound = null;
    ws.id = msg.playerId;
    ws.role = 'PLAYER';
    ws.room = room;
    room.clients.set(ws.id, ws);
    send(ws, 'ROOM_RESUMED', { roomId: room.id, state: viewFor(room, ws), chatHistory: room.chat.history });
    broadcast(room, 'ROOM_STATE', {}, ws);
  }
  wss.on('connection', ws => {
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    // Malformed/oversized frames are closed by ws; consume the error so one
    // bad connection cannot terminate the whole game process.
    ws.on('error', () => { if (ws.readyState === 1) ws.terminate(); });
    ws.on('message', raw => {
      let msg; try { msg = JSON.parse(raw.toString()); } catch { return send(ws, 'ERROR', { message: 'Invalid JSON' }); }
      try {
        if (!msg || typeof msg !== 'object' || Array.isArray(msg)) throw new Error('Invalid message');
        if (msg.type === 'SEND_CHAT') {
          const room = manager.get(msg.roomId);
          if (!room) throw new ChatError('CHAT_ROOM_NOT_FOUND', '房间已结束');
          if (ws.room !== room || room.clients.get(ws.id) !== ws) throw new ChatError('CHAT_NOT_MEMBER', '请先加入这个房间');
          const { message, duplicate } = room.chat.accept(ws, msg);
          if (duplicate) return send(ws, 'CHAT_MESSAGE', { roomId: room.id, message });
          // Chat must never enqueue a game snapshot or release a pending move.
          for (const client of room.clients.values()) send(client, 'CHAT_MESSAGE', { roomId: room.id, message });
          return;
        }
        if (isTomato(msg.type) || msg.type === 'SEAT_ACTION') {
          // Preserve the original tomato wire format for existing clients.
          const legacy = isTomato(msg.type);
          const kind = legacy ? 'tomato' : msg.kind;
          const fail = (code, message) => {
            throw Object.assign(new Error(message), { code: (legacy ? 'TOMATO_' : 'SEAT_ACTION_') + code });
          };
          const room = manager.get(msg.roomId);
          if (!room) fail('ROOM_NOT_FOUND', '房间已结束');
          if (ws.room !== room || room.clients.get(ws.id) !== ws) fail('NOT_MEMBER', '请先加入这个房间');
          if (ws.role !== 'PLAYER') fail('SPECTATOR', '观战者不能发起座位互动');
          if (!legacy && !seatEffects.has(kind)) fail('INVALID_KIND', '不支持这种互动');
          const targetId = typeof msg.targetPlayerId === 'string' ? msg.targetPlayerId.trim()
            : typeof msg.toPlayerId === 'string' ? msg.toPlayerId.trim()
              : typeof msg.action?.toPlayerId === 'string' ? msg.action.toPlayerId.trim() : '';
          if (!targetId) fail('INVALID_TARGET', '请选择目标玩家');
          if (targetId === ws.id) fail('SELF_TARGET', '不能向自己发起互动');
          if (!isRoomPlayer(room, targetId)) fail('UNKNOWN_TARGET', '目标玩家不在房间内');
          const action = {
            actionId: kind + '-' + crypto.randomBytes(9).toString('hex'),
            fromPlayerId: ws.id, toPlayerId: targetId, timestamp: Date.now()
          };
          if (!legacy) action.kind = kind;
          for (const client of room.clients.values()) send(client, legacy ? 'TOMATO_THROW' : 'SEAT_ACTION', { roomId: room.id, action });
          return;
        }
        if (msg.type === 'CREATE_ROOM') {
          if (ws.room) throw new Error('Leave the current room first');
          const id = playerName(msg.playerId);
          const room = manager.create(msg.options);
          room.hostId = id; ws.room = room; ws.id = id; ws.role = 'PLAYER'; room.clients.set(id, ws);
          return send(ws, 'ROOM_CREATED', { roomId: room.id, state: viewFor(room, ws), chatHistory: [] });
        }
        const room = manager.get(msg.roomId);
        if (msg.type === 'RESUME_ROOM') return resumeRoom(ws, room, msg);
        if (!room) throw new Error('Room not found');
        if (msg.type === 'JOIN_ROOM') {
          if (ws.room) throw new Error('Leave the current room first');
          const id = playerName(msg.playerId);
          if (room.clients.has(id) || room.seats.has(id) || room.bots.includes(id)) throw new Error('Player name is already in use');
          if (msg.role !== undefined && !['PLAYER', 'SPECTATOR'].includes(msg.role)) throw new Error('Invalid role');
          const role = msg.role || 'PLAYER';
          if (role === 'PLAYER' && room.game) throw new Error('Game already started');
          if (role === 'PLAYER' && lobbyPlayerIds(room).length >= MAX_PLAYERS) throw new Error('Player positions are full');
          // Do not open extra seats on a completed hand or overbook the next deal.
          const spectatorLimit = Math.min(room.options.spectatorSlots, room.game?.handOptions?.spectatorSlots ?? MAX_PLAYERS);
          if (role === 'SPECTATOR' && room.spectators.length >= spectatorLimit) throw new Error('Spectator positions are full');
          ws.room = room; ws.id = id; ws.role = role; room.clients.set(id, ws);
          if (role === 'SPECTATOR') room.spectators.push(id);
          return broadcast(room, 'ROOM_STATE', { roomId: room.id, chatHistory: room.chat.history });
        }
        if (ws.room !== room || room.clients.get(ws.id) !== ws) throw new Error('Not a member of this room');
        if (msg.type === 'LEAVE_ROOM') return leaveRoom(ws, true);
        if (msg.type === 'ROUND_READY') {
          const seat = room.seats.get(ws.id);
          if (!seat || ws.role !== 'PLAYER') throw new Error('Only a seated player can be ready');
          if (room.game.lastResult || msg.roundId !== room.game.roundId || seat.readyRound === msg.roundId) return;
          seat.readyRound = msg.roundId;
          if (botsCanRun(room)) room.botDriver?.sync();
          return;
        }
        if (msg.type === 'GET_LAST_HAND') {
          const hand = room.game?.getLastHand(ws.role === 'PLAYER' ? ws.id : null) || null;
          return send(ws, 'LAST_HAND', { roomId: room.id, hand });
        }
        if (paused(room) && msg.type !== 'GET_REPLAY') throw new Error('有玩家正在重连，牌局已暂停');
        if (msg.type === 'ADD_BOT') {
          if (ws.id !== room.hostId || ws.role !== 'PLAYER') throw new Error('Only host can add bots');
          if (room.game) throw new Error('Bots can only be added before the game starts');
          if (lobbyPlayerIds(room).length >= MAX_PLAYERS) throw new Error('Player positions are full');
          const used = new Set([...lobbyPlayerIds(room), ...room.clients.keys()]);
          const name = BOT_NAMES.find(candidate => !used.has(candidate));
          if (!name) throw new Error('No bot names are available');
          room.bots.push(name);
          return broadcast(room, 'ROOM_STATE');
        }
        if (msg.type === 'REMOVE_BOT') {
          if (ws.id !== room.hostId || ws.role !== 'PLAYER') throw new Error('Only host can remove bots');
          if (room.game) throw new Error('Bots can only be removed before the game starts');
          const botId = typeof msg.botId === 'string' ? msg.botId : '';
          if (!room.bots.includes(botId)) throw new Error('Bot is not in this room');
          room.bots = room.bots.filter(id => id !== botId);
          return broadcast(room, 'ROOM_STATE');
        }
        if (msg.type === 'START_GAME') {
          if (ws.id !== room.hostId || ws.role !== 'PLAYER') throw new Error('Only host can start');
          if (room.game) throw new Error('Game already started');
          const players = lobbyPlayerIds(room);
          room.game = new GameRoom({ ...room.options, players, botIds: room.bots });
          room.game.start();
          for (const player of humanPlayerIds(room)) {
            room.seats.set(player, { token: crypto.randomBytes(32).toString('hex'), readyRound: null, until: null, timer: null });
          }
          room.botDriver = new BotDriver({ room, onChange: (payload = {}) => broadcast(room, 'ROOM_STATE', payload), ...botOptions, canRun: () => botsCanRun(room) });
          return broadcast(room, 'GAME_STARTED');
        }
        if (msg.type === 'UPDATE_ROOM_OPTIONS') {
          if (ws.id !== room.hostId || ws.role !== 'PLAYER') throw new Error('Only host can update room options');
          // The lobby and the break between hands are safe edit points; an
          // active deal or reveal would invalidate the cards already on the table.
          const phase = room.game?.phase || PHASES.WAITING;
          if (![PHASES.WAITING, PHASES.SETTLEMENT, PHASES.GAME_OVER].includes(phase)) {
            throw new Error('Room options can only be changed between hands');
          }
          const requested = validateOptions({ ...room.options, ...(msg.options || {}) });
          if (room.spectators.length > requested.spectatorSlots) throw new Error('Spectator positions are full');
          // Changing the series target mid-series could end it retroactively;
          // keep that switch for the lobby and the end of a series.
          if (phase === PHASES.SETTLEMENT && requested.seriesLength !== room.options.seriesLength) {
            throw new Error('Series length can only change between series');
          }
          if (room.game) room.game.updateOptions(requested);
          room.options = requested;
          return broadcast(room, 'ROOM_OPTIONS_UPDATED');
        }
        if (msg.type === 'GET_REPLAY') {
          let visibility = room.options.historyVisibility;
          const events = (room.game?.getReplay() || []).flatMap(event => {
            if (event.type === 'GAME_STARTED') visibility = event.payload.historyVisibility;
            if (visibility === 'all') return [event];
            const selfOnly = visibility === 'self' && ws.role === 'PLAYER';
            if (['COIN_MOVED', 'COIN_RETURNED'].includes(event.type) && !(selfOnly && (event.payload.toPlayer === ws.id || event.payload.player === ws.id))) return [];
            if (Array.isArray(event.payload.coinHistory)) return [{ ...event, payload: { ...event.payload, coinHistory: selfOnly ? event.payload.coinHistory.filter(item => item.playerId === ws.id) : [] } }];
            return [event];
          });
          return send(ws, 'REPLAY_DATA', { events });
        }
        if (ws.role !== 'PLAYER') throw new Error('Spectators cannot perform player actions');
        if (!room.game) throw new Error('Game has not started');
        let coinAction = null;
        if (msg.type === 'MOVE_COIN' || msg.type === 'RETURN_COIN') {
          if (room.game.lastResult) throw new Error('Coin selection is closed');
          if (msg.roundId !== room.game.roundId) throw new Error('这一轮已经结束，请按当前牌面重新选币');
        }
        if (msg.type === 'MOVE_COIN') {
          coinAction = { type: 'MOVE', coin: msg.coin, fromPlayerId: room.game.coinTable?.owners.get(msg.coin) || null, toPlayerId: ws.id };
          if (coinAction.fromPlayerId !== (msg.fromPlayerId || null)) throw new Error('Invalid source player');
          room.game.moveCoin(msg.coin, ws.id, msg.fromPlayerId || null);
        } else if (msg.type === 'RETURN_COIN') {
          coinAction = { type: 'RETURN', coin: msg.coin, fromPlayerId: ws.id, toPlayerId: null };
          room.game.returnCoin(msg.coin, ws.id);
        }
        else if (msg.type === 'SETTLE') room.game.settle();
        else if (msg.type === 'REMATCH') room.game.confirmRematch(ws.id);
        else if (msg.type === 'SKIP_COMPARISON') room.game.requestComparisonSkip(ws.id);
        else if (msg.type === 'END_GAME') { room.game.endGame(); return closeRoom(room, 'GAME_ENDED'); }
        else throw new Error('Unknown message type');
        broadcast(room, 'ROOM_STATE', coinAction ? { coinAction } : {});
      } catch (error) {
        if (msg?.type === 'SEND_CHAT') return send(ws, 'CHAT_ERROR', {
          roomId: typeof msg.roomId === 'string' ? msg.roomId : null,
          clientMessageId: typeof msg.clientMessageId === 'string' ? msg.clientMessageId : null,
          code: error.code || 'CHAT_INVALID_MESSAGE', message: error.message
        });
        if (isTomato(msg?.type) || msg?.type === 'SEAT_ACTION') return send(ws, isTomato(msg.type) ? 'TOMATO_ERROR' : 'SEAT_ACTION_ERROR', {
          roomId: typeof msg.roomId === 'string' ? msg.roomId : null,
          code: error.code || (isTomato(msg.type) ? 'TOMATO_INVALID_MESSAGE' : 'SEAT_ACTION_INVALID_MESSAGE'), message: error.message
        });
        send(ws, 'ERROR', { message: error.message });
      }
    });
    ws.on('close', () => leaveRoom(ws));
  });
  return { httpServer, wss, manager, listen: () => new Promise(resolve => httpServer.listen(port, host, () => resolve(httpServer.address()))), close: () => new Promise(resolve => {
    clearInterval(heartbeat);
    for (const room of manager.rooms.values()) closeRoom(room, 'SERVER_CLOSED');
    wss.clients.forEach(client => client.terminate());
    wss.close(() => httpServer.close(resolve));
  }) };
}

if (require.main === module) createServer({ host: process.env.HOST || '0.0.0.0', port: Number(process.env.PORT || 3000) }).listen().then(address => console.log(`Poker server listening on ${address.address}:${address.port}`));
module.exports = { createServer, RoomManager };
