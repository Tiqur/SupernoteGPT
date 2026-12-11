/**
 * SupernoteGPT Cloudflare Relay (Worker + Durable Object)
 *
 * - Runs on Cloudflare Workers Free plan (SQLite-backed Durable Object + WebSocket Hibernation API).
 * - PNG payloads live in RAM only. Annotation replies are temporarily stored in SQLite.
 * - Both Supernote Manta and ChatGPT Web (iPad/PC) connect outbound over HTTPS/WSS port 443,
 *   bypassing campus/cafe Wi-Fi client isolation.
 *
 * Secret setup (recommended):
 *   npx wrangler secret put RELAY_TOKEN
 */

import { CAPTURE_ID, parseMarks, REPLY_TTL_MS } from './replies';

export interface Env {
  RELAY_ROOM: DurableObjectNamespace;
  RELAY_TOKEN?: string;
}

interface PendingPayload {
  raw: string;
  expiresAt: number;
}

const MAX_PAYLOAD_BYTES = 12 * 1024 * 1024; // 12 MB safety cap
const RECONNECT_BUFFER_MS = 15_000;
const LISTEN_MS = 20_000;
const RECEIVER_LEASE_MS = 35_000;

function corsHeaders(): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Relay-Token',
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...corsHeaders() },
  });
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function extractToken(request: Request, url: URL): string {
  const auth = request.headers.get('Authorization') || '';
  if (auth.startsWith('Bearer ')) return auth.slice(7).trim();
  const headerTok = request.headers.get('X-Relay-Token');
  if (headerTok) return headerTok.trim();
  return (url.searchParams.get('token') || '').trim();
}

function isAuthorized(request: Request, url: URL, env: Env): boolean {
  const expected = (env.RELAY_TOKEN || '').trim();
  if (!expected) return false; // Fail closed if secret is not configured
  const provided = extractToken(request, url);
  return Boolean(provided) && constantTimeEqual(provided, expected);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }

    const url = new URL(request.url);

    if (url.pathname === '/health') {
      return jsonResponse({ ok: true, service: 'supernote-gpt-relay', configured: Boolean(env.RELAY_TOKEN) });
    }

    if (!isAuthorized(request, url, env)) {
      return jsonResponse({ ok: false, error: 'Unauthorized: invalid or missing RELAY_TOKEN.' }, 401);
    }

    const room = (url.searchParams.get('room') || 'default').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64) || 'default';
    const id = env.RELAY_ROOM.idFromName(room);
    const stub = env.RELAY_ROOM.get(id);
    return stub.fetch(request);
  },
};

export class RelayRoom {
  private ctx: DurableObjectState;
  private pending: PendingPayload | null = null;
  private pendingPages = new Map<string, PendingPayload>();
  private receiver: { id: string; expires: number } | null = null;
  private listener: ((response: Response) => void) | null = null;

  private get receiverId(): string | null {
    return this.receiver && this.receiver.expires > Date.now() ? this.receiver.id : null;
  }

  private pollResponse(status: number, raw: string | null = null): Response {
    return new Response(raw, {
      status,
      headers: { ...corsHeaders(), 'Cache-Control': 'no-store', ...(raw === null ? {} : { 'Content-Type': 'application/json' }) },
    });
  }

  private takePending(): PendingPayload | null {
    this.prunePages();
    const first = this.pendingPages.entries().next().value;
    if (first) {
      this.pendingPages.delete(first[0]);
      return first[1];
    }
    const pending = this.pending;
    this.pending = null;
    return pending && pending.expiresAt > Date.now() ? pending : null;
  }

  private wakeReceiver(): void {
    if (!this.receiverId || !this.listener) return;
    const pending = this.takePending();
    if (pending) this.listener(this.pollResponse(200, pending.raw));
  }

  private prunePages(): void {
    for (const [key, page] of this.pendingPages) {
      if (page.expiresAt <= Date.now()) this.pendingPages.delete(key);
    }
  }

  constructor(ctx: DurableObjectState) {
    this.ctx = ctx;
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS annotation_replies (id TEXT PRIMARY KEY, expires INTEGER NOT NULL, reply TEXT)');
  }

  async alarm(): Promise<void> {
    const sql = this.ctx.storage.sql;
    sql.exec('DELETE FROM annotation_replies WHERE expires <= ?', Date.now());
    const { expires } = sql.exec<{ expires: number | null }>('SELECT MIN(expires) AS expires FROM annotation_replies').one();
    if (expires !== null) await this.ctx.storage.setAlarm(expires);
  }

  private async registerCapture(id: string): Promise<Response | null> {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    sql.exec('DELETE FROM annotation_replies WHERE expires <= ?', now);
    if (sql.exec<{ count: number }>('SELECT COUNT(*) AS count FROM annotation_replies').one().count >= 64) {
      return jsonResponse({ ok: false, error: 'Too many pending captures.' }, 429);
    }
    const expires = now + REPLY_TTL_MS;
    if (!sql.exec('INSERT OR IGNORE INTO annotation_replies (id, expires) VALUES (?, ?)', id, expires).rowsWritten) {
      return jsonResponse({ ok: false, error: 'Capture already registered.' }, 409);
    }
    if (await this.ctx.storage.getAlarm() === null) await this.ctx.storage.setAlarm(expires);
    return null;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/reply-capture' && request.method === 'POST') {
      const id = url.searchParams.get('captureId') || '';
      if (!CAPTURE_ID.test(id)) return jsonResponse({ ok: false, error: 'Invalid capture ID.' }, 400);
      return await this.registerCapture(id) ?? jsonResponse({ ok: true }, 201);
    }

    if (url.pathname === '/reply' && (request.method === 'POST' || request.method === 'GET')) {
      const id = url.searchParams.get('captureId') || '';
      if (!CAPTURE_ID.test(id)) return jsonResponse({ ok: false, error: 'Invalid capture ID.' }, 400);
      const sql = this.ctx.storage.sql;
      const read = () => sql.exec<{ reply: string | null }>('SELECT reply FROM annotation_replies WHERE id = ? AND expires > ?', id, Date.now()).toArray()[0];
      if (request.method === 'GET') {
        const entry = read();
        if (!entry) return jsonResponse({ ok: false, error: 'Unknown or expired capture.' }, 404);
        const headers = { 'Cache-Control': 'no-store', 'Content-Type': 'application/json', ...corsHeaders() };
        return new Response(entry.reply, { status: entry.reply === null ? 204 : 200, headers });
      }
      const raw = await request.text();
      if (raw.length > 4096) return jsonResponse({ ok: false, error: 'Reply too large.' }, 413);
      let marks;
      try { marks = parseMarks(JSON.parse(raw)?.marks); } catch { marks = null; }
      if (!marks) return jsonResponse({ ok: false, error: 'Invalid annotation reply.' }, 400);
      const reply = JSON.stringify({ captureId: id, marks });
      const entry = read();
      if (!entry) return jsonResponse({ ok: false, error: 'Unknown or expired capture.' }, 404);
      if (entry.reply !== null && entry.reply !== reply) return jsonResponse({ ok: false, error: 'Reply already recorded.' }, 409);
      if (entry.reply === null) sql.exec('UPDATE annotation_replies SET reply = ? WHERE id = ?', reply, id);
      return jsonResponse({ ok: true });
    }

    if (request.method === 'POST' && ['/claim', '/listen', '/receiver', '/release'].includes(url.pathname)) {
      const id = url.searchParams.get('receiver') || '';
      if (!CAPTURE_ID.test(id)) return this.pollResponse(400);
      const owner = this.receiverId;
      if (url.pathname === '/claim') {
        if (owner !== id) this.listener?.(this.pollResponse(409));
        this.receiver = { id, expires: Date.now() + RECEIVER_LEASE_MS };
        return this.pollResponse(204);
      }
      if (owner !== id) return this.pollResponse(owner ? 409 : 410);
      if (url.pathname === '/release') {
        this.receiver = null;
        this.listener?.(this.pollResponse(410));
        return this.pollResponse(204);
      }
      if (url.pathname === '/receiver') return this.pollResponse(204);
      this.receiver = { id, expires: Date.now() + RECEIVER_LEASE_MS };
      this.listener?.(this.pollResponse(204));
      const pending = this.takePending();
      if (pending) return this.pollResponse(200, pending.raw);
      return new Promise<Response>(resolve => {
        const finish = (response: Response) => {
          clearTimeout(timer);
          request.signal.removeEventListener('abort', abort);
          if (this.listener === finish) this.listener = null;
          resolve(response);
        };
        const abort = () => finish(this.pollResponse(204));
        const timer = setTimeout(abort, LISTEN_MS);
        this.listener = finish;
        request.signal.addEventListener('abort', abort, { once: true });
        if (request.signal.aborted) abort();
      });
    }

    if (url.pathname === '/poll' && request.method === 'POST') {
      if (this.receiverId) return this.pollResponse(409);
      const pending = this.takePending();
      return pending ? this.pollResponse(200, pending.raw) : this.pollResponse(204);
    }

    if (url.pathname === '/ws') {
      if (this.receiverId) return this.pollResponse(409);
      if ((request.headers.get('Upgrade') || '').toLowerCase() !== 'websocket') {
        return jsonResponse({ ok: false, error: 'Expected WebSocket upgrade.' }, 426);
      }
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);

      // Hibernation API: idle browser sockets consume 0 duration billing
      this.ctx.acceptWebSocket(server, ['chatgpt']);
      this.prunePages();
      for (const [key, page] of this.pendingPages) {
        try { server.send(page.raw); this.pendingPages.delete(key); } catch { break; }
      }

      // Flush a briefly buffered ask if the iPad/laptop was mid-reconnect
      if (this.pending && Date.now() < this.pending.expiresAt) {
        try {
          server.send(this.pending.raw);
          this.pending = null;
        } catch {
          // Leave pending for next socket
        }
      } else {
        this.pending = null;
      }

      return new Response(null, { status: 101, webSocket: client });
    }

    if (url.pathname === '/send' && request.method === 'POST') {
      const contentLen = Number(request.headers.get('Content-Length') || 0);
      if (contentLen > MAX_PAYLOAD_BYTES) {
        return jsonResponse({ ok: false, error: 'Payload too large (max 12 MB).' }, 413);
      }

      const raw = await request.text();
      if (!raw || raw.length > MAX_PAYLOAD_BYTES) {
        return jsonResponse({ ok: false, error: 'Empty or oversized payload.' }, 400);
      }

      // Basic JSON sanity check without mutating payload
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return jsonResponse({ ok: false, error: 'Body must be valid JSON.' }, 400);
      }

      const type = parsed.type || 'ask';
      const canAnnotate = (type === 'ask' || type === 'attach') && typeof parsed.pagePngBase64 === 'string' && parsed.pagePngBase64.length > 0;
      const captureId = canAnnotate
        ? (typeof parsed.captureId === 'string' && CAPTURE_ID.test(parsed.captureId) ? parsed.captureId : crypto.randomUUID())
        : null;
      if (captureId !== null) {
        const error = await this.registerCapture(captureId);
        if (error) return error;
      }
      const envelope = JSON.stringify({
        type,
        seq: parsed.seq ?? Date.now(),
        ts: Date.now(),
        pageNum: parsed.pageNum ?? null,
        noteName: parsed.noteName ?? null,
        pageKey: typeof parsed.pageKey === 'string' ? parsed.pageKey.slice(0, 80) : null,
        bbox: parsed.bbox ?? null,
        ...(captureId === null ? {} : { captureId }),
        prompt: parsed.prompt ?? null,
        mimeType: parsed.mimeType || 'image/png',
        pagePngBase64: parsed.pagePngBase64 || null,
        eraserCapture: parsed.eraserCapture === true,
        preErasePngBase64: typeof parsed.preErasePngBase64 === 'string' ? parsed.preErasePngBase64 : undefined,
      });

      const sockets = this.receiverId ? [] : this.ctx.getWebSockets('chatgpt');
      let delivered = 0;

      for (const ws of sockets) {
        try {
          ws.send(envelope);
          delivered++;
        } catch {
          try { ws.close(1011, 'Send failed'); } catch { /* ignore */ }
        }
      }

      if (delivered === 0) {
        if (parsed.type === 'page') {
          this.prunePages();
          const key = JSON.stringify([String(parsed.pageKey ?? parsed.noteName).slice(0, 160), parsed.pageNum]);
          if (!this.pendingPages.has(key) && this.pendingPages.size >= 8) {
            return jsonResponse({ ok: false, error: 'Page queue full; keep the browser connected.' }, 429);
          }
          this.pendingPages.set(key, { raw: envelope, expiresAt: Date.now() + 60_000 });
          this.wakeReceiver();
          return jsonResponse({ ok: true, delivered: 0, queued: true }, 202);
        }
        // Hold briefly in RAM in case iPad Safari is waking up and reconnecting
        this.pending = { raw: envelope, expiresAt: Date.now() + RECONNECT_BUFFER_MS };
        this.wakeReceiver();
        return jsonResponse({
          ok: true,
          delivered: 0,
          queued: true,
          message: 'No ChatGPT tab connected yet; buffered for 15s.',
        }, 202);
      }

      if (parsed.type !== 'page') this.pending = null;
      return jsonResponse({ ok: true, delivered, queued: false });
    }

    if (url.pathname === '/status') {
      const clients = this.ctx.getWebSockets('chatgpt').length;
      this.prunePages();
      return jsonResponse({ ok: true, clients, hasPending: this.pendingPages.size > 0 || Boolean(this.pending && Date.now() < this.pending.expiresAt) });
    }

    return jsonResponse({ ok: false, error: 'Not found.' }, 404);
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== 'string') return;
    if (message === 'ping') {
      ws.send('pong');
      return;
    }
    try {
      const data = JSON.parse(message);
      if (data?.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
      }
    } catch {
      // Ignore non-JSON control messages
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    try {
      ws.close(code, reason);
    } catch {
      // Ignore already-closed sockets
    }
  }
}
