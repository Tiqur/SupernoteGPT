const assert = require('node:assert/strict');
const { test } = require('node:test');
const vm = require('node:vm');
const { buildSync } = require('../cloudflare-relay/node_modules/esbuild');
const source = buildSync({ entryPoints: [require.resolve('../supernote-plugin/src/network.ts')],
  bundle: true, format: 'cjs', write: false }).outputFiles[0].text;
const config = { relayUrl: 'https://relay.example', room: 'private-room', token: 'private-token' };

function fixture(reply) {
  const requests = [], timers = new Set();
  class XHR {
    open(method, url) { this.method = method; this.url = url; }
    setRequestHeader(key, value) { this[key] = value; }
    send(body) { this.body = body; requests.push(this); reply(this); }
    abort() { this.onabort(); }
    fail(text) { this.responseText = text; this.onerror(); }
    respond(status, text) { this.status = status; this.responseText = text; this.onload(); }
  }
  const context = { module: { exports: {} }, XMLHttpRequest: XHR,
    setTimeout(fn, ms) { const timer = { fn, ms }; timers.add(timer); return timer; },
    clearTimeout(timer) { timers.delete(timer); } };
  vm.runInNewContext(source, context);
  return { ...context.module.exports, requests, fire(ms) { [...timers].find(t => t.ms === ms).fn(); } };
}

test('Manta: stalled upload probes during the stall, with no note, token, room or retry', async () => {
  const f = fixture(xhr => {
    if (xhr.url.startsWith('http:')) xhr.respond(200, '<html>Login</html>');
    else if (!xhr.url.includes('/send')) xhr.fail('Certificate rejected private-token');
  });
  const pending = f.upload(config, 'private-image', 'Capture');
  f.fire(8000);
  await new Promise(resolve => setImmediate(resolve));
  assert.match(f.logLines.join(' '), /Possible Wi-Fi login/);
  assert.match(f.logLines.join(' '), /certificate rejected/);
  f.fire(60000);
  await assert.rejects(pending, /timeout/);
  assert.equal(f.requests.length, 5);
  const outgoing = f.requests.slice(1).map(({ responseText, ...request }) => request);
  assert.doesNotMatch(JSON.stringify(outgoing) + f.logLines.join(' '), /private-/);
});

test('Manta: DNS failure limited to relay is distinct from a failed internet check', async () => {
  const f = fixture(xhr => xhr.url.includes('relay.example') ? xhr.fail('Unable to resolve host') : xhr.respond(204, ''));
  await f.checkNetwork(config);
  assert.match(f.logLines.join(' '), /Internet works; relay check failed/);
  assert.match(f.logLines.join(' '), /DNS lookup failed/);
});

test('Manta: a normal capture only contacts the relay, and cannot mistake portal HTML for success', async () => {
  const f = fixture(xhr => xhr.respond(202, '{"ok":true,"queued":true}'));
  assert.equal((await f.upload(config, 'image', 'Capture')).queued, true);
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].Authorization, 'Bearer private-token');
  const portal = fixture(xhr => xhr.respond(200, '<html>Login</html>'));
  await assert.rejects(portal.upload(config, 'image', 'Capture'), /not JSON/);
});
