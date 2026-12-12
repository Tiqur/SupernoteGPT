import type { RelayConfig } from './config';

// Keep the last session readable even while a send is stuck. Only record
// fixed labels, timings, sizes, status codes and generated capture IDs.
export const logLines: string[] = [];
let refresh: (() => void) | undefined;
export function watchLog(callback: () => void) {
  refresh = callback;
  return () => { refresh = undefined; };
}
export function log(message: string) {
  const now = new Date();
  const time = [now.getHours(), now.getMinutes(), now.getSeconds()].map(n => ('0' + n).slice(-2)).join(':');
  logLines.unshift(`${time}  ${message}`);
  if (logLines.length > 120) logLines.pop();
  refresh?.();
}

// RN's fetch shim replaces native errors with 'Network request failed'.
// Its text XHR can retain the Android error in responseText. Never display
// the raw string: it can contain URLs, IP addresses or response contents.
function failureKind(text: string): string {
  if (/cleartext/i.test(text)) return 'HTTP disabled by Android';
  if (/unable to resolve|unknownhost|name or service not known|no address associated/i.test(text)) return 'DNS lookup failed';
  if (/certificate|trust anchor|certpath/i.test(text)) return 'certificate rejected';
  if (/SSL|TLS|handshake/i.test(text)) return 'TLS handshake failed';
  if (/unreachable|no route/i.test(text)) return 'no network route';
  if (/timeout|timed out/i.test(text)) return 'timeout';
  if (/reset|broken pipe/i.test(text)) return 'connection reset';
  if (/failed to connect|refused/i.test(text)) return 'connect failed';
  return 'network error (unspecified)';
}

type Reply = { status: number; text: string };
function request(url: string, timeout: number, body?: string, token?: string): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let settled = false;
    const finish = (error?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(new Error(error));
      else resolve({ status: xhr.status, text: xhr.responseText });
    };
    const timer = setTimeout(() => {
      finish('timeout');
      try { xhr.abort(); } catch { /* Native connection may already be closed. */ }
    }, timeout);
    try {
      xhr.open(body === undefined ? 'GET' : 'POST', url);
      xhr.timeout = timeout;
      xhr.withCredentials = false;
      if (body !== undefined) xhr.setRequestHeader('Content-Type', 'application/json');
      if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);
      xhr.onload = () => finish(xhr.status ? undefined : 'no HTTP status');
      xhr.onerror = () => finish(failureKind(xhr.responseText));
      xhr.ontimeout = () => finish('timeout');
      xhr.onabort = () => finish('aborted');
      xhr.send(body ?? null);
    } catch { finish('request setup failed'); }
  });
}

function isRelay(reply: Reply) {
  try {
    const data = JSON.parse(reply.text);
    return reply.status === 200 && data?.ok === true && data.service === 'supernote-gpt-relay';
  } catch { return false; }
}

let checking = false;
export async function checkNetwork(config: RelayConfig): Promise<void> {
  if (checking) return;
  checking = true;
  const start = Date.now();
  const base = config.relayUrl.replace(/\/+$/, '');
  // These public connectivity checks use no room, token, cookies or image.
  // The plaintext check can expose a welcome page; Android may also forbid it.
  async function probe(label: string, endpoint: string, relay = false, body?: string) {
    let result: string;
    try {
      const reply = await request(`${endpoint}?check=${start}`, 6000, body);
      if (relay ? isRelay(reply) : reply.status === 204) result = 'OK';
      else if (/<(!doctype html|html|form)\b/i.test(reply.text)) result = `HTML ${reply.status}`;
      else result = `unexpected HTTP ${reply.status}`;
    } catch (error) { result = error instanceof Error ? error.message : 'failed'; }
    log(`${label}: ${result} (${Date.now() - start}ms)`);
    return result;
  }
  log('Network check started');
  try {
    const [get, post, https, http] = await Promise.all([
      probe('Relay GET', `${base}/health`, true),
      probe('Relay small POST', `${base}/health`, true, '{}'),
      probe('Internet HTTPS', 'https://www.google.com/generate_204'),
      probe('Portal HTTP', 'http://connectivitycheck.gstatic.com/generate_204'),
    ]);
    if (get === 'OK' && post === 'OK') log('Relay reachable now. Check upload result.');
    else if (http.startsWith('HTML') || http === 'unexpected HTTP 511') log('Possible Wi-Fi login. Open a browser on Manta.');
    else if (get === 'OK') log('Relay GET works; POST failed.');
    else if (https === 'OK') log('Internet works; relay check failed.');
    else log('Both HTTPS checks failed. See results below.');
  } finally { checking = false; }
}

export async function upload(config: RelayConfig, body: string, label: string) {
  const base = config.relayUrl.replace(/\/+$/, '');
  if (!/^https:\/\//i.test(base)) throw new Error('Relay URL must use HTTPS.');
  const start = Date.now();
  log(`${label}: uploading ${Math.ceil(body.length / 1024)} KiB`);
  // Probe during the stall, before a network switch can erase the evidence.
  // Do not retry /send: the server may already have accepted the capture.
  let checked = false;
  const diagnose = () => {
    if (!checked) void checkNetwork(config);
    checked = true;
  };
  const timer = setTimeout(diagnose, 8000);
  try {
    const reply = await request(`${base}/send?room=${encodeURIComponent(config.room)}`, 60000, body, config.token);
    log(`${label}: HTTP ${reply.status} (${Date.now() - start}ms)`);
    if (reply.status < 200 || reply.status >= 300) throw new Error(`HTTP ${reply.status}`);
    let data;
    try { data = JSON.parse(reply.text); } catch { throw new Error('unexpected response (not JSON)'); }
    if (data?.ok !== true) throw new Error('unexpected relay response');
    return data;
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'failed';
    log(`${label}: ${reason} (${Date.now() - start}ms)`);
    if (!reason.startsWith('HTTP ')) diagnose();
    throw new Error(`${label}: ${reason}. See Relay logs.`);
  } finally { clearTimeout(timer); }
}
