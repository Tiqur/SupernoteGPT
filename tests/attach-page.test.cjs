const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');

const script = fs.readFileSync(require.resolve('../userscript/supernote-gpt-relay.user.js'), 'utf8');
const handler = script.slice(script.indexOf('  async function handleIncomingAsk('), script.indexOf('  // WebSocket Connection Management'));

for (const dryRun of [false, true]) test(`Attach Page ${dryRun ? 'previews only in Dry run' : 'stages only the current page'}`, async () => {
  const queue = new Map([['context', { blob: new Blob(['other']) }]]);
  const events = [];
  let status;
  const input = { dispatchEvent(event) { events.push(event.type); } };
  const form = { querySelectorAll: () => events.length ? [{ complete: true, naturalWidth: 100, src: 'blob:new-page' }] : [] };
  const composer = { isConnected: true, closest: () => form };
  const context = vm.createContext({
    Blob, File, Event, URL, performance,
    DataTransfer: class { files = []; items = { add: (file) => this.files.push(file) }; },
    ui: { dryRun: { checked: dryRun }, previewImg: {}, frames: {}, cropFrame: {}, cropImg: { removeAttribute() {} }, previewMeta: {} },
    busy: false, previewUrls: [], sendHistory: [], includeFullPage: false, queuedPages: queue,
    annotationsEnabled: false, annotationRevision: 0, releaseReview: undefined,
    base64ToBlob: () => new Blob(['current page']),
    cropAndLabelQuestion: () => assert.fail('Must not crop an attachment'),
    findComposer: () => composer, findUploadInput: () => input, getDraftText: () => 'Existing draft',
    findSendButton: () => assert.fail('Must never look for Send'),
    setComposerText: () => assert.fail('Must not edit the draft'),
    pageId: () => 'current', location: { pathname: '/c/test', search: '' },
    waitForCondition: async (check) => check(),
    setStatus: (_text, _tone, label) => { status = label; },
    renderHistory() {}, renderQueue() {}, setDrawerOpen() {},
  });
  vm.runInContext(handler, context);
  await context.handleIncomingAsk({ type: 'attach', pagePngBase64: 'dGVzdA==', bbox: { left: 0 }, prompt: 'Do not insert' });
  assert.equal(queue.size, 1);
  if (dryRun) {
    assert.deepEqual(events, []);
    assert.equal(status, 'Dry run');
  } else {
    assert.deepEqual(events, ['input', 'change']);
    assert.equal(input.files.length, 1);
    assert.equal(await input.files[0].text(), 'current page');
    assert.equal(status, 'Attached');
  }
  context.previewUrls.forEach((url) => URL.revokeObjectURL(url));
});
