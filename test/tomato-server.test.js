const test = require('node:test');
const assert = require('node:assert/strict');
const WebSocket = require('ws');
const { createServer } = require('../src/server');

async function fixture(t, options = {}) {
  const server = createServer(options);
  const address = await server.listen();
  t.after(() => server.close());
  const connect = async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${address.port}`);
    const pending = [], queue = [];
    ws.on('message', raw => {
      const event = JSON.parse(raw.toString());
      const index = pending.findIndex(waiter => waiter.type === event.type);
      if (index < 0) return queue.push(event);
      const waiter = pending.splice(index, 1)[0];
      clearTimeout(waiter.timer);
      waiter.resolve(event);
    });
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    const next = type => {
      const index = queue.findIndex(event => event.type === type);
      if (index >= 0) return Promise.resolve(queue.splice(index, 1)[0]);
      return new Promise((resolve, reject) => {
        const waiter = { type, resolve };
        waiter.timer = setTimeout(() => {
          pending.splice(pending.indexOf(waiter), 1);
          reject(new Error(`Timed out waiting for ${type}`));
        }, 1000);
        pending.push(waiter);
      });
    };
    return { ws, queue, next, request(payload, type) { const response = next(type); ws.send(JSON.stringify(payload)); return response; } };
  };
  const room = async (name, roomOptions = {}) => {
    const host = await connect();
    const created = await host.request({ type: 'CREATE_ROOM', playerId: name, options: roomOptions }, 'ROOM_CREATED');
    return { roomId: created.roomId, members: [host], host };
  };
  const join = async (room, id, role = 'PLAYER') => {
    const client = await connect();
    const joined = client.request({ type: 'JOIN_ROOM', roomId: room.roomId, playerId: id, role }, 'ROOM_STATE');
    for (const member of room.members) await member.next('ROOM_STATE');
    await joined;
    room.members.push(client);
    return client;
  };
  return { server, connect, room, join };
}

test('THROW_TOMATO broadcasts one transient action to every member in the room', async t => {
  const f = await fixture(t);
  const room = await f.room('alice', { spectatorSlots: 1 });
  const bob = await f.join(room, 'bob');
  const watcher = await f.join(room, 'watcher', 'SPECTATOR');
  const elsewhere = await f.room('other');

  room.host.ws.send(JSON.stringify({
    type: 'THROW_TOMATO', roomId: room.roomId, targetPlayerId: 'bob',
    fromPlayerId: 'forged', timestamp: 1, actionId: 'forged'
  }));
  const [hostEvent, bobEvent, watcherEvent] = await Promise.all([
    room.host.next('TOMATO_THROW'), bob.next('TOMATO_THROW'), watcher.next('TOMATO_THROW')
  ]);
  assert.deepEqual(hostEvent, bobEvent);
  assert.deepEqual(hostEvent, watcherEvent);
  assert.equal(hostEvent.roomId, room.roomId);
  assert.deepEqual(Object.keys(hostEvent.action).sort(), ['actionId', 'fromPlayerId', 'timestamp', 'toPlayerId'].sort());
  assert.match(hostEvent.action.actionId, /^tomato-[0-9a-f]{18}$/);
  assert.equal(hostEvent.action.fromPlayerId, 'alice');
  assert.equal(hostEvent.action.toPlayerId, 'bob');
  assert.equal(typeof hostEvent.action.timestamp, 'number');
  assert.ok(hostEvent.action.timestamp > 0);
  assert.equal(room.host.queue.some(event => event.type === 'ROOM_STATE'), false, 'tomato does not enqueue a game snapshot');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(elsewhere.host.queue.some(event => event.type === 'TOMATO_THROW'), false, 'tomato is room scoped');
});

test('players can throw only at a current player while spectators are rejected', async t => {
  const f = await fixture(t);
  const room = await f.room('alice', { spectatorSlots: 1 });
  const bob = await f.join(room, 'bob');
  const watcher = await f.join(room, 'watcher', 'SPECTATOR');

  const send = (client, payload, type = 'TOMATO_THROW') => client.request({ type: 'THROW_TOMATO', roomId: room.roomId, ...payload }, type);
  const spectatorError = await send(watcher, { targetPlayerId: 'bob' }, 'TOMATO_ERROR');
  assert.equal(spectatorError.code, 'TOMATO_SPECTATOR');
  assert.equal(Object.hasOwn(spectatorError, 'state'), false);
  room.host.ws.send(JSON.stringify({ type: 'THROW_TOMATO', roomId: room.roomId, targetPlayerId: 'bob', fromPlayerId: 'forged' }));
  const [hostEvent] = await Promise.all([room.host.next('TOMATO_THROW'), bob.next('TOMATO_THROW'), watcher.next('TOMATO_THROW')]);
  assert.equal(hostEvent.action.fromPlayerId, 'alice');

  for (const [client, payload, code] of [
    [room.host, { targetPlayerId: 'alice' }, 'TOMATO_SELF_TARGET'],
    [room.host, { targetPlayerId: 'watcher' }, 'TOMATO_UNKNOWN_TARGET'],
    [room.host, { targetPlayerId: 'missing' }, 'TOMATO_UNKNOWN_TARGET'],
    [bob, { targetPlayerId: 'alice', roomId: 'FOREIGN' }, 'TOMATO_ROOM_NOT_FOUND']
  ]) {
    const error = await send(client, payload, 'TOMATO_ERROR');
    assert.equal(error.code, code);
    assert.equal(Object.hasOwn(error, 'state'), false);
  }

  const outsider = await f.connect();
  const error = await outsider.request({ type: 'THROW_TOMATO', roomId: room.roomId, targetPlayerId: 'bob' }, 'TOMATO_ERROR');
  assert.equal(error.code, 'TOMATO_NOT_MEMBER');
});

test('tomato throws have no cooldown and every click is broadcast', async t => {
  const f = await fixture(t);
  const room = await f.room('alice');
  const bob = await f.join(room, 'bob');
  for (let index = 0; index < 8; index += 1) {
    room.host.ws.send(JSON.stringify({ type: 'THROW_TOMATO', roomId: room.roomId, targetPlayerId: 'bob' }));
  }
  const ids = new Set();
  for (let index = 0; index < 8; index += 1) {
    const [hostEvent, bobEvent] = await Promise.all([room.host.next('TOMATO_THROW'), bob.next('TOMATO_THROW')]);
    assert.equal(hostEvent.action.actionId, bobEvent.action.actionId);
    assert.equal(hostEvent.action.toPlayerId, 'bob');
    ids.add(hostEvent.action.actionId);
  }
  assert.equal(ids.size, 8, 'every click is a distinct action');
  assert.equal(room.host.queue.some(event => event.type === 'TOMATO_ERROR'), false);
});


test('seat actions reach exactly one room and use the authenticated sender', async t => {
  const f = await fixture(t);
  const room = await f.room('alice', { spectatorSlots: 1 });
  const bob = await f.join(room, 'bob');
  const watcher = await f.join(room, 'yo', 'SPECTATOR');
  const elsewhere = await f.room('other');
  const payload = { type: 'SEAT_ACTION', roomId: room.roomId, targetPlayerId: 'bob', fromPlayerId: 'forged' };
  const ids = new Set();
  for (const kind of ['cappuccino', 'egg', 'slipper']) {
    const [sent, hit, seen] = await Promise.all([
      room.host.request({ ...payload, kind }, 'SEAT_ACTION'),
      bob.next('SEAT_ACTION'),
      watcher.next('SEAT_ACTION')
    ]);
    assert.deepEqual(hit, sent);
    assert.deepEqual(seen, sent);
    assert.equal(sent.action.fromPlayerId, 'alice');
    assert.equal(sent.action.toPlayerId, 'bob');
    assert.equal(sent.action.kind, kind);
    assert.ok(sent.action.actionId);
    ids.add(sent.action.actionId);
  }
  assert.equal(ids.size, 3);
  for (const [sender, kind, targetPlayerId, code] of [
    [watcher, 'egg', 'bob', 'SPECTATOR'],
    [room.host, 'slipper', 'alice', 'SELF_TARGET'],
    [room.host, 'egg', 'yo', 'UNKNOWN_TARGET'],
    [room.host, 'cappuccino', 'other', 'UNKNOWN_TARGET'],
    [room.host, '__proto__', 'bob', 'INVALID_KIND'],
    [room.host, 'unknown', 'bob', 'INVALID_KIND']
  ]) {
    const err = await sender.request({ ...payload, kind, targetPlayerId }, 'SEAT_ACTION_ERROR');
    assert.equal(err.code, 'SEAT_ACTION_' + code);
    assert.equal(Object.hasOwn(err, 'state'), false);
  }
  for (const client of [elsewhere.host, room.host, bob, watcher]) {
    assert.equal(client.queue.some(msg => ['SEAT_ACTION', 'ROOM_STATE'].includes(msg.type)), false);
  }
});
