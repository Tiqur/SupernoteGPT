const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../userscript/supernote-gpt-relay.user.js'), 'utf8');
const pollingCode = source.slice(source.indexOf('  function stopPolling()'), source.indexOf('  function disconnect()'));

function harness() {
  const timers = new Map();
  const requests = [];
  const messages = [];
  let timerId = 0;
  const context = vm.createContext({
    URL, polling: null, room: 'test', ui: { connectBtn: {} }, setStatus() {},
    receiveRelayMessage: (payload) => messages.push(payload),
    setTimeout(fn, delay) { timers.set(++timerId, { fn, delay }); return timerId; },
    clearTimeout: (id) => timers.delete(id),
    GM_xmlhttpRequest(options) {
      const request = { options, aborted: false };
      requests.push(request);
      return { abort() { request.aborted = true; } };
    },
  });
  vm.runInContext(pollingCode, context);
  context.connectPolling('wss://relay.example/ws?room=test&token=example');
  return {
    requests, messages, timers,
    stop: () => context.stopPolling(),
    respond(status, body) { requests.at(-1).options.onload({ status, responseText: JSON.stringify(body) }); },
    next(delay) {
      assert.equal(timers.size, 1);
      const [id, timer] = timers.entries().next().value;
      assert.equal(timer.delay, delay);
      timers.delete(id);
      timer.fn();
    },
  };
}

test('poll drains six pages and an ask without an idle gap between items', () => {
  const relay = harness();
  for (let i = 1; i <= 6; i++) {
    relay.respond(200, { type: 'page', pageNum: i });
    relay.next(0);
  }
  relay.respond(200, { type: 'ask', pageNum: 8 });
  relay.next(0);
  relay.respond(204);
  assert.deepEqual(relay.messages.map((message) => message.pageNum), [1, 2, 3, 4, 5, 6, 8]);
  relay.next(2500);
});

test('poll delays after server errors and ignores a response after disconnect', () => {
  const relay = harness();
  relay.respond(500);
  relay.next(5000);
  relay.stop();
  assert.equal(relay.requests.at(-1).aborted, true);
  relay.respond(200, { type: 'ask' });
  assert.equal(relay.messages.length, 0);
  assert.equal(relay.timers.size, 0);
});
