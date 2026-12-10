// ==UserScript==
// @name         SupernoteGPT Relay (No Screen Mirroring)
// @namespace    https://supernotegpt.local
// @version      2.7.0
// @description  Receives lossless 300 PPI Supernote Manta captures over WebSocket from your Cloudflare Relay and auto-submits them to ChatGPT Web.
// @match        https://chatgpt.com/*
// @match        https://chat.openai.com/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_xmlhttpRequest
// @connect      workers.dev
// @run-at       document-idle
// ==/UserScript==

(() => {
  'use strict';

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

  function receiveRelayMessage(msg) {
    if (msg?.type === 'ask' || msg?.type === 'attach') return void handleIncomingAsk(msg);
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
    seenPages.delete(key);
    if (seenPages.size >= 128) seenPages.delete(seenPages.keys().next().value);
    seenPages.set(key, fingerprint);
    queuedPages.set(key, { ...msg, blob: base64ToBlob(encoded), pagePngBase64: undefined });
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
      const canvas = document.createElement('canvas');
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
          const comparison = document.createElement('canvas');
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
    return new Promise((resolve) => {
      const first = checkFn();
      if (first) return resolve(first);
      const started = Date.now();
      const iv = setInterval(() => {
        const val = checkFn();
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

  // ---------------------------------------------------------------------------
  // Incoming Ask Handler
  // ---------------------------------------------------------------------------
  async function handleIncomingAsk(msg, batchOnly = false) {
    if (batchOnly ? !queuedPages.size : !msg?.pagePngBase64) return;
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
      renderHistory();
      setStatus(text, tone, shortLabel);
    };
    if (busy) {
      report('Skipped: previous send still in progress', 'err', 'Busy');
      return;
    }
    busy = true;
    renderQueue();
    try {
      report('Received page from Manta…', 'busy', 'Receiving');
      const pageBlob = batchOnly ? null : base64ToBlob(msg.pagePngBase64, msg.mimeType || 'image/png');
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
      for (const url of previewUrls) URL.revokeObjectURL(url);
      previewUrls = [URL.createObjectURL(pageBlob)];
      ui.previewImg.src = previewUrls[0];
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

      const promptText = attachOnly || batchOnly || !cropBlob ? '' : msg.prompt || customPrompt || DEFAULT_PROMPT;
      if (promptText && !getDraftText(composer)) {
        setComposerText(composer, promptText);
      }

      const dt = new DataTransfer();
      const nonce = Math.random().toString(36).slice(2, 10);
      if (pageBlob && (includeFullPage || !cropBlob)) {
        dt.items.add(new File([pageBlob], `supernote-${nonce}-page.png`, { type: 'image/png' }));
      }
      if (cropBlob) {
        dt.items.add(new File([cropBlob], `supernote-${nonce}-question.png`, { type: 'image/png' }));
      }
      const currentKey = pageBlob && (includeFullPage || !cropBlob) ? pageId(msg) : null;
      const coveredPage = queuedPages.get(currentKey);
      const batch = attachOnly ? [] : [...queuedPages].filter(([key]) => key !== currentKey).slice(0, 8 - dt.files.length);
      for (const [, page] of batch) {
        dt.items.add(new File([page.blob], `supernote-${nonce}-context-${dt.files.length + 1}.png`, { type: 'image/png' }));
      }

      const route = location.pathname + location.search;
      const expectedDraft = getDraftText(composer);
      const initialSources = new Set([...form.querySelectorAll('img')].map((img) => img.currentSrc || img.src));
      let readySince = 0;

      const attachments = [
        ...(pageBlob && (includeFullPage || !cropBlob) ? ['full page'] : []),
        ...(cropBlob ? ['question crop'] : []),
        ...batch.map(([, page]) => `${page.noteName || 'Note'} p. ${page.pageNum ?? '?'}`),
      ].join(', ');
      const uploadStarted = performance.now();
      report(`Uploading: ${attachments}`, 'busy', 'Uploading');
      input.files = dt.files;
      input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));

      const sendBtn = await waitForCondition(() => {
        if (ui.dryRun.checked) return 'dry-run';
        if (location.pathname + location.search !== route || findComposer() !== composer || !composer.isConnected || getDraftText(composer) !== expectedDraft) return 'changed';
        const freshImages = new Set([...form.querySelectorAll('img')]
          .filter((img) => img.complete && img.naturalWidth > 0)
          .map((img) => img.currentSrc || img.src)
          .filter((src) => /^(blob:|data:image\/|https:\/\/)/.test(src) && !initialSources.has(src)));
        if (attachOnly) return freshImages.size >= dt.files.length ? 'attached' : null;
        const btn = findSendButton(form);
        if (!isEnabled(btn) || freshImages.size < dt.files.length) {
          readySince = 0;
          return null;
        }
        readySince ||= Date.now();
        return Date.now() - readySince >= 700 ? btn : null;
      }, 45000);

      if (attachOnly) {
        if (sendBtn === 'attached') report('Page attached to the draft. Nothing sent.', 'ok', 'Attached');
        else report('Could not confirm the attachment. Check the draft. Nothing sent.', 'err', 'Attachment unconfirmed');
        return;
      }

      if (sendBtn === 'dry-run' || ui.dryRun.checked) {
        report('Dry run enabled during upload. Draft attachments were not submitted.', 'ok', 'Dry run');
        return;
      }

      if (sendBtn === 'changed') {
        report('Chat or draft changed. Nothing was sent automatically.', 'err', 'Draft changed');
        return;
      }

      if (!sendBtn) {
        report('Could not verify the attachments. If they look right, click ChatGPT’s Send manually.', 'err', 'Upload wait');
        return;
      }

      sendBtn.click();
      for (const [key, page] of batch) if (queuedPages.get(key) === page) queuedPages.delete(key);
      if (coveredPage && pageBlob && (includeFullPage || !cropBlob) && queuedPages.get(currentKey) === coveredPage) queuedPages.delete(currentKey);
      const uploadSeconds = ((performance.now() - uploadStarted) / 1000).toFixed(1);
      report(`Clicked Send: ${attachments} (ChatGPT upload wait ${uploadSeconds}s)`, 'ok', 'Submitted');
    } catch (err) {
      report(`Error: ${err?.message || err}`, 'err', 'Error');
    } finally {
      busy = false;
      renderQueue();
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
  }

  function connectPolling(wsUrl) {
    if (typeof GM_xmlhttpRequest !== 'function') {
      setStatus('Firefox needs Tampermonkey HTTP permissions for the relay', 'err', 'Offline');
      ui.connectBtn.textContent = 'Connect';
      return;
    }
    const url = new URL(wsUrl);
    url.protocol = 'https:';
    url.pathname = '/poll';
    const secret = url.searchParams.get('token');
    url.searchParams.delete('token');
    const session = { timer: null, request: null, live: false };
    polling = session;
    const fail = (message, retry) => {
      if (polling !== session) return;
      session.live = false;
      setStatus(message, 'err', 'Offline');
      if (retry) session.timer = setTimeout(poll, 5000);
      else {
        stopPolling();
        ui.connectBtn.textContent = 'Connect';
      }
    };
    const poll = () => {
      if (polling !== session) return;
      try {
        session.request = GM_xmlhttpRequest({
          method: 'POST',
          url: url.href,
          anonymous: true,
          redirect: 'error',
          headers: { Authorization: `Bearer ${secret}` },
          timeout: 10000,
          onload: (res) => {
            if (polling !== session) return;
            if (res.status === 401) return fail('Relay rejected the secret token', false);
            if (res.status === 404) return fail('Deploy the updated Worker to enable Firefox polling', false);
            if (res.status !== 200 && res.status !== 204) return fail(`Relay returned HTTP ${res.status}; retrying`, true);
            if (!session.live) {
              session.live = true;
              setStatus(`Connected to room "${room || 'manta-main'}"`, 'ok', 'Live');
            }
            if (res.status === 200) {
              try {
                const parsed = JSON.parse(res.responseText);
                receiveRelayMessage(parsed);
              } catch { /* Ignore malformed messages. */ }
            }
            // A full response can have more queued behind it. Drain serially
            // without applying the idle interval until the relay is empty.
            session.timer = setTimeout(poll, res.status === 200 ? 0 : 2500);
          },
          onerror: () => fail('Relay request failed; check Tampermonkey permissions', true),
          ontimeout: () => fail('Relay request timed out; retrying', true),
        });
      } catch {
        fail('Could not start relay request; check Tampermonkey permissions', false);
      }
    };
    poll();
  }

  function disconnect() {
    intentionalClose = true;
    stopPolling();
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

    if (/Firefox\//.test(navigator.userAgent)) {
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

  // Reconnect immediately when iPad Safari / laptop tab wakes from sleep
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && !intentionalClose && autoConnect && !polling && (!ws || ws.readyState !== WebSocket.OPEN)) {
      if (relayUrl && token) connect();
    }
  });

  // ---------------------------------------------------------------------------
  // Shadow DOM Floating Pill + Settings Drawer
  // ---------------------------------------------------------------------------
  const host = document.createElement('div');
  host.id = 'supernote-gpt-relay-host';
  document.documentElement.appendChild(host);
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
      figure { margin: 8px 0 0; }
      img.preview { display: block; box-sizing: border-box; width: 100%; height: 140px; object-fit: contain; border-radius: 8px; background: #fff; border: 1px solid #374151; }
      figcaption { margin-top: 4px; }
      [hidden] { display: none !important; }
    </style>
    <div class="wrap">
      <div class="drawer" id="drawer">
        <div class="title">
          <span>SupernoteGPT Relay v2.7</span>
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
          </div>
        </section>
        <section class="captures" aria-label="Send history">
          <h3>Send history <small>(this tab)</small></h3>
          <div id="historyEmpty" class="capture-meta">No sends yet</div>
          <ol id="history" class="capture-meta"></ol>
        </section>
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
    connectBtn: shadow.getElementById('connectBtn'),
    saveBtn: shadow.getElementById('saveBtn'),
    previewImg: shadow.getElementById('previewImg'),
    frames: shadow.getElementById('frames'),
    previewMeta: shadow.getElementById('previewMeta'),
    cropFrame: shadow.getElementById('cropFrame'),
    cropImg: shadow.getElementById('cropImg'),
    queueList: shadow.getElementById('queueList'),
    queueCount: shadow.getElementById('queueCount'),
    sendQueued: shadow.getElementById('sendQueued'),
    history: shadow.getElementById('history'),
    historyEmpty: shadow.getElementById('historyEmpty'),
  };

  ui.relayUrl.value = relayUrl;
  ui.room.value = room;
  ui.token.value = token;
  ui.prompt.value = customPrompt;
  ui.fullPage.checked = includeFullPage;
  ui.dryRun.checked = dryRun;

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
  ui.dryRun.addEventListener('change', () => {
    dryRun = ui.dryRun.checked;
    store.set('dryRun', dryRun);
    setStatus(dryRun ? 'Dry run on: next capture will only preview.' : 'Dry run off: next capture will try to send.', 'ok', dryRun ? 'Dry run' : 'Auto-send');
  });
  ui.sendQueued.addEventListener('click', () => {
    dryRun = ui.dryRun.checked;
    void handleIncomingAsk(null, true);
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
