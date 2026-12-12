// ==UserScript==
// @name         SupernoteGPT Relay (No Screen Mirroring)
// @namespace    https://supernotegpt.local
// @version      2.13.1
// @description  Receives Supernote captures for ChatGPT Web and previews annotated pages in the browser.
// @match        https://chatgpt.com/*
// @match        https://chat.openai.com/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_xmlhttpRequest
// @connect      workers.dev
// @run-at       document-idle
// @noframes
// ==/UserScript==

(() => {
  'use strict';

  // A second injection must not start another receiver in the same document.
  if (window.top !== window.self || document.getElementById('supernote-gpt-relay-host')) return;

  const DEFAULT_PROMPT =
    "Answer the user's handwritten question shown in the cropped image, using the full notebook page for context.";

  // Persistent user settings
  const store = {
    get: (k, fallback) => {
      try {
        if (typeof GM_getValue === 'function') return GM_getValue(k, fallback);
        const v = localStorage.getItem(`sngpt_v2_${k}`);
        return v === null ? fallback : JSON.parse(v);
      } catch {
        return fallback;
      }
    },
    set: (k, val) => {
      try {
        if (typeof GM_setValue === 'function') return GM_setValue(k, val);
        localStorage.setItem(`sngpt_v2_${k}`, JSON.stringify(val));
      } catch {
        // ignore storage errors
      }
    },
  };

  let relayUrl = store.get('relayUrl', '');
  let room = store.get('room', 'manta-main');
  let token = store.get('token', '');
  let customPrompt = store.get('prompt', DEFAULT_PROMPT);
  let includeFullPage = store.get('includeFullPage', true);
  let dryRun = store.get('dryRun', false);
  let annotationsEnabled = store.get('annotationsEnabled', true) !== false;
  let annotationRevision = 0;
  let autoConnect = store.get('autoConnect', true);

  let ws = null;
  let polling = null;
  let reconnectTimer = null;
  let pingTimer = null;
  let reconnectAttempt = 0;
  let intentionalClose = false;
  let busy = false;
  let previewUrls = [];
  let saveFeedbackTimer = null;
  const queuedPages = new Map();
  const sendHistory = [];
  const relayEvents = [];
  function relayLog(event, id = '') {
    const suffix = /^[a-z0-9-]{12,64}$/.test(id) ? ` ${id}` : '';
    relayEvents.push(`${new Date().toISOString()} ${event}${suffix}`);
    if (relayEvents.length > 80) relayEvents.shift();
    ui.relayLog.textContent = relayEvents.join('\n');
  }

  // Reserve space and decode before ACK. Only confirmed transfers can edit
  // the draft, and only one upload at a time may use the composer.
  const inbox = [];
  const accepted = new Set();
  const MAX_WAITING_CAPTURES = 5;
  const MAX_AUTO_SEND_DELAY = 15_000;

  // Returns a single-use completion callback. A rejected lease releases the
  // reserved slot; a confirmed one allows the upload loop to consume it.
  function stageCapture(msg, canSend) {
    if (!['attach', 'ask', 'page'].includes(msg?.type) || typeof msg.pagePngBase64 !== 'string' || !msg.pagePngBase64) throw Error('invalid');
    const id = msg.deliveryId;
    if (id && !/^[a-z0-9-]{12,64}$/.test(id)) throw Error('invalid');
    if (id && accepted.has(id)) return () => relayLog('duplicate', id);
    if (msg.type === 'page') {
      const key = pageId(msg);
      if (!queuedPages.has(key) && queuedPages.size >= 16) throw Error('full');
      // Context pages are idempotent by page key and content fingerprint.
      receiveRelayMessage(msg);
      relayLog('context staged', id);
      return () => {};
    }
    if (inbox.length >= MAX_WAITING_CAPTURES) throw Error('full');
    const blob = base64ToBlob(msg.pagePngBase64, msg.mimeType || 'image/png');
    if (!blob.size) throw Error('invalid');
    const waitingBytes = inbox.reduce((total, item) => total + item.blob.size, 0);
    if (waitingBytes + blob.size > 24 * 1024 * 1024) throw Error('full');
    const item = { msg: { ...msg, pagePngBase64: undefined }, blob, canSend, received: Date.now(),
      route: location.pathname + location.search, ready: false };
    inbox.push(item);
    relayLog('staged', id);
    return (commit = true) => {
      const index = inbox.indexOf(item);
      if (index < 0) return;
      if (!commit) inbox.splice(index, 1);
      else {
        if (id) {
          accepted.add(id);
          if (accepted.size > 128) accepted.delete(accepted.values().next().value);
        }
        item.ready = true;
      }
      drainInbox();
    };
  }

  function drainInbox() {
    if (busy || !inbox[0]?.ready) return;
    const { msg, blob, canSend, route, received } = inbox.shift();
    // Use relay and local durations, not a comparison of two devices' clocks.
    // A delayed question can still be reviewed, but must not click Send.
    const delayed = (msg.queuedMs || 0) + Date.now() - received > MAX_AUTO_SEND_DELAY || msg.attempt > 1;
    const changed = route !== location.pathname + location.search;
    void handleIncomingAsk(msg, false, changed || delayed ? async () => false : canSend, blob, drainInbox);
  }
  const seenPages = new Map();
  const pageId = (msg) => JSON.stringify([msg.pageKey || msg.noteName, msg.pageNum]);

  function renderHistory() {
    ui.history.replaceChildren();
    for (const entry of sendHistory) {
      const item = document.createElement('li');
      item.textContent = `${entry.time} · ${entry.label} — ${entry.status}`;
      ui.history.append(item);
    }
    ui.historyEmpty.hidden = Boolean(sendHistory.length);
  }

  function renderQueue() {
    ui.queueList.replaceChildren();
    for (const [key, page] of queuedPages) {
      const row = document.createElement('div');
      row.className = 'row';
      const label = document.createElement('span');
      label.textContent = `${page.noteName || 'Note'} · p. ${page.pageNum ?? '?'}`;
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'btn sec';
      remove.textContent = 'Remove';
      remove.setAttribute('aria-label', `Remove ${label.textContent}`);
      remove.disabled = busy;
      remove.addEventListener('click', () => { queuedPages.delete(key); renderQueue(); });
      row.append(label, remove);
      ui.queueList.append(row);
    }
    ui.queueCount.textContent = `${queuedPages.size} queued`;
    ui.sendQueued.disabled = busy || !queuedPages.size;
  }

  function receiveRelayMessage(msg, canSend) {
    if (msg?.type === 'ask' || msg?.type === 'attach') return stageCapture(msg, canSend)();
    if (msg?.type !== 'page' || typeof msg.pagePngBase64 !== 'string' || !msg.pagePngBase64) return;
    const key = pageId(msg);
    const encoded = msg.pagePngBase64;
    let fingerprint = 2166136261;
    for (let i = 0; i < encoded.length; i++) fingerprint = Math.imul(fingerprint ^ encoded.charCodeAt(i), 16777619);
    if (seenPages.get(key) === fingerprint) return;
    if (!queuedPages.has(key) && queuedPages.size >= 16) {
      setStatus('Page queue full. Review or send queued pages before adding more.', 'err', 'Queue full');
      return;
    }
    const blob = base64ToBlob(encoded);
    seenPages.delete(key);
    if (seenPages.size >= 128) seenPages.delete(seenPages.keys().next().value);
    seenPages.set(key, fingerprint);
    queuedPages.set(key, { ...msg, blob, pagePngBase64: undefined });
    renderQueue();
  }

  // ---------------------------------------------------------------------------
  // Utilities: Base64, Cropping, ChatGPT DOM
  // ---------------------------------------------------------------------------
  function base64ToBlob(b64, mimeType = 'image/png') {
    const clean = String(b64).replace(/^data:[^;]+;base64,/, '');
    const bin = atob(clean);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: mimeType });
  }

  async function cropAndLabelQuestion(pageBlob, bbox, afterErase = null, padFrac = 0.03) {
    const bitmap = await createImageBitmap(pageBlob);
    let canvas, comparison;
    try {
      const sx = Math.floor(Math.max(0, bbox.left - padFrac) * bitmap.width);
      const sy = Math.floor(Math.max(0, bbox.top - padFrac) * bitmap.height);
      const ex = Math.ceil(Math.min(1, bbox.right + padFrac) * bitmap.width);
      const ey = Math.ceil(Math.min(1, bbox.bottom + padFrac) * bitmap.height);
      const sw = Math.max(40, ex - sx);
      const sh = Math.max(40, ey - sy);

      const bannerH = 44;
      const outW = Math.max(sw, 440);
      const outH = sh + bannerH;
      canvas = document.createElement('canvas');
      canvas.width = outW;
      canvas.height = outH;
      const ctx = canvas.getContext('2d');

      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, outW, outH);
      ctx.fillStyle = '#000000';
      ctx.fillRect(0, 0, outW, bannerH);
      ctx.fillStyle = '#FFFFFF';
      ctx.font = 'bold 20px system-ui, -apple-system, sans-serif';
      ctx.textBaseline = 'middle';
      ctx.fillText("USER'S HANDWRITTEN QUESTION", 14, bannerH / 2);

      const offsetX = Math.floor((outW - sw) / 2);
      ctx.drawImage(bitmap, sx, sy, sw, sh, offsetX, bannerH, sw, sh);

      // Check the actual crop, not the black label we added above it.
      const x0 = Math.max(sx, Math.floor(bbox.left * bitmap.width));
      const y0 = Math.max(sy, Math.floor(bbox.top * bitmap.height));
      const w = Math.min(sx + sw, bitmap.width, Math.ceil(bbox.right * bitmap.width)) - x0;
      const h = Math.min(sy + sh, bitmap.height, Math.ceil(bbox.bottom * bitmap.height)) - y0;
      if (w <= 0 || h <= 0) throw new Error('Invalid question bounds');
      const pixels = ctx.getImageData(offsetX + x0 - sx, bannerH + y0 - sy, w, h).data;
      let afterPixels = null;
      if (afterErase) {
        const after = await createImageBitmap(afterErase);
        try {
          if (after.width !== bitmap.width || after.height !== bitmap.height) throw new Error('Page size changed during capture');
          comparison = document.createElement('canvas');
          comparison.width = w;
          comparison.height = h;
          const comparisonCtx = comparison.getContext('2d');
          comparisonCtx.fillStyle = '#fff';
          comparisonCtx.fillRect(0, 0, w, h);
          comparisonCtx.drawImage(after, x0, y0, w, h, 0, 0, w, h);
          afterPixels = comparisonCtx.getImageData(0, 0, w, h).data;
        } finally {
          after.close();
        }
      }
      let hasInk = false;
      let inkPixels = 0;
      for (let i = 0; i < pixels.length; i += 4) {
        const before = pixels[i] + pixels[i + 1] + pixels[i + 2];
        if (before >= 660) continue;
        if (afterPixels && afterPixels[i] + afterPixels[i + 1] + afterPixels[i + 2] < before + 90) continue;
        if (++inkPixels >= (afterPixels ? 4 : 1)) {
          hasInk = true;
          break;
        }
      }

      return await new Promise((resolve, reject) =>
        canvas.toBlob(
          (b) => (b ? resolve({ blob: b, hasInk }) : reject(new Error('Failed to encode cropped PNG'))),
          'image/png'
        )
      );
    } finally {
      if (canvas) canvas.width = 0;
      if (comparison) comparison.width = 0;
      bitmap.close();
    }
  }

  function findComposer() {
    return (
      document.querySelector('#prompt-textarea') ||
      document.querySelector('div[contenteditable="true"][data-id]') ||
      document.querySelector('form div[contenteditable="true"]') ||
      document.querySelector('form textarea')
    );
  }

  function findUploadInput(composer) {
    const form = composer?.closest('form') || document;
    const inputs = [...form.querySelectorAll('input[type="file"]')];
    return (
      inputs.find((el) => !el.disabled && (!el.accept || el.accept.includes('image') || el.accept === '*/*')) ||
      inputs.find((el) => !el.disabled) ||
      document.querySelector('input[type="file"]:not([disabled])')
    );
  }

  function findSendButton(form) {
    const root = form || document;
    return (
      root.querySelector('button[data-testid="send-button"]') ||
      root.querySelector('button[aria-label*="Send" i]') ||
      root.querySelector('button[type="submit"]')
    );
  }

  function isEnabled(btn) {
    return Boolean(btn && !btn.disabled && btn.getAttribute('aria-disabled') !== 'true');
  }

  function getDraftText(composer) {
    if (!composer) return '';
    return (composer.tagName === 'TEXTAREA' ? composer.value : composer.innerText || composer.textContent || '').trim();
  }

  function setComposerText(composer, text) {
    composer.focus();
    if (composer.tagName === 'TEXTAREA') {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
      if (setter) setter.call(composer, text);
      else composer.value = text;
      composer.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      return;
    }
    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(composer);
    sel.removeAllRanges();
    sel.addRange(range);
    if (!document.execCommand('insertText', false, text)) {
      composer.textContent = text;
      composer.dispatchEvent(
        new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: text })
      );
    }
  }

  function waitForCondition(checkFn, timeoutMs = 25000, pollMs = 150) {
    return new Promise((resolve, reject) => {
      const first = checkFn();
      if (first) return resolve(first);
      const started = Date.now();
      const iv = setInterval(() => {
        let val;
        try { val = checkFn(); } catch (error) {
          clearInterval(iv);
          reject(error);
          return;
        }
        if (val) {
          clearInterval(iv);
          resolve(val);
        } else if (Date.now() - started >= timeoutMs) {
          clearInterval(iv);
          resolve(null);
        }
      }, pollMs);
    });
  }

  const draftReviews = new WeakMap();
  let pageOrder = 0;

  function annotationPrompt(captureId, base, placement) {
    return `${base ? `${base}\n\n` : ''}Manta capture: ${captureId}\nFor this message only (not future turns), ${annotationOrder(placement)} Use exactly one fenced JSON object. Among attached supernote-${captureId}-NNNNNNNN-page files, select the highest numeric suffix. Copy its full filename into "pageName". Emit the fields in this order: {"manta":"MANTA-REVIEW-${captureId}","captureId":"${captureId}","pageName":"COPY_FILENAME_HERE","marks":[{"kind":"underline","category":"correction","box":[0.18,0.42,0.72,0.48],"text":"Distribute the minus sign"}]}. Mark distinct, useful spots: correction for an actual mistake, hint for a concrete next step or ambiguity, key for a correct step only if it is essential to what the user should do next. Skip routine correct work, repeated points, and anything you cannot locate confidently. Include as many useful marks as needed, or an empty marks array if none. Use outline for a group and underline for a line or expression. Use tight [left,top,right,bottom] boxes in 0–1 fractions of the selected page (top-left origin); never use an older page, crop, or context image for coordinates. Keep labels short and actionable; leave details in the reply.\n\n`;
  }

  function annotationOrder(placement) {
    return placement === 'top' ? 'Start your reply with the annotation JSON code fence, before any prose. Then write your normal answer.' :
      'Write your normal answer first, then output the annotation JSON code fence.';
  }

  function sameReviewPage(actual, expected) {
    const stem = name => name.replace(/\.(?:png|webp)$/i, '');
    return typeof actual === 'string' && /\.(?:png|webp)$/i.test(actual) && stem(actual) === stem(expected);
  }

  const annotationColors = Object.freeze({
    correction: ['#c8273a', '#fff0f2', '#9b1628'],
    hint: ['#a76206', '#fff3d8', '#784400'],
    key: ['#19784e', '#e3f6eb', '#125c3d'],
  });

  const darkAnnotationColors = Object.freeze({
    correction: ['#ff829a', '#442b40', '#ffd5dd', '#66384e'],
    hint: ['#f4c574', '#463b32', '#ffe6b5', '#635039'],
    key: ['#79dab4', '#263f43', '#cbf7e5', '#345b56'],
  });

  function parseAnnotationText(text, captureId, pageName) {
    try {
      const payload = JSON.parse(text);
      if (payload.captureId !== captureId) return null;
      if (pageName && !sameReviewPage(payload.pageName, pageName)) return null;
      const { marks } = payload;
      if (!Array.isArray(marks)) return null;
      return marks.map(({ kind, category, box, text, refs }) => {
        if (!['outline', 'underline'].includes(kind) || typeof text !== 'string' || text.length > 100 || /[\r\n]/.test(text) ||
            !Object.hasOwn(annotationColors, category) ||
            !Array.isArray(box) || box.length !== 4 || !box.every(n => Number.isFinite(n) && n >= 0 && n <= 1) || box[0] >= box[2] || box[1] >= box[3]) throw new Error('Invalid mark');
        const quotes = Array.isArray(refs) ? [...new Set(refs.filter(s => typeof s === 'string' && s.length <= 240)
          .map(s => s.trim()).filter(s => s.length >= 8))].slice(0, 3) : [];
        return { kind, category, box, text: text.trim(), ...(quotes.length ? { refs: quotes } : {}) };
      });
    } catch { return null; }
  }

  function findAnnotationSubmission(messages, marker, seenMessages) {
    const users = messages.filter(node => node.getAttribute('data-message-author-role') === 'user' &&
      hasAttachmentName(node, marker) && !seenMessages.has(node.getAttribute('data-message-id') || node));
    return users.length === 1 ? users[0] : null;
  }

  function hasAttachmentName(root, name) {
    if ((root.textContent || '').includes(name)) return true;
    return [...(root.querySelectorAll?.('[title], [aria-label], [download]') || [])].some(node =>
      ['title', 'aria-label', 'download'].some(attr => (node.getAttribute(attr) || '').includes(name)));
  }

  function extractAnnotation(text, captureId, pageName) {
    const tail = (text || '').slice(-65536).trim();
    if (!tail.includes(captureId)) return null;
    if (tail.length <= 65536 && tail.startsWith('{') && tail.endsWith('}')) {
      const direct = parseAnnotationText(tail, captureId, pageName);
      if (direct) return direct;
    }
    // Find the JSON header, then balance braces outside strings. A regex alone
    // can't distinguish nested objects or braces inside the callout text.
    for (const match of tail.matchAll(/\{\s*(?:"manta"\s*:\s*"MANTA-REVIEW-[a-z0-9-]+"\s*,\s*)?"captureId"\s*:\s*"([a-z0-9-]+)"/g)) {
      if (match[1] !== captureId) continue;
      let depth = 0, quoted = false, escaped = false;
      const start = match.index;
      for (let i = start; i < tail.length; i++) {
        const ch = tail[i];
        if (quoted) {
          if (escaped) escaped = false;
          else if (ch === '\\') escaped = true;
          else if (ch === '"') quoted = false;
        } else if (ch === '"') quoted = true;
        else if (ch === '{') depth++;
        else if (ch === '}' && --depth === 0) {
          const marks = parseAnnotationText(tail.slice(start, i + 1), captureId, pageName);
          if (marks) return marks;
          break;
        }
      }
    }
    return null;
  }

  function findAnnotationReply(root, captureId, onMatch, pageName) {
    const transcript = root.querySelector('main') || root;
    const widgets = transcript.querySelectorAll('[data-client-defined-widget="code_block"] [data-chatgpt-copy-code]');
    for (let i = widgets.length - 1; i >= Math.max(0, widgets.length - 32); i--) {
      const node = widgets[i];
      if (node.closest('[data-message-author-role="user"], [data-turn="user"], form, #prompt-textarea')) continue;
      const raw = node.getAttribute?.('data-chatgpt-copy-code');
      if (!raw || (node.getClientRects && !node.getClientRects().length)) continue;
      const marks = extractAnnotation(raw, captureId, pageName);
      if (marks) {
        onMatch?.(node);
        return marks;
      }
    }
    const candidates = transcript.querySelectorAll('pre, code, .cm-content, [data-language="json"], [data-message-author-role="assistant"], article[data-turn="assistant"]');
    for (let i = candidates.length - 1; i >= Math.max(0, candidates.length - 32); i--) {
      const node = candidates[i];
      if (node.closest('[data-message-author-role="user"], [data-turn="user"], form, #prompt-textarea')) continue;
      if (onMatch && node.getClientRects && !node.getClientRects().length) continue;
      const marks = extractAnnotation(node.textContent, captureId, pageName);
      if (marks) {
        onMatch?.(node);
        return marks;
      }
    }
    return null;
  }

  function streamingReview(root, captureId, pageName) {
    const widgets = root.querySelectorAll('[data-client-defined-widget="code_block"]');
    const marker = `MANTA-REVIEW-${captureId}`;
    for (let i = widgets.length - 1; i >= Math.max(0, widgets.length - 32); i--) {
      const widget = widgets[i];
      if (widget.closest('[data-message-author-role="user"], [data-turn="user"], form')) continue;
      const code = widget.querySelector?.('pre code, pre, .cm-content') || widget;
      const raw = (code.textContent || '').slice(0, 65536);
      if (!raw.includes(marker) && !raw.includes(`"${captureId}"`)) continue;
      const page = raw.match(/"pageName"\s*:\s*"([^"\\]+)"/)?.[1];
      const marks = [];
      const start = raw.match(/"marks"\s*:\s*\[/);
      if (start && sameReviewPage(page, pageName)) {
        const tail = raw.slice(start.index + start[0].length);
        const object = /^\s*,?\s*(\{(?:"(?:\\[\s\S]|[^"\\])*"|[^{}"])*\})/;
        let rest = tail;
        for (let match; (match = object.exec(rest)); rest = rest.slice(match[0].length)) {
          try {
            const valid = parseAnnotationText(JSON.stringify({ captureId, marks: [JSON.parse(match[1])] }), captureId);
            if (valid) marks.push(...valid);
          } catch { /* Ignore malformed or incomplete marks. */ }
        }
      }
      return { code, marks };
    }
    return null;
  }

  function stableAnnotationReply(read, clock = Date.now) {
    let previous = null, since = 0;
    return () => {
      const marks = read();
      const key = marks === null ? null : JSON.stringify(marks);
      if (key !== previous) { previous = key; since = clock(); }
      return marks !== null && clock() - since >= 800 ? marks : null;
    };
  }

  function layoutCallouts(items, width, height, unit, hasInk = () => false) {
    const pad = 5 * unit;
    const occupied = items.map(({ l, t, r, b }) => ({ x: l, y: t, w: r - l, h: b - t }));
    const overlaps = (a, b) => a.x < b.x + b.w + pad && a.x + a.w + pad > b.x && a.y < b.y + b.h + pad && a.y + a.h + pad > b.y;
    let overflow = height;
    for (const item of items) {
      const { l, t, r, b, w, h } = item;
      const clampX = x => Math.max(pad, Math.min(width - w - pad, x));
      const choices = [];
      for (let i = 0; i < 6; i++) {
        for (const y of [t - h - 2 * pad - i * h, b + 3 * pad + i * h]) {
          for (const x of [l, r - w, (l + r - w) / 2, l - w - pad, r + pad]) choices.push({ x: clampX(x), y, w, h });
        }
      }
      item.label = choices.find(p => p.y >= pad && p.y + h + pad <= height && !occupied.some(q => overlaps(p, q)) && !hasInk(p));
      if (!item.label) {
        item.label = { x: clampX(l), y: overflow + pad, w, h };
        overflow += h + pad * 2;
      }
      occupied.push(item.label);
    }
    return Math.ceil(overflow);
  }

  function referenceMark(captureId, ordinal, route) {
    if (location.pathname + location.search !== route) return false;
    const composer = findComposer();
    if (!composer?.isConnected) return false;
    const reference = `[Manta ${captureId} #${ordinal}]`;
    const draft = getDraftText(composer);
    if (!draft.includes(reference)) setComposerText(composer, draft ? `${draft} ${reference}` : reference);
    else composer.focus?.();
    return true;
  }

  function placeInlineReview(match, widget, review, placement) {
    if (placement === 'top') {
      const turn = match.closest?.('[data-message-author-role="assistant"], [data-turn="assistant"]');
      let prose;
      for (let node = widget.parentElement; node && node !== turn; node = node.parentElement) {
        if (node.matches?.('.markdown, .prose')) prose = node;
      }
      const container = prose || turn || widget.closest?.('.markdown, .prose') || widget.parentElement;
      if (container && container !== widget) { container.prepend(review); return; }
    }
    widget.after(review);
  }

  function mountInlineReview(match, review, placement) {
    if (!match?.isConnected) return;
    const widget = match.closest('[data-client-defined-widget="code_block"]');
    if (widget) {
      placeInlineReview(match, widget, review, placement);
      review.mantaCodeWidget = widget;
      widget.hidden = review.open !== false;
      return;
    }
    const message = match.closest('[data-message-author-role="assistant"], [data-turn="assistant"]');
    const prose = match.closest('.markdown, .prose');
    let anchor = match.closest('pre') || match;
    if (prose && prose !== match && prose.contains(anchor)) {
      // ChatGPT wraps the pre in a widget with its own flex/scroll layout.
      while (anchor.parentElement && anchor.parentElement !== prose) anchor = anchor.parentElement;
    } else if (!message) {
      // Older layouts may have neither a prose wrapper nor turn metadata.
      for (let node = anchor.parentElement; node && node !== document.body && node.tagName !== 'MAIN'; node = node.parentElement) {
        const { overflowX } = window.getComputedStyle(node);
        if (/^(auto|scroll)$/.test(overflowX)) anchor = node;
      }
    }
    if (placement === 'top' && (prose || message)) (prose || message).prepend(review);
    else if ((!prose || anchor.parentElement !== prose) && message) message.append(review);
    else anchor.after(review);
  }

  function inlineReviewLoading(match, placement) {
    const widget = match?.closest('[data-client-defined-widget="code_block"]');
    if (!widget?.isConnected) return;
    const shell = document.createElement('div');
    shell.setAttribute('role', 'status');
    shell.style.cssText = 'margin:1rem 0;border-radius:18px;overflow:hidden;padding:1rem;background:color-mix(in srgb,currentColor 7%,transparent)';
    const title = document.createElement('span');
    title.textContent = 'Preparing annotated page…';
    const shimmer = document.createElement('div');
    shimmer.style.cssText = 'height:clamp(12rem,40vh,26rem);margin-top:.75rem;border-radius:12px;background:linear-gradient(110deg,transparent 15%,color-mix(in srgb,currentColor 18%,transparent) 50%,transparent 85%);background-size:220% 100%';
    if (typeof window !== 'undefined' && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      shimmer.animate?.([{ backgroundPosition: '100% 0' }, { backgroundPosition: '-100% 0' }], { duration: 1350, iterations: Infinity });
    }
    shell.append(title, shimmer);
    placeInlineReview(match, widget, shell, placement);
    // Keep the widget available to the reply matcher while the JSON settles.
    const previousVisibility = widget.style.visibility;
    const previousPosition = widget.style.position;
    widget.style.visibility = 'hidden';
    widget.style.position = 'absolute';
    return { widget, shell, shimmer, clear() {
      shell.querySelector?.('canvas')?.mantaRelease?.();
      shell.remove();
      widget.style.visibility = previousVisibility;
      widget.style.position = previousPosition;
    } };
  }

  function tintReviewPage(pixels) {
    for (let i = 0; i < pixels.length; i += 4) {
      const ink = (1 - (pixels[i] * .2126 + pixels[i + 1] * .7152 + pixels[i + 2] * .0722) / 255) * pixels[i + 3] / 255;
      pixels[i] = 33 + 202 * ink;
      pixels[i + 1] = 39 + 202 * ink;
      pixels[i + 2] = 57 + 193 * ink;
      pixels[i + 3] = 255;
    }
  }

  function proseMarkOrdinal(href, captureId) {
    const prefix = `#manta-${captureId}-`;
    if (!href?.startsWith(prefix)) return null;
    const number = href.slice(prefix.length);
    return /^[1-9][0-9]*$/.test(number) ? Number(number) : null;
  }

  function routeReviewConnectors(links, pageRight, viewportRight) {
    // Pick separate ports for different boxes with nearly level edges. Multiple
    // references to the same box intentionally finish at the same point.
    const ports = new Map();
    for (const link of [...links].sort((a, b) => a.y - b.y || a.ordinal - b.ordinal)) {
      if (ports.has(link.ordinal)) continue;
      const candidates = [0, -6, 6, -12, 12, -18, 18].map(offset => link.y + offset)
        .filter(y => y >= link.top && y <= link.bottom);
      ports.set(link.ordinal, candidates.find(y => [...ports.values()].every(other => Math.abs(other - y) >= 5)) ?? link.y);
    }
    const sources = new Map();
    const spans = links.map(link => {
      const y = ports.get(link.ordinal);
      const direction = y < link.startY ? -1 : 1;
      const row = link.chip ? `${Math.round(link.startY)}:${direction}` : null;
      const offset = row === null ? 0 : sources.get(row) || 0;
      if (row !== null) sources.set(row, offset + 1);
      // Exit chips vertically before turning right so we don't cross their neighbors.
      const exitY = link.startY + (link.chip ? direction * (3 + offset * 1.5) : 0);
      return { ...link, y, exitY, low: Math.min(exitY, y), high: Math.max(exitY, y) };
    }).sort((a, b) => a.low - b.low || a.high - b.high || a.ordinal - b.ordinal);
    const lanes = [];
    for (const span of spans) {
      let lane = lanes.findIndex(end => end + 5 < span.low);
      if (lane < 0) lane = lanes.length;
      lanes[lane] = span.high;
      span.lane = lane;
    }
    if (!lanes.length) return spans;
    const step = 7;
    const first = Math.min(pageRight + 8, viewportRight - 4 - (lanes.length - 1) * step);
    for (const span of spans) span.rail = first + span.lane * step;
    return spans;
  }

  function connectProseMarks(match, review, canvas, captureId, items) {
    const turn = match?.closest('[data-turn="assistant"], [data-testid^="conversation-turn-"]') ||
      match?.closest('[data-message-author-role="assistant"]') || review.parentElement;
    if (!review.isConnected || !turn || !items.length) return;
    const ns = 'http://www.w3.org/2000/svg';
    let state = review.mantaConnectors;
    if (!state) {
      const svg = document.createElementNS(ns, 'svg');
      svg.setAttribute('aria-hidden', 'true');
      svg.style.cssText = 'position:absolute;left:0;top:0;width:1px;height:1px;overflow:visible;pointer-events:none;z-index:2';
      review.style.position = 'relative';
      review.append(svg);
      state = review.mantaConnectors = { svg, paths: new Map() };
      const draw = () => {
        const origin = svg.getBoundingClientRect(), page = canvas.getBoundingClientRect();
        const links = [];
        for (const [link, { item, path }] of state.paths) {
          const a = link.getBoundingClientRect();
          if (!review.open || !page.width || !a.width) { path.removeAttribute('d'); continue; }
          const x = page.left + item.r / (canvas.mantaPageWidth || canvas.width) * page.width - origin.left;
          const top = page.top + item.t / canvas.height * page.height - origin.top;
          const bottom = page.top + item.b / canvas.height * page.height - origin.top;
          const y = (top + bottom) / 2;
          const chip = link === item.referenceButton;
          links.push({ path, x, y, top, bottom, chip, ordinal: item.ordinal,
            startX: (chip ? a.left + a.width / 2 : a.right + 2) - origin.left,
            startY: (chip ? (y < a.top - origin.top ? a.top : a.bottom) : a.top + a.height / 2) - origin.top });
        }
        for (const { path, x, y, rail, exitY, startX, startY } of routeReviewConnectors(links,
          page.right - origin.left, document.documentElement.clientWidth - origin.left)) {
          path.setAttribute('d', `M ${startX} ${startY} V ${exitY} H ${rail} V ${y} H ${x}`);
        }
      };
      state.draw = draw;
      review.addEventListener('toggle', () => requestAnimationFrame(draw));
      if (typeof ResizeObserver === 'function') state.resize = new ResizeObserver(draw);
    }
    if (state.turn !== turn) {
      state.resize?.disconnect();
      state.resize?.observe(turn);
      state.resize?.observe(canvas);
      state.turn = turn;
    }
    // Only match exact, unambiguous prose—not code, another reply, or the preview itself.
    const normalize = text => text.replace(/\s+/g, ' ').trim();
    const blocks = [...turn.querySelectorAll('p, li, blockquote')].filter(block =>
      !block.closest('[data-manta-review], [data-client-defined-widget="code_block"], [data-message-author-role="user"]'));
    const prose = blocks.map(block => [block, normalize(block.textContent)]);
    const targets = new Map();
    for (const item of items) {
      for (const quote of item.refs || []) {
        const matching = prose.filter(([, text]) => text.includes(normalize(quote)));
        const hits = matching.filter(([outer]) => !matching.some(([inner]) => inner !== outer && outer.contains(inner)));
        if (hits.length !== 1) continue;
        const [block] = hits[0];
        let link = [...block.querySelectorAll('[data-manta-prose]')].find(el => el.dataset.mantaProse === `${captureId}:${item.ordinal}`);
        if (!link) {
          link = document.createElement('button');
          link.type = 'button';
          link.dataset.mantaProse = `${captureId}:${item.ordinal}`;
          link.textContent = `#${item.ordinal}`;
          link.setAttribute('aria-label', `Reference ${item.name}`);
          link.style.cssText = 'margin-inline:.4em;padding:0 .35em;border:1px solid currentColor;border-radius:.4em;cursor:pointer';
          block.append(link);
        }
        targets.set(link, item);
      }
    }
    for (const link of turn.querySelectorAll('a[href]')) {
      const item = items[proseMarkOrdinal(link.getAttribute('href'), captureId) - 1];
      if (item) targets.set(link, item);
    }
    const linked = new Set(targets.values());
    for (const item of items) {
      if (!item.referenceButton) continue;
      item.referenceButton.hidden = linked.has(item);
      if (!linked.has(item)) targets.set(item.referenceButton, item);
    }
    const showActive = () => {
      const active = state.hovered || state.focused;
      const item = state.paths.get(active)?.item;
      canvas.mantaHighlight?.(item);
      canvas.mantaDescribeMark?.(item);
      for (const [link, { path, item: target }] of state.paths) {
        path.setAttribute('opacity', link === active && review.open && markInView(canvas, target) ? '.65' : '0');
      }
    };
    state.showActive = showActive;
    for (const [link, binding] of state.paths) {
      if (targets.has(link)) continue;
      if (state.hovered === link) state.hovered = null;
      if (state.focused === link) state.focused = null;
      binding.events.abort();
      binding.path.remove();
      if (link.dataset.mantaProse) link.remove();
      state.paths.delete(link);
    }
    for (const [link, item] of targets) {
      if (state.paths.has(link)) continue;
      const path = document.createElementNS(ns, 'path');
      path.setAttribute('fill', 'none');
      path.setAttribute('stroke', 'currentColor');
      path.setAttribute('stroke-width', '1.5');
      path.setAttribute('opacity', '0');
      state.svg.append(path);
      link.style.color = 'inherit';
      const events = new AbortController();
      const opts = { signal: events.signal };
      link.addEventListener('pointerenter', () => { state.hovered = link; showActive(); }, opts);
      link.addEventListener('pointerleave', () => { if (state.hovered === link) state.hovered = null; showActive(); }, opts);
      link.addEventListener('focus', () => { state.focused = link; showActive(); }, opts);
      link.addEventListener('blur', () => { if (state.focused === link) state.focused = null; showActive(); }, opts);
      if (link !== item.referenceButton) link.addEventListener('click', event => {
        event.preventDefault();
        if (!review.open || !markInView(canvas, item)) {
          review.open = true;
          requestAnimationFrame(() => {
            const anchor = document.createElement('span');
            anchor.style.cssText = `position:absolute;left:50%;top:${(item.t + item.b) / 2 / canvas.height * 100}%;pointer-events:none`;
            canvas.parentElement.append(anchor);
            anchor.scrollIntoView({ block: 'center', inline: 'nearest' });
            anchor.remove();
            canvas.mantaHighlight?.(item);
          });
        } else if (canvas.mantaSelectMark) canvas.mantaSelectMark(item);
        else canvas.mantaReference?.(item);
      }, opts);
      if (link !== item.referenceButton) link.title = 'Jump to mark if offscreen; otherwise insert reference';
      state.paths.set(link, { item, path, events });
    }
    showActive();
    state.draw();
  }

  function markInView(canvas, item) {
    const rect = canvas.getBoundingClientRect();
    const y = rect.top + (item.t + item.b) / 2 / canvas.height * rect.height;
    return rect.height > 0 && y >= 0 && y <= window.innerHeight;
  }

  function installMarkPopover(review, canvas) {
    const stage = canvas.parentElement;
    const card = document.createElement('div');
    card.dataset.mantaMarkPopover = '';
    card.hidden = true;
    card.style.cssText = 'position:absolute;z-index:4;width:min(16rem,calc(100% - 12px));box-sizing:border-box;padding:.65rem .8rem;border:1px solid color-mix(in srgb,currentColor 22%,transparent);border-radius:.65rem;background:var(--main-surface-primary, Canvas);box-shadow:0 4px 16px #0005;font-size:.875rem';
    const title = document.createElement('strong');
    const actions = document.createElement('div');
    actions.style.cssText = 'display:flex;flex-wrap:wrap;gap:.5rem;margin-top:.25rem';
    const insert = document.createElement('button');
    insert.type = 'button';
    insert.textContent = 'Insert reference';
    const dismiss = document.createElement('button');
    dismiss.type = 'button';
    dismiss.textContent = 'Close';
    for (const button of [insert, dismiss]) button.style.cssText = 'min-height:44px;cursor:pointer;text-decoration:underline;touch-action:manipulation';
    actions.append(insert, dismiss);
    card.append(title, actions);
    stage.append(card);
    let current, pinned, pending, listeners;
    const close = () => {
      clearTimeout(pending);
      listeners?.abort();
      listeners = null;
      current = pinned = undefined;
      card.hidden = true;
      canvas.mantaPopoverHighlight?.(undefined);
    };
    const show = item => {
      clearTimeout(pending);
      if (!item) {
        if (!pinned && !card.contains(document.activeElement)) pending = setTimeout(close, 180);
        return;
      }
      if (pinned && pinned !== item) return;
      current = item;
      const text = `#${item.ordinal} · ${item.name.replace(/^#\d+\s*/, '') || 'Mark'}`;
      if (title.textContent !== text) title.textContent = text;
      card.hidden = false;
      const page = canvas.getBoundingClientRect();
      const x = item.l / (canvas.mantaPageWidth || canvas.width) * page.width;
      const top = item.t / canvas.height * page.height;
      const bottom = item.b / canvas.height * page.height;
      card.style.left = `${Math.max(6, Math.min(x, page.width - card.offsetWidth - 6))}px`;
      const below = bottom + 5;
      card.style.top = `${Math.max(0, below + card.offsetHeight <= page.height ? below : top - card.offsetHeight - 5)}px`;
      canvas.mantaPopoverHighlight?.(item);
      if (!listeners) {
        listeners = new AbortController();
        const options = { capture: true, signal: listeners.signal };
        document.addEventListener('pointerdown', event => {
          if (event.target !== canvas && !card.contains(event.target)) close();
        }, options);
        document.addEventListener('keydown', event => { if (event.key === 'Escape') close(); }, options);
      }
    };
    canvas.mantaDescribeMark = show;
    canvas.mantaSelectMark = item => {
      if (pinned === item) { close(); return; }
      pinned = item;
      show(item);
    };
    canvas.mantaCloseMark = close;
    card.addEventListener('pointerenter', () => clearTimeout(pending));
    card.addEventListener('pointerleave', () => show());
    card.addEventListener('focusout', event => { if (!card.contains(event.relatedTarget)) show(); });
    dismiss.addEventListener('click', close);
    insert.addEventListener('click', () => {
      if (current) canvas.mantaReference?.(current);
      close();
    });
    review.addEventListener('toggle', () => { if (!review.open) close(); });
  }

  function regionReference(captureId, id, box, label) {
    const coords = box.map(n => n.toFixed(3)).join(', ');
    return `[Manta ${captureId} region ${id}; box [${coords}] (normalized left, top, right, bottom)${label ? `; ${label}` : ''}]`;
  }

  function installRegionEditor(review, canvas, captureId, pageHeight) {
    const route = location.pathname + location.search;
    const stage = document.createElement('div');
    stage.style.cssText = 'position:relative;margin-top:.75rem';
    canvas.style.marginTop = '0';
    stage.append(canvas);
    const layer = document.createElement('div');
    layer.style.cssText = `position:absolute;inset:0 0 auto;height:${pageHeight / canvas.height * 100}%;pointer-events:none;touch-action:none`;
    stage.append(layer);
    const controls = document.createElement('div');
    controls.style.cssText = 'display:flex;flex-wrap:wrap;gap:.5rem;margin-top:.75rem';
    const button = (text, fn) => {
      const el = document.createElement('button');
      el.type = 'button'; el.textContent = text;
      el.style.cssText = 'border:1px solid currentColor;border-radius:.5rem;padding:.25rem .5rem;cursor:pointer';
      el.addEventListener('click', fn);
      controls.append(el);
      return el;
    };
    let mode = '', selected, drag, counter = 0;
    const regions = new Map();
    const status = document.createElement('span');
    status.setAttribute('role', 'status');
    const updateDraft = (region, action) => {
      if (location.pathname + location.search !== route) return;
      const composer = findComposer();
      if (!composer?.isConnected) return;
      const draft = getDraftText(composer);
      const next = regionReference(captureId, region.id, region.box, region.label);
      let text = draft;
      if (region.token && draft.includes(region.token)) text = draft.replace(region.token, action === 'delete' ? '' : next);
      else if (action === 'insert') text = draft ? `${draft}\n${next}` : next;
      if (text !== draft) setComposerText(composer, text.trim());
      region.token = next;
    };
    const arm = next => {
      mode = mode === next ? '' : next;
      layer.style.pointerEvents = mode ? 'auto' : 'none';
      layer.style.cursor = mode ? 'crosshair' : '';
      status.textContent = mode ? 'Drag across the notebook page to select a region.' : '';
      add.setAttribute('aria-pressed', String(mode === 'new'));
      redraw.setAttribute('aria-pressed', String(mode === 'edit'));
    };
    const add = button('Draw highlight', () => arm('new'));
    const picker = document.createElement('select');
    picker.setAttribute('aria-label', 'Your highlighted regions');
    controls.append(picker);
    const label = document.createElement('input');
    label.type = 'text'; label.maxLength = 100; label.placeholder = 'Optional region label';
    label.setAttribute('aria-label', 'Region label');
    controls.append(label);
    const redraw = button('Redraw', () => arm('edit'));
    const insert = button('Insert tag', () => updateDraft(selected, 'insert'));
    const remove = button('Delete', () => {
      updateDraft(selected, 'delete');
      selected.element.remove();
      regions.delete(selected.id);
      selected = regions.values().next().value;
      arm('');
      refresh();
    });
    const refresh = () => {
      picker.replaceChildren(...Array.from(regions.values(), region => {
        const option = document.createElement('option');
        option.value = region.id; option.textContent = `${region.id}${region.label ? ` · ${region.label}` : ''}`;
        region.element.style.borderStyle = selected === region ? 'solid' : 'dashed';
        return option;
      }));
      picker.value = selected?.id || '';
      label.value = selected?.label || '';
      for (const el of [picker, label, redraw, insert, remove]) el.disabled = !selected;
    };
    picker.addEventListener('change', () => { selected = regions.get(picker.value); refresh(); });
    label.addEventListener('change', () => {
      if (!selected) return;
      selected.label = label.value.trim();
      updateDraft(selected, 'update');
      refresh();
    });
    const point = event => {
      const bounds = layer.getBoundingClientRect();
      const clamp = n => Math.max(0, Math.min(1, n));
      return [clamp((event.clientX - bounds.left) / bounds.width), clamp((event.clientY - bounds.top) / bounds.height)];
    };
    const bounds = (a, b) => [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])];
    const paint = (element, [l, t, r, b]) => {
      element.style.cssText = `position:absolute;box-sizing:border-box;left:${l * 100}%;top:${t * 100}%;width:${(r-l) * 100}%;height:${(b-t) * 100}%;border:2px solid #7dd3fc;background:#38bdf840;pointer-events:none`;
    };
    layer.addEventListener('pointerdown', event => {
      if (!mode || drag || event.button !== 0 || (mode === 'edit' && !selected)) return;
      const element = document.createElement('div');
      drag = { pointer: event.pointerId, start: point(event), element, target: mode === 'edit' ? selected : null };
      layer.append(element);
      layer.setPointerCapture(event.pointerId);
    });
    layer.addEventListener('pointermove', event => {
      if (drag?.pointer === event.pointerId) paint(drag.element, bounds(drag.start, point(event)));
    });
    layer.addEventListener('pointerup', event => {
      if (drag?.pointer !== event.pointerId) return;
      const box = bounds(drag.start, point(event));
      const { element, target } = drag;
      drag = null;
      if (box[2] - box[0] < .005 || box[3] - box[1] < .005) { element.remove(); return; }
      selected = target || { id: `R${++counter}`, label: '' };
      selected.element?.remove();
      Object.assign(selected, { box, element });
      paint(element, box);
      regions.set(selected.id, selected);
      arm('');
      refresh();
      updateDraft(selected, target ? 'update' : 'insert');
      status.textContent = `${selected.id} saved. Nothing sent.`;
    });
    const cancel = () => { drag?.element.remove(); drag = null; };
    layer.addEventListener('pointercancel', cancel);
    layer.addEventListener('lostpointercapture', cancel);
    controls.append(status);
    const tools = document.createElement('details');
    const summary = document.createElement('summary');
    summary.textContent = 'Edit marks';
    summary.style.cssText = 'cursor:pointer;font-size:.875rem;opacity:.75';
    tools.style.marginTop = '.6rem';
    tools.append(summary, controls);
    tools.addEventListener('toggle', () => { if (!tools.open) { cancel(); arm(''); } });
    review.append(stage, tools);
    refresh();
  }

  // One observer per document. Ignore edits inside our own UI: reapplying the
  // active mark can otherwise mutate the popover and trigger itself forever.
  const reviewWatchers = new Set();
  let reviewObserver;
  function updateReviews(records = []) {
    const changes = records.filter(({ target }) => {
      const element = target.nodeType === 1 ? target : target.parentElement;
      return !element?.closest('[data-manta-review]');
    });
    if (records.length && !changes.length) return;
    for (const update of reviewWatchers) update(changes);
  }

  function watchReview(refresh) {
    if (!reviewObserver) {
      reviewObserver = new MutationObserver(updateReviews);
      reviewObserver.observe(document.documentElement || document.body, { childList: true, characterData: true, subtree: true });
    }
    reviewWatchers.add(refresh);
    return () => {
      reviewWatchers.delete(refresh);
      if (!reviewWatchers.size) {
        reviewObserver.disconnect();
        reviewObserver = null;
        pageVisibility?.disconnect();
        pageVisibility = null;
      }
    };
  }

  function showInlineReview(match, canvas, captureId, items = [], placement = 'bottom', interactive = false, pageHeight = canvas.height) {
    if (!match?.isConnected && typeof MutationObserver !== 'function') return;
    const selector = `[data-manta-review="${captureId}"]`;
    if (document.querySelector(selector)) return;
    const review = document.createElement('details');
    review.open = true;
    review.dataset.mantaReview = captureId;
    review.mantaMove = next => {
      placement = next;
      if (match?.isConnected) mountInlineReview(match, review, placement);
    };
    review.style.cssText = 'display:block;box-sizing:border-box;clear:both;width:100%;max-width:100%;min-width:0;margin:1rem 0 0';
    const label = document.createElement('summary');
    label.textContent = 'Manta · Annotated page';
    label.style.cssText = 'cursor:pointer;font-size:.875rem;font-weight:600;padding:.6rem .8rem;border-radius:.6rem;background:color-mix(in srgb,currentColor 9%,transparent)';
    const preview = interactive ? canvas : document.createElement('canvas');
    if (!interactive) {
      preview.width = canvas.width;
      preview.height = canvas.height;
      preview.getContext('2d').drawImage(canvas, 0, 0);
    }
    preview.setAttribute('role', 'img');
    preview.setAttribute('aria-label', 'Notebook page with ChatGPT annotations');
    preview.style.cssText = 'display:block;width:100%;height:auto;margin-top:.75rem;border-radius:6px;touch-action:pan-y pinch-zoom';
    if (interactive) {
      review.append(label);
      installRegionEditor(review, preview, captureId, pageHeight);
    } else review.append(label, preview);
    review.addEventListener?.('toggle', () => {
      if (review.mantaCodeWidget) review.mantaCodeWidget.hidden = review.open;
    });
    if (items.length) {
      const route = location.pathname + location.search;
      const controls = document.createElement('div');
      controls.style.cssText = 'margin-top:.5rem';
      const feedback = document.createElement('span');
      feedback.setAttribute('role', 'status');
      const select = item => {
        feedback.textContent = referenceMark(captureId, item.ordinal, route)
          ? `Added #${item.ordinal} to your draft. Nothing sent.` : 'Open the original chat to reference this mark.';
      };
      for (const item of items) {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = `#${item.ordinal}`;
        button.setAttribute('aria-label', `Reference ${item.name}`);
        button.style.cssText = 'margin:0 .35rem .35rem 0;padding:.3rem .65rem;border:1px solid color-mix(in srgb,currentColor 22%,transparent);border-radius:999px;cursor:pointer;text-align:left';
        button.addEventListener('click', () => canvas.mantaSelectMark ? canvas.mantaSelectMark(item) : select(item));
        item.referenceButton = button;
        controls.append(button);
      }
      preview.mantaReference = select;
      review.append(controls, feedback);
      if (interactive) installMarkPopover(review, preview);
    }
    mountInlineReview(match, review, placement);
    connectProseMarks(match, review, preview, captureId, items);
    preview.mantaWatchVisibility?.();
    // ChatGPT can replace the streamed code widget when it finalizes a reply.
    // Re-find the same capture instead of attaching to whichever reply is last.
    if (typeof MutationObserver === 'function') {
      let removalTimer;
      const dispose = () => {
        if (review.isConnected) return;
        unwatch();
        preview.mantaCloseMark?.();
        const state = review.mantaConnectors;
        state?.resize?.disconnect();
        state?.paths.forEach(({ events }, link) => {
          events.abort();
          if (link.dataset.mantaProse) link.remove();
        });
        state?.paths.clear();
        if (review.mantaCodeWidget && !document.querySelector(selector)) review.mantaCodeWidget.hidden = false;
        preview.mantaRelease?.();
        preview.width = 0;
      };
      const unwatch = watchReview(changes => {
        if (!review.isConnected && !document.querySelector(selector)) {
          if (match?.isConnected) mountInlineReview(match, review, placement);
          else findAnnotationReply(document, captureId, node => {
            match = node;
            mountInlineReview(node, review, placement);
          });
        }
        if (!review.isConnected) {
          // Allow a streamed widget replacement, but don't pin a departed chat.
          removalTimer ??= setTimeout(dispose, 1000);
          return;
        }
        const remounted = removalTimer != null;
        if (remounted) { clearTimeout(removalTimer); removalTimer = null; }
        const turn = review.mantaConnectors?.turn;
        if (remounted || !turn?.isConnected || changes.some(({ target }) => turn.contains(target))) {
          connectProseMarks(match, review, preview, captureId, items);
        }
      });
      if (!review.isConnected) removalTimer = setTimeout(dispose, 1000);
    }
  }

  let releaseReview;

  // Two full-size RGBA surfaces per inline page can exhaust Safari's canvas
  // budget. Keep the compressed source and the page's CSS footprint instead
  // when far offscreen. A late decode must not resurrect a discarded review.
  let pageVisibility;
  function updatePageVisibility(entries) {
    for (const entry of entries) entry.target.mantaVisible?.(entry.isIntersecting).catch(console.warn);
  }

  function manageReviewPixels(canvas, background, blob, paint) {
    const width = canvas.width;
    let generation = 0;
    const clear = () => {
      generation++;
      canvas.width = background.width = 0;
    };
    canvas.mantaRelease = () => {
      pageVisibility?.unobserve(canvas);
      canvas.mantaVisible = null;
      clear();
    };
    if (typeof IntersectionObserver !== 'function') return;
    canvas.mantaWatchVisibility = () => {
      canvas.mantaPageWidth = width;
      canvas.style.aspectRatio = `${width} / ${canvas.height}`;
      canvas.mantaVisible = async visible => {
        if (!visible) return clear();
        if (canvas.width) return;
        const revision = ++generation;
        const bitmap = await createImageBitmap(blob);
        try {
          if (revision !== generation) return;
          background.width = canvas.width = width;
          paint(bitmap);
        } finally { bitmap.close(); }
      };
      pageVisibility ??= new IntersectionObserver(updatePageVisibility, { rootMargin: '600px 0px' });
      pageVisibility.observe(canvas);
    };
  }

  async function drawAnnotationPreview(blob, marks, sourceUrl, captureId, onRendered, inline = false, dark = false, streaming = false) {
    if (!marks.length && !streaming && !inline) {
      if (ui.previewImg.getAttribute('src') === sourceUrl) ui.annotationMeta.textContent = 'ChatGPT returned no marks.';
      return;
    }
    const image = await createImageBitmap(blob);
    let retained = false;
    try {
      const latest = !inline && ui.previewImg.getAttribute('src') === sourceUrl;
      if (latest) releaseReview?.();
      const canvas = latest ? ui.annotationCanvas : document.createElement('canvas');
      canvas.width = image.width;
      canvas.height = image.height;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(image, 0, 0);
      const { width: w, height: h } = canvas;
      let background = image;
      const paintBackground = bitmap => {
        const bg = background.getContext('2d');
        bg.drawImage(bitmap, 0, 0);
        if (dark) {
          const page = bg.getImageData(0, 0, w, h);
          tintReviewPage(page.data);
          bg.putImageData(page, 0, 0);
        }
      };
      if (inline) {
        background = document.createElement('canvas');
        background.width = w;
        background.height = h;
        paintBackground(image);
      }
      const unit = Math.min(w, h) / 400;
      const font = `600 ${10 * unit}px sans-serif`;
      let pixels = ctx.getImageData?.(0, 0, w, h).data;
      ctx.font = font;
      const items = marks.map(({ kind, category, box, text, refs }, i) => {
        const [l, t, r, b] = box.map((v, i) => v * (i % 2 ? h : w));
        const name = `#${i + 1}${text ? `  ${text}` : ''}`;
        return { kind, category, l, t, r, b, name, refs, ordinal: i + 1, w: Math.min(w - 10 * unit, ctx.measureText(name).width + 8 * unit), h: 17 * unit };
      });
      const expandedHeight = layoutCallouts(items, w, h, unit, rect => {
        if (!pixels) return false;
        const step = Math.max(1, Math.floor(unit));
        for (let y = Math.ceil(rect.y); y < rect.y + rect.h; y += step) for (let x = Math.ceil(rect.x); x < rect.x + rect.w; x += step) {
          const i = (y * w + x) * 4;
          if (pixels[i + 3] > 127 && pixels[i] + pixels[i + 1] + pixels[i + 2] < 480) return true;
        }
        return false;
      });
      pixels = null; // Layout is complete; pointer handlers need no raw RGBA copy.
      const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
      canvas.height = inline ? h : expandedHeight;
      if (inline) for (const item of items) {
        const size = 13 * unit;
        item.badge = { x: clamp(item.r + 3 * unit, 0, w - size), y: clamp(item.t - size, 0, h - size), size };
        if (item.label.y + item.label.h > h) item.label.y = Math.max(0, item.t - item.label.h - 6 * unit);
      }
      let hovered;
      let linked;
      let popoverMark;
      const palette = dark ? darkAnnotationColors : annotationColors;
      const render = () => {
        if (!canvas.width) return;
        ctx.fillStyle = dark ? '#212739' : '#fff'; ctx.fillRect(0, 0, w, canvas.height);
        ctx.drawImage(background, 0, 0);
        ctx.font = font;
        ctx.textBaseline = 'middle';
        const active = hovered || popoverMark || linked;
        for (const item of items) {
          const { kind, category, l, t, r, b, label } = item;
          const [accent, , ink] = palette[category];
          ctx.strokeStyle = active === item ? ink : accent;
          const underline = Math.min(h - unit, b + 2 * unit);
          ctx.lineWidth = (active === item ? 2.6 : inline ? 1 : 1.6) * unit;
          ctx.beginPath();
          ctx.fillStyle = `${accent}${active === item ? '70' : inline ? '25' : '48'}`;
          ctx.fillRect(l - unit, t - unit, r - l + 2 * unit, b - t + 2 * unit);
          if (kind === 'outline') ctx.strokeRect(l, t, r - l, b - t);
          else { ctx.moveTo(l, underline); ctx.lineTo(r, underline); ctx.stroke(); }
          if (inline) continue;
          const tx = clamp(label.x + label.w / 2, l, r);
          const ty = kind === 'outline' ? clamp(label.y + label.h / 2, t, b) : underline;
          const sx = clamp(tx, label.x, label.x + label.w), sy = clamp(ty, label.y, label.y + label.h);
          if (Math.hypot(tx - sx, ty - sy) < 3 * unit) continue;
          const a = Math.atan2(ty - sy, tx - sx), head = 4 * unit;
          ctx.lineWidth = unit; ctx.beginPath(); ctx.moveTo(sx, sy); ctx.lineTo(tx, ty);
          for (const wing of [-0.55, 0.55]) { ctx.moveTo(tx, ty); ctx.lineTo(tx - head * Math.cos(a + wing), ty - head * Math.sin(a + wing)); }
          ctx.stroke();
        }
        for (const item of items) {
          const { category, name, label: { x, y, w, h } } = item;
          const [, background, ink, hoverBackground] = palette[category];
          if (inline) {
            const { x, y, size } = item.badge;
            ctx.fillStyle = background; ctx.fillRect(x, y, size, size);
            ctx.fillStyle = ink; ctx.fillText(String(item.ordinal), x + 3 * unit, y + size / 2, size - 4 * unit);
            continue;
          }
          ctx.fillStyle = active === item ? hoverBackground || ink : background; ctx.fillRect(x, y, w, h);
          ctx.fillStyle = active === item && !dark ? background : ink; ctx.fillText(name, x + 4 * unit, y + h / 2, w - 8 * unit);
        }
      };
      if (inline) manageReviewPixels(canvas, background, blob, bitmap => {
        paintBackground(bitmap);
        render();
      });
      if (inline) canvas.mantaHighlight = item => { if (linked !== item) { linked = item; render(); } };
      if (inline) {
        canvas.mantaPopoverHighlight = item => { if (popoverMark !== item) { popoverMark = item; render(); } };
      }
      if (!latest && !inline) {
        render();
        onRendered?.(canvas, items);
        return;
      }
      const route = location.pathname + location.search;
      const addReference = ({ ordinal }) => {
        if (inline) { canvas.mantaReference?.(items[ordinal - 1]); return; }
        ui.annotationMeta.textContent = referenceMark(captureId, ordinal, route)
          ? `Added #${ordinal} to the draft. Nothing sent.` : 'Open the original chat to reference a mark.';
      };
      let drag;
      const point = event => {
        const rect = canvas.getBoundingClientRect();
        return { x: (event.clientX - rect.left) * canvas.width / rect.width, y: (event.clientY - rect.top) * canvas.height / rect.height };
      };
      const hit = ({ x, y }) => {
        const label = items.findLast(item => {
          if (inline) return false;
          const a = item.label;
          return x >= a.x && x <= a.x + a.w && y >= a.y && y <= a.y + a.h;
        });
        if (label) return { item: label, draggable: true };
        if (inline) {
          const item = items.findLast(({ badge: a }) => x >= a.x && x <= a.x + a.size && y >= a.y && y <= a.y + a.size);
          if (item) return { item, draggable: false };
        }
        const item = items.findLast(({ kind, l, t, r, b }) => x >= l && x <= r && y >= t && y <= b + (kind === 'underline' ? 5 * unit : 0));
        return item ? { item, draggable: false } : null;
      };
      const hover = target => {
        if (canvas.style) canvas.style.cursor = target ? 'pointer' : 'default';
        if (hovered !== target?.item) { hovered = target?.item; render(); }
      };
      canvas.onpointerdown = event => {
        if (event.button !== 0 || drag) return;
        const { x, y } = point(event);
        const target = hit({ x, y });
        if (!target) { if (inline) canvas.mantaCloseMark?.(); return; }
        const { item, draggable } = target;
        drag = { item, draggable, id: event.pointerId, x, y, clientX: event.clientX, clientY: event.clientY, left: item.label.x, top: item.label.y, moved: false };
        canvas.setPointerCapture?.(event.pointerId);
      };
      const move = event => {
        if (!drag) {
          const target = hit(point(event));
          hover(target);
          if (inline && event.pointerType !== 'touch') canvas.mantaDescribeMark?.(target?.item);
          return;
        }
        if (event.pointerId !== drag.id) return;
        drag.moved ||= Math.hypot(event.clientX - drag.clientX, event.clientY - drag.clientY) >= 5;
        if (!drag.moved || !drag.draggable) return;
        if (canvas.style) canvas.style.cursor = 'grabbing';
        const p = point(event), label = drag.item.label;
        label.x = clamp(drag.left + p.x - drag.x, 0, canvas.width - label.w);
        label.y = clamp(drag.top + p.y - drag.y, 0, canvas.height - label.h);
        render();
      };
      canvas.onpointermove = move;
      canvas.onpointerup = event => {
        if (!drag || event.pointerId !== drag.id) return;
        move(event);
        const { item, moved } = drag; drag = null;
        if (!moved && inline) canvas.mantaSelectMark?.(item);
        else if (!moved) addReference(item);
        hover(hit(point(event)));
      };
      canvas.onpointerleave = () => { if (!drag) { hover(null); if (inline) canvas.mantaDescribeMark?.(); } };
      canvas.onpointercancel = canvas.onlostpointercapture = () => { if (drag) { drag = null; hover(null); } };
      if (!inline && ui.annotationRefs) ui.annotationRefs.replaceChildren(...items.map(item => {
        const button = document.createElement('button');
        button.type = 'button'; button.className = 'btn sec'; button.textContent = `#${item.ordinal}`;
        button.setAttribute('aria-label', `Reference ${item.name} in chat`);
        button.addEventListener('click', () => addReference(item));
        return button;
      }));
      render();
      onRendered?.(canvas, items, h);
      if (inline) return;
      releaseReview = () => {
        canvas.onpointerdown = canvas.onpointermove = canvas.onpointerup = canvas.onpointerleave = canvas.onpointercancel = canvas.onlostpointercapture = null;
        if (canvas.style) canvas.style.cursor = '';
        ui.annotationRefs?.replaceChildren();
        canvas.width = 0;
        image.close();
        releaseReview = undefined;
      };
      retained = true;
      ui.annotationFrame.hidden = false;
      ui.annotationMeta.textContent = `${marks.length} ${marks.length === 1 ? 'mark' : 'marks'} · drag to move · click to reference`;
    } finally { if (!retained) image.close(); }
  }

  // ---------------------------------------------------------------------------
  // Incoming Ask Handler
  // ---------------------------------------------------------------------------
  async function handleIncomingAsk(msg, batchOnly = false, canSend, stagedBlob, onIdle) {
    if (batchOnly ? !queuedPages.size : !stagedBlob && !msg?.pagePngBase64) return;
    const receivedAt = performance.now();
    const relayTransit = Number.isFinite(msg?.ts) ? Date.now() - msg.ts : null;
    const attachOnly = !batchOnly && msg.type === 'attach';
    const entry = {
      time: new Date().toLocaleTimeString(),
      label: batchOnly ? 'Queued pages' : `${msg.noteName || 'Note'} · p. ${msg.pageNum ?? '?'}`,
      status: 'Received',
    };
    sendHistory.unshift(entry);
    if (sendHistory.length > 30) sendHistory.pop();
    const report = (text, tone, shortLabel) => {
      entry.status = text;
      if (msg?.deliveryId) relayLog(`draft: ${shortLabel}`, msg.deliveryId);
      renderHistory();
      if (ownsBusy || (!busy && sendHistory[0] === entry)) setStatus(text, tone, shortLabel);
    };
    let ownsBusy = true;
    let inlineLoading;
    if (busy) {
      report('Skipped: previous send still in progress', 'err', 'Busy');
      return;
    }
    busy = true;
    const choiceRevision = annotationRevision;
    const annotationsAllowed = () => annotationsEnabled && annotationRevision === choiceRevision;
    renderQueue();
    try {
      report('Received page from Manta…', 'busy', 'Receiving');
      const pageBlob = batchOnly ? null : stagedBlob || base64ToBlob(msg.pagePngBase64, msg.mimeType || 'image/png');
      let cropBlob = null;
      const eraserCapture = !batchOnly && msg.eraserCapture === true;
      let cropNote = eraserCapture ? ' · No pre-erase image' : '';

      if (!attachOnly && !batchOnly && msg.bbox && typeof msg.bbox.left === 'number' && (!eraserCapture || msg.preErasePngBase64)) {
        try {
          const source = eraserCapture ? base64ToBlob(msg.preErasePngBase64) : pageBlob;
          const crop = await cropAndLabelQuestion(source, msg.bbox, eraserCapture ? pageBlob : null);
          if (crop.hasInk) cropBlob = crop.blob;
          else cropNote = ' · No question ink detected';
        } catch (error) {
          console.warn('GPT Relay: crop unavailable', error);
          cropNote = ' · Question crop unavailable';
        }
      }

      if (!batchOnly) {
      releaseReview?.();
      for (const url of previewUrls) URL.revokeObjectURL(url);
      previewUrls = [URL.createObjectURL(pageBlob)];
      ui.previewImg.src = previewUrls[0];
      if (ui.annotationFrame) {
        ui.annotationFrame.hidden = true;
        ui.annotationMeta.textContent = '';
      }
      ui.frames.hidden = false;
      ui.cropFrame.hidden = !cropBlob;
      if (cropBlob) {
        previewUrls.push(URL.createObjectURL(cropBlob));
        ui.cropImg.src = previewUrls[1];
      } else {
        ui.cropImg.removeAttribute('src');
      }
      ui.previewMeta.textContent = `${msg.noteName || 'Note'} · p. ${msg.pageNum ?? '?'} · ${new Date().toLocaleTimeString()}${cropNote}`;
      }

      if (ui.dryRun.checked) {
        report(batchOnly ? 'Dry run: nothing sent' : `Dry run: ${cropBlob ? 'page + question crop' : 'page only'}${cropNote}`, 'ok', 'Dry run');
        setDrawerOpen(true);
        return;
      }

      const composer = findComposer();
      if (!composer) {
        report('ChatGPT composer not found on this page', 'err', 'No composer');
        return;
      }
      const form = composer.closest('form') || document;
      const input = findUploadInput(composer);
      if (!input) {
        report('ChatGPT file upload input not found', 'err', 'No input');
        return;
      }

      const route = location.pathname + location.search;
      const previousReview = annotationsAllowed() && !batchOnly ? draftReviews.get(document) : null;
      const reuse = !batchOnly && annotationsAllowed() && previousReview?.route === route &&
        hasAttachmentName(form, previousReview.marker) ? previousReview : null;
      const captureId = !batchOnly && annotationsAllowed() ? reuse?.id || crypto.randomUUID() : null;
      const sendFullPage = includeFullPage || Boolean(captureId);

      const nonce = captureId ? `${captureId}-${String(++pageOrder).padStart(8, '0')}` : Math.random().toString(36).slice(2, 10);
      const pageName = `supernote-${nonce}-page.png`;
      const originalDraft = getDraftText(composer);
      const promptText = attachOnly || batchOnly || !cropBlob ? '' : msg.prompt || customPrompt || DEFAULT_PROMPT;
      if (!captureId && promptText && !originalDraft) {
        setComposerText(composer, promptText);
      }

      const dt = new DataTransfer();
      if (pageBlob && (sendFullPage || !cropBlob)) {
        dt.items.add(new File([pageBlob], pageName, { type: 'image/png' }));
      }
      if (cropBlob) {
        dt.items.add(new File([cropBlob], `supernote-${nonce}-question.png`, { type: 'image/png' }));
      }
      const instructionName = captureId && `manta-review-${captureId}.txt`;
      if (instructionName && !reuse) {
        const base = originalDraft || attachOnly ? '' : msg.prompt || (cropBlob ? customPrompt || DEFAULT_PROMPT : 'Answer the handwritten question on the notebook page.');
        const instructions = annotationPrompt(captureId, base, ui.reviewPlacement?.value) + `For each mark you explain, include a "refs" array inside that mark's JSON object, e.g. "refs":["Your numerical approximation is not an exact equality."]. Every string must be an exact, unique excerpt from the visible reply prose (8–240 characters). If JSON comes first, plan the sentence now and repeat it verbatim in your explanation after the code fence. Put multiple excerpts in the same mark's array to connect more than one sentence to one box. Do not print any special markers or links in the prose. In later messages, [Manta ${captureId} #N] refers to mark N in this array (starting at 1).`;
        dt.items.add(new File([instructions], instructionName, { type: 'text/plain' }));
      }
      const currentKey = pageBlob && (sendFullPage || !cropBlob) ? pageId(msg) : null;
      const coveredPage = queuedPages.get(currentKey);
      const batch = attachOnly ? [] : [...queuedPages].filter(([key]) => key !== currentKey).slice(0, 8 - dt.files.length);
      for (const [, page] of batch) {
        dt.items.add(new File([page.blob], `supernote-${nonce}-context-${dt.files.length + 1}.png`, { type: 'image/png' }));
      }

      const review = captureId && { route, id: captureId, marker: instructionName, superseded: false };
      const expectedDraft = getDraftText(composer);
      const normalizeDraft = text => text.replace(/\s+/g, ' ').trim();
      const marker = instructionName;
      const messages = () => [...document.querySelectorAll('[data-message-author-role]')];
      const seenMessages = marker && new Set(messages().map(node => node.getAttribute('data-message-id') || node));
      const submitted = () => marker && findAnnotationSubmission(messages(), marker, seenMessages);
      const initialSources = new Set([...form.querySelectorAll('img')].map((img) => img.currentSrc || img.src));
      let readySince = 0;

      const attachments = [
        ...(pageBlob && (sendFullPage || !cropBlob) ? ['full page'] : []),
        ...(cropBlob ? ['question crop'] : []),
        ...(instructionName ? ['review instructions'] : []),
        ...batch.map(([, page]) => `${page.noteName || 'Note'} p. ${page.pageNum ?? '?'}`),
      ].join(', ');
      const uploadStarted = performance.now();
      report(`Uploading: ${attachments}`, 'busy', 'Uploading');
      input.files = dt.files;
      input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));

      const checkDraft = () => {
        if (ui.dryRun.checked) return 'dry-run';
        if (captureId && !annotationsAllowed()) return 'annotations-off';
        if (submitted()) return 'manual';
        const active = findComposer();
        if (location.pathname + location.search !== route || !active?.isConnected ||
          (marker ? normalizeDraft(getDraftText(active)) !== normalizeDraft(expectedDraft) : active !== composer || getDraftText(active) !== expectedDraft)) return 'changed';
        const activeForm = active === composer ? form : active.closest('form') || document;
        const freshImages = new Set([...activeForm.querySelectorAll('img')]
          .filter((img) => img.complete && img.naturalWidth > 0)
          .map((img) => img.currentSrc || img.src)
          .filter((src) => /^(blob:|data:image\/|https:\/\/)/.test(src) && !initialSources.has(src)));
        const ready = freshImages.size >= dt.files.length - Number(Boolean(instructionName && !reuse)) && (!instructionName || hasAttachmentName(activeForm, instructionName));
        if (attachOnly) return ready ? 'attached' : null;
        const btn = findSendButton(activeForm);
        if (!isEnabled(btn) || !ready) {
          readySince = 0;
          return null;
        }
        readySince ||= Date.now();
        return Date.now() - readySince >= 700 ? btn : null;
      };
      let sendBtn = await waitForCondition(checkDraft, 45000);
      if (sendBtn && typeof sendBtn !== 'string' && canSend) {
        if (!await canSend()) {
          report('Recovered capture or receiver changed. Check this draft; nothing was sent automatically.', 'idle', 'Check draft');
          return;
        }
        sendBtn = checkDraft();
        if (!sendBtn) {
          report('Draft no longer ready. Nothing was sent automatically.', 'idle', 'Draft changed');
          return;
        }
      }

      if (sendBtn === 'attached' || (sendBtn && typeof sendBtn !== 'string')) {
        const browserSeconds = ((performance.now() - receivedAt) / 1000).toFixed(1);
        const relayTime = relayTransit !== null && relayTransit >= 0 ? ` · relay → tab ${(relayTransit / 1000).toFixed(1)}s` : '';
        entry.label += `${relayTime} · tab → draft ${browserSeconds}s`;
      }

      if (attachOnly && !marker) {
        if (sendBtn === 'attached') report('Page attached to the draft. Nothing sent.', 'ok', 'Attached');
        else report('Could not confirm the attachment. Check the draft. Nothing sent.', 'err', 'Attachment unconfirmed');
        return;
      }

      if (sendBtn === 'dry-run' || ui.dryRun.checked) {
        report('Dry run enabled during upload. Draft attachments were not submitted.', 'ok', 'Dry run');
        return;
      }

      if (sendBtn === 'changed' && !marker) {
        report('Chat or draft changed. Nothing was sent automatically.', 'err', 'Draft changed');
        return;
      }
      if (sendBtn === 'annotations-off' || (captureId && !annotationsAllowed())) {
        report('Note marks disabled. Nothing was sent automatically.', 'idle', 'Canceled');
        return;
      }

      if (!sendBtn && !marker) {
        report('Could not verify the attachments. If they look right, click ChatGPT’s Send manually.', 'err', 'Upload wait');
        return;
      }

      const sourceUrl = previewUrls[0];
      const autoSend = !attachOnly && sendBtn && typeof sendBtn !== 'string';
      const clearSentQueue = () => {
        for (const [key, page] of batch) if (queuedPages.get(key) === page) queuedPages.delete(key);
        if (coveredPage && queuedPages.get(currentKey) === coveredPage) queuedPages.delete(currentKey);
        renderQueue();
      };
      if (autoSend) {
        sendBtn.click();
        clearSentQueue();
        const uploadSeconds = ((performance.now() - uploadStarted) / 1000).toFixed(1);
        report(`Clicked Send: ${attachments} (ChatGPT upload wait ${uploadSeconds}s)`, 'ok', 'Submitted');
      } else if (attachOnly && sendBtn === 'attached') {
        report('Page and annotation instruction are in the draft. Press Send when ready.', 'ok', 'Attached');
      } else {
        report('Automatic Send skipped; watching for this capture in the chat.', 'busy', 'Watching for send');
      }
      if (captureId) {
        const placement = ui.reviewPlacement?.value === 'top' ? 'top' : 'bottom';
        if (reuse) reuse.superseded = true;
        draftReviews.set(document, review);
        let sent = Boolean(autoSend);
        let replyNode;
        let liveKey, liveCanvas, liveBusy = false;
        const updateLive = () => {
          const partial = streamingReview(document, captureId, pageName);
          if (!partial) return;
          if (!inlineLoading?.shell.isConnected || !inlineLoading.widget.isConnected) {
            inlineLoading?.clear();
            inlineLoading = inlineReviewLoading(partial.code, placement);
          }
          const loading = inlineLoading;
          if (!loading || !ui.liveReview?.checked || liveBusy) return;
          const key = JSON.stringify(partial.marks);
          if (key === liveKey && liveCanvas?.isConnected) return;
          liveBusy = true;
          void drawAnnotationPreview(pageBlob, partial.marks, sourceUrl, captureId, canvas => {
            if (inlineLoading !== loading || !loading.shell.isConnected) return canvas.mantaRelease?.();
            canvas.style.cssText = 'display:block;width:100%;height:auto;margin-top:.75rem;border-radius:6px';
            liveCanvas?.mantaRelease?.();
            liveCanvas?.remove();
            loading.shimmer.hidden = true;
            loading.shell.append(canvas);
            liveCanvas = canvas;
            liveKey = key;
          }, true, ui.darkReview?.checked !== false, true).catch(console.warn).finally(() => { liveBusy = false; });
        };
        const readReply = stableAnnotationReply(() => findAnnotationReply(document, captureId, node => {
          replyNode = node;
          if (!inlineLoading?.shell.isConnected || !inlineLoading.widget.isConnected) {
            inlineLoading?.clear();
            inlineLoading = inlineReviewLoading(node, placement);
          }
        }, reuse ? pageName : undefined));
        ui.annotationMeta.textContent = sent ? 'Waiting for ChatGPT’s annotation reply…' : 'Waiting for this capture to be sent in ChatGPT…';
        ownsBusy = false;
        busy = false;
        renderQueue();
        if (onIdle) queueMicrotask(onIdle);
        const marks = await waitForCondition(() => {
          if (review.superseded) return 'canceled';
          if (!annotationsAllowed() || ui.dryRun.checked) return 'off';
          if (!sent && submitted()) {
            sent = true;
            clearSentQueue();
            ui.annotationMeta.textContent = 'Waiting for ChatGPT’s annotation reply…';
            report('Found the submitted capture. Waiting for marks.', 'busy', 'Awaiting marks');
          }
          // The attachment also disappears on Send. The transcript may show
          // only a truncated filename, so keep watching for the matching reply.
          updateLive();
          return readReply();
        }, 180000, 400);
        if (marks === 'canceled' || review.superseded) return;
        if (marks === 'off' || !annotationsAllowed()) {
          ui.annotationMeta.textContent = 'Note marks disabled. No preview rendered.';
          report('Note marks disabled. No preview rendered.', 'idle', 'Marks off');
          return;
        }
        if (!marks) {
          ui.annotationMeta.textContent = sent ? 'No matched, valid annotation reply.' : 'This capture was not found in the chat.';
          report(ui.annotationMeta.textContent, 'err', 'No marks');
          return;
        }
        await drawAnnotationPreview(pageBlob, marks, sourceUrl, captureId);
        if (replyNode?.isConnected || inlineLoading) {
          await drawAnnotationPreview(pageBlob, marks, sourceUrl, captureId, (canvas, items, pageHeight) => {
            inlineLoading?.clear();
            inlineLoading = null;
            showInlineReview(replyNode, canvas, captureId, items, ui.reviewPlacement?.value || placement, true, pageHeight);
          }, true, ui.darkReview?.checked !== false);
        }
        report(marks.length ? `${marks.length} ${marks.length === 1 ? 'mark' : 'marks'} in Annotated page` : 'ChatGPT returned no marks.', 'ok', 'Review ready');
      }
    } catch (err) {
      report(`Error: ${err?.message || err}`, 'err', 'Error');
    } finally {
      inlineLoading?.clear();
      if (ownsBusy) {
        busy = false;
        renderQueue();
        if (onIdle) queueMicrotask(onIdle);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // WebSocket Connection Management
  // ---------------------------------------------------------------------------
  function buildWsUrl() {
    const clean = relayUrl.trim().replace(/\/+$/, '');
    if (!clean || !token.trim()) return null;
    const wsBase = clean.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');
    const params = new URLSearchParams({
      room: room.trim() || 'manta-main',
      token: token.trim(),
    });
    return `${wsBase}/ws?${params.toString()}`;
  }

  function clearTimers() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
  }

  function stopPolling() {
    const session = polling;
    polling = null;
    if (!session) return;
    clearTimeout(session.timer);
    session.request?.abort();
    session.cancelStage?.();
  }

  function connectPolling(wsUrl) {
    if (typeof GM_xmlhttpRequest !== 'function') {
      setStatus('Relay polling needs Tampermonkey HTTP permissions', 'err', 'Offline');
      ui.connectBtn.textContent = 'Connect';
      return;
    }
    const url = new URL(wsUrl);
    url.protocol = url.protocol === 'wss:' ? 'https:' : 'http:';
    const secret = url.searchParams.get('token');
    url.searchParams.delete('token');
    url.searchParams.set('receiver', crypto.randomUUID());
    const session = { timer: null, request: null, state: '', claiming: false, failures: 0, deadline: 0 };
    polling = session;
    const focused = () => document.visibilityState === 'visible' && document.hasFocus();
    // Safari can lose the extension callback during a network transition.
    // Whichever completes first (GM, cancellation, watchdog) owns settlement.
    const request = (route, timeout, done) => {
      const endpoint = new URL(url);
      endpoint.pathname = route;
      if (route === '/listen') endpoint.searchParams.set('ack', '1');
      if (route === '/ack') endpoint.searchParams.set('id', session.deliveryId);
      let settled = false, req;
      const finish = (res, reason) => {
        if (settled) return;
        settled = true;
        clearTimeout(watchdog);
        if (reason === 'watchdog' || reason === 'cancel') {
          try { req?.abort?.(); } catch {}
        }
        if (reason === 'cancel') return;
        relayLog(`${route} ${reason || Number(res.status)}`, route === '/ack' ? session.deliveryId : '');
        done(res);
      };
      const watchdog = setTimeout(() => finish({ status: 0 }, 'watchdog'), timeout + 1000);
      try {
        req = GM_xmlhttpRequest({
          method: 'POST', url: endpoint.href, anonymous: true, redirect: 'error',
          headers: { Authorization: `Bearer ${secret}` }, timeout,
          onload: res => finish(res), onerror: () => finish({ status: 0 }, 'error'),
          onabort: () => finish({ status: 0 }, 'abort'), ontimeout: () => finish({ status: 0 }, 'timeout'),
        });
      } catch { finish({ status: 0 }, 'exception'); }
      return { abort: () => finish(null, 'cancel') };
    };
    const status = (state, message, tone) => {
      if (session.state === state) return;
      session.state = state;
      setStatus(message, tone, state);
    };
    const failed = () => {
      if (++session.failures >= 3) status('Offline', 'Relay unreachable; retrying automatically', 'err');
      else status('Reconnecting', 'Relay interrupted; retrying automatically', 'busy');
    };
    // Retry the same transfer, not /listen: an ACK may have reached the room
    // even though its response never reached us. Do not inject twice.
    const acknowledge = (id, commit) => {
      session.deliveryId = id;
      session.cancelStage = () => commit(false);
      const send = () => {
        if (polling !== session) return;
        session.request = request('/ack', 4000, res => {
          if (polling !== session) return;
          if (!res.status || res.status >= 500 || res.status === 429) {
            failed();
            session.timer = setTimeout(send, 1000);
            return;
          }
          session.deliveryId = null;
          session.cancelStage = null;
          if (res.status === 204) {
            session.failures = 0;
            status('Receiving', 'Relay transfer confirmed', 'ok');
            commit();
          } else {
            commit(false);
            relayLog('lease rejected', id);
          }
          session.timer = setTimeout(() => run(), 0);
        });
      };
      send();
    };
    const receive = (text, later) => {
      let msg;
      try { msg = JSON.parse(text); } catch {
        relayLog(`parse-error ${text?.length || 0} chars`);
        status('Reconnecting', 'Incomplete capture; waiting for redelivery', 'busy');
        return later(0);
      }
      const revision = receiverFocusRevision;
      const eligible = () => polling === session && focused() && receiverFocusRevision === revision;
      const canSend = async () => {
        if (!eligible()) return false;
        const confirmed = await new Promise(resolve => request('/receiver', 5000, r => resolve(r.status === 204)));
        return confirmed && eligible();
      };
      if (!msg?.deliveryId) {
        // Rolling upgrade: old Workers have no ACK endpoint.
        try { receiveRelayMessage(msg, canSend); } catch { relayLog('legacy handler error'); }
        return later(0);
      }
      let commit;
      try { commit = stageCapture(msg, canSend); } catch (error) {
        relayLog(error.message === 'full' ? 'queue full' : 'invalid capture', msg.deliveryId);
        status('Retrying', 'Capture not staged; relay will retry. Check queue space.', 'busy');
        return later(1000);
      }
      acknowledge(msg.deliveryId, commit);
    };
    const run = (claim = false) => {
      if (polling !== session) return;
      clearTimeout(session.timer);
      const current = {};
      session.current = current;
      session.request?.abort();
      session.claiming = claim;
      const timeout = claim ? 8000 : 25000;
      session.deadline = Date.now() + timeout + 1000;
      session.request = request(claim ? '/claim' : '/listen', timeout, (res) => {
        if (polling !== session || session.current !== current) return;
        session.claiming = false;
        session.deadline = 0;
        const later = (delay, reclaim = false) => { session.timer = setTimeout(() => run(reclaim && focused()), delay); };
        if (res.status === 401 || res.status === 404) {
          status('Offline', res.status === 401 ? 'Relay rejected the secret token' : 'Deploy the updated Worker to enable long polling', 'err');
          stopPolling();
          ui.connectBtn.textContent = 'Connect';
        } else if (res.status === 409 || res.status === 410) {
          status('Standby', 'Focus or click this chat to receive captures here', 'idle');
          later(res.status === 410 && focused() ? 0 : 5000, res.status === 410);
        } else if (res.status === 200 || res.status === 204) {
          session.failures = 0;
          status('Receiving', `Receiving captures in room "${room || 'manta-main'}"`, 'ok');
          if (!claim && res.status === 200) return receive(res.responseText, later);
          later(0);
        } else {
          failed();
          later(session.failures === 1 ? 1000 : 5000, claim);
        }
      });
    };
    session.activate = (force) => {
      if (!focused() || session.deliveryId) return;
      const stale = session.deadline && Date.now() >= session.deadline;
      if (stale || (!session.claiming && (force || (session.state !== 'Receiving' && session.state !== 'Retrying')))) run(true);
    };
    session.release = () => request('/release', 5000, () => {});
    run(focused());
  }

  function disconnect() {
    intentionalClose = true;
    const session = polling;
    stopPolling();
    session?.release();
    clearTimers();
    if (ws) {
      try { ws.close(1000, 'User disconnected'); } catch { /* ignore */ }
      ws = null;
    }
    setStatus('Disconnected from relay', 'idle', 'Offline');
    ui.connectBtn.textContent = 'Connect';
  }

  function connect() {
    const wsUrl = buildWsUrl();
    if (!wsUrl) {
      setStatus('Enter Relay URL and Secret Token first', 'err', 'Setup');
      setDrawerOpen(true);
      return;
    }

    stopPolling();
    clearTimers();
    intentionalClose = false;
    if (ws) {
      try { ws.close(); } catch { /* ignore */ }
      ws = null;
    }

    setStatus('Connecting to Cloudflare Relay...', 'busy', 'Connecting');
    ui.connectBtn.textContent = 'Disconnect';

    // ChatGPT's CSP blocks page-context WebSockets to the relay in
    // Chromium (and Firefox). GM_xmlhttpRequest runs outside the page
    // CSP, so prefer the polling transport whenever it is available.
    if (typeof GM_xmlhttpRequest === 'function') {
      connectPolling(wsUrl);
      return;
    }

    const sock = new WebSocket(wsUrl);
    ws = sock;

    sock.addEventListener('open', () => {
      if (ws !== sock) return;
      reconnectAttempt = 0;
      setStatus(`Connected to room "${room || 'manta-main'}"`, 'ok', 'Live');
      // Lightweight keepalive ping (ignored by Cloudflare outgoing billing)
      pingTimer = setInterval(() => {
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send('ping');
        }
      }, 25000);
    });

    sock.addEventListener('message', (event) => {
      if (event.data === 'pong') return;
      try {
        const parsed = JSON.parse(event.data);
        if (parsed?.type === 'pong') return;
        receiveRelayMessage(parsed);
      } catch {
        // Ignore malformed messages
      }
    });

    sock.addEventListener('close', () => {
      if (ws !== sock) return;
      ws = null;
      clearTimers();
      if (intentionalClose) return;
      reconnectAttempt++;
      const delay = Math.min(15000, 1000 * Math.pow(1.6, Math.min(reconnectAttempt, 6)));
      setStatus(`Reconnecting in ${(delay / 1000).toFixed(1)}s...`, 'busy', 'Reconnecting');
      reconnectTimer = setTimeout(connect, delay);
    });

    sock.addEventListener('error', () => {
      // close handler triggers reconnect
    });
  }

  let receiverFocusRevision = 0;
  window.addEventListener('blur', () => { receiverFocusRevision++; });
  window.addEventListener('focus', () => polling?.activate(false));
  window.addEventListener('online', () => polling?.activate(true));
  window.addEventListener('pageshow', event => polling?.activate(event.persisted));
  document.addEventListener('pointerdown', (event) => { if (event.isTrusted) polling?.activate(false); }, { capture: true });
  document.addEventListener('keydown', (event) => { if (event.isTrusted) polling?.activate(false); }, { capture: true });
  // Reconnect immediately when iPad Safari / laptop tab wakes from sleep
  let hiddenAt = 0;
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') {
      receiverFocusRevision++;
      hiddenAt = Date.now();
    } else {
      polling?.activate(Boolean(hiddenAt && Date.now() - hiddenAt >= 4000));
      hiddenAt = 0;
    }
    if (document.visibilityState === 'visible' && !intentionalClose && autoConnect && !polling && (!ws || ws.readyState !== WebSocket.OPEN)) {
      if (relayUrl && token) connect();
    }
  });

  // ---------------------------------------------------------------------------
  // Shadow DOM Floating Pill + Settings Drawer
  // ---------------------------------------------------------------------------
  const host = document.createElement('div');
  host.id = 'supernote-gpt-relay-host';
  function ensureHostMounted() {
    if (host.isConnected) return;
    const parent = document.body || document.documentElement;
    if (parent) parent.appendChild(host);
  }
  ensureHostMounted();
  // ChatGPT can replace the body (or prune a div appended directly to
  // <html>) after the userscript runs. Re-mount the pill if it vanishes.
  new MutationObserver(ensureHostMounted).observe(document.documentElement, { childList: true, subtree: true });
  const shadow = host.attachShadow({ mode: 'open' });

  shadow.innerHTML = `
    <style>
      :host { all: initial; font-family: system-ui, -apple-system, sans-serif; }
      .wrap { position: fixed; right: 16px; bottom: 84px; z-index: 2147483647; display: flex; flex-direction: column; align-items: flex-end; gap: 8px; }
      .pill { display: inline-flex; align-items: center; gap: 8px; padding: 8px 14px; border-radius: 999px; background: #14161a; color: #f3f4f6; font-size: 13px; font-weight: 600; border: 1px solid #2e333d; cursor: pointer; box-shadow: 0 4px 16px rgba(0,0,0,0.28); user-select: none; }
      .dot { width: 9px; height: 9px; border-radius: 50%; background: #9ca3af; }
      .dot.ok { background: #22c55e; }
      .dot.busy { background: #f59e0b; }
      .dot.err { background: #ef4444; }
      .drawer { display: none; box-sizing: border-box; width: 340px; max-width: calc(100vw - 32px); max-height: calc(100dvh - 138px); overflow-y: auto; background: #14161a; color: #f3f4f6; border: 1px solid #2e333d; border-radius: 14px; padding: 14px; box-shadow: 0 12px 32px rgba(0,0,0,0.4); font-size: 13px; }
      .drawer.open { display: block; }
      .title { font-size: 14px; font-weight: 700; margin: 0 0 8px 0; display: flex; justify-content: space-between; align-items: center; }
      .status { font-size: 12px; color: #cbd5e1; margin-bottom: 10px; padding: 6px 8px; background: #1e222a; border-radius: 8px; }
      label { display: block; font-size: 11px; color: #9ca3af; margin: 8px 0 3px; }
      input[type="text"], input[type="password"], textarea { width: 100%; box-sizing: border-box; background: #0d0f12; color: #f3f4f6; border: 1px solid #374151; border-radius: 8px; padding: 7px 9px; font-size: 12px; font-family: inherit; }
      textarea { min-height: 52px; resize: vertical; }
      .row { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 8px; }
      .chk { display: flex; align-items: center; gap: 6px; font-size: 12px; color: #e5e7eb; margin: 6px 0; cursor: pointer; }
      button.btn { flex: 1; padding: 8px 10px; border-radius: 8px; border: none; font-size: 12px; font-weight: 600; cursor: pointer; background: #2563eb; color: #fff; }
      button.btn.sec { background: #272b33; color: #e5e7eb; }
      button, .chk, .chk input { cursor: pointer; }
      button { font-family: inherit; touch-action: manipulation; transition: background-color 120ms, transform 120ms; }
      @media (hover: hover) {
        .pill:hover, button.btn.sec:hover { background: #353c49; }
        button.btn:not(.sec):hover { background: #3975f3; }
        .chk:hover { color: #fff; }
      }
      button:active { transform: scale(.97); }
      button:disabled { opacity: .5; cursor: not-allowed; transform: none; }
      button:focus-visible, .chk input:focus-visible { outline: 2px solid #93c5fd; outline-offset: 3px; }
      @media (prefers-reduced-motion: reduce) { button { transition: none; } }
      .captures { margin-top: 14px; }
      .captures h3 { font-size: 13px; margin: 0 0 4px; }
      .capture-meta, figcaption { color: #cbd5e1; font-size: 11px; overflow-wrap: anywhere; }
      .frames { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
      #annotationFrame { grid-column: 1 / -1; }
      canvas.preview { display: block; box-sizing: border-box; width: 100%; height: auto; outline: 1px solid #374151; border-radius: 8px; touch-action: none; cursor: default; }
      .annotation-refs { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 6px; }
      .annotation-refs button.btn { flex: none; padding: 4px 8px; }
      figure { margin: 8px 0 0; }
      img.preview { display: block; box-sizing: border-box; width: 100%; height: 140px; object-fit: contain; border-radius: 8px; background: #fff; border: 1px solid #374151; }
      figcaption { margin-top: 4px; }
      [hidden] { display: none !important; }
    </style>
    <div class="wrap">
      <div class="drawer" id="drawer">
        <div class="title">
          <span>SupernoteGPT Relay v2.13.1</span>
        </div>
        <div class="status" id="statusText" role="status">Not configured</div>
        <label>Cloudflare Relay URL</label>
        <input id="relayUrl" type="text" placeholder="https://supernote-gpt-relay.xxx.workers.dev" />
        <label>Room ID</label>
        <input id="room" type="text" placeholder="manta-main" />
        <label>Secret Token</label>
        <input id="token" type="password" placeholder="RELAY_TOKEN" />
        <label>Default Prompt</label>
        <textarea id="prompt"></textarea>
        <label class="chk"><input id="fullPage" type="checkbox" /> Send full page + cropped question</label>
        <label class="chk"><input id="annotationsEnabled" type="checkbox" /> Offer note marks</label>
        <label for="reviewPlacement">Annotated page position</label>
        <select id="reviewPlacement"><option value="bottom">Bottom of reply</option><option value="top">Top of reply</option></select>
        <label class="chk"><input id="darkReview" type="checkbox" /> Dark annotated page</label>
        <label class="chk"><input id="liveReview" type="checkbox" /> Draw marks as they stream</label>
        <label class="chk"><input id="dryRun" type="checkbox" /> Dry run (preview only, don't submit)</label>
        <div class="row">
          <button class="btn" id="connectBtn">Connect</button>
          <button class="btn sec" id="saveBtn">Save</button>
        </div>
        <section class="captures" aria-label="Page queue">
          <h3>Page queue · <span id="queueCount">0 queued</span></h3>
          <div id="queueList"></div>
          <button type="button" class="btn sec" id="sendQueued" disabled>Send queued</button>
        </section>
        <section class="captures" aria-labelledby="captureTitle">
          <h3 id="captureTitle">Latest capture</h3>
          <div class="capture-meta" id="previewMeta">No captures yet</div>
          <div class="frames" id="frames" hidden>
            <figure><img class="preview" id="previewImg" alt="Latest full notebook page" /><figcaption>Full page</figcaption></figure>
            <figure id="cropFrame" hidden><img class="preview" id="cropImg" alt="Latest cropped question" /><figcaption>Question crop</figcaption></figure>
            <figure id="annotationFrame" hidden><canvas class="preview" id="annotationCanvas" aria-label="Full page with color-coded annotations"></canvas><figcaption>Annotated page · red: correction · amber: hint · green: key step</figcaption><div class="annotation-refs" id="annotationRefs" aria-label="Reference a mark in ChatGPT"></div></figure>
          </div>
          <div class="capture-meta" id="annotationMeta" aria-live="polite"></div>
        </section>
        <section class="captures" aria-label="Send history">
          <h3>Send history <small>(this tab)</small></h3>
          <div id="historyEmpty" class="capture-meta">No sends yet</div>
          <ol id="history" class="capture-meta"></ol>
        </section>
        <details class="captures">
          <summary>Relay log</summary>
          <button type="button" class="btn sec" id="copyRelayLog">Copy log</button>
          <pre id="relayLog" class="capture-meta" style="white-space:pre-wrap;overflow-wrap:anywhere;max-height:220px;overflow:auto"></pre>
        </details>
      </div>
      <button type="button" class="pill" id="pill" aria-controls="drawer" aria-expanded="false">
        <span class="dot" id="dot"></span>
        <span id="pillText">Manta: Offline</span>
      </button>
    </div>
  `;

  const ui = {
    pill: shadow.getElementById('pill'),
    dot: shadow.getElementById('dot'),
    pillText: shadow.getElementById('pillText'),
    drawer: shadow.getElementById('drawer'),
    statusText: shadow.getElementById('statusText'),
    relayUrl: shadow.getElementById('relayUrl'),
    room: shadow.getElementById('room'),
    token: shadow.getElementById('token'),
    prompt: shadow.getElementById('prompt'),
    fullPage: shadow.getElementById('fullPage'),
    dryRun: shadow.getElementById('dryRun'),
    annotationsEnabled: shadow.getElementById('annotationsEnabled'),
    reviewPlacement: shadow.getElementById('reviewPlacement'),
    darkReview: shadow.getElementById('darkReview'),
    liveReview: shadow.getElementById('liveReview'),
    connectBtn: shadow.getElementById('connectBtn'),
    saveBtn: shadow.getElementById('saveBtn'),
    previewImg: shadow.getElementById('previewImg'),
    frames: shadow.getElementById('frames'),
    previewMeta: shadow.getElementById('previewMeta'),
    cropFrame: shadow.getElementById('cropFrame'),
    annotationFrame: shadow.getElementById('annotationFrame'),
    annotationCanvas: shadow.getElementById('annotationCanvas'),
    annotationRefs: shadow.getElementById('annotationRefs'),
    annotationMeta: shadow.getElementById('annotationMeta'),
    cropImg: shadow.getElementById('cropImg'),
    queueList: shadow.getElementById('queueList'),
    queueCount: shadow.getElementById('queueCount'),
    sendQueued: shadow.getElementById('sendQueued'),
    history: shadow.getElementById('history'),
    relayLog: shadow.getElementById('relayLog'),
    historyEmpty: shadow.getElementById('historyEmpty'),
  };

  ui.relayUrl.value = relayUrl;
  ui.room.value = room;
  ui.token.value = token;
  ui.prompt.value = customPrompt;
  ui.fullPage.checked = includeFullPage;
  ui.dryRun.checked = dryRun;
  ui.annotationsEnabled.checked = annotationsEnabled;
  ui.reviewPlacement.value = store.get('reviewPlacement', 'bottom') === 'top' ? 'top' : 'bottom';
  ui.darkReview.checked = store.get('darkReview', true) !== false;
  ui.liveReview.checked = store.get('liveReview', true) !== false;
  ui.liveReview.addEventListener('change', () => store.set('liveReview', ui.liveReview.checked));
  ui.reviewPlacement.addEventListener('change', () => {
    const placement = ui.reviewPlacement.value;
    store.set('reviewPlacement', placement);
    for (const review of document.querySelectorAll('[data-manta-review]')) review.mantaMove?.(placement);
  });
  ui.darkReview.addEventListener('change', () => store.set('darkReview', ui.darkReview.checked));

  shadow.getElementById('copyRelayLog').addEventListener('click', async event => {
    const button = event.currentTarget;
    try {
      await navigator.clipboard.writeText(relayEvents.join('\n'));
      button.textContent = 'Copied';
    } catch {
      const selection = window.getSelection();
      selection.selectAllChildren(ui.relayLog);
      button.textContent = 'Select and copy log';
    }
    setTimeout(() => { button.textContent = 'Copy log'; }, 2000);
  });

  function setStatus(text, tone = 'idle', shortLabel = null) {
    ui.statusText.textContent = text;
    ui.dot.className = `dot ${tone}`;
    if (shortLabel) ui.pillText.textContent = `Manta: ${shortLabel}`;
  }

  function saveSettings() {
    const previousScope = JSON.stringify([relayUrl, room, token]);
    relayUrl = ui.relayUrl.value.trim();
    room = ui.room.value.trim() || 'manta-main';
    token = ui.token.value.trim();
    customPrompt = ui.prompt.value.trim() || DEFAULT_PROMPT;
    includeFullPage = ui.fullPage.checked;
    dryRun = ui.dryRun.checked;
    if (JSON.stringify([relayUrl, room, token]) !== previousScope) {
      queuedPages.clear();
      inbox.length = 0;
      accepted.clear();
      relayEvents.length = 0;
      ui.relayLog.textContent = '';
      seenPages.clear();
      sendHistory.length = 0;
      renderHistory();
      renderQueue();
    }
    store.set('relayUrl', relayUrl);
    store.set('room', room);
    store.set('token', token);
    store.set('prompt', customPrompt);
    store.set('includeFullPage', includeFullPage);
    store.set('dryRun', dryRun);
  }

  function setDrawerOpen(open) {
    ui.drawer.classList.toggle('open', open);
    ui.pill.setAttribute('aria-expanded', String(open));
  }

  ui.pill.addEventListener('click', () => setDrawerOpen(!ui.drawer.classList.contains('open')));
  ui.annotationsEnabled.addEventListener('change', () => {
    annotationsEnabled = ui.annotationsEnabled.checked;
    annotationRevision++;
    store.set('annotationsEnabled', annotationsEnabled);
  });
  ui.dryRun.addEventListener('change', () => {
    dryRun = ui.dryRun.checked;
    store.set('dryRun', dryRun);
    setStatus(dryRun ? 'Dry run on: next capture will only preview.' : 'Dry run off: ready for captures.', 'ok', dryRun ? 'Dry run' : 'Ready');
  });
  ui.sendQueued.addEventListener('click', () => {
    dryRun = ui.dryRun.checked;
    void handleIncomingAsk(null, true, undefined, undefined, drainInbox);
  });
  shadow.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !ui.drawer.classList.contains('open')) return;
    event.stopPropagation();
    setDrawerOpen(false);
    ui.pill.focus();
  });
  ui.saveBtn.addEventListener('click', () => {
    saveSettings();
    clearTimeout(saveFeedbackTimer);
    ui.saveBtn.textContent = 'Saved ✓';
    saveFeedbackTimer = setTimeout(() => { ui.saveBtn.textContent = 'Save'; }, 1600);
  });
  ui.connectBtn.addEventListener('click', () => {
    saveSettings();
    if (polling || reconnectTimer || (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING))) {
      store.set('autoConnect', false);
      autoConnect = false;
      disconnect();
    } else {
      store.set('autoConnect', true);
      autoConnect = true;
      connect();
    }
  });

  if (autoConnect && relayUrl && token) {
    connect();
  }
})();
