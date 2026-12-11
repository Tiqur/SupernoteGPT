export const CAPTURE_ID = /^[a-z0-9-]{12,64}$/;
export const REPLY_TTL_MS = 5 * 60_000;

export interface Mark {
  kind: 'outline' | 'underline';
  box: [number, number, number, number];
  text: string;
}

export function parseMarks(input: unknown): Mark[] | null {
  if (!Array.isArray(input) || input.length > 2) return null;
  const marks: Mark[] = [];
  for (const item of input) {
    if (!item || !['outline', 'underline'].includes(item.kind) || typeof item.text !== 'string') return null;
    const { kind, box, text } = item;
    if (!Array.isArray(box) || box.length !== 4 || !box.every(n => Number.isFinite(n) && n >= 0 && n <= 1)) return null;
    if (box[0] >= box[2] || box[1] >= box[3] || text.length > 100 || /[\r\n]/.test(text)) return null;
    marks.push({ kind, box: [box[0], box[1], box[2], box[3]], text: text.trim() });
  }
  return marks;
}
