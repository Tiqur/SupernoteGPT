const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { DatabaseSync } = require('node:sqlite');
const { buildSync } = require('../cloudflare-relay/node_modules/esbuild');
const workerCode = buildSync({ entryPoints: [require.resolve('../cloudflare-relay/src/index.ts')],
  bundle: true, format: 'cjs', write: false }).outputFiles[0].text;
const source = fs.readFileSync(require.resolve('../userscript/supernote-gpt-relay.user.js'), 'utf8');
const part = (from, to) => source.slice(source.indexOf(from), source.indexOf(to, source.indexOf(from)));
const token = 'fixture-secret';
const flush = () => new Promise(resolve => setImmediate(resolve));

// Run the real polling loop against the actual Worker + room. Virtual time
// lets us drop callbacks without slowing down the regression suite.
function setup(t) {
  let now = 0, next = 0;
  const timers = new Map();
  const clock = {
    Date: class extends Date { static now() { return 1_800_000_000_000 + now; } },
    setTimeout(fn, delay) { timers.set(++next, { at: now + delay, fn }); return next; },
    clearTimeout(id) { timers.delete(id); },
  };
  async function advance(ms = 0) {
    const end = now + ms;
    await flush();
    while (true) {
      const [id, timer] = [...timers].sort((a, b) => a[1].at - b[1].at)[0] || [];
      if (!timer || timer.at > end) break;
      timers.delete(id);
      now = timer.at;
      timer.fn();
      await flush();
    }
    now = end;
  }
  const context = { ...clock, module: { exports: {} }, URL, Response, Request, crypto };
  vm.runInNewContext(workerCode, context);
  const { default: worker, RelayRoom } = context.module.exports;
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const room = new RelayRoom({ getWebSockets: () => [], storage: { getAlarm: async () => 1,
    sql: { exec(query, ...args) {
      const stmt = db.prepare(query);
      return query.startsWith('SELECT') ? { one: () => stmt.get(...args) } : { rowsWritten: stmt.run(...args).changes };
    } } } });
  const env = { RELAY_TOKEN: token, RELAY_ROOM: { idFromName: x => x, get: () => room } };
  const call = (path, body, auth = token) => worker.fetch(new Request(new URL(path, 'https://fixture.test'), {
    method: path.startsWith('/events') ? 'GET' : 'POST', headers: { Authorization: `Bearer ${auth}` },
    body: body && JSON.stringify(body),
  }), env);
  const send = (pageNum, type = 'attach') => call('/send', { pageNum, type, noteName: 'private notebook',
    captureId: `capture-test-${pageNum}`, pagePngBase64: 'A'.repeat(199 * 1024) });
  const events = async () => (await call('/events')).json();
  const attempts = [], uploads = [], pending = [], states = [], clicks = [];
  const faults = [];
  const input = { dispatchEvent(event) { if (event.type === 'change') uploads.push(input.files); } };
  const form = { querySelectorAll: () => uploads.map((_, i) => ({ complete: true, naturalWidth: 1, src: `blob:${i}` })) };
  const composer = { isConnected: true, closest: () => form };
  const tab = vm.createContext({ ...clock, URL, crypto, performance, Blob, File, atob, Event, queueMicrotask,
    polling: null, room: 'fixture', receiverFocusRevision: 0, location: { pathname: '/c/test', search: '' },
    document: { visibilityState: 'visible', hasFocus: () => true }, busy: false, previewUrls: [], queuedPages: new Map(),
    ui: { connectBtn: {}, relayLog: {}, dryRun: { checked: false }, previewImg: {}, frames: {}, cropFrame: {},
      cropImg: { removeAttribute() {} }, previewMeta: {} },
    annotationsEnabled: false, annotationRevision: 0, includeFullPage: true, releaseReview: null,
    DataTransfer: class { files = []; items = { add: file => this.files.push(file) }; },
    setStatus: (_, tone, label) => states.push(label), renderQueue() {}, renderHistory() {},
    findComposer: () => composer, getDraftText: () => '', findUploadInput: () => input,
    findSendButton: () => ({ click: () => clicks.push(now) }), isEnabled: () => true,
    waitForCondition: check => new Promise(resolve => {
      check(); // Start the upload readiness window before advancing virtual time.
      pending.push(() => resolve(check()));
    }),
    GM_xmlhttpRequest(options) {
      const path = new URL(options.url).pathname;
      attempts.push(path);
      const fault = faults[0]?.path === path ? faults.shift() : null;
      call(options.url).then(async res => {
        let responseText = await res.text();
        if (fault?.drop) return;
        if (fault?.cut) responseText = responseText.slice(0, -1);
        options.onload({ status: res.status, responseText });
      });
      return { abort: () => options.onabort() };
    },
  });
  vm.runInContext(part('  const sendHistory', '  function renderHistory') +
    part('  function receiveRelayMessage', '  async function cropAndLabelQuestion') +
    part('  async function handleIncomingAsk', '  // WebSocket Connection Management') +
    part('  function stopPolling', '  function disconnect'), tab);
  t.after(() => { tab.stopPolling(); tab.previewUrls.forEach(url => URL.revokeObjectURL(url)); });
  const start = async () => { tab.connectPolling(`wss://fixture.test/ws?token=${token}`); await advance(); };
  return { call, send, events, start, advance, attempts, faults, states, tab, pending, uploads, clicks };
}

test('two 199 KiB captures 21 seconds apart survive a missing foreground callback', async t => {
  const r = setup(t);
  r.faults.push({ path: '/listen', drop: true });
  await r.start();
  assert.equal((await r.send(1)).status, 202);
  await r.advance(21000);
  assert.equal((await r.send(2)).status, 202);
  await r.advance(5000);
  assert.equal(r.states.at(-1), 'Reconnecting');
  await r.advance(1000);
  assert.equal(r.uploads.length, 1);
  r.pending.shift()();
  await r.advance();
  assert.equal(r.uploads.length, 2);
  assert.equal((await r.events()).queued, 0);
  assert.deepEqual((await r.events()).events.filter(e => e.event === 'acked').map(e => e.deliveryId), ['capture-test-1', 'capture-test-2']);
});

test('truncation retries on lease expiry and lost ACK response never duplicates a draft attachment', async t => {
  const r = setup(t);
  r.faults.push({ path: '/listen', cut: true }, { path: '/ack', drop: true });
  await r.start();
  await r.send(1);
  await r.advance(11999);
  assert.equal(r.uploads.length, 0);
  assert.equal((await r.events()).queued, 1);
  await r.advance(1);
  assert.equal((await r.events()).queued, 0);
  await r.advance(6000);
  assert.equal(r.attempts.filter(p => p === '/ack').length, 2);
  assert.equal(r.uploads.length, 1);
  assert.match(r.tab.ui.relayLog.textContent, /parse-error/);
  assert.doesNotMatch(r.tab.ui.relayLog.textContent, /fixture-secret|private notebook|AAAAA/);
});

test('burst drains in order through a busy composer, full queue refuses rather than overwrites', async t => {
  const r = setup(t);
  for (let n = 1; n <= 5; n++) assert.equal((await r.send(n)).status, 202);
  assert.equal((await r.send(6)).status, 429);
  await r.start();
  for (let n = 1; n <= 5; n++) {
    assert.equal(r.uploads.length, n);
    assert.equal(r.pending.length, 1);
    r.pending.shift()();
    await r.advance();
  }
  assert.equal((await r.send(6)).status, 202);
  await r.advance();
  assert.equal(r.uploads.length, 6);
  assert.doesNotMatch(r.tab.ui.relayLog.textContent, /Busy/);
});

test('reclaim closes old listener, only lease owner can ACK, events are private and redacted', async t => {
  const r = setup(t);
  const owner = '?receiver=test-receiver-a';
  await r.call('/claim' + owner);
  const old = r.call('/listen' + owner + '&ack=1');
  await r.call('/claim' + owner);
  assert.equal((await old).status, 204);
  await r.send(1);
  const msg = await (await r.call('/listen' + owner + '&ack=1')).json();
  assert.equal(msg.attempt, 1);
  await r.call('/claim?receiver=test-receiver-b');
  assert.equal((await r.call('/ack' + owner + '&id=' + msg.deliveryId)).status, 409);
  assert.equal((await r.call('/ack?receiver=test-receiver-b&id=' + msg.deliveryId)).status, 409);
  assert.equal((await r.call('/events', null, 'no')).status, 401);
  assert.doesNotMatch(JSON.stringify(await r.events()), /fixture-secret|private notebook|AAAAA/);
  await r.advance(180000);
  assert.equal((await r.events()).queued, 0);
  assert.equal((await r.events()).events.at(-1).event, 'expired');
});

test('fresh lasso auto-sends once after a lost ACK response; recovered old lasso requires review', async t => {
  const r = setup(t);
  r.faults.push({ path: '/ack', drop: true });
  await r.start();
  await r.send(1, 'ask');
  await r.advance(7000);
  r.pending.shift()();
  await r.advance();
  assert.equal(r.clicks.length, 1);
  r.tab.stopPolling();
  await r.send(2, 'ask');
  await r.advance(16000);
  await r.start();
  await r.advance(1000);
  r.pending.shift()();
  await r.advance();
  assert.equal(r.uploads.length, 2);
  assert.equal(r.clicks.length, 1);
  assert.equal(r.states.at(-1), 'Check draft');
});
