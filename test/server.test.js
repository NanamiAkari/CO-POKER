const test = require('node:test');
const assert = require('node:assert/strict');
const WebSocket = require('ws');
const { createServer } = require('../src/server');
const open = ws => new Promise(resolve => ws.once('open', resolve));
const message = ws => new Promise(resolve => ws.once('message', raw => resolve(JSON.parse(raw.toString()))));

async function fixture(t, serverOptions = {}) {
  const server = createServer({ ...serverOptions, port: 0 });
  const address = await server.listen();
  t.after(() => server.close());
  const connect = async (clientOptions = {}) => {
    const ws = new WebSocket(`ws://127.0.0.1:${address.port}`, clientOptions);
    const pending = [], queue = [];
    let roundId;
    ws.on('message', raw => {
      const value = JSON.parse(raw.toString());
      if (value.state) roundId = value.state.roundId;
      const index = pending.findIndex(waiter => waiter.type === value.type);
      if (index >= 0) { const waiter = pending.splice(index, 1)[0]; clearTimeout(waiter.timer); waiter.resolve(value); }
      else queue.push(value);
    });
    await open(ws);
    const next = type => {
      const index = queue.findIndex(value => value.type === type);
      if (index >= 0) return Promise.resolve(queue.splice(index, 1)[0]);
      return new Promise((resolve, reject) => {
        const waiter = { type, resolve, timer: null };
        waiter.timer = setTimeout(() => { pending.splice(pending.indexOf(waiter), 1); reject(new Error(`Timed out waiting for ${type}`)); }, 2000);
        pending.push(waiter);
      });
    };
    return { ws, next, get roundId() { return roundId; }, clear: () => { queue.length = 0; }, request: (payload, type) => { const response = next(type); ws.send(JSON.stringify(payload)); return response; } };
  };
  const room = async options => {
    const host = await connect();
    const created = await host.request({ type: 'CREATE_ROOM', playerId: 'a', options }, 'ROOM_CREATED');
    const guest = await connect();
    await guest.request({ type: 'JOIN_ROOM', playerId: 'b', roomId: created.roomId }, 'ROOM_STATE');
    await host.next('ROOM_STATE');
    return { host, guest, roomId: created.roomId };
  };
  const start = async ({ host, guest, roomId }) => {
    const result = await host.request({ type: 'START_GAME', roomId }, 'GAME_STARTED');
    await guest.next('GAME_STARTED');
    return result;
  };
  const coinRound = async ({ host, guest, roomId }) => {
    await host.request({ type: 'MOVE_COIN', roundId: host.roundId, coin: 1, roomId }, 'ROOM_STATE'); await guest.next('ROOM_STATE');
    const result = await guest.request({ type: 'MOVE_COIN', roundId: guest.roundId, coin: 2, roomId }, 'ROOM_STATE'); await host.next('ROOM_STATE');
    return result;
  };
  return { server, connect, room, start, coinRound };
}

test('supports room creation, player join, spectator join, and spectator protection', async () => {
  const server = createServer({ port: 0 }); const address = await server.listen(); const url = `ws://127.0.0.1:${address.port}`;
  const host = new WebSocket(url); await open(host); host.send(JSON.stringify({ type: 'CREATE_ROOM', playerId: 'a', options: { spectatorSlots: 1 } })); const created = await message(host);
  const guest = new WebSocket(url); await open(guest); guest.send(JSON.stringify({ type: 'JOIN_ROOM', roomId: created.roomId, playerId: 'b' })); await message(host);
  const watcher = new WebSocket(url); await open(watcher); watcher.send(JSON.stringify({ type: 'JOIN_ROOM', roomId: created.roomId, playerId: 'w', role: 'SPECTATOR' })); await message(host); await message(watcher);
  watcher.send(JSON.stringify({ type: 'MOVE_COIN', roomId: created.roomId, coin: 1 })); assert.equal((await message(watcher)).type, 'ERROR');
  host.terminate(); guest.terminate(); watcher.terminate();
  server.wss.clients.forEach(client => client.terminate());
  await server.close();
});

test('broadcasts coin movement metadata for client flight animations', async () => {
  const server = createServer({ port: 0 }); const address = await server.listen(); const url = `ws://127.0.0.1:${address.port}`;
  const host = new WebSocket(url); await open(host); host.send(JSON.stringify({ type: 'CREATE_ROOM', playerId: 'a' })); const created = await message(host);
  const guest = new WebSocket(url); await open(guest); guest.send(JSON.stringify({ type: 'JOIN_ROOM', roomId: created.roomId, playerId: 'b' })); await Promise.all([message(host), message(guest)]);
  host.send(JSON.stringify({ type: 'START_GAME', roomId: created.roomId, playerId: 'a' })); await Promise.all([message(host), message(guest)]);
  host.send(JSON.stringify({ type: 'MOVE_COIN', roomId: created.roomId, playerId: 'a', coin: 1, roundId: 1 }));
  const [hostMove, guestMove] = await Promise.all([message(host), message(guest)]);
  for (const event of [hostMove, guestMove]) { assert.deepEqual(event.coinAction, { type: 'MOVE', coin: 1, fromPlayerId: null, toPlayerId: 'a' }); }
  host.terminate(); guest.terminate(); await server.close();
});

test('validates room options and publishes authoritative menu state', async t => {
  const f = await fixture(t); const host = await f.connect();
  for (const options of [{handCardCount:4}, {handCardCount:'3'}, {handUsageRule:'bad'}, {historyVisibility:'bad'}, {spectatorSlots:-1}, {spectatorSlots:9}, {spectatorSlots:0.5}, {includeJokers:null}, {includeJokers:'true'}, {includeJokers:1}, {seriesLength:0}, {seriesLength:100}, {seriesLength:1.5}, {players:['injected']}, null]) {
    assert.equal((await host.request({type:'CREATE_ROOM', playerId:'a', options}, 'ERROR')).type, 'ERROR');
    assert.equal(f.server.manager.rooms.size, 0);
  }
  const options = {handCardCount:3, handUsageRule:'all-hole', historyVisibility:'self', spectatorSlots:8, seriesLength:5};
  const result = await host.request({type:'CREATE_ROOM', playerId:'a', options}, 'ROOM_CREATED');
  assert.deepEqual(result.state.options, { ...options, includeJokers: false });
  assert.equal(result.state.hostId, 'a');
  assert.equal(result.state.successCount, 0); assert.equal(result.state.failureCount, 0);
  assert.deepEqual(result.state.rematchConfirmed, []);
  assert.equal((await host.request({type:'CREATE_ROOM', playerId:'second'}, 'ERROR')).type, 'ERROR');
  assert.equal(f.server.manager.rooms.size, 1);
});

test('rejects duplicate names and a ninth player without changing membership', async t => {
  const f = await fixture(t); const r = await f.room({spectatorSlots:1});
  const newcomer = await f.connect();
  const duplicate = await newcomer.request({type:'JOIN_ROOM', playerId:' a ', roomId:r.roomId}, 'ERROR');
  assert.match(duplicate.message, /already in use/);
  for (const id of ['c','d','e','f','g','h']) {
    const client = await f.connect();
    await client.request({type:'JOIN_ROOM', playerId:id, roomId:r.roomId}, 'ROOM_STATE');
  }
  const full = await newcomer.request({type:'JOIN_ROOM', playerId:'i', roomId:r.roomId}, 'ERROR');
  assert.match(full.message, /full/);
  assert.equal(f.server.manager.get(r.roomId).clients.size, 8);
  const started = await r.host.request({type:'START_GAME', roomId:r.roomId}, 'GAME_STARTED');
  assert.equal(started.state.maxPlayers, 8);
  const game = f.server.manager.get(r.roomId).game;
  assert.equal(game.players.length, 8);
  assert.equal(game.coinTable.area.size, 8);
});

test('protects all room actions from cross-room and unjoined connections', async t => {
  const f = await fixture(t); const r = await f.room({spectatorSlots:1}); await f.start(r);
  const attacker = await f.connect();
  await attacker.request({type:'CREATE_ROOM', playerId:'a'}, 'ROOM_CREATED');
  const unjoined = await f.connect();
  for (const client of [attacker, unjoined]) {
    for (const type of ['START_GAME','MOVE_COIN','RETURN_COIN','GET_REPLAY','REMATCH','END_GAME','LEAVE_ROOM']) {
      const error = await client.request({type, roomId:r.roomId, playerId:'a', coin:1}, 'ERROR');
      assert.match(error.message, /Not a member/);
    }
  }
  const repeated = await r.host.request({type:'START_GAME', roomId:r.roomId}, 'ERROR');
  assert.match(repeated.message, /already started/);
  assert.equal(f.server.manager.get(r.roomId).game.phase, 'ROUND_1_COINS');
});

test('lobby leave transfers host and permits the same connection to create a new room', async t => {
  const f = await fixture(t); const r = await f.room();
  assert.equal((await r.host.request({type:'LEAVE_ROOM',roomId:r.roomId}, 'ROOM_LEFT')).roomId, r.roomId);
  assert.equal((await r.guest.next('ROOM_STATE')).state.hostId, 'b');
  assert.equal(f.server.manager.get(r.roomId).clients.size, 1);
  await r.host.request({type:'CREATE_ROOM',playerId:'a'}, 'ROOM_CREATED');
  await r.guest.request({type:'LEAVE_ROOM',roomId:r.roomId}, 'ROOM_LEFT');
  assert.equal(f.server.manager.get(r.roomId), undefined);
});

test('active player leave ends the room but spectator leave does not', async t => {
  const f = await fixture(t); const r = await f.room({spectatorSlots:1});
  const spectator = await f.connect();
  await spectator.request({type:'JOIN_ROOM',playerId:'watcher',role:'SPECTATOR',roomId:r.roomId}, 'ROOM_STATE');
  await r.host.next('ROOM_STATE'); await r.guest.next('ROOM_STATE');
  await f.start(r); await spectator.next('GAME_STARTED');
  await spectator.request({type:'LEAVE_ROOM',roomId:r.roomId}, 'ROOM_LEFT');
  await r.host.next('ROOM_STATE'); await r.guest.next('ROOM_STATE');
  assert.ok(f.server.manager.get(r.roomId));
  await r.host.request({type:'LEAVE_ROOM',roomId:r.roomId}, 'ROOM_LEFT');
  assert.equal((await r.guest.next('ROOM_ENDED')).reason, 'PLAYER_LEFT');
  assert.equal(f.server.manager.get(r.roomId), undefined);
  await r.guest.request({type:'CREATE_ROOM',playerId:'b'}, 'ROOM_CREATED');
});

test('server filters histories and estimates across each visibility mode', async t => {
  const f = await fixture(t);
  for (const historyVisibility of ['all', 'self', 'none']) {
    const r = await f.room({historyVisibility,spectatorSlots:1,handCardCount:3,handUsageRule:'all-hole'});
    const spectator = await f.connect();
    await spectator.request({type:'JOIN_ROOM',playerId:'watcher',role:'SPECTATOR',roomId:r.roomId}, 'ROOM_STATE');
    await r.host.next('ROOM_STATE'); await r.guest.next('ROOM_STATE');
    const begun = await f.start(r); await spectator.next('GAME_STARTED');
    assert.equal(begun.state.ownEstimatedHand, null);
    assert.equal(begun.state.ownHoleCards.length, 3);
    const next = await f.coinRound(r);
    await spectator.next('ROOM_STATE'); const watched = await spectator.next('ROOM_STATE');
    assert.equal(next.state.communityCards.length, 3);
    assert.equal(next.state.ownEstimatedHand.cards.length, 5);
    assert.deepEqual(next.state.coinHistory, historyVisibility === 'none' ? [] : [2]);
    assert.deepEqual(next.state.players[0].coinHistory, historyVisibility === 'all' ? [1] : []);
    assert.deepEqual(next.state.players[1].coinHistory, historyVisibility === 'none' ? [] : [2]);
    assert.deepEqual(watched.state.ownHoleCards, []); assert.equal(watched.state.ownEstimatedHand, null);
    assert.deepEqual(watched.state.players.map(player => player.holeCards), f.server.manager.get(r.roomId).game.players.map(player => player.holeCards));
    assert.deepEqual(watched.state.players[0].coinHistory, historyVisibility === 'all' ? [1] : []);
    const replay = await spectator.request({type:'GET_REPLAY',roomId:r.roomId}, 'REPLAY_DATA');
    if (historyVisibility !== 'all') {
      assert.ok(!replay.events.some(event => event.type === 'COIN_MOVED'));
      assert.ok(replay.events.every(event => !event.payload.coinHistory?.length));
    }
  }
});

test('spectators joining an active game receive every player hand immediately', async t => {
  const f = await fixture(t); const r = await f.room({ spectatorSlots: 1 });
  await f.start(r);
  const spectator = await f.connect();
  const joined = await spectator.request({ type: 'JOIN_ROOM', playerId: 'watcher', role: 'SPECTATOR', roomId: r.roomId }, 'ROOM_STATE');
  const game = f.server.manager.get(r.roomId).game;
  assert.deepEqual(joined.state.players.map(player => player.holeCards), game.players.map(player => player.holeCards));
  assert.deepEqual(joined.state.ownHoleCards, []);
  assert.equal(joined.state.ownEstimatedHand, null);
});

test('four rounds, immutable settlement, rematch votes, and END_GAME close the full menu loop', async t => {
  const f = await fixture(t); const r = await f.room(); await f.start(r);
  let result;
  for (let round = 0; round < 4; round++) result = await f.coinRound(r);
  assert.equal(result.state.phase, 'SETTLEMENT');
  assert.equal(result.state.successCount + result.state.failureCount, 1);
  assert.equal(result.state.result.comparisons.length, 1);
  assert.equal(result.state.seriesHistory.length, 1);
  assert.equal(result.state.seriesHistory[0].round, 1);
  assert.equal(result.state.lifetimeStats.reduce((total, item) => total + item.correct + item.wrong, 0), result.state.players.length * 2);
  assert.ok(result.state.lifetimeStats.every(item => item.correct + item.wrong === 2));
  assert.match((await r.host.request({type:'RETURN_COIN',coin:1,roomId:r.roomId}, 'ERROR')).message, /closed/);
  const vote = await r.host.request({type:'REMATCH',roomId:r.roomId}, 'ROOM_STATE'); await r.guest.next('ROOM_STATE');
  assert.deepEqual(vote.state.rematchConfirmed, ['a']); assert.equal(vote.state.phase, 'SETTLEMENT');
  const rematch = await r.guest.request({type:'REMATCH',roomId:r.roomId}, 'ROOM_STATE'); await r.host.next('ROOM_STATE');
  assert.equal(rematch.state.phase, 'ROUND_1_COINS');
  assert.equal(rematch.state.successCount + rematch.state.failureCount, 1);
  for (let round = 0; round < 4; round++) await f.coinRound(r);
  const ended = await r.host.request({type:'END_GAME',roomId:r.roomId}, 'ROOM_ENDED');
  assert.equal(ended.reason, 'GAME_ENDED'); await r.guest.next('ROOM_ENDED');
  assert.equal(f.server.manager.get(r.roomId), undefined);
  await r.host.request({type:'CREATE_ROOM',playerId:'a'}, 'ROOM_CREATED');
});

test('only the host can update validated room options after GAME_OVER', async t => {
  const f = await fixture(t); const r = await f.room({spectatorSlots:2});
  const game = f.server.manager.get(r.roomId).game = new (require('../src/game').GameRoom)({players:['a','b'], spectatorSlots:2});
  game.phase = 'GAME_OVER'; game.rematchConfirmed.add('a');
  const denied = await r.guest.request({type:'UPDATE_ROOM_OPTIONS',roomId:r.roomId,options:{handCardCount:3}}, 'ERROR');
  assert.match(denied.message, /Only host/);
  const updated = await r.host.request({type:'UPDATE_ROOM_OPTIONS',roomId:r.roomId,options:{handCardCount:3,handUsageRule:'all-hole',historyVisibility:'self',spectatorSlots:4}}, 'ROOM_OPTIONS_UPDATED');
  await r.guest.next('ROOM_OPTIONS_UPDATED');
  assert.deepEqual(updated.state.options, {handCardCount:3,handUsageRule:'all-hole',historyVisibility:'self',includeJokers:false,spectatorSlots:4,seriesLength:3});
  assert.equal(updated.state.successCount, 0); assert.equal(updated.state.failureCount, 0);
  assert.deepEqual(updated.state.rematchConfirmed, []);
  assert.equal(f.server.manager.get(r.roomId).game.handCardCount, 3);
});

test('joker rules, private deals, settlement, and next-game changes synchronize to players and spectators', async t => {
  const f = await fixture(t);
  const options = { handCardCount: 3, handUsageRule: 'all-hole', historyVisibility: 'self', includeJokers: true, spectatorSlots: 1, seriesLength: 3 };
  const host = await f.connect();
  const created = await host.request({ type: 'CREATE_ROOM', playerId: 'a', options }, 'ROOM_CREATED');
  assert.deepEqual(created.state.options, options);
  const roomId = created.roomId;
  const guest = await f.connect();
  const joined = await guest.request({ type: 'JOIN_ROOM', playerId: 'b', roomId }, 'ROOM_STATE');
  assert.deepEqual(joined.state.options, options);
  assert.deepEqual((await host.next('ROOM_STATE')).state.options, options);
  const spectator = await f.connect();
  const watching = await spectator.request({ type: 'JOIN_ROOM', playerId: 'watcher', role: 'SPECTATOR', roomId }, 'ROOM_STATE');
  assert.deepEqual(watching.state.options, options);
  await host.next('ROOM_STATE'); await guest.next('ROOM_STATE');
  const r = { host, guest, roomId };
  const started = await f.start(r); await spectator.next('GAME_STARTED');
  assert.deepEqual(started.state.options, options);
  const room = f.server.manager.get(roomId);
  assert.equal(room.game.deck.length, 48);
  assert.equal(room.game.includeJokers, true);
  // A deterministic visible deal exercises the network privacy boundary and
  // joker resolution without relying on a random chance of drawing a joker.
  room.game.players[0].holeCards = [{ joker: 'red' }, { rank: 14, suit: 'c' }, { rank: 7, suit: 's' }];
  room.game.players[1].holeCards = [{ rank: 2, suit: 'h' }, { rank: 9, suit: 'd' }, { rank: 10, suit: 'c' }];
  room.game.deck = [{ joker: 'black' }, { rank: 14, suit: 'h' }, { rank: 7, suit: 'd' }, { rank: 3, suit: 's' }, { rank: 4, suit: 'c' }];
  room.game.successCount = 2; room.game.failureCount = 2;
  const privateDeal = await host.request({ type: 'MOVE_COIN', roundId: host.roundId, coin: 1, roomId }, 'ROOM_STATE');
  const guestDeal = await guest.next('ROOM_STATE');
  const spectatorDeal = await spectator.next('ROOM_STATE');
  assert.deepEqual(privateDeal.state.ownHoleCards[0], { joker: 'red' });
  assert.ok(!JSON.stringify(guestDeal.state).includes('"joker":"red"'));
  assert.deepEqual(guestDeal.state.finalHands, []);
  assert.deepEqual(guestDeal.state.communityCards, []);
  assert.deepEqual(spectatorDeal.state.players.map(player => player.holeCards), room.game.players.map(player => player.holeCards));
  assert.deepEqual(spectatorDeal.state.finalHands, []);
  assert.deepEqual(spectatorDeal.state.communityCards, []);
  assert.deepEqual(spectatorDeal.state.ownHoleCards, []);
  const flop = await guest.request({ type: 'MOVE_COIN', roundId: guest.roundId, coin: 2, roomId }, 'ROOM_STATE');
  const hostFlop = await host.next('ROOM_STATE');
  const watchedFlop = await spectator.next('ROOM_STATE');
  assert.deepEqual(flop.state.communityCards[0], { joker: 'black' });
  assert.deepEqual(hostFlop.state.communityCards[0], { joker: 'black' });
  assert.deepEqual(watchedFlop.state.communityCards[0], { joker: 'black' });
  assert.ok(hostFlop.state.ownEstimatedHand.cards.some(card => card.joker === 'red' && ['d', 'h'].includes(card.suit)));
  assert.ok(!JSON.stringify(flop.state).includes('"joker":"red"'));
  assert.equal(watchedFlop.state.ownEstimatedHand, null);
  assert.deepEqual(watchedFlop.state.players.map(player => player.coinHistory), [[], []]);
  let final;
  for (let round = 1; round < 4; round++) {
    final = await f.coinRound(r); await spectator.next('ROOM_STATE'); await spectator.next('ROOM_STATE');
  }
  assert.equal(final.state.phase, 'GAME_OVER');
  assert.equal(final.state.finalHands.length, 2);
  assert.equal(final.state.result.comparisons.length, 1);
  const revealed = final.state.finalHands.find(hand => hand.playerId === 'a');
  assert.deepEqual(revealed.holeCards[0], { joker: 'red' });
  assert.ok(revealed.hand.cards.some(card => card.joker === 'red' && ['d', 'h'].includes(card.suit)));
  const denied = await guest.request({ type: 'UPDATE_ROOM_OPTIONS', roomId, options: { includeJokers: false } }, 'ERROR');
  assert.match(denied.message, /Only host/);
  for (const includeJokers of [null, 'false', 0, []]) {
    const invalid = await host.request({ type: 'UPDATE_ROOM_OPTIONS', roomId, options: { includeJokers } }, 'ERROR');
    assert.match(invalid.message, /includeJokers must be a boolean/);
    assert.equal(room.options.includeJokers, true);
    assert.equal(room.game.includeJokers, true);
  }
  const changed = await host.request({ type: 'UPDATE_ROOM_OPTIONS', roomId, options: { includeJokers: false } }, 'ROOM_OPTIONS_UPDATED');
  const peerChanged = await guest.next('ROOM_OPTIONS_UPDATED');
  const watcherChanged = await spectator.next('ROOM_OPTIONS_UPDATED');
  for (const message of [changed, peerChanged, watcherChanged]) {
    assert.deepEqual(message.state.options, { ...options, includeJokers: false });
  }
  assert.equal(room.game.includeJokers, false);
  await host.request({ type: 'REMATCH', roomId }, 'ROOM_STATE'); await guest.next('ROOM_STATE'); await spectator.next('ROOM_STATE');
  const rematch = await guest.request({ type: 'REMATCH', roomId }, 'ROOM_STATE'); await host.next('ROOM_STATE'); await spectator.next('ROOM_STATE');
  assert.equal(rematch.state.phase, 'ROUND_1_COINS');
  assert.equal(room.game.deck.length, 46);
  assert.ok([...room.game.deck, ...room.game.players.flatMap(player => player.holeCards)].every(card => !card.joker));
});

test('room options change in the lobby and between hands, but never during an active hand', async t => {
  const f = await fixture(t); const r = await f.room({spectatorSlots:1});
  const lobby = await r.host.request({type:'UPDATE_ROOM_OPTIONS',roomId:r.roomId,options:{handCardCount:3}}, 'ROOM_OPTIONS_UPDATED');
  assert.equal(lobby.state.options.handCardCount, 3);
  const outsider = await f.connect(); await outsider.request({type:'CREATE_ROOM',playerId:'outsider'}, 'ROOM_CREATED');
  const cross = await outsider.request({type:'UPDATE_ROOM_OPTIONS',roomId:r.roomId,options:{handCardCount:2}}, 'ERROR');
  assert.match(cross.message, /Not a member/);
  const room = f.server.manager.get(r.roomId);
  room.game = new (require('../src/game').GameRoom)({players:['a','b'], spectatorSlots:1, handCardCount:3});
  room.game.phase = 'SETTLEMENT';
  const between = await r.host.request({type:'UPDATE_ROOM_OPTIONS',roomId:r.roomId,options:{handCardCount:2}}, 'ROOM_OPTIONS_UPDATED');
  assert.equal(between.state.options.handCardCount, 2);
  const frozen = await r.host.request({type:'UPDATE_ROOM_OPTIONS',roomId:r.roomId,options:{seriesLength:5}}, 'ERROR');
  assert.match(frozen.message, /between series/);
  room.game.phase = 'ROUND_1_COINS';
  const active = await r.host.request({type:'UPDATE_ROOM_OPTIONS',roomId:r.roomId,options:{handCardCount:3}}, 'ERROR');
  assert.match(active.message, /between hands/);
  room.game.phase = 'GAME_OVER';
  room.spectators.push('watcher');
  const overflow = await r.host.request({type:'UPDATE_ROOM_OPTIONS',roomId:r.roomId,options:{spectatorSlots:0}}, 'ERROR');
  assert.match(overflow.message, /Spectator positions are full/);
});

test('SKIP_COMPARISON is player-only, requires settlement, and broadcasts all votes', async t => {
  const f = await fixture(t); const r = await f.room({spectatorSlots:1});
  const active = await r.host.request({type:'SKIP_COMPARISON',roomId:r.roomId}, 'ERROR');
  assert.match(active.message, /Game has not started/);
  const spectator = await f.connect();
  const roomState = await spectator.request({type:'JOIN_ROOM',playerId:'watcher',role:'SPECTATOR',roomId:r.roomId}, 'ROOM_STATE');
  await r.host.next('ROOM_STATE'); await r.guest.next('ROOM_STATE');
  const game = f.server.manager.get(r.roomId).game = new (require('../src/game').GameRoom)({players:['a','b']});
  game.phase = 'SETTLEMENT'; game.lastResult = {success:true,comparisons:[]};
  const denied = await spectator.request({type:'SKIP_COMPARISON',roomId:r.roomId}, 'ERROR');
  assert.match(denied.message, /Spectators cannot/);
  const first = await r.host.request({type:'SKIP_COMPARISON',roomId:r.roomId}, 'ROOM_STATE'); await r.guest.next('ROOM_STATE');
  assert.deepEqual(first.state.comparisonSkipVotes, ['a']); assert.equal(first.state.comparisonSkip, false);
  const duplicate = await r.host.request({type:'SKIP_COMPARISON',roomId:r.roomId}, 'ROOM_STATE'); await r.guest.next('ROOM_STATE');
  assert.deepEqual(duplicate.state.comparisonSkipVotes, ['a']);
  const complete = await r.guest.request({type:'SKIP_COMPARISON',roomId:r.roomId}, 'ROOM_STATE'); await r.host.next('ROOM_STATE');
  assert.deepEqual(complete.state.comparisonSkipVotes.sort(), ['a','b']); assert.equal(complete.state.comparisonSkip, true);
});

test('protocol heartbeat keeps an idle client alive without game actions', {timeout: 3000}, async t => {
  const f = await fixture(t, {heartbeatIntervalMs: 40});
  const client = await f.connect();
  for (let round = 0; round < 3; round++) await new Promise(resolve => client.ws.once('ping', resolve));
  assert.equal(client.ws.readyState, WebSocket.OPEN);
  const created = await client.request({type:'CREATE_ROOM', playerId:'idle'}, 'ROOM_CREATED');
  assert.equal(created.state.hostId, 'idle');
});

test('heartbeat closes unresponsive connections and releases room membership', {timeout: 3000}, async t => {
  const f = await fixture(t, {heartbeatIntervalMs: 50});
  const client = await f.connect({autoPong:false});
  const closed = new Promise(resolve => client.ws.once('close', resolve));
  const created = await client.request({type:'CREATE_ROOM', playerId:'silent'}, 'ROOM_CREATED');
  const serverPeer = f.server.manager.get(created.roomId).clients.get('silent');
  const serverClosed = new Promise(resolve => serverPeer.once('close', resolve));
  await Promise.all([closed, serverClosed]);
  assert.equal(client.ws.readyState, WebSocket.CLOSED);
  assert.equal(f.server.manager.get(created.roomId), undefined);
});

test('oversized websocket messages close only that connection and server remains usable', {timeout: 3000}, async t => {
  const f = await fixture(t);
  const oversized = await f.connect();
  const closed = new Promise(resolve => oversized.ws.once('close', code => resolve(code)));
  oversized.ws.send('x'.repeat(16 * 1024 + 1));
  assert.equal(await closed, 1009);
  const healthy = await f.connect();
  const created = await healthy.request({type:'CREATE_ROOM', playerId:'healthy'}, 'ROOM_CREATED');
  assert.equal(created.state.hostId, 'healthy');
});

test('the completed hand, its private history and its win survive edits for the next series', async t => {
  const f = await fixture(t);
  const r = await f.room({ handCardCount:3, historyVisibility:'none', seriesLength:1, spectatorSlots:1 });
  const {host,guest,roomId}=r;
  const first = await f.start(r);
  const game = f.server.manager.get(roomId).game;
  // A shared royal flush makes the one-win series deterministic.
  game.players[0].holeCards = [2,3,4].map(rank=>({rank,suit:'c'}));
  game.players[1].holeCards = [5,6,7].map(rank=>({rank,suit:'h'}));
  game.deck = [10,11,12,13,14].map(rank=>({rank,suit:'s'}));
  let final;
  for(let i=0;i<4;i++)final=(await f.coinRound(r)).state;
  assert.equal(final.phase,'GAME_OVER');
  assert.equal(final.successCount,1);
  await guest.request({type:'SKIP_COMPARISON',roomId},'ROOM_STATE');await host.next('ROOM_STATE');
  const options={ seriesLength:5, historyVisibility:'all', handCardCount:2, handUsageRule:'all-hole', spectatorSlots:2 };
  const edited=await host.request({type:'UPDATE_ROOM_OPTIONS',roomId,options},'ROOM_OPTIONS_UPDATED');
  const other=await guest.next('ROOM_OPTIONS_UPDATED');
  const observer=await f.connect();
  const watched=await observer.request({type:'JOIN_ROOM',roomId,role:'SPECTATOR',playerId:'c'},'ROOM_STATE');
  await host.next('ROOM_STATE');await guest.next('ROOM_STATE');
  for(const {state} of [edited, other, watched]){
    assert.deepEqual(state.comparisonSkipVotes,['b']);
    assert.deepEqual(state.handOptions,first.state.handOptions);
    assert.equal(state.options.seriesLength,5);
    assert.deepEqual(state.finalHands,final.finalHands);
    assert.deepEqual(state.result,final.result);
    assert.ok(state.players.every(p=>p.coinHistory.length===0));
  }
  assert.deepEqual(other.state.ownEstimatedHand,final.ownEstimatedHand);
  const later=await f.connect();
  const join={type:'JOIN_ROOM',roomId,role:'SPECTATOR',playerId:'d'};
  await later.request(join,'ERROR');
  await host.request({type:'REMATCH',roomId},'ROOM_STATE');await guest.next('ROOM_STATE');
  const next=await guest.request({type:'REMATCH',roomId},'ROOM_STATE');await host.next('ROOM_STATE');
  assert.equal(next.state.roundId,5);
  assert.deepEqual(next.state.comparisonSkipVotes,[]);
  await later.request(join,'ROOM_STATE');
  await host.next('ROOM_STATE');await guest.next('ROOM_STATE');
  assert.equal(next.state.ownHoleCards.length,2);
  assert.equal(next.state.handOptions.seriesLength,5);
  assert.equal(next.state.handOptions.historyVisibility,'all');
  await f.coinRound(r);
  const replay=await observer.request({type:'GET_REPLAY',roomId},'REPLAY_DATA');
  assert.equal(replay.events.filter(e=>e.type==='COIN_MOVED').length,2);
  assert.deepEqual(replay.events.filter(e=>e.type==='ROUND_COMPLETED').map(e=>e.payload.coinHistory.length),[0,0,0,0,2]);
});

test('delayed takes, returns and stale sources cannot affect a later selection', async t=>{
  const f=await fixture(t), r=await f.room();
  const {host,guest,roomId}=r;
  await f.start(r);
  const first=host.roundId;
  const second=(await f.coinRound(r)).state.roundId;
  for (const roundId of [first,undefined]) {
    const error=await guest.request({type:'MOVE_COIN',roomId,roundId,coin:2},'ERROR');
    assert.match(error.message,/这一轮已经结束/);
  }
  const move=await host.request({type:'MOVE_COIN',roomId,roundId:second,coin:2},'ROOM_STATE');
  await guest.next('ROOM_STATE');
  assert.deepEqual(move.state.players.map(p=>p.currentCoin),[2,null]);
  await guest.request({type:'MOVE_COIN',roomId,roundId:second,coin:2},'ERROR');
  await host.request({type:'RETURN_COIN',roomId,roundId:first,coin:2},'ERROR');
  const returned=await host.request({type:'RETURN_COIN',roomId,roundId:second,coin:2},'ROOM_STATE');
  assert.deepEqual(returned.state.players.map(p=>p.currentCoin),[null,null]);
});

test('a dropped host can recover their cards, coin and chat with a private seat token', async t=>{
  const f=await fixture(t), {host,guest,roomId}=await f.room({spectatorSlots:1});
  const started=await host.request({type:'START_GAME',roomId},'GAME_STARTED');
  const other=await guest.next('GAME_STARTED');
  const {resumeToken,state:{roundId}}=started;
  assert.ok(resumeToken && other.resumeToken && resumeToken!==other.resumeToken);
  assert.ok(!JSON.stringify(other).includes(resumeToken));
  await host.request({type:'MOVE_COIN',roomId,coin:1,roundId},'ROOM_STATE');
  await guest.next('ROOM_STATE');
  host.ws.terminate();
  const paused=await guest.next('ROOM_STATE');
  assert.equal(paused.state.offlinePlayers[0].id,'a');
  assert.ok(paused.state.offlinePlayers[0].remainingMs>290000);
  assert.match((await guest.request({type:'MOVE_COIN',roomId,coin:2,roundId},'ERROR')).message,/重连/);
  await guest.request({type:'SEND_CHAT',roomId,kind:'text',text:'等你回来',clientMessageId:'wait'},'CHAT_MESSAGE');
  const fresh=await f.connect();
  await fresh.request({type:'JOIN_ROOM',playerId:'a',role:'SPECTATOR',roomId},'ERROR');
  const resume={type:'RESUME_ROOM',roomId,playerId:'a',resumeToken};
  await fresh.request({...resume,resumeToken:other.resumeToken},'RESUME_REJECTED');
  const restored=await fresh.request(resume,'ROOM_RESUMED');
  assert.deepEqual(restored.state.ownHoleCards,started.state.ownHoleCards);
  assert.equal(restored.state.players[0].currentCoin,1);
  assert.equal(restored.state.hostId,'a');
  assert.equal(restored.chatHistory.at(-1).text,'等你回来');
  assert.deepEqual((await guest.next('ROOM_STATE')).state.offlinePlayers,[]);
  assert.ok(!JSON.stringify(await guest.request({type:'GET_REPLAY',roomId},'REPLAY_DATA')).includes(resumeToken));
  const refresh=await f.connect();
  await refresh.request(resume,'ROOM_RESUMED');
  await fresh.next('SESSION_REPLACED');
  assert.deepEqual((await guest.next('ROOM_STATE')).state.offlinePlayers,[]);
  const next=await guest.request({type:'MOVE_COIN',roomId,coin:2,roundId},'ROOM_STATE');
  assert.equal(next.state.roundId,roundId+1);
  await refresh.request({type:'LEAVE_ROOM',roomId},'ROOM_LEFT');
  assert.equal((await guest.next('ROOM_ENDED')).reason,'PLAYER_LEFT');
});

test('a reserved seat expires and the rest of the room receives an explanation', async t=>{
  const f=await fixture(t,{reconnectGraceMs:80}),r=await f.room();
  const {resumeToken}=await f.start(r);
  r.host.ws.terminate();
  assert.equal((await r.guest.next('ROOM_ENDED')).reason,'RECONNECT_TIMEOUT');
  assert.equal(f.server.manager.rooms.has(r.roomId),false);
  const late=await f.connect();
  await late.request({type:'RESUME_ROOM',roomId:r.roomId,playerId:'a',resumeToken},'RESUME_REJECTED');
});

test('bots wait for every human and reset the readiness gate after a street change or disconnect',async t=>{
  const f=await fixture(t,{botOptions:{coinDelayMs:60000}});
  const r=await f.room({spectatorSlots:1}), {host,guest,roomId}=r;
  const spectator=await f.connect();
  await spectator.request({type:'JOIN_ROOM',roomId,playerId:'watch',role:'SPECTATOR'},'ROOM_STATE');
  await host.next('ROOM_STATE');await guest.next('ROOM_STATE');
  await host.request({type:'ADD_BOT',roomId},'ROOM_STATE');await guest.next('ROOM_STATE');
  await f.start(r);
  assert.equal((await spectator.next('GAME_STARTED')).resumeToken,undefined);
  const room=f.server.manager.get(roomId), driver=room.botDriver;
  const ready=async(player,roundId)=>{
    player.ws.send(JSON.stringify({type:'ROUND_READY',roomId,roundId}));
    await player.request({type:'GET_REPLAY',roomId},'REPLAY_DATA');
  };
  assert.equal(driver.timers.size,0);
  await ready(host,1);await ready(host,1);await ready(guest,2);
  assert.equal(driver.timers.size,0);
  await ready(guest,1);
  assert.equal(driver.timers.size,1);
  room.game.moveCoin(3,room.bots[0]);
  await f.coinRound(r);
  assert.equal(driver.timers.size,0);
  await ready(host,2);await ready(guest,1);
  assert.equal(driver.timers.size,0);
  await ready(guest,2);
  assert.equal(driver.timers.size,1);
  guest.ws.terminate();await host.next('ROOM_STATE');
  assert.equal(driver.timers.size,0);
});

test('when two players disconnect the first returning player cannot resume play alone',async t=>{
  const f=await fixture(t), {host,guest,roomId}=await f.room();
  const a=await host.request({type:'START_GAME',roomId},'GAME_STARTED');
  const b=await guest.next('GAME_STARTED');
  host.ws.terminate();await guest.next('ROOM_STATE');
  const closed=new Promise(resolve=>f.server.manager.get(roomId).clients.get('b').once('close',resolve));
  guest.ws.terminate();await closed;
  const fresh=await f.connect();
  const restored=await fresh.request({type:'RESUME_ROOM',roomId,playerId:'a',resumeToken:a.resumeToken},'ROOM_RESUMED');
  assert.deepEqual(restored.state.offlinePlayers.map(p=>p.id),['b']);
  const move={type:'MOVE_COIN',coin:1,roomId,roundId:a.state.roundId};
  await fresh.request(move,'ERROR');
  const returned=await f.connect();
  await returned.request({type:'RESUME_ROOM',roomId,playerId:'b',resumeToken:b.resumeToken},'ROOM_RESUMED');
  assert.deepEqual((await fresh.next('ROOM_STATE')).state.offlinePlayers,[]);
  assert.equal((await fresh.request(move,'ROOM_STATE')).state.players[0].currentCoin,1);
});

for (const visibility of ['all','self','none']) {
  test('last-hand replay respects ' + visibility + ' across rule changes and never includes live cards', async t => {
    const f = await fixture(t);
    const r = await f.room({historyVisibility:visibility, spectatorSlots:1, handCardCount:3, seriesLength:1});
    const {host,guest,roomId} = r;
    const request = {type:'GET_LAST_HAND',roomId};
    const watch = await f.connect();
    assert.match((await watch.request(request,'ERROR')).message,/Not a member/);
    await watch.request({type:'JOIN_ROOM',roomId,role:'SPECTATOR',playerId:'s'},'ROOM_STATE');
    await host.next('ROOM_STATE'); await guest.next('ROOM_STATE');
    await f.start(r);
    assert.equal((await host.request(request,'LAST_HAND')).hand,null);
    let result;
    for (let i=0;i<4;i++) result = (await f.coinRound(r)).state;
    assert.equal(result.lastHandId,4);
    assert.equal(result.phase,'GAME_OVER');
    const after = {historyVisibility:visibility === 'all' ? 'none' : 'all', handCardCount:2};
    await host.request({type:'UPDATE_ROOM_OPTIONS',roomId,options:after},'ROOM_OPTIONS_UPDATED');
    await guest.next('ROOM_OPTIONS_UPDATED');
    await host.request({type:'REMATCH',roomId},'ROOM_STATE'); await guest.next('ROOM_STATE');
    await guest.request({type:'REMATCH',roomId},'ROOM_STATE');
    const live = (await host.next('ROOM_STATE')).state;
    assert.equal(live.roundId,5);
    assert.equal(live.lastHandId,4);
    assert.equal(live.ownHoleCards.length,2);
    assert.deepEqual(live.finalHands,[]);
    for (const [member,id] of [[host,'a'],[guest,'b'],[watch,'s']]) {
      const reply = await member.request(request,'LAST_HAND');
      assert.equal(reply.roomId,roomId);
      const {hand} = reply;
      assert.equal(hand.roundId,4);
      assert.equal(hand.handOptions.historyVisibility,visibility);
      assert.deepEqual(hand.communityCards,result.communityCards);
      assert.deepEqual(hand.finalHands,result.finalHands);
      assert.deepEqual(hand.result,result.result);
      assert.equal(hand.successCount+hand.failureCount,1);
      for (const p of hand.players) {
        const allowed = visibility==='all'||(visibility==='self'&&p.id===id);
        assert.deepEqual(p.coinHistory,allowed ? Array(4).fill(p.id==='a'?1:2) : []);
      }
      if (visibility === 'all') {
        assert.equal(hand.roundActions.length, 4);
        assert.ok(hand.roundActions.every(round => round.length === 2));
      } else {
        assert.deepEqual(hand.roundActions, []);
      }
      assert.doesNotMatch(JSON.stringify(reply),/resumeToken|isBot|privateMark|guessBook/);
    }
    for(let i=0;i<4;i++) result = (await f.coinRound(r)).state;
    const latest = (await host.request(request,'LAST_HAND')).hand;
    assert.equal(latest.roundId,8);
    assert.deepEqual(latest.finalHands,result.finalHands);
    assert.equal(latest.handOptions.historyVisibility,after.historyVisibility);
  });
}
