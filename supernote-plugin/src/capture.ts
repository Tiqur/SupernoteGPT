import { PluginCommAPI, PluginDocAPI, PluginFileAPI, PluginManager, PluginNoteAPI } from 'sn-plugin-lib';
import type { RelayConfig } from './config';
import type { NormalizedRect } from './gesture';

export interface SendResult {
  ok: boolean;
  delivered: number;
  queued: boolean;
  elapsedMs: number;
  pageNum: number;
  noteName: string;
  message: string;
}

let lastCheckpointAt = 0;
let checkpointInFlight = false;
let seqCounter = 0;
const baselines = new Map<string, Map<number, string>>();
const PAGE_SCAN_CONCURRENCY = 4;
type Snapshot = { filePath: string; pageIndex: number; pagePngBase64: string };
let snapshot: Snapshot | null = null;
let revision = 0;
export const getSnapshot = () => snapshot;
function pageKey(filePath: string): string {
  let hash = 2166136261;
  for (let i = 0; i < filePath.length; i++) hash = Math.imul(hash ^ filePath.charCodeAt(i), 16777619);
  return (hash >>> 0).toString(16);
}

export async function queueSnapshot(config: RelayConfig, page: Snapshot): Promise<void> {
  const endpoint = `${config.relayUrl.replace(/\/+$/, '')}/send?room=${encodeURIComponent(config.room)}`;
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.token}` },
    body: JSON.stringify({ type: 'page', pageKey: pageKey(page.filePath), noteName: basename(page.filePath), pageNum: page.pageIndex + 1, pagePngBase64: page.pagePngBase64 }),
  });
  if (!response.ok) throw new Error(`Page queue returned HTTP ${response.status}`);
}
export function resetSnapshot(): void {
  snapshot = null;
  revision++;
  lastCheckpointAt = 0;
}

/**
 * Headless pre-erase checkpoint:
 * Refresh the optional browser page queue on normal pen-up events.
 */
export async function maybeCheckpointCurrentNote(config: RelayConfig, force = false): Promise<void> {
  const now = Date.now();
  if (checkpointInFlight || (!force && now - lastCheckpointAt < 1500)) return;
  checkpointInFlight = true;
  lastCheckpointAt = now;
  const generation = revision;
  try {
    const page = await getActivePage();
    if (page.filePath.toLowerCase().endsWith('.note')) {
      const saved = await PluginNoteAPI.saveCurrentNote() as SdkResult<boolean>;
      if (!saved?.success || saved.result !== true) throw new Error('Could not save active note.');
    }
    const pagePngBase64 = await exportPage(config, page);
    const current = await getActivePage();
    if (revision === generation && current.filePath === page.filePath && current.pageIndex === page.pageIndex) {
      snapshot = { ...page, pagePngBase64 };
    }
  } catch (error) {
    console.warn('GPT Relay snapshot failed', error);
  } finally {
    checkpointInFlight = false;
  }
}

async function readLocalFileAsBase64(filePath: string): Promise<string> {
  const res = await fetch(`file://${filePath}`);
  if (!res.ok && res.status !== 0) throw new Error(`Could not read rendered PNG (${res.status})`);
  const blob = await res.blob();
  if (!blob.size) throw new Error('Rendered PNG is empty.');
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const dataUrl = String(reader.result || '');
      const comma = dataUrl.indexOf(',');
      resolve(comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl);
    };
    reader.onerror = () => reject(new Error('FileReader failed encoding PNG'));
    reader.readAsDataURL(blob);
  });
}

function basename(path: string): string {
  const parts = path.split('/');
  return parts[parts.length - 1] || 'Note';
}

type SdkResult<T> = { success: boolean; result?: T; error?: { message?: string } } | null | undefined;

async function getActivePage() {
  const path = await PluginCommAPI.getCurrentFilePath() as SdkResult<string>;
  const page = await PluginCommAPI.getCurrentPageNum() as SdkResult<number>;
  if (!path?.success || !path.result) throw new Error('Could not read active note/document path.');
  if (!page?.success || page.result == null) throw new Error('Could not read active page.');
  return { filePath: path.result, pageIndex: page.result };
}

async function exportPage(config: RelayConfig, { filePath, pageIndex }: Omit<Snapshot, 'pagePngBase64'>, filename = 'capture.png') {
  const pluginDir = await PluginManager.getPluginDirPath();
  if (!pluginDir) throw new Error('Could not open the plugin directory.');
  const pngPath = `${pluginDir}/${filename}`;
  const result = (filePath.toLowerCase().endsWith('.note')
    ? await PluginFileAPI.generateNotePng({ notePath: filePath, page: pageIndex, times: 1, pngPath, type: 1 })
    : await PluginDocAPI.generateCurrentDocImage(pageIndex, pngPath, { width: config.screenWidth, height: config.screenHeight }, 0)) as SdkResult<boolean>;
  if (!result?.success || result.result !== true) throw new Error(result?.error?.message || 'Page image export failed.');
  return readLocalFileAsBase64(pngPath);
}

async function readPageFingerprints(filePath: string): Promise<Map<number, string>> {
  const count = await PluginFileAPI.getNoteTotalPageNum(filePath) as SdkResult<number>;
  if (!count?.success || !Number.isInteger(count.result) || count.result! < 1) throw new Error('Could not count note pages.');
  const fingerprints = new Map<number, string>();
  for (let start = 0; start < count.result!; start += PAGE_SCAN_CONCURRENCY) {
    const pages = Array.from({ length: Math.min(PAGE_SCAN_CONCURRENCY, count.result! - start) }, (_, i) => start + i);
    const results = await Promise.all(pages.map(async (page) => {
      const elements = await PluginFileAPI.getElements(page, filePath) as SdkResult<unknown>;
      if (!elements?.success) throw new Error(`Could not read elements on page ${page + 1}.`);
      const text = JSON.stringify(elements.result ?? []);
      let hash = 2166136261;
      for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
      return `${text.length}:${hash >>> 0}`;
    }));
    pages.forEach((page, i) => fingerprints.set(page, results[i]));
  }
  return fingerprints;
}

export async function captureAndSendToRelay(
  config: RelayConfig,
  selection: object | null,
  progress: (stage: string) => void
): Promise<SendResult> {
  const startedAt = Date.now();
  const seq = ++seqCounter;
  const captureId = `${startedAt.toString(36)}-${seq.toString(36)}-${Math.random().toString(36).slice(2, 12)}`;

  if (!config.relayUrl || !config.token) {
    return {
      ok: false,
      delivered: 0,
      queued: false,
      elapsedMs: Date.now() - startedAt,
      pageNum: 0,
      noteName: '',
      message: 'Missing relayUrl or token in MyStyle/supernote-gpt-config.json',
    };
  }

  const { filePath, pageIndex } = await getActivePage();
  let bbox: NormalizedRect | null = null;
  if (selection) {
    const size = await PluginFileAPI.getPageSize(filePath, pageIndex) as SdkResult<{ width: number; height: number }>;
    if (!size?.success || !size.result) throw new Error('Could not read page dimensions.');
    bbox = normalizeSelection(selection, size.result.width, size.result.height);
  }
  if (filePath.toLowerCase().endsWith('.note')) {
    progress('Saving page');
    const saved = await PluginNoteAPI.saveCurrentNote() as SdkResult<boolean>;
    if (!saved?.success || saved.result !== true) throw new Error('Could not save active note.');
  }

  const pageNum = pageIndex + 1;
  progress('Exporting page');
  const pagePngBase64 = await exportPage(config, { filePath, pageIndex }, 'send.png');
  const baselineKey = JSON.stringify([config.relayUrl, config.room, filePath]);
  let nextBaseline: Map<number, string> | undefined;
  let contextNote = ' · edited pages off';
  let timingNote = '';
  if (selection && config.includeEditedPages) {
    try {
      const scanStarted = Date.now();
      const latest = await readPageFingerprints(filePath);
      const scanMs = Date.now() - scanStarted;
      timingNote = ` · scan ${(scanMs / 1000).toFixed(1)}s`;
      const previous = baselines.get(baselineKey);
      nextBaseline = previous ? new Map(previous) : latest;
      if (!previous) contextNote = ' · edit baseline recorded';
      else {
        const changed = Array.from(latest).filter(([index, hash]) => index !== pageIndex && previous.get(index) !== hash);
        let count = 0;
        let queueError = '';
        const contextStarted = Date.now();
        // Keep the page exports serial (same temporary file), but start each
        // upload before exporting the next page. Never hold an entire batch of PNGs.
        let pendingUpload: Promise<boolean> | undefined;
        for (const [index, hash] of changed.slice(0, 6)) {
          try {
            const page = { filePath, pageIndex: index };
            const pagePngBase64 = await exportPage(config, page);
            if (pendingUpload && !await pendingUpload) break;
            pendingUpload = queueSnapshot(config, { ...page, pagePngBase64 }).then(() => {
              nextBaseline!.set(index, hash);
              count++;
              return true;
            }, (error: unknown) => {
              queueError = error instanceof Error ? error.message : 'could not queue page';
              return false;
            });
          } catch (error) {
            queueError = error instanceof Error ? error.message : 'could not queue page';
            break;
          }
        }
        await pendingUpload;
        if (changed.length) timingNote += `, context ${((Date.now() - contextStarted) / 1000).toFixed(1)}s`;
        if (latest.has(pageIndex)) nextBaseline.set(pageIndex, latest.get(pageIndex)!);
        nextBaseline.forEach((_hash, index) => { if (!latest.has(index)) nextBaseline!.delete(index); });
        contextNote = changed.length
          ? ` · ${count} of ${changed.length} edited pages queued${queueError ? `: ${queueError}` : ''}`
          : ' · no other edited pages found';
      }
    } catch (error) {
      contextNote = ` · edit scan failed: ${error instanceof Error ? error.message : 'unknown error'}`;
    }
  }
  const endpoint = `${config.relayUrl.replace(/\/+$/, '')}/send?room=${encodeURIComponent(config.room)}`;

  progress('Uploading to relay');
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${config.token}`,
    },
    body: JSON.stringify({
      type: selection ? 'ask' : 'attach',
      pageKey: pageKey(filePath),
      seq,
      captureId,
      pageNum,
      noteName: basename(filePath),
      bbox,
      prompt: selection ? config.prompt : undefined,
      mimeType: 'image/png',
      pagePngBase64,
    }),
  });

  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(body?.error || `Relay returned HTTP ${response.status}`);
  }

  const delivered = Number(body?.delivered ?? 0);
  const queued = Boolean(body?.queued);
  if (nextBaseline) baselines.set(baselineKey, nextBaseline);

  return {
    ok: true,
    delivered,
    queued,
    elapsedMs: Date.now() - startedAt,
    pageNum,
    noteName: basename(filePath),
    message: selection
      ? (delivered > 0 ? 'Selection sent to browser' : 'Selection queued on relay') + contextNote + timingNote
      : (delivered > 0 ? 'Page sent to browser' : 'Page queued for browser'),
  };
}

export function normalizeSelection(selection: object, width: number, height: number): NormalizedRect {
  const { left, top, right, bottom } = selection as NormalizedRect;
  if (![left, top, right, bottom, width, height].every(Number.isFinite) || width <= 0 || height <= 0) {
    throw new Error('Invalid lasso or page dimensions.');
  }
  const clip = (n: number) => Math.min(1, Math.max(0, n));
  const bbox = { left: clip(left / width), top: clip(top / height), right: clip(right / width), bottom: clip(bottom / height) };
  if (bbox.right <= bbox.left || bbox.bottom <= bbox.top) throw new Error('The lasso selection is outside the exported page.');
  return bbox;
}
