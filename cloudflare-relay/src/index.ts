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
  id: string;
  key: string | null;
  created: number;
  expiresAt: number;
  attempts: number;
  lease?: { receiver: string; until: number };
}

const MAX_PAYLOAD_BYTES = 12 * 1024 * 1024; // 12 MB safety cap
const RECONNECT_BUFFER_MS = 180_000;
const ACK_LEASE_MS = 12_000;
const MAX_BUFFER = 32 * 1024 * 1024;
const MAX_CAPTURES = 5;
const MAX_CONTEXT_PAGES = 8;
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
  private pending: PendingPayload[] = [];
  private receipts = new Map<string, string>();
  private events: object[] = [];
  private receiver: { id: string; expires: number } | null = null;
  private listener: { ack: boolean; finish: (response: Response) => void } | null = null;

  private get receiverId(): string | null {
    return this.receiver && this.receiver.expires > Date.now() ? this.receiver.id : null;
  }

  private pollResponse(status: number, raw: string | null = null): Response {
    return new Response(raw, {
      status,
      headers: { ...corsHeaders(), 'Cache-Control': 'no-store', ...(raw === null ? {} : { 'Content-Type': 'application/json' }) },
    });
  }

  private record(event: string, item?: PendingPayload, receiver = this.receiverId): void {
    this.events.push({ ts: Date.now(), event, receiver: receiver?.slice(0, 8), deliveryId: item?.id, size: item?.raw.length });
    if (this.events.length > 100) this.events.shift();
  }

  private prune(): void {
    this.pending = this.pending.filter(item => {
      if (item.expiresAt > Date.now()) return true;
      this.record('expired', item);
      return false;
    });
  }

  // Only the head can be leased. Neither a legacy consumer nor a new owner
  // may take it while a response is in flight.
  private takePending(receiver?: string): Response | null {
    this.prune();
    const item = this.pending[0];
    const now = Date.now();
    if (!item || (item.lease && item.lease.until > now)) return null;
    if (!receiver) {
      this.pending.shift();
      this.record('legacy-delivery', item);
      return this.pollResponse(200, item.raw);
    }
    item.lease = { receiver, until: now + ACK_LEASE_MS };
    item.attempts++;
    this.record(item.attempts > 1 ? 'retry' : 'leased', item);
    // Both objects are serialized here, never raw request bodies. Join them
    // without parsing and re-encoding a multi-MB base64 image on every retry.
    const meta = JSON.stringify({ deliveryId: item.id, attempt: item.attempts, queuedMs: now - item.created });
    return this.pollResponse(200, `${meta.slice(0, -1)},${item.raw.slice(1)}`);
  }

  private wakeReceiver(): void {
    if (!this.listener || !this.receiverId) return;
    const response = this.takePending(this.listener.ack ? this.receiverId : undefined);
    if (response) this.listener.finish(response);
  }

  private acknowledge(receiver: string, id: string): Response {
    // A lost ACK response must be safe to retry even after ownership changes.
    // Only a receipt for this exact pair can bypass the current-owner check.
    if (this.receipts.get(id) === receiver) return this.pollResponse(204);
    if (this.receiverId !== receiver) return this.pollResponse(this.receiverId ? 409 : 410);
    this.prune();
    const item = this.pending[0];
    if (!item || item.id !== id || item.lease?.receiver !== receiver) return this.pollResponse(409);
    this.pending.shift();
    this.receipts.set(id, receiver);
    if (this.receipts.size > 128) this.receipts.delete(this.receipts.keys().next().value!);
    this.record('acked', item);
    this.wakeReceiver();
    return this.pollResponse(204);
  }

  private listen(id: string, ack: boolean, signal: AbortSignal): Response | Promise<Response> {
    this.receiver = { id, expires: Date.now() + RECEIVER_LEASE_MS };
    this.listener?.finish(this.pollResponse(204));
    if (signal.aborted) return this.pollResponse(204);
    const pending = this.takePending(ack ? id : undefined);
    if (pending) return pending;
    this.record('listen');
    return new Promise<Response>(resolve => {
      const finish = (response: Response) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        if (this.listener?.finish === finish) this.listener = null;
        resolve(response);
      };
      const abort = () => finish(this.pollResponse(204));
      // No new send is needed for redelivery: wake the waiting poll when the
      // head's lease expires, even if the rest of the room is completely idle.
      const until = this.pending[0]?.lease?.until;
      const wait = until ? Math.max(0, Math.min(LISTEN_MS, until - Date.now())) : LISTEN_MS;
      const timer = setTimeout(() => {
        if (this.listener?.finish !== finish) return;
        this.wakeReceiver();
        if (this.listener?.finish === finish) abort();
      }, wait);
      this.listener = { ack, finish };
      signal.addEventListener('abort', abort, { once: true });
    });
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

  private registerCapture(id: string): Response | null {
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
    return null;
  }

  private async ensureAlarm(): Promise<void> {
    if (await this.ctx.storage.getAlarm() === null) await this.ctx.storage.setAlarm(Date.now() + REPLY_TTL_MS);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/reply-capture' && request.method === 'POST') {
      const id = url.searchParams.get('captureId') || '';
      if (!CAPTURE_ID.test(id)) return jsonResponse({ ok: false, error: 'Invalid capture ID.' }, 400);
      await this.ensureAlarm();
      return this.registerCapture(id) ?? jsonResponse({ ok: true }, 201);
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

    if (request.method === 'GET' && url.pathname === '/events') {
      this.prune();
      return Response.json({ events: this.events, queued: this.pending.length, listening: !!this.listener,
        receiver: this.receiverId?.slice(0, 8) }, { headers: { ...corsHeaders(), 'Cache-Control': 'no-store' } });
    }

    if (request.method === 'POST' && ['/claim', '/listen', '/receiver', '/release', '/ack'].includes(url.pathname)) {
      const id = url.searchParams.get('receiver') || '';
      if (!CAPTURE_ID.test(id)) return this.pollResponse(400);
      const owner = this.receiverId;
      if (url.pathname === '/claim') {
        this.listener?.finish(this.pollResponse(owner === id ? 204 : 409));
        this.record('claim', undefined, id);
        this.receiver = { id, expires: Date.now() + RECEIVER_LEASE_MS };
        return this.pollResponse(204);
      }
      if (url.pathname === '/ack') return this.acknowledge(id, url.searchParams.get('id') || '');
      if (owner !== id) return this.pollResponse(owner ? 409 : 410);
      if (url.pathname === '/release') {
        this.receiver = null;
        this.listener?.finish(this.pollResponse(410));
        return this.pollResponse(204);
      }
      if (url.pathname === '/receiver') return this.pollResponse(204);
      return this.listen(id, url.searchParams.get('ack') === '1', request.signal);
    }

    if (url.pathname === '/poll' && request.method === 'POST') {
      if (this.receiverId) return this.pollResponse(409);
      return this.takePending() ?? this.pollResponse(204);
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
      this.prune();
      while (this.pending.length) {
        const item = this.pending[0];
        if (item.lease && item.lease.until > Date.now()) break;
        try { server.send(item.raw); } catch { break; }
        this.pending.shift();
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

      if (!parsed || typeof parsed !== 'object') return jsonResponse({ error: 'Invalid payload.' }, 400);
      const type = parsed.type || 'ask';
      if (typeof type !== 'string' || !['ask', 'attach', 'page'].includes(type) ||
          typeof parsed.pagePngBase64 !== 'string' || !parsed.pagePngBase64) {
        return jsonResponse({ error: 'Expected a page, attach or ask with an image.' }, 400);
      }
      const captureId = type !== 'page'
        ? (typeof parsed.captureId === 'string' && CAPTURE_ID.test(parsed.captureId) ? parsed.captureId : crypto.randomUUID())
        : null;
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

      const key = type === 'page' ? JSON.stringify([String(parsed.pageKey ?? parsed.noteName).slice(0, 160), parsed.pageNum]) : null;
      if (captureId) await this.ensureAlarm();
      this.prune();
      const replace = key === null ? undefined : this.pending.find(p => p.key === key && !p.lease);
      const count = this.pending.filter(p => (p.key === null) === (key === null)).length;
      const size = this.pending.reduce((n, p) => n + p.raw.length, envelope.length) - (replace?.raw.length || 0);
      const limit = key === null ? MAX_CAPTURES : MAX_CONTEXT_PAGES;
      if ((!replace && count >= limit) || size > MAX_BUFFER) {
        this.record('queue-full');
        return jsonResponse({ ok: false, error: 'Receiver queue full; retry shortly.' }, 429);
      }
      // Register and reserve in one turn so a full queue never burns a capture ID.
      if (captureId !== null) {
        const error = this.registerCapture(captureId);
        if (error) return error;
        this.receipts.delete(captureId);
      }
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
        const created = Date.now();
        const item = { id: captureId ?? crypto.randomUUID(), raw: envelope, key, created,
          attempts: 0, expiresAt: created + RECONNECT_BUFFER_MS };
        if (replace) this.pending[this.pending.indexOf(replace)] = item;
        else this.pending.push(item);
        this.record('accepted', item);
        this.wakeReceiver();
        return jsonResponse({ ok: true, delivered: 0, queued: true, deliveryId: item.id }, 202);
      }

      return jsonResponse({ ok: true, delivered, queued: false });
    }

    if (url.pathname === '/status') {
      const clients = this.ctx.getWebSockets('chatgpt').length;
      this.prune();
      return jsonResponse({ ok: true, clients, hasPending: this.pending.length > 0 });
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
