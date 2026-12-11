const assert = require('node:assert/strict');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const vm = require('node:vm');
const { buildSync } = require('../cloudflare-relay/node_modules/esbuild');

test('relay accepts matched marks once and isolates replies by room and capture', async () => {
  const { outputFiles } = buildSync({
    entryPoints: [path.join(__dirname, '../cloudflare-relay/src/index.ts')],
    bundle: true, format: 'cjs', write: false,
  });
  const context = { module: { exports: {} }, URL, Response, Request, crypto: globalThis.crypto };
  vm.runInNewContext(outputFiles[0].text, context);
  const { default: worker, RelayRoom } = context.module.exports;
  const rooms = new Map();
  const env = { RELAY_TOKEN: 'test-secret', RELAY_ROOM: {
    idFromName: name => name,
    get(name) {
      if (!rooms.has(name)) {
        const db = new DatabaseSync(':memory:');
        let alarm = null;
        const room = new RelayRoom({ getWebSockets: () => [], storage: {
          getAlarm: async () => alarm, setAlarm: async time => { alarm = time; },
          sql: { exec(query, ...args) {
            const statement = db.prepare(query);
            if (/^SELECT /i.test(query)) return { toArray: () => statement.all(...args), one: () => statement.get(...args) };
            return { rowsWritten: statement.run(...args).changes };
          } },
        } });
        rooms.set(name, { db, room });
      }
      return rooms.get(name).room;
    },
  } };
  const captureId = 'reply-fixture-abcd';
  const replyPath = `/reply?room=test&captureId=${captureId}`;
  const request = (fragment, body, token = 'test-secret') => worker.fetch(new Request(`http://localhost${fragment}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), env);
  const marks = [{ kind: 'outline', box: [0.1, 0.2, 0.3, 0.4], text: 'Check the sign.' }];
  try {
    assert.equal((await request(replyPath, { marks })).status, 404);
    assert.equal((await request('/send?room=test', { type: 'attach', captureId, pagePngBase64: 'aQ==' })).status, 202);
    const poll = await request('/poll?room=test', {});
    assert.equal((await poll.json()).captureId, captureId);
    assert.equal((await request(replyPath)).status, 204);
    assert.equal((await request(replyPath, { marks }, 'bad')).status, 401);
    assert.equal((await request(replyPath, { marks: [{ ...marks[0], box: [0, 0, 2, 1] }] })).status, 400);
    assert.equal((await request(replyPath, { marks })).status, 200);
    assert.equal((await request(replyPath, { marks })).status, 200);
    assert.equal((await request(replyPath, { marks: [] })).status, 409);
    assert.equal((await request(replyPath.replace('room=test', 'room=other'))).status, 404);
    const fetched = await request(replyPath);
    assert.equal(fetched.headers.get('Cache-Control'), 'no-store');
    assert.deepEqual(await fetched.json(), { captureId, marks });
    for (const payload of [{ type: 'attach' }, { type: 'attach', captureId: 'bad' }, { type: 'ask' }, {}]) {
      assert.equal((await request('/send?room=test', { ...payload, pagePngBase64: 'aQ==' })).status, 202);
      const envelope = await (await request('/poll?room=test', {})).json();
      assert.equal(envelope.type, payload.type || 'ask');
      assert.match(envelope.captureId, /^[a-z0-9-]{12,64}$/);
      assert.equal((await request(`/reply?room=test&captureId=${envelope.captureId}`, { marks })).status, 200);
    }
    assert.equal((await request('/send?room=test', { type: 'page', pagePngBase64: 'aQ==' })).status, 202);
    assert.equal((await (await request('/poll?room=test', {})).json()).captureId, undefined);
    const fallbackId = 'browser-fallback-123';
    const fallbackPath = `/reply-capture?room=test&captureId=${fallbackId}`;
    assert.equal((await request(fallbackPath, {}, 'invalid')).status, 401);
    assert.equal((await request(fallbackPath, {})).status, 201);
    assert.equal((await request(`/reply?room=test&captureId=${fallbackId}`, { marks })).status, 200);
    const { db, room } = rooms.get('test');
    db.exec('UPDATE annotation_replies SET expires = 0');
    assert.equal((await request(replyPath)).status, 404);
    await room.alarm();
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM annotation_replies').get().count, 0);
  } finally { for (const { db } of rooms.values()) db.close(); }
});
