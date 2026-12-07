/**
 * A Claude Code dialog as its screen shows it: the rows of its option list, which one the cursor is on, which are
 * checked, the question tabs of an AskUserQuestion, and the lines above the rows. Read from a `capture-pane` of the
 * pane (with or without its colours) while no prompt box shows. Claude Code changes its wording between versions, so
 * nothing here depends on it but for the few marks it draws: `❯` for the cursor, `N.` before a row, `[ ]`/`[✔]` before
 * a checkbox, `✔` after a chosen answer, the `← ☐ Header … →` tab bar and the `Submit` row of a multi-select.
 */

export interface ScreenOption {
  /** Its number (`1.`); absent on a list without numbers (the folder-trust dialog). */
  n?: number;
  /** Its first line, without the cursor, the number, the checkbox or the chosen mark. */
  label: string;
  /** The lines under it: a question option's description, the rest of a wrapped label, a hint. */
  more: string[];
  cursor: boolean;
  /** A multi-select row's checkbox; absent on other rows. */
  checked?: boolean;
  /** A question already answered with this row (`Spanish ✔`). */
  chosen?: boolean;
}

export interface ScreenTab {
  header: string;
  /** ☒ (answered) or ✔ (the Submit tab). */
  done: boolean;
}

export interface ScreenDialog {
  /** The lines between the dialog's top rule and its rows, trimmed, without blank lines and dashed rules. */
  head: string[];
  /** The `head` lines a blank line (or a dashed rule) came before: where a paragraph starts. */
  breaks?: number[];
  options: ScreenOption[];
  /** An AskUserQuestion's tab bar (its question headers, then Submit). */
  tabs?: ScreenTab[];
  /** An AskUserQuestion's question as it shows under the tabs (the line after the tab bar). */
  question?: string;
  /** An AskUserQuestion's last screen, where its answers are listed before they go. */
  review: boolean;
  /** A multi-select question's row under its text row (no number): `Submit` on the last question, else `Next`. */
  submit?: { cursor: boolean; label: string };
  /** The width of the screen's rules (the pane's width). */
  width: number;
}

// Escape sequences (colours, cursor moves) in a capture taken with -e.
const ANSI = /\u001b(\[[0-9;?:]*[ -/]*[@-~]|\][^\u0007\u001b]*(\u0007|\u001b\\)|.)/g;
const RULE = /^\s*─{8,}/;
const DASHED = /^\s*╌{8,}\s*$/;
const NUMBERED = /^(\s*)(❯\s+|\s*)(\d{1,2})\.\s+(.*)$/;
const CHECKBOX = /^\[([ ✔✓xX])\]\s*(.*)$/;
// `←  ☐ Language  ☐ Toppings  ✔ Submit  →`; one question alone: ` ☐ Pet` (no arrows, no Submit).
const TAB_BAR = /^\s*(?:←\s+)?([☐☒].*?)(?:\s+→)?\s*$/;
// The row under a multi-select's text row: `Submit` on the last question, `Next` before it (the cursor can be on it).
const ACTION_ROW = /^\s*(❯)?\s+(Submit|Next|Continue|Done|Review)\s*$/i;
const CURSOR_ACTION_ROW = /^\s*(❯)\s{2,}([A-Za-z][\w ]{0,30})$/;
const actionRow = (l: string) => {
  const m = ACTION_ROW.exec(l) ?? CURSOR_ACTION_ROW.exec(l);
  return m ? { cursor: !!m[1], label: m[2].trim() } : undefined;
};
/** How close to the screen's edge a row's first line ends when Claude wrapped it. */
const WRAP_MARGIN = 16;

/** A capture's lines without colours or trailing spaces. */
export function screenLines(capture: string): string[] {
  return capture
    .replace(ANSI, '')
    .split('\n')
    .map((l) => l.replace(/\s+$/, ''));
}

const isRule = (l: string) => RULE.test(l);

/** `Spanish ✔` -> { label: 'Spanish', chosen }; `[✔] Olives` -> { label: 'Olives', checked }. */
function rowLabel(text: string): Pick<ScreenOption, 'label' | 'checked' | 'chosen'> {
  const box = CHECKBOX.exec(text);
  if (box) return { label: box[2].trim(), checked: box[1] !== ' ' };
  const chosen = /\s✔$/.test(text);
  return { label: (chosen ? text.replace(/\s✔$/, '') : text).trim(), ...(chosen ? { chosen: true } : {}) };
}

/** The tab bar's tabs: `☐ Language  ☒ Toppings  ✔ Submit`, split where two spaces or more part them. */
function tabsOf(inner: string): ScreenTab[] {
  return inner
    .split(/\s{2,}/)
    .map((t) => t.trim())
    .filter(Boolean)
    .map((t) => {
      const m = /^([☐☒✔✓□■])\s*(.*)$/.exec(t);
      return m ? { header: m[2].trim(), done: m[1] !== '☐' && m[1] !== '□' } : { header: t, done: false };
    });
}

/**
 * The open dialog in `capture`, or undefined when none shows (no numbered rows, nor a cursor row with rows beside it,
 * below the last rule). Only meant for a screen without Claude's prompt box: a numbered list in Claude's reply
 * looks like a dialog's rows.
 */
export function parseDialog(capture: string): ScreenDialog | undefined {
  const lines = screenLines(capture);
  const width = Math.max(0, ...lines.filter(isRule).map((l) => l.trim().length));
  const numbered = numberedRows(lines, width);
  const rows = numbered ?? cursorRows(lines);
  if (!rows) return undefined;
  const { options, first, submit } = rows;
  // The dialog starts after the last full rule above its first row.
  let top = first - 1;
  while (top >= 0 && !isRule(lines[top])) top--;
  const above = lines.slice(top + 1, first);
  let tabs: ScreenTab[] | undefined;
  let question: string | undefined;
  const head: string[] = [];
  const breaks: number[] = [];
  let gap = false;
  const firstLine = above.findIndex((l) => l.trim() !== '');
  for (const [j, l] of above.entries()) {
    const bar = j === firstLine ? TAB_BAR.exec(l) : null;
    if (bar && !tabs) {
      tabs = tabsOf(bar[1]);
      continue;
    }
    const t = l.trim();
    if (!t || DASHED.test(l)) {
      gap = true;
      continue;
    }
    if (tabs && question === undefined) question = t;
    if (gap && head.length) breaks.push(head.length);
    gap = false;
    head.push(t);
  }
  const review = !!tabs && (head.some((l) => /^review your answers/i.test(l)) || options.some((o) => /^submit answers/i.test(o.label)));
  return {
    head,
    ...(breaks.length ? { breaks } : {}),
    options,
    ...(tabs ? { tabs } : {}),
    ...(question !== undefined && !review ? { question } : {}),
    review,
    ...(submit ? { submit } : {}),
    width,
  };
}

interface Rows {
  options: ScreenOption[];
  /** The line of the first row. */
  first: number;
  submit?: { cursor: boolean; label: string };
}

/**
 * The last run of numbered rows, 1 to N, read up from the bottom: between two rows only the lines under a row (more
 * indented than its number), blank lines, rules (Claude draws one over `Chat about this`) and a Submit row.
 */
function numberedRows(lines: readonly string[], width: number): Rows | undefined {
  let i = lines.length - 1;
  while (i >= 0 && !NUMBERED.test(lines[i])) i--;
  if (i < 0) return undefined;
  const found: Array<{ line: number; m: RegExpExecArray }> = [];
  let expect: number | undefined;
  let submit: { cursor: boolean; label: string } | undefined;
  for (; i >= 0; i--) {
    const l = lines[i];
    const m = NUMBERED.exec(l);
    if (m) {
      const n = Number(m[3]);
      if (expect !== undefined && n !== expect) break;
      found.unshift({ line: i, m });
      if (n === 1) break;
      expect = n - 1;
      continue;
    }
    if (!found.length) continue;
    const sub = actionRow(l);
    if (sub) {
      submit = sub;
      continue;
    }
    if (!l.trim() || isRule(l) || /^\s{3,}\S/.test(l)) continue;
    break;
  }
  if (!found.length || Number(found[0].m[3]) !== 1) return undefined;
  const options = found.map(({ line, m }, k) => {
    const end = k + 1 < found.length ? found[k + 1].line : lines.length;
    const col = m[1].length + m[2].length + m[3].length + 2;
    const more: string[] = [];
    for (let j = line + 1; j < end; j++) {
      const l = lines[j];
      if (!l.trim() || isRule(l) || actionRow(l)) break;
      if (l.length - l.trimStart().length < col - 1) break;
      more.push(l.trim());
    }
    const row = { n: Number(m[3]), ...rowLabel(m[4].trim()), more, cursor: m[2].includes('❯') };
    // A label that reached the screen's edge goes on in the line under it (`… from this` / `project`); a description
    // starts on a line of its own after a label that ended short.
    let label = row.label;
    let last = col + m[4].trim().length;
    let k2 = 0;
    while (k2 < more.length && width && last >= width - WRAP_MARGIN) {
      label = `${label} ${more[k2]}`;
      last = col + more[k2].length;
      k2++;
    }
    return { ...row, label, more: more.slice(k2) };
  });
  return { options, first: found[0].line, ...(submit ? { submit } : {}) };
}

/**
 * Rows without numbers (the folder-trust dialog's `❯ No, exit` / `Yes, I trust this folder`): the last cursor line that
 * is indented (Claude's prompts echoed in the transcript start at the left edge), with the lines right above and below
 * it that start where its text does.
 */
function cursorRows(lines: readonly string[]): Rows | undefined {
  let i = lines.length - 1;
  while (i >= 0 && !/^\s+❯\s+\S/.test(lines[i])) i--;
  if (i < 0) return undefined;
  const col = /^\s+❯\s+/.exec(lines[i])![0].length;
  const sibling = (l: string | undefined) => !!l && l.length > col && l.slice(0, col).trim() === '' && l[col] !== ' ';
  let first = i;
  while (sibling(lines[first - 1])) first--;
  let last = i;
  while (sibling(lines[last + 1])) last++;
  if (first === last) return undefined;
  const options: ScreenOption[] = [];
  for (let j = first; j <= last; j++) options.push({ ...rowLabel(lines[j].slice(col).trim()), more: [], cursor: j === i });
  return { options, first };
}

/** Where the cursor is: the index of its row, `submit` on a multi-select's Submit row, or -1. */
export function cursorAt(d: ScreenDialog): number | 'submit' {
  if (d.submit?.cursor) return 'submit';
  return d.options.findIndex((o) => o.cursor);
}

/** Whitespace-insensitive, case-insensitive text, for comparing what the tool call says with what the screen shows. */
export const sameText = (a: string, b: string) => a.replace(/\s+/g, ' ').trim().toLowerCase() === b.replace(/\s+/g, ' ').trim().toLowerCase();

/** The dialog as a short phrase for an error: its question or first line, and the row the cursor is on. */
export function describeDialog(d: ScreenDialog | undefined): string {
  if (!d) return 'a dialog DevDesk could not read';
  const what = d.review ? 'the review of your answers' : d.question ? `"${d.question}"` : d.head[0] ? `"${d.head[0]}"` : 'a dialog';
  const at = cursorAt(d);
  const row = at === 'submit' ? d.submit!.label : at >= 0 ? d.options[at].label : undefined;
  return row ? `${what}, with the cursor on "${row}"` : what;
}
