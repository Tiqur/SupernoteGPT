const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');

const script = fs.readFileSync(require.resolve('../userscript/supernote-gpt-relay.user.js'), 'utf8');
const functions = script.slice(script.indexOf('  function annotationPrompt('), script.indexOf('  // WebSocket Connection Management'));
const captureId = 'sample-capture-123';
const marks = ['correction', 'hint', 'key'].map(category => ({ kind: 'underline', category, box: [0.2, 0.3, 0.6, 0.4], text: 'Check the sign' }));
const raw = JSON.stringify({ captureId, marks });

for (const type of ['ask', 'attach']) for (const choice of ['enabled', 'disabled', 'disabled-while-waiting', 'manual-before-upload-confirmed', 'manual-after-draft-changed', 'composer-replaced']) {
  test(`${type}: ${choice}`, async () => {
    let draft = 'Keep my question';
    let uploads = 0;
    let sends = 0;
    let manualDraft = '';
    let manualVisible = false;
    let activeComposer;
    let now = 1000;
    const instructionName = `manta-review-${captureId}.txt`;
    const requests = [];
    const manual = type === 'attach' || choice.startsWith('manual-');
    const wantsMarks = !choice.startsWith('disabled');
    const draw = [];
    const callouts = new Map();
    const input = { dispatchEvent() { uploads++; } };
    const form = { querySelectorAll: selector => uploads && selector === 'img' ? [{ complete: true, naturalWidth: 10, src: 'blob:new-page' }] : [], get textContent() { return uploads ? input.files?.at(-1)?.name : ''; } };
    const composer = { isConnected: true, closest: () => form };
    activeComposer = composer;
    const previewImg = { getAttribute: () => previewImg.src };
    const annotationCanvas = {
      style: {},
      getBoundingClientRect() { return { left: 0, top: 0, width: this.width, height: this.height }; },
      getContext: () => ({ drawImage() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() { draw.push(this.strokeStyle); }, measureText: () => ({ width: 30 }), fillRect() {}, fillText(name, x, y) { callouts.set(name.slice(0, 2), { x, y }); } }),
    };
    const user = { getAttribute: n => n.endsWith('-id') ? 'user-1' : 'user', textContent: instructionName };
    const assistant = {
      getAttribute: n => n.endsWith('-id') ? 'assistant-1' : 'assistant',
      closest: () => null,
      textContent: `JSON Copy ${raw}`,
    };
    const ctx = vm.createContext({
      URL, Blob, File, Event, performance, busy: false, previewUrls: [], sendHistory: [], includeFullPage: false, queuedPages: new Map(),
      annotationsEnabled: choice !== 'disabled', annotationRevision: 0,
      crypto: { randomUUID: () => captureId },
      relayUrl: 'https://relay.example', room: 'test', token: 'example',
      DataTransfer: class { files = []; items = { add: file => this.files.push(file) }; },
      ui: { dryRun: {}, previewImg, frames: {}, cropFrame: {}, cropImg: { removeAttribute() {} }, previewMeta: {}, annotationMeta: {}, annotationFrame: {}, annotationCanvas },
      location: { pathname: '/c/test', search: '' },
      document: { querySelectorAll: selector => sends || manualVisible ? (selector === '[data-message-author-role]' ? [user, assistant] : [assistant]) : [], querySelector: () => null },
      Date: class extends Date { static now() { return now; } },
      base64ToBlob: () => new Blob(['page']),
      findComposer: () => activeComposer, findUploadInput: () => input, getDraftText: () => draft,
      setComposerText: (_composer, text) => { draft = text; },
      findSendButton: () => ({ click() { sends++; } }), isEnabled: () => true,
      waitForCondition: async (check, timeout) => {
        if (timeout === 180000 && choice === 'disabled-while-waiting') {
          ctx.annotationsEnabled = false;
          ctx.annotationRevision++;
        }
        if (timeout === 180000 && manual && wantsMarks) {
          manualDraft ||= draft;
          draft = '';
          manualVisible = true;
        }
        if (timeout !== 45000) {
          const first = check();
          now += 900;
          return first || check();
        }
        if (choice.startsWith('manual-')) {
          manualDraft = draft;
          draft = '';
          manualVisible = choice === 'manual-before-upload-confirmed';
          return check();
        }
        if (choice === 'composer-replaced') {
          composer.isConnected = false;
          activeComposer = { ...composer, isConnected: true };
        }
        check();
        now += 1000;
        return check();
      },
      createImageBitmap: async () => ({ width: 100, height: 200, close() {} }),
      GM_xmlhttpRequest(req) {
        requests.push(req);
      },
      pageId: () => 'page', setStatus() {}, renderHistory() {}, renderQueue() {}, setDrawerOpen() {},
    });
    vm.runInContext(functions, ctx);
    try {
      await ctx.handleIncomingAsk({ type, pagePngBase64: 'dGVzdA==' });
      assert.equal(sends, manual ? 0 : 1);
      assert.ok(uploads);
      assert.equal(requests.length, 0, 'Annotation results must never leave the browser');
      const instruction = input.files.find(file => file.name === instructionName);
      assert.equal(Boolean(instruction), choice !== 'disabled');
      if (wantsMarks) {
        assert.equal(manual ? manualDraft : draft, 'Keep my question');
        assert.equal(instruction.type, 'text/plain');
        const prompt = await instruction.text();
        assert.match(prompt, /^Manta capture: sample-capture-123/);
        assert.match(prompt, /For this message only \(not future turns\)/);
        assert.match(prompt, /Skip routine correct work/);
        assert.match(prompt, /\[Manta sample-capture-123 #N\]/);
        assert.deepEqual(draw, ['#c8273a', '#c8273a', '#a76206', '#a76206', '#19784e', '#19784e']);
        assert.equal(annotationCanvas.width, 100);
        assert.equal(ctx.ui.annotationFrame.hidden, false);
        if (type === 'attach' && choice === 'enabled') {
          const original = callouts.get('#2');
          const pointer = ({ x, y }) => ({ clientX: x, clientY: y, button: 0, pointerId: 1 });
          annotationCanvas.onpointerdown(pointer(original));
          annotationCanvas.onpointermove(pointer({ x: original.x - 8, y: original.y + 12 }));
          annotationCanvas.onpointerup(pointer({ x: original.x - 8, y: original.y + 12 }));
          const moved = callouts.get('#2');
          assert.ok(Math.abs(moved.x - original.x + 8) < 0.001 && Math.abs(moved.y - original.y - 12) < 0.001);
          assert.equal(draft, '', 'Dragging must not insert a reference');
          draft = 'Explain this';
          annotationCanvas.onpointerdown(pointer(moved));
          annotationCanvas.onpointerup(pointer(moved));
          assert.equal(draft, 'Explain this [Manta sample-capture-123 #2]');
          assert.equal(sends, 0, 'Referencing a label must not send');
          annotationCanvas.onpointermove(pointer({ x: 2, y: 2 }));
          assert.equal(annotationCanvas.style.cursor, 'default');
          const target = pointer({ x: 30, y: 70 });
          const strokesBeforeHover = draw.length;
          annotationCanvas.onpointermove(target);
          assert.equal(annotationCanvas.style.cursor, 'pointer');
          assert.ok(draw.length > strokesBeforeHover, 'Hover redraws the highlight');
          annotationCanvas.onpointerdown(target);
          annotationCanvas.onpointerup(target);
          assert.match(draft, /\[Manta sample-capture-123 #3\]$/);
          annotationCanvas.onpointerleave();
          assert.equal(annotationCanvas.style.cursor, 'default');
        }
      } else {
        if (choice !== 'disabled-while-waiting') assert.equal(draft, 'Keep my question');
        assert.equal(draw.length, 0);
      }
    } finally { ctx.previewUrls.forEach(url => URL.revokeObjectURL(url)); }
  });
}

test('reply watcher finds a tagged JSON block without assistant turn metadata or buttons', () => {
  const ctx = vm.createContext({});
  vm.runInContext(functions, ctx);
  const node = (textContent, excluded = false) => ({ textContent, closest: () => excluded ? {} : null });
  const code = { ...marks[0], text: 'Use {x} or say "no"' };
  const unrelated = node(raw.replace(captureId, 'older-capture-123'));
  let nodes = [unrelated, node(raw, true), node(raw.slice(0, -1)), node(JSON.stringify({ captureId, marks: [{ ...marks[0], box: [0, 0, 2, 1] }] }))];
  const root = { querySelectorAll: () => nodes, querySelector: () => null };
  assert.equal(ctx.findAnnotationReply(root, captureId), null);
  nodes.push(node(`Response\nJSON Copy\n${JSON.stringify({ captureId, marks: [code] })}\nEnd`));
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.findAnnotationReply(root, captureId))), [code]);
});

test('overlapping callouts find separate positions and fall below a fully inked page', () => {
  const ctx = vm.createContext({});
  vm.runInContext(functions, ctx);
  const labels = Array.from({ length: 4 }, () => ({ l: 60, t: 35, r: 85, b: 40, w: 55, h: 12 }));
  assert.equal(ctx.layoutCallouts(labels, 180, 200, 1), 200);
  for (let i = 0; i < labels.length; i++) for (let j = i + 1; j < labels.length; j++) {
    const a = labels[i].label, b = labels[j].label;
    assert.ok(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y);
  }
  assert.ok(ctx.layoutCallouts(labels, 180, 200, 1, () => true) > 200);
  assert.ok(labels.every(item => item.label.y >= 200));
});

test('referencing a mark preserves the draft and refuses other chats', () => {
  let draft = 'Why does this happen?';
  const ctx = vm.createContext({ location: { pathname: '/c/original', search: '' }, findComposer: () => ({ isConnected: true }),
    getDraftText: () => draft, setComposerText: (_node, text) => { draft = text; } });
  vm.runInContext(functions, ctx);
  assert.equal(ctx.referenceMark(captureId, 2, '/c/original'), true);
  assert.equal(ctx.referenceMark(captureId, 2, '/c/original'), true);
  assert.equal(ctx.referenceMark(captureId, 3, '/c/other'), false);
  assert.equal(draft, 'Why does this happen? [Manta sample-capture-123 #2]');
});

test('reply must be unchanged for 800 ms after the complete object appears', () => {
  const ctx = vm.createContext({});
  vm.runInContext(functions, ctx);
  let time = 100, value = null;
  const read = ctx.stableAnnotationReply(() => value, () => time);
  assert.equal(read(), null);
  value = [];
  assert.equal(read(), null);
  time += 700;
  assert.equal(read(), null);
  value = marks;
  assert.equal(read(), null);
  time += 800;
  assert.equal(read(), marks);
});
