// The Screen tab's terminal, its pure part: the pane's output as bytes from the control client's `%output` lines, the
// first picture of the pane, and what the page types turned into tmux commands for the control client. Text and pastes
// only ever go to tmux as `send-keys -H` hex bytes and keys only by a name from TERM_KEYS, so nothing the page sends
// can be read as a tmux command, an option or another key. The page bundles this file too (for `boxOps`), so it
// imports nothing that needs Node.

/** A tmux pane id (`%3`), as core/tmux.ts's isPaneId checks it. */
const isPaneId = (s: unknown): s is string => typeof s === 'string' && /^%\d+$/.test(s);

/** The keys the page may press through the terminal box. */
export const TERM_KEYS = ['Enter', 'Escape', 'Tab', 'BTab', 'Up', 'Down', 'Left', 'Right', 'BSpace', 'C-c'] as const;
export type TermKey = (typeof TERM_KEYS)[number];

/** One thing to type: text, a key (pressed `count` times), or a paste (one bracketed paste, line breaks kept). */
export type TermOp = { text: string } | { key: TermKey; count?: number } | { paste: string };

/** The most bytes one `send-keys -H` carries, so a command line stays short. */
const CHUNK = 512;
export const MAX_OPS = 500;
export const MAX_COUNT = 500;
export const TERM_LIMITS = { cols: [20, 500], rows: [5, 300] } as const;
const STREAM_ID = /^[A-Za-z0-9_-]{8,64}$/;

const isTermKey = (k: unknown): k is TermKey => typeof k === 'string' && (TERM_KEYS as readonly string[]).includes(k);

/**
 * tmux writes each `%output` byte below a space, and the backslash, as a backslash and three octal digits; every other
 * byte comes as it is (read as latin1 here, one character per byte). This gives the bytes back, so UTF-8 split across
 * two lines reaches the page's terminal whole.
 */
export function unescapeOutput(s: string): Buffer {
  const out = Buffer.alloc(s.length);
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '\\' && /^[0-7]{3}$/.test(s.slice(i + 1, i + 4))) {
      out[n++] = parseInt(s.slice(i + 1, i + 4), 8) & 0xff;
      i += 3;
    } else out[n++] = s.charCodeAt(i) & 0xff;
  }
  return out.subarray(0, n);
}

/** An `%output <pane> <data>` line (latin1, no newline) as its pane and bytes; undefined for any other line. */
export function parseOutput(line: string): { pane: string; bytes: Buffer } | undefined {
  if (!line.startsWith('%output ')) return undefined;
  const sp = line.indexOf(' ', 8);
  if (sp < 0) return undefined;
  return { pane: line.slice(8, sp), bytes: unescapeOutput(line.slice(sp + 1)) };
}

/**
 * The terminal's first picture: the screen cleared, the capture's lines (history first, so they scroll into the
 * terminal's scrollback), then the cursor where the pane has it (`cursor_x`, `cursor_y`, from the visible screen's
 * top). `capture` is `capture-pane -p -e` as bytes.
 */
export function seedBytes(capture: Buffer, cursor: { x: number; y: number }): Buffer {
  let end = capture.length;
  if (end > 0 && capture[end - 1] === 0x0a) end--;
  const lines: Buffer[] = [];
  let at = 0;
  for (let i = 0; i <= end; i++) {
    if (i === end || capture[i] === 0x0a) {
      lines.push(capture.subarray(at, i));
      at = i + 1;
    }
  }
  const body: Buffer[] = [];
  lines.forEach((l, i) => {
    if (i) body.push(Buffer.from('\r\n'));
    body.push(l);
  });
  return Buffer.concat([Buffer.from('\x1b[H\x1b[2J'), ...body, Buffer.from(`\x1b[${cursor.y + 1};${cursor.x + 1}H`)]);
}

/** `cols` x `rows` when both are integers, held within TERM_LIMITS; undefined otherwise. */
export function termSize(cols: unknown, rows: unknown): { cols: number; rows: number } | undefined {
  if (!Number.isInteger(cols) || !Number.isInteger(rows)) return undefined;
  const clamp = (v: number, [lo, hi]: readonly [number, number]) => Math.min(hi, Math.max(lo, v));
  return { cols: clamp(cols as number, TERM_LIMITS.cols), rows: clamp(rows as number, TERM_LIMITS.rows) };
}

/** The control client's command that gives it this size (with `window-size latest`, the window follows it while it is the latest client). */
export const sizeCommand = (s: { cols: number; rows: number }) => `refresh-client -C ${s.cols}x${s.rows}`;

const hexOf = (b: Buffer) => [...b].map((x) => x.toString(16).padStart(2, '0')).join(' ');

/** UTF-8 bytes in chunks of at most CHUNK bytes, each cut before a character's first byte. */
function chunks(b: Buffer): Buffer[] {
  const out: Buffer[] = [];
  let at = 0;
  while (at < b.length) {
    let end = Math.min(b.length, at + CHUNK);
    while (end < b.length && end > at + 1 && (b[end] & 0xc0) === 0x80) end--;
    out.push(b.subarray(at, end));
    at = end;
  }
  return out;
}

/**
 * The control-mode command lines (no newline) that type `op` into `pane`. Text loses its control characters (a key
 * comes only as a key op); a paste keeps tabs, its line breaks become carriage returns as a terminal's paste sends
 * them, and it goes inside the bracketed-paste markers Claude Code turns on, so it is one paste and not several Enters.
 */
export function opCommands(pane: string, op: TermOp): string[] {
  if (!isPaneId(pane)) throw new Error(`not a tmux pane id: ${pane}`);
  const hex = (b: Buffer) => chunks(b).map((c) => `send-keys -t ${pane} -H ${hexOf(c)}`);
  if ('key' in op) {
    if (!isTermKey(op.key)) throw new Error(`not a key the terminal box sends: ${String(op.key)}`);
    return [`send-keys -t ${pane}${op.count !== undefined && op.count > 1 ? ` -N ${op.count}` : ''} ${op.key}`];
  }
  if ('text' in op) {
    const t = op.text.replace(/[\x00-\x1f\x7f]/g, '');
    return t ? hex(Buffer.from(t, 'utf8')) : [];
  }
  const body = op.paste.replace(/\r\n?|\n/g, '\r').replace(/[\x00-\x08\x0a-\x0c\x0e-\x1f\x7f]/g, '');
  return hex(Buffer.from(`\x1b[200~${body}\x1b[201~`, 'utf8'));
}

type Bad = { status: 400; error: string };
const bad = (error: string): Bad => ({ status: 400, error });
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function parseOp(v: unknown): TermOp | undefined {
  if (!isObject(v)) return undefined;
  const keys = Object.keys(v);
  if (keys.length === 1 && typeof v.text === 'string') return { text: v.text };
  if (keys.length === 1 && typeof v.paste === 'string') return { paste: v.paste };
  if (isTermKey(v.key) && keys.every((k) => k === 'key' || k === 'count')) {
    if (v.count === undefined) return { key: v.key };
    if (Number.isInteger(v.count) && (v.count as number) >= 1 && (v.count as number) <= MAX_COUNT) return { key: v.key, count: v.count as number };
  }
  return undefined;
}

/** POST api/sessions/<id>/screen/input: `{ stream, seq, ops }`. */
export function parseInputBody(raw: unknown): { stream: string; seq: number; ops: TermOp[] } | Bad {
  if (!isObject(raw)) return bad('The request must be a JSON object.');
  if (typeof raw.stream !== 'string' || !STREAM_ID.test(raw.stream)) return bad('stream must be the screen stream id.');
  if (!Number.isInteger(raw.seq) || (raw.seq as number) < 0) return bad('seq must be a whole number, 0 or more.');
  if (!Array.isArray(raw.ops) || raw.ops.length > MAX_OPS) return bad(`ops must be a list of at most ${MAX_OPS}.`);
  const ops: TermOp[] = [];
  for (const o of raw.ops) {
    const op = parseOp(o);
    if (!op) return bad(`Each op is { text }, { paste } or { key, count? } with a key from ${TERM_KEYS.join(', ')}.`);
    ops.push(op);
  }
  return { stream: raw.stream, seq: raw.seq as number, ops };
}

/** POST api/sessions/<id>/screen/size: `{ stream, cols, rows }`, clamped to TERM_LIMITS. */
export function parseSizeBody(raw: unknown): { stream: string; cols: number; rows: number } | Bad {
  if (!isObject(raw)) return bad('The request must be a JSON object.');
  if (typeof raw.stream !== 'string' || !STREAM_ID.test(raw.stream)) return bad('stream must be the screen stream id.');
  const size = termSize(raw.cols, raw.rows);
  if (!size) return bad('cols and rows must be whole numbers.');
  return { stream: raw.stream, ...size };
}

/**
 * What to type so that Claude's prompt, which has `before` typed since the box last started, gets `after`: the cursor
 * moved back over the unchanged end, the changed part deleted and typed again, and the cursor moved forward to the end.
 * Counted in code points, as Claude Code moves its cursor. Inserted line breaks go as a paste.
 */
export function boxOps(before: string, after: string): TermOp[] {
  const a = Array.from(before);
  const b = Array.from(after);
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let s = 0;
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
  const removed = a.length - p - s;
  const inserted = b.slice(p, b.length - s).join('');
  const ops: TermOp[] = [];
  if (s > 0 && (removed > 0 || inserted)) ops.push({ key: 'Left', count: s });
  if (removed > 0) ops.push({ key: 'BSpace', count: removed });
  if (inserted) ops.push(inserted.includes('\n') ? { paste: inserted } : { text: inserted });
  if (s > 0 && (removed > 0 || inserted)) ops.push({ key: 'Right', count: s });
  return ops;
}
