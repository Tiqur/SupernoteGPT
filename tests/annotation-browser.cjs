// Run separately: node tests/annotation-browser.cjs [Firefox executable]
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');

const dir = fs.mkdtempSync(path.join(fs.existsSync('/tmp/opencode') ? '/tmp/opencode' : os.tmpdir(), 'manta-browser-'));
const source = fs.readFileSync(path.join(__dirname, '../userscript/supernote-gpt-relay.user.js'), 'utf8');
const functions = source.slice(source.indexOf('  const draftReviews'), source.indexOf('  // WebSocket Connection Management'));
const html = `<!doctype html><meta charset="utf-8"><style>
body { background:#171920;color:white;font:16px sans-serif }
article { width:520px;margin:20px auto }
[data-code-block] { overflow:clip;display:flex }
pre { overflow:auto }
</style><main>
<article data-testid="conversation-turn-1"><p id="unrelated">First explanation of this same box.</p></article>
<article data-testid="conversation-turn-2"><div data-message-author-role="assistant"><div class="markdown">
  <div data-client-defined-widget="code_block"><div data-code-block><pre><code>Annotation fixture</code></pre></div></div>
  <p id="first">First <strong>explanation of this</strong> same box.</p>
  <p id="second"></p>
</div></div></article>
<textarea id="draft"></textarea><output id="result"></output>
</main><script src="fixture.js"></script>`;
const exercise = `
function findComposer() { return document.querySelector('#draft'); }
function getDraftText(composer) { return composer.value; }
function setComposerText(composer, text) { composer.value = text; }
function check(value, message) { if (!value) throw new Error(message); }
async function run() {
  const id = 'browser-fixture-123';
  const marks = parseAnnotationText(JSON.stringify({ captureId: id, marks: [
    { kind:'outline', category:'hint', box:[.1,.18,.4,.3], text:'Explain this term', refs:['First explanation of this same box.', 'A second explanation of the same box.'] },
    { kind:'underline', category:'key', box:[.2,.5,.6,.6], text:'Unlinked mark' },
  ] }), id);
  const items = marks.map((mark, index) => ({ ...mark, name: '#' + (index+1) + ' ' + mark.text, ordinal:index+1,
    l:mark.box[0]*400, r:mark.box[2]*400, t:mark.box[1]*500, b:mark.box[3]*500 }));
  const canvas = document.createElement('canvas');
  canvas.width = 400; canvas.height = 500;
  const widget = document.querySelector('[data-client-defined-widget]');
  showInlineReview(widget.querySelector('code'), canvas, id, items, 'top');
  const review = document.querySelector('[data-manta-review]');
  check(review === widget.parentElement.firstElementChild && widget.hidden, 'review mount');
  check(document.querySelector('#first button')?.textContent === '#1', 'first quote link');
  check(!document.querySelector('#unrelated button'), 'must not link another turn');
  check(review.mantaConnectors.paths.has(items[1].referenceButton), 'fallback connector');
  document.querySelector('#second').textContent = 'A second explanation of the same box.';
  await Promise.resolve();
  const second = document.querySelector('#second button');
  check(second?.textContent === '#1', 'second quote links the existing box as it streams');
  second.click();
  check(findComposer().value === '[Manta browser-fixture-123 #1]', 'click inserts draft reference');
  const paths = [...review.querySelectorAll('svg path')];
  check(paths.length === 3 && paths.every(p => p.getTotalLength() > 50), 'every reference has a rendered connector');
  const visible = () => paths.filter(p => Number(p.getAttribute('opacity')) > 0);
  const first = document.querySelector('#first button');
  check(visible().length === 0, 'connectors hidden at rest');
  first.focus({ preventScroll: true });
  check(visible()[0] === review.mantaConnectors.paths.get(first).path && visible().length === 1, 'keyboard focus reveals one connector');
  second.dispatchEvent(new PointerEvent('pointerenter'));
  check(visible()[0] === review.mantaConnectors.paths.get(second).path && visible().length === 1, 'hover takes precedence over focus');
  second.dispatchEvent(new PointerEvent('pointerleave'));
  first.blur();
  check(visible().length === 0, 'connectors hide after hover and focus end');
  const firstBox = review.mantaConnectors.paths.get(document.querySelector('#first button')).path;
  const secondBox = review.mantaConnectors.paths.get(second).path;
  const rail = p => Number(p.getAttribute('d').split(' H ')[1].split(' V ')[0]);
  check(Math.abs(rail(firstBox) - rail(secondBox)) >= 6, 'overlapping connectors use separate rails');
  const a = firstBox.getPointAtLength(firstBox.getTotalLength()), b = secondBox.getPointAtLength(secondBox.getTotalLength());
  check(Math.hypot(a.x - b.x, a.y - b.y) < .1, 'both references terminate at the same box');
  review.open = false;
  review.dispatchEvent(new Event('toggle'));
  check(!widget.hidden, 'collapse restores the raw code block');
  const preview = review.querySelector('canvas');
  review.open = true;
  installMarkPopover(review, preview);
  const card = review.querySelector('[data-manta-mark-popover]');
  check(card.hidden, 'popover starts hidden');
  const draftBeforeSelection = findComposer().value;
  preview.mantaSelectMark(items[1]);
  check(!card.hidden && card.querySelector('strong').textContent === '#2 · Unlinked mark', 'tap opens the mark title');
  check(findComposer().value === draftBeforeSelection, 'opening popover does not edit the draft');
  card.querySelector('button').click();
  check(card.hidden && findComposer().value.endsWith('[Manta browser-fixture-123 #2]'), 'explicit insert updates the draft');
  preview.mantaSelectMark(items[0]);
  document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles:true, pointerType:'touch' }));
  check(card.hidden, 'outside tap dismisses the popover');
  // Hold hover across a streamed text change. A popover that rewrites its own
  // title on every mutation can starve the event loop indefinitely.
  first.dispatchEvent(new PointerEvent('pointerenter'));
  document.querySelector('#second').append(' More text.');
  await new Promise(resolve => setTimeout(resolve, 50));
  check(!card.hidden && card.querySelector('strong').textContent.startsWith('#1'), 'hover settles');
  review.closest('article').remove();
  await new Promise(resolve => setTimeout(resolve, 1200));
  check(preview.width === 0 && card.hidden && !review.mantaConnectors.paths.size, 'detached review cleanup');

  const original = document.createElement('canvas');
  original.width = 400; original.height = 500;
  original.getContext('2d').fillRect(10, 20, 40, 30);
  const blob = await new Promise(resolve => original.toBlob(resolve));
  const anchor = document.querySelector('#unrelated');
  await drawAnnotationPreview(blob, marks, 'fixture', id, (surface, labels, height) => {
    showInlineReview(anchor, surface, id, labels, 'bottom', true, height);
  }, true, true);
  const surface = document.querySelector('[data-manta-review] canvas');
  const before = surface.toDataURL(), height = surface.offsetHeight;
  const spacer = document.createElement('div');
  spacer.style.height = '4000px';
  document.body.append(spacer);
  const until = async predicate => {
    for (let i = 0; i < 60 && !predicate(); i++) await new Promise(resolve => setTimeout(resolve, 30));
    check(predicate(), 'viewport transition');
  };
  window.scrollTo(0, document.body.scrollHeight);
  await until(() => surface.width === 0);
  check(height > 0 && surface.offsetHeight === height, 'offscreen layout stable');
  window.scrollTo(0, 0);
  await until(() => surface.width === 400);
  check(surface.toDataURL() === before, 'restored pixels differ');
}
run().then(() => 'MANTA_BROWSER_PASS', error => 'MANTA_BROWSER_FAIL: ' + error.message + '\\n' + error.stack)
  .then(result => fetch('/result', { method:'POST', body:result }));`;

const finish = async () => {
  let child, timer;
  const server = http.createServer();
  let stderr = '';
  try {
    const result = await new Promise((resolve, reject) => {
      server.on('request', (req, res) => {
        if (req.method === 'POST' && req.url === '/result') {
          let body = '';
          req.setEncoding('utf8');
          req.on('data', chunk => { body += chunk; });
          req.on('end', () => { res.end('ok'); resolve(body); });
        } else if (req.url === '/') res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);
        else if (req.url === '/fixture.js') res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' }).end(functions + exercise);
        else res.writeHead(404).end();
      });
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        child = spawn(process.argv[2] || 'firefox', ['--headless', '--no-remote', '--profile', dir,
          `http://127.0.0.1:${server.address().port}/`], { stdio: ['ignore', 'ignore', 'pipe'] });
        child.stderr.on('data', chunk => { stderr += chunk; });
        child.once('error', reject);
        child.once('exit', code => reject(new Error(`Firefox exited (${code}). ${stderr}`)));
      });
      timer = setTimeout(() => reject(new Error(`Browser fixture timed out. ${stderr}`)), 15000);
    });
    assert.equal(result, 'MANTA_BROWSER_PASS');
    console.log('Browser fixture passed: links, popover, hover, cleanup and full-resolution scroll restoration.');
  } finally {
    clearTimeout(timer);
    server.closeAllConnections();
    server.close();
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      await new Promise(resolve => { child.once('exit', resolve); child.kill(); });
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
};
finish().catch(error => { console.error(error); process.exitCode = 1; });
