// The Screen tab: the pane capture as `ScreenLine[]` (see core/web/ansi.ts) turned into spans. Text goes in through
// `textContent` and colours through the CSSOM (`el.style`), which `Content-Security-Policy: default-src 'self'` allows.
// Lines keep the pane's width (no wrapping): the font is fitted to it (`fitFontPx`), and below the smallest size the
// panel scrolls sideways.
import { lineKey, screenDiff } from '../../core/web/screenDiff';
import type { ScreenLine, Span } from '../../core/web/types';

const CUBE = [0, 95, 135, 175, 215, 255];
const hex2 = (n: number) => n.toString(16).padStart(2, '0');

/**
 * A span colour as CSS: 0–15 from the page's terminal palette (`--ansi-<n>`, which follows light/dark), 16–231 the
 * xterm 6×6×6 cube, 232–255 the grey ramp, `#rrggbb` as is. Anything else: undefined (the default colour).
 */
export function cssColor(c: number | string | undefined): string | undefined {
  if (typeof c === 'string') return /^#[0-9a-f]{6}$/i.test(c) ? c : undefined;
  if (typeof c !== 'number' || !Number.isInteger(c) || c < 0 || c > 255) return undefined;
  if (c < 16) return `var(--ansi-${c})`;
  if (c >= 232) {
    const v = 8 + 10 * (c - 232);
    return `#${hex2(v)}${hex2(v)}${hex2(v)}`;
  }
  const i = c - 16;
  return `#${hex2(CUBE[Math.floor(i / 36)])}${hex2(CUBE[Math.floor(i / 6) % 6])}${hex2(CUBE[i % 6])}`;
}

function spanEl(s: Span): HTMLSpanElement {
  const el = document.createElement('span');
  el.textContent = s.text;
  let fg = cssColor(s.fg);
  let bg = cssColor(s.bg);
  if (s.inverse) [fg, bg] = [bg ?? 'var(--screen-bg)', fg ?? 'var(--screen-fg)'];
  if (fg) el.style.color = fg;
  if (bg) el.style.backgroundColor = bg;
  if (s.bold) el.style.fontWeight = '700';
  if (s.dim) el.style.opacity = '0.6';
  if (s.italic) el.style.fontStyle = 'italic';
  if (s.underline) el.style.textDecoration = 'underline';
  return el;
}

const RULE = /^[\s\u2500-\u257f-]+$/;

/**
 * A screen line as it is drawn: without the pane's trailing padding (spaces drawn with no background), so a line is
 * no wider than its text, and `rule` when it is only box-drawing (Claude Code's separators and box borders span the
 * pane), which is clipped to the panel's width, so a rule alone never makes the panel scroll sideways.
 */
export function fitLine(line: ScreenLine): { spans: ScreenLine; rule: boolean } {
  const spans = [...line];
  while (spans.length) {
    const last = spans[spans.length - 1];
    if (last.bg !== undefined || last.inverse) break;
    const text = last.text.replace(/\s+$/, '');
    if (text) {
      spans[spans.length - 1] = { ...last, text };
      break;
    }
    spans.pop();
  }
  const text = spans.map((s) => s.text).join('');
  return { spans, rule: /[\u2500-\u257f]/.test(text) && RULE.test(text) };
}

function rowEl(line: ScreenLine): HTMLElement {
  const { spans, rule } = fitLine(line);
  const row = document.createElement('div');
  row.className = rule ? 'row rule' : 'row';
  if (spans.length === 0) row.textContent = ' ';
  for (const s of spans) row.append(spanEl(s));
  return row;
}

/**
 * The screen's rows, changed in place: rows that stay keep their elements (a selection in them stays, and so does
 * the reader's place), the ones scrolled off the top go, the new ones are added at the end.
 */
export class ScreenView {
  private rows: HTMLElement[] = [];
  private keys: string[] = [];
  /** Rows the capture no longer has (scrolled past its history), kept on top while the reader is up the screen. */
  private held: HTMLElement[] = [];
  /** The note shown in place of the rows (`note`), gone once rows come. */
  private noted?: HTMLElement;

  constructor(readonly el: HTMLElement) {}

  get lines(): number {
    return this.rows.length;
  }

  /** The rows' elements, top to bottom (the held ones first). */
  get elements(): readonly HTMLElement[] {
    return [...this.held, ...this.rows];
  }

  /**
   * Drops `drop` rows from the top, keeps `keep`, removes the rest and appends `lines`. Returns the first kept row.
   * `hold`: the reader is up the screen, so the dropped rows stay where they are (up to MAX_SCREEN_ROWS in all), and
   * the text they read does not move; without it, the held rows go too.
   */
  apply(drop: number, keep: number, lines: readonly ScreenLine[], hold = false): HTMLElement | undefined {
    this.noted?.remove();
    this.noted = undefined;
    const keptRows = this.rows.slice(drop, drop + keep);
    const dropped = this.rows.slice(0, drop);
    for (const r of this.rows.slice(drop + keep)) r.remove();
    if (hold && keptRows.length) this.held.push(...dropped);
    else for (const r of [...this.held, ...dropped]) r.remove();
    if (!hold || !keptRows.length) this.held = [];
    const added = lines.map(rowEl);
    this.el.append(...added);
    this.rows = [...keptRows, ...added];
    this.keys = [...this.keys.slice(drop, drop + keep), ...lines.map(lineKey)];
    const over = this.held.length + this.rows.length - MAX_SCREEN_ROWS;
    if (over > 0) for (const r of this.held.splice(0, over)) r.remove();
    return keptRows[0];
  }

  /** Shows `lines` whole, keeping the rows they share with what shows (as a frame would). */
  set(lines: readonly ScreenLine[], hold = false): HTMLElement | undefined {
    const keys = lines.map(lineKey);
    const { drop, keep } = screenDiff(this.keys, keys);
    return this.apply(drop, keep, lines.slice(keep), hold);
  }

  /** A note in place of the screen (no rows). */
  note(text: string): void {
    this.apply(0, 0, []);
    const row = document.createElement('div');
    row.className = 'row screen-empty';
    row.textContent = text;
    this.el.replaceChildren(row);
    this.noted = row;
  }
}

/** At most this many rows show, held ones included. */
export const MAX_SCREEN_ROWS = 1000;

/** The smallest and largest font sizes the screen is fitted to, before the zoom. */
export const SCREEN_FONT = { min: 9, max: 13 };
/** The zoom steps (A− / A+), times the fitted size. */
export const SCREEN_ZOOMS = [1, 1.25, 1.5, 1.75, 2] as const;

/**
 * The font size (px) that fits `cols` columns into `width` px, given a character's width as a part of the font size
 * (`ratio`, about 0.6 for a monospace font), kept within SCREEN_FONT, then times `zoom`. Narrower than that, the panel
 * scrolls sideways.
 */
export function fitFontPx(width: number, cols: number, ratio: number, zoom = 1): number {
  const fitted = cols > 0 && width > 0 && ratio > 0 ? width / (cols * ratio) : SCREEN_FONT.max;
  const px = Math.min(SCREEN_FONT.max, Math.max(SCREEN_FONT.min, fitted)) * zoom;
  return Math.round(px * 10) / 10;
}

/** The pane's width as a capture shows it, when the stream has not said: its longest line (rules span the pane). */
export const widestLine = (lines: readonly ScreenLine[]) => lines.reduce((n, l) => Math.max(n, [...l.map((s) => s.text).join('')].length), 0);

/** One `<div>` per screen line (an empty line keeps its height), each holding its styled spans. */
export function renderScreen(target: HTMLElement, lines: ScreenLine[]): void {
  target.replaceChildren(...lines.map(rowEl));
}
