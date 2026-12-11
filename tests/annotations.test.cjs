const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');

const script = fs.readFileSync(require.resolve('../userscript/supernote-gpt-relay.user.js'), 'utf8');
const functions = script.slice(script.indexOf('  const draftReviews'), script.indexOf('  // WebSocket Connection Management'));
const captureId = 'sample-capture-123';
const marks = ['correction', 'hint', 'key'].map(category => ({ kind: 'underline', category, box: [0.2, 0.3, 0.6, 0.4], text: 'Check the sign' }));
const raw = JSON.stringify({ captureId, marks });

for (const type of ['ask', 'attach']) for (const choice of ['enabled', 'disabled', 'disabled-while-waiting', 'manual-before-upload-confirmed', 'manual-after-draft-changed', 'manual-truncated-filename', 'composer-replaced']) {
  test(`${type}: ${choice}`, async () => {
    let draft = 'Keep my question';
    let uploads = 0;
    let sends = 0;
    let manualDraft = '';
     let manualVisible = false;
     let replyVisible = choice !== 'manual-truncated-filename';
    let activeComposer;
    let now = 1000;
    const instructionName = `manta-review-${captureId}.txt`;
    const requests = [];
    const manual = type === 'attach' || choice.startsWith('manual-');
    const wantsMarks = !choice.startsWith('disabled');
    const draw = [];
    const callouts = new Map();
    const input = { dispatchEvent() { uploads++; } };
     const form = { querySelectorAll: selector => uploads && selector === 'img' ? [{ complete: true, naturalWidth: 10, src: 'blob:new-page' }] : [], get textContent() { return uploads && !manualVisible ? input.files?.at(-1)?.name : ''; } };
    const composer = { isConnected: true, closest: () => form };
    activeComposer = composer;
    const previewImg = { getAttribute: () => previewImg.src };
    const annotationCanvas = {
      style: {},
      getBoundingClientRect() { return { left: 0, top: 0, width: this.width, height: this.height }; },
      getContext: () => ({ drawImage() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() { draw.push(this.strokeStyle); }, measureText: () => ({ width: 30 }), fillRect() {}, fillText(name, x, y) { callouts.set(name.slice(0, 2), { x, y }); } }),
    };
     const user = { getAttribute: n => n.endsWith('-id') ? 'user-1' : 'user', textContent: choice === 'manual-truncated-filename' ? 'manta-review-sample…' : instructionName };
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
       document: { querySelectorAll: selector => sends || manualVisible ? (selector === '[data-message-author-role]' ? [user, assistant] : replyVisible ? [assistant] : []) : [], querySelector: () => null },
      Date: class extends Date { static now() { return now; } },
      base64ToBlob: () => new Blob(['page']),
      findComposer: () => activeComposer, findUploadInput: () => input, getDraftText: () => draft,
      setComposerText: (_composer, text) => { draft = text; },
      findSendButton: () => ({ click() { sends++; } }), isEnabled: () => true,
      waitForCondition: async (check, timeout) => {
        if (timeout === 180000) assert.equal(ctx.busy, false, 'Annotation watching must not lock uploads');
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
           if (choice === 'manual-truncated-filename') {
             assert.equal(check(), null);
             now += 2500;
             assert.equal(check(), null);
             replyVisible = true;
           }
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

test('reused review only accepts coordinates for the new page', () => {
  const ctx = vm.createContext({});
  vm.runInContext(functions, ctx);
  const pageName = 'supernote-new-page.png';
  assert.equal(ctx.extractAnnotation(raw, captureId, pageName), null);
  assert.equal(ctx.extractAnnotation(JSON.stringify({ captureId, pageName: 'old.png', marks }), captureId, pageName), null);
  assert.equal(ctx.extractAnnotation(JSON.stringify({ captureId, pageName, marks }), captureId, pageName).length, marks.length);
});

test('prose links only resolve positive mark numbers for this capture', () => {
  const ctx = vm.createContext({});
  vm.runInContext(functions, ctx);
  assert.equal(ctx.proseMarkOrdinal(`#manta-${captureId}-2`, captureId), 2);
  for (const href of ['#manta-other-2', `#manta-${captureId}-0`, `#manta-${captureId}-2-extra`]) {
    assert.equal(ctx.proseMarkOrdinal(href, captureId), null);
  }
});

test('connectors stagger overlapping spans and reuse lanes after they clear', () => {
  const ctx = vm.createContext({});
  vm.runInContext(functions, ctx);
  const make = (ordinal, startY, y, chip = false) => ({ ordinal, startX: 120, startY, y, top: y - 18, bottom: y + 18, x: 300, chip });
  const routes = ctx.routeReviewConnectors([
    make(1, 330, 32), make(6, 350, 33), make(11, 370, 34),
    make(3, 240, 80, true), make(4, 240, 90, true),
    make(15, 500, 450),
  ], 400, 470);
  const byId = new Map(routes.map(route => [route.ordinal, route]));
  const overlapping = routes.filter(route => route.ordinal !== 15);
  assert.equal(new Set(overlapping.map(route => route.rail)).size, overlapping.length);
  assert.equal(new Set([1, 6, 11].map(id => byId.get(id).y)).size, 3);
  assert.equal(byId.get(15).rail, Math.min(...overlapping.map(route => route.rail)));
  assert.notEqual(byId.get(3).exitY, byId.get(4).exitY);
  assert.ok(byId.get(3).exitY < byId.get(3).startY);
  assert.ok(routes.every(route => route.rail > 400 && route.rail < 470));
  const narrow = ctx.routeReviewConnectors(overlapping, 400, 408);
  assert.ok(narrow.every(route => route.rail <= 404));
  assert.equal(new Set(narrow.map(route => route.rail)).size, overlapping.length);
});

test('manual area references include the capture, region and normalized bounds', () => {
  const ctx = vm.createContext({});
  vm.runInContext(functions, ctx);
  assert.equal(ctx.regionReference(captureId, 'R2', [.1, .25, .875, 1], 'Check this line'),
    `[Manta ${captureId} region R2; box [0.100, 0.250, 0.875, 1.000] (normalized left, top, right, bottom); Check this line]`);
});

test('top asks ChatGPT to emit JSON first, and streaming accepts completed marks on the matching WebP', () => {
  const ctx = vm.createContext({});
  vm.runInContext(functions, ctx);
  assert.match(ctx.annotationPrompt(captureId, '', 'top'), /Start your reply with the annotation JSON code fence/);
  assert.match(ctx.annotationPrompt(captureId, '', 'bottom'), /Write your normal answer first/);
  const pageName = 'supernote-test-page.png';
  const header = `{"manta":"MANTA-REVIEW-${captureId}"`;
  const code = { textContent: header };
  const doc = { querySelectorAll: () => [{ closest: () => null, querySelector: () => code }] };
  assert.equal(ctx.streamingReview(doc, captureId, pageName).marks.length, 0);
  code.textContent = `${header},"captureId":"${captureId}","pageName":"supernote-test-page.webp","marks":[${JSON.stringify(marks[0])},{"kind":`;
  assert.equal(ctx.streamingReview(doc, captureId, pageName).marks.length, 1);
  assert.equal(ctx.streamingReview(doc, captureId, 'wrong.png').marks.length, 0);
  const final = `${header},"captureId":"${captureId}","pageName":"supernote-test-page.webp","marks":${JSON.stringify(marks)}}`;
  assert.equal(ctx.extractAnnotation(`JSON Copy ${final}`, captureId, pageName).length, marks.length);
});

test('inline preview mounts after matched JSON when the assistant wrapper is missing', () => {
  let mounted;
  const pre = { after: node => { mounted = node; } };
  const ctx = vm.createContext({ document: {
    querySelector: () => mounted,
    createElement: tag => ({ tag, dataset: {}, style: {}, setAttribute() {}, append(...children) { this.children = children; },
      getContext: () => ({ drawImage() {} }) }),
  } });
  vm.runInContext(functions, ctx);
  const match = { isConnected: true, closest: selector => selector === 'pre' ? pre : null };
  ctx.showInlineReview(match, { width: 100, height: 200 }, captureId);
  assert.equal(mounted.dataset.mantaReview, captureId);
  assert.equal(mounted.children[0].textContent, 'Manta · Annotated page');
  assert.equal(mounted.children[1].height, 200);
});

test('inline preview sits below the entire code widget and preserves page resolution', () => {
  let mounted;
  const prose = { contains: () => true };
  const widget = { parentElement: prose, after: node => { mounted = node; } };
  const pre = { parentElement: { parentElement: widget } };
  const ctx = vm.createContext({ document: {
    querySelector: () => null,
    createElement: tag => ({ tag, dataset: {}, style: {}, setAttribute() {}, append(...children) { this.children = children; },
      getContext: () => ({ drawImage() {} }) }),
  } });
  vm.runInContext(functions, ctx);
  const match = { isConnected: true, closest: selector => selector === 'pre' ? pre : selector === '.markdown, .prose' ? prose : null };
  ctx.showInlineReview(match, { width: 1404, height: 1872 }, captureId);
  assert.equal(mounted.tag, 'details');
  assert.equal(mounted.open, true);
  assert.match(mounted.style.cssText, /width:100%/);
  assert.equal(mounted.children[1].width, 1404);
  assert.equal(mounted.children[1].height, 1872);
});

test('inline preview is remounted in the same reply when ChatGPT replaces the widget', () => {
  let changed, mounted, mounts = 0;
  const match = () => ({ isConnected: true, textContent: raw, closest: selector => selector === 'pre' ? {
    after(node) { mounts++; mounted = node; node.isConnected = true; },
  } : null });
  let current = match();
  const ctx = vm.createContext({
    MutationObserver: class { constructor(callback) { changed = callback; } observe() {} }, setTimeout() {},
    document: {
      querySelector: selector => selector === 'main' ? null : mounted?.isConnected ? mounted : null,
      querySelectorAll: () => [current],
      createElement: () => ({ dataset: {}, style: {}, setAttribute() {}, append() {}, getContext: () => ({ drawImage() {} }) }),
    },
  });
  vm.runInContext(functions, ctx);
  ctx.showInlineReview(current, { width: 100, height: 200 }, captureId);
  const original = mounted;
  original.isConnected = false;
  current.isConnected = false;
  current = match();
  changed();
  changed();
  assert.equal(mounted, original);
  assert.equal(mounts, 2);
});

test('ChatGPT code widget uses its copy payload and mounts the preview as an outside sibling', () => {
  let mounted;
  const widget = { after(review) { mounted = review; } };
  const copy = { isConnected: true, textContent: 'JSON toolbar and controls',
    getAttribute: name => name === 'data-chatgpt-copy-code' ? raw : null,
    closest: selector => selector === '[data-client-defined-widget="code_block"]' ? widget : null };
  const ctx = vm.createContext({});
  vm.runInContext(functions, ctx);
  const transcript = { querySelector: () => null, querySelectorAll: selector => selector.includes('data-chatgpt-copy-code') ? [copy] : [] };
  const review = {};
  assert.equal(ctx.findAnnotationReply(transcript, captureId, node => ctx.mountInlineReview(node, review)).length, marks.length);
  assert.equal(mounted, review);
  assert.equal(widget.hidden, true);
});

test('dark preview maps paper to blue charcoal and ink to light gray', () => {
  const ctx = vm.createContext({});
  vm.runInContext(functions, ctx);
  const pixels = new Uint8ClampedArray([255, 255, 255, 255, 0, 0, 0, 255]);
  ctx.tintReviewPage(pixels);
  assert.deepEqual([...pixels], [33, 39, 57, 255, 235, 241, 250, 255]);
});

test('top placement prepends to the reply instead of following the code widget', () => {
  const ctx = vm.createContext({});
  vm.runInContext(functions, ctx);
  let mounted;
  const prose = { prepend(node) { mounted = node; } };
  const widget = { closest: () => prose };
  const review = {};
  ctx.placeInlineReview({}, widget, review, 'top');
  assert.equal(mounted, review);
});

test('loading placeholder hides the raw block and restores it on cleanup', () => {
  let inserted, animated = 0;
  const widget = { isConnected: true, style: { position: 'relative', visibility: '' }, after(node) { inserted = node; } };
  const ctx = vm.createContext({
    window: { matchMedia: () => ({ matches: false }) },
    document: { createElement: () => ({ style: {}, setAttribute() {}, append() {},
      animate() { animated++; }, remove() { this.removed = true; } }) },
  });
  vm.runInContext(functions, ctx);
  const loading = ctx.inlineReviewLoading({ closest: () => widget });
  assert.equal(inserted, loading.shell);
  assert.equal(widget.style.visibility, 'hidden');
  assert.equal(animated, 1);
  loading.clear();
  assert.equal(widget.style.visibility, '');
  assert.equal(widget.style.position, 'relative');
  assert.equal(inserted.removed, true);
});

test('Attach Page can restage while a previous draft is waiting, without duplicating the instruction', async () => {
  let files = [], serial = 0, sends = 0;
  const pending = [];
  const batches = [];
  const input = { dispatchEvent(event) {
    if (event.type === 'change') {
      batches.push([...this.files]);
      files.push(...this.files);
    }
  } };
  const form = {
    get textContent() { return files.map(file => file.name).join(' '); },
    querySelectorAll: selector => selector === 'img' ? files.filter(file => file.type === 'image/png')
      .map(file => ({ src: `blob:${file.name}`, complete: true, naturalWidth: 100 })) : [],
  };
  const previewImg = { getAttribute() { return this.src; } };
  const ctx = vm.createContext({
    URL, Blob, File, Event, performance, busy: false, previewUrls: [], sendHistory: [], queuedPages: new Map(),
    annotationsEnabled: true, annotationRevision: 0, includeFullPage: true,
    crypto: { randomUUID: () => `sample-capture-${++serial}` },
    DataTransfer: class { files = []; items = { add: file => this.files.push(file) }; },
    location: { pathname: '/c/test', search: '' }, document: { querySelectorAll: () => [] },
    ui: { previewImg, dryRun: {}, frames: {}, cropFrame: {}, cropImg: { removeAttribute() {} }, previewMeta: {}, annotationFrame: {}, annotationMeta: {} },
    base64ToBlob: () => new Blob(['page']), findComposer: () => ({ isConnected: true, closest: () => form }),
    findUploadInput: () => input, getDraftText: () => '', pageId: () => 'page',
    findSendButton: () => ({ click() { sends++; } }), renderHistory() {}, renderQueue() {}, setStatus() {},
    waitForCondition: (check, timeout) => timeout === 45000 ? Promise.resolve(check()) : new Promise(resolve => pending.push(resolve)),
  });
  vm.runInContext(functions, ctx);
  const attach = () => ctx.handleIncomingAsk({ type: 'attach', pagePngBase64: 'dGVzdA==' });
  const settle = () => new Promise(resolve => setImmediate(resolve));
  const first = attach();
  await settle();
  files = files.filter(file => file.type === 'text/plain');
  const second = attach();
  await settle();
  assert.deepEqual(batches.map(batch => batch.map(file => file.type)), [['image/png', 'text/plain'], ['image/png']]);
  assert.match(batches[1][0].name, /sample-capture-1-00000002-page\.png$/);
  files = [];
  const third = attach();
  await settle();
  assert.equal(batches[2][1].name, 'manta-review-sample-capture-2.txt');
  assert.equal(sends, 0);
  pending.forEach(resolve => resolve(null));
  await Promise.all([first, second, third]);
  ctx.previewUrls.forEach(url => URL.revokeObjectURL(url));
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
