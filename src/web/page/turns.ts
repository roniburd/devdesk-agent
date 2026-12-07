// The Transcript tab's list: prompts and replies with who said them, runs of tool calls folded into one line, a command's
// output and Claude Code's own notes. Drawn incrementally (TurnList): a turn already shown keeps its element, so what the
// reader opened, scrolled sideways or selected stays as it was while the session goes on.

import { relativePaths, toolParts } from '../../core/web/progress';
import type { Turn } from '../../core/web/types';
import { h } from './dom';
import { renderMarkdown } from './markdown';

// Who speaks is marked as in Claude Code's terminal: `>` before your prompts, `⏺` before Claude's replies.
const SPEAKER: Record<'user' | 'assistant', { mark: string; name: string }> = {
  user: { mark: '>', name: 'You' },
  assistant: { mark: '⏺', name: 'Claude' },
};

/** A tool call's line (`- Bash npm test`) without its dash, its paths inside the session's folder made relative. */
const toolText = (t: Turn, dir?: string) => relativePaths(t.text.replace(/^- /, ''), dir);

/** One element of the list: a turn, or a run of tool calls. `sig` changes whenever what it shows does. */
export interface Block {
  key: string;
  sig: string;
  build: () => HTMLElement;
  /** What it shows besides its calls' states (a run of tool calls): a change of state alone is patched in place. */
  textSig?: string;
  patch?: (el: HTMLElement) => void;
}

/** A turn's key: its id, or (without one) its kind and text with how often the same came before. */
function keys(turns: readonly Turn[]): string[] {
  const seen = new Map<string, number>();
  return turns.map((t) => {
    if (t.id) return t.id;
    const k = `${t.kind}:${t.text}`;
    const n = (seen.get(k) ?? 0) + 1;
    seen.set(k, n);
    return `~${k}#${n}`;
  });
}

/** The tools whose argument is a file's path. */
const FILE_TOOLS = new Set(['Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

/** How many lines of a result an opened row shows before "Show all". */
export const RESULT_PREVIEW_LINES = 20;

/**
 * What a tool call did, in a few words: `Read src/math.js`, `Bash · ls -la`, `Edit src/math.js (+3 −1)`, `Write
 * NOTES.md`; paths inside the session's folder relative to it. A call the transcript does not detail: its line.
 */
export function toolLabel(t: Turn, dir?: string): string {
  const name = t.tool ?? toolParts(t.text).name;
  let arg = relativePaths(t.arg ?? toolParts(t.text).arg, dir);
  // A file outside the session's folder (a plan in ~/.claude/plans): its folder and name say enough.
  if (FILE_TOOLS.has(name) && arg.startsWith('/')) arg = `…/${arg.split('/').slice(-2).join('/')}`;
  const shortName = name.replace(/^mcp__.+?__/, '');
  if (!arg) return shortName;
  if (name === 'Bash') return `Bash · ${arg}`;
  if ((name === 'Edit' || name === 'MultiEdit') && t.added !== undefined) return `Edit ${arg} (+${t.added} −${t.removed ?? 0})`;
  return `${shortName} ${arg}`;
}

/** A call's state after its line: a spinner while it runs, ✗ when it failed, nothing when done. */
function setMark(li: Element, state: Turn['state']): void {
  li.classList.toggle('tool-error', state === 'error');
  li.classList.toggle('tool-running', state === 'running');
  const at = li.querySelector(':scope > details > summary') ?? li;
  at.querySelector(':scope > .tool-mark')?.remove();
  if (state === 'error') at.append(h('span', { class: 'tool-mark', text: '✗', attrs: { role: 'img', 'aria-label': 'failed' } }));
  else if (state === 'running') at.append(h('span', { class: 'tool-mark glyph spin', attrs: { role: 'img', 'aria-label': 'running' } }));
}

/** The text a row opens to: the first RESULT_PREVIEW_LINES lines of `text`, with "Show all" for the rest. */
function outputEl(text: string, cls: string, total?: number): HTMLElement {
  const lines = text.split('\n');
  const pre = h('pre', { class: `tool-out ${cls}`, text: lines.slice(0, RESULT_PREVIEW_LINES).join('\n') });
  const box = h('div', { class: 'tool-body' }, pre);
  const more = (total ?? lines.length) - RESULT_PREVIEW_LINES;
  if (more > 0) {
    const all = h('button', {
      class: 'button tool-all',
      text: `Show all (${more} more ${more === 1 ? 'line' : 'lines'})`,
      attrs: { type: 'button' },
      on: {
        click: () => {
          pre.textContent = text;
          box.dataset.all = '1';
          all.remove();
          if (total && total > lines.length) box.append(h('p', { class: 'tool-cut', text: `${total - lines.length} more lines not shown here` }));
        },
      },
    });
    box.append(all);
  }
  return box;
}

/** A change as its lines, removed ones red and added ones green. */
function diffEl(diff: readonly string[]): HTMLElement {
  return h('div', { class: 'tool-body' }, h('pre', { class: 'tool-out tool-diff' }, ...diff.map((l) => h('span', { class: `diff-line${l[0] === '-' ? ' diff-del' : l[0] === '+' ? ' diff-add' : ''}`, text: `${l}\n` }))));
}

/** One call: its line (and description), which opens to what it returned or the change it made. */
function callEl(t: Turn, dir?: string): HTMLElement {
  const summary = h('summary', { class: 'tool-line' }, h('span', { class: 'tool-what', text: toolLabel(t, dir) }), t.note ? h('small', { class: 'tool-note', text: t.note }) : null);
  const body = t.diff?.length
    ? diffEl(t.diff)
    : t.result
      ? outputEl(relativePaths(t.result, dir), t.state === 'error' ? 'tool-failed' : '', t.resultLines)
      : h('p', { class: 'tool-empty', text: t.state === 'running' ? 'Running…' : 'No output.' });
  const li = h('li', { class: 'tool-call' }, h('details', {}, summary, body));
  setMark(li, t.state);
  return li;
}

function toolsEl(run: readonly Turn[], dir?: string): HTMLElement {
  const calls = h('ul', { class: 'tool-calls' }, ...run.map((r) => callEl(r, dir)));
  const li = h('li', { class: 'turn turn-tool', attrs: { 'data-kind': 'tool' } });
  if (run.length === 1) {
    li.append(calls);
    return li;
  }
  // Several calls in a row: one line that says what they did, which opens to each.
  const labels = run.map((r) => toolLabel(r, dir));
  li.append(h('details', { class: 'tool-group' }, h('summary', { text: `${run.length} steps: ${labels.join(', ')}` }), calls));
  return li;
}

function turnEl(t: Turn): HTMLElement {
  if (t.kind === 'system' && t.detail) {
    // A compacted conversation: the note, and the summary Claude carries on from, folded.
    return h(
      'li',
      { class: 'turn turn-system', attrs: { 'data-kind': 'system', role: 'note' } },
      h('details', {}, h('summary', { text: t.text }), h('div', { class: 'turn-body system-detail', text: t.detail })),
    );
  }
  if (t.kind === 'system') return h('li', { class: 'turn turn-system', attrs: { 'data-kind': 'system', role: 'note' }, text: t.text });
  if (t.kind === 'answer') {
    // What you answered Claude's questions or plan with: quiet, one line per question.
    return h(
      'li',
      { class: 'turn turn-answer', attrs: { 'data-kind': 'answer', 'aria-label': 'Your answer' } },
      h('span', { class: 'turn-mark', text: '↳', attrs: { 'aria-hidden': 'true' } }),
      h('div', { class: 'turn-body' }, ...t.text.split('\n').map((l) => h('div', { class: 'answer-line', text: l }))),
    );
  }
  if (t.kind === 'output') return h('li', { class: 'turn turn-output', attrs: { 'data-kind': 'output', 'aria-label': 'Command output' } }, h('pre', { class: 'turn-body', text: t.text }));
  const who = SPEAKER[t.kind === 'assistant' ? 'assistant' : 'user'];
  const body = h('div', { class: 'turn-body' });
  if (t.kind === 'assistant') body.append(...renderMarkdown(t.text));
  else body.textContent = t.text;
  return h(
    'li',
    { class: `turn turn-${t.kind}`, attrs: { 'data-kind': t.kind, 'aria-label': who.name } },
    h('span', { class: 'turn-mark', text: who.mark, attrs: { 'aria-hidden': 'true' } }),
    body,
  );
}

/**
 * The transcript as blocks: one per prompt, reply, output or note (a reply's Markdown rendered), and one per run of
 * tool calls: each call a line that says what it did (`toolLabel`), which opens to its output or change; several in a
 * row folded into one line (`3 steps: Read src/a.js, …`).
 */
export function turnBlocks(turns: readonly Turn[], dir?: string): Block[] {
  const ids = keys(turns);
  const out: Block[] = [];
  for (let i = 0; i < turns.length; ) {
    const t = turns[i];
    const key = ids[i];
    if (t.kind === 'tool') {
      const run: Turn[] = [];
      while (i < turns.length && turns[i].kind === 'tool') run.push(turns[i++]);
      out.push({
        key: `tools:${key}`,
        sig: JSON.stringify([dir, run.map((r) => [r.text, r.state, r.note, r.result, r.resultLines, r.diff])]),
        textSig: JSON.stringify([dir, run.map((r) => [r.text, r.note, r.result, r.resultLines, r.diff])]),
        build: () => toolsEl(run, dir),
        patch: (el) => el.querySelectorAll('.tool-calls > li').forEach((li, n) => setMark(li, run[n]?.state)),
      });
      continue;
    }
    i++;
    out.push({ key, sig: JSON.stringify([t.kind, t.text, t.detail]), build: () => turnEl(t) });
  }
  return out;
}

/** The transcript as list items, drawn afresh. */
export function turnEls(turns: readonly Turn[], dir?: string): HTMLElement[] {
  return turnBlocks(turns, dir).map((b) => b.build());
}

/** How many turns' elements the page keeps, those that slid out of the detail's window included. */
export const KEEP_BLOCKS = 300;
/** How long text selected in a turn keeps it from being redrawn. */
export const SELECTION_HOLD_MS = 10_000;
const SIDE_SCROLL = '.md-code, .md-table-wrap';
const GAP = 'gap:';

/** Whether the reader has text selected in `el`. */
function selecting(el: HTMLElement): boolean {
  const sel = el.ownerDocument.defaultView?.getSelection?.();
  if (!sel || !sel.rangeCount || sel.isCollapsed) return false;
  return (!!sel.anchorNode && el.contains(sel.anchorNode)) || (!!sel.focusNode && el.contains(sel.focusNode));
}

export interface TurnUpdate {
  /** Elements were added, redrawn or removed. */
  changed: boolean;
}

export interface TurnUpdateOptions {
  /** Whether a turn shows in the panel (a selection off screen does not hold its turn). */
  shown?: (el: HTMLElement) => boolean;
  /** Whether these oldest turns may go now (over KEEP_BLOCKS); kept for a later update when not. */
  trimmable?: (els: HTMLElement[]) => boolean;
  now?: number;
}

type Item = { sig: string; textSig?: string; el: HTMLElement };

/**
 * The list kept in step with the detail's turns. A turn shown already keeps its element while it shows the same. One
 * whose calls only changed state is patched in place; another that changed (a run of tool calls that grew) is drawn
 * again with its `<details>` open as it was and its code blocks and tables scrolled as they were, unless the reader has
 * text selected in it, on screen, for less than SELECTION_HOLD_MS (then it waits). Turns that slid out of the detail's
 * window (it holds the last DETAIL_TURNS) stay above the ones it has, up to KEEP_BLOCKS, so the text under the reader's
 * eye does not change. When a window has nothing in common with what the page has (more came at once than it holds),
 * the page keeps what it has and marks the gap.
 */
export class TurnList {
  private order: string[] = [];
  private readonly items = new Map<string, Item>();
  private readonly held = new Map<string, number>();
  private none?: HTMLElement;

  constructor(readonly el: HTMLElement) {}

  /** The key of a block's element, for keeping the reader's place. */
  keyOf(el: Element): string | undefined {
    for (const [k, v] of this.items) if (v.el === el) return k;
    return undefined;
  }
  elOf(key: string): HTMLElement | undefined {
    return this.items.get(key)?.el;
  }
  get elements(): HTMLElement[] {
    return this.order.map((k) => this.items.get(k)!.el);
  }

  /** Whether the reader's selection in `key`'s element still holds it. */
  private holds(key: string, el: HTMLElement, o: TurnUpdateOptions, now: number): boolean {
    if (!selecting(el) || (o.shown && !o.shown(el))) {
      this.held.delete(key);
      return false;
    }
    const since = this.held.get(key) ?? now;
    this.held.set(key, since);
    return now - since < SELECTION_HOLD_MS;
  }

  update(turns: readonly Turn[], dir?: string, o: TurnUpdateOptions = {}): TurnUpdate {
    const now = o.now ?? Date.now();
    const next = turnBlocks(turns, dir);
    if (!next.length && !this.order.length) {
      if (!this.none) {
        this.none = h('li', { class: 'turn turn-none', text: 'Nothing said yet.' });
        this.el.replaceChildren(this.none);
        return { changed: true };
      }
      return { changed: false };
    }
    if (this.none) {
      this.none.remove();
      this.none = undefined;
    }
    const nextKeys = new Set(next.map((b) => b.key));
    // Turns the page has from before the window's first one stay on top; with none in common, all of them, and a gap.
    const overlap = next.length ? this.order.indexOf(next[0].key) : -1;
    let kept = overlap >= 0 ? this.order.slice(0, overlap) : this.order.filter((k) => !nextKeys.has(k));
    const fresh = new Map<string, Item>();
    let changed = false;
    if (overlap < 0 && kept.length && next.length && !this.order.some((k) => nextKeys.has(k))) {
      const gap = `${GAP}${next[0].key}`;
      if (!this.items.has(gap)) {
        this.items.set(gap, { sig: 'gap', el: h('li', { class: 'turn turn-gap', attrs: { 'data-kind': 'gap', role: 'note' }, text: 'Some messages are not shown' }) });
        changed = true;
      }
      kept = [...kept, gap];
    }
    const restore: Array<() => void> = [];
    for (const k of kept) fresh.set(k, this.items.get(k)!);
    for (const b of next) {
      const had = this.items.get(b.key);
      if (had && had.sig === b.sig) {
        fresh.set(b.key, had);
        continue;
      }
      if (had && b.patch && had.textSig !== undefined && had.textSig === b.textSig) {
        // Only the calls' states changed: marked in place, whatever the reader does there.
        b.patch(had.el);
        fresh.set(b.key, { ...had, sig: b.sig });
        changed = true;
        continue;
      }
      if (had && this.holds(b.key, had.el, o, now)) {
        fresh.set(b.key, had);
        continue;
      }
      this.held.delete(b.key);
      const el = b.build();
      changed = true;
      if (had) {
        // Every row the reader opened stays open (a run's line and each call in it), and so does a "Show all".
        const open = [...had.el.querySelectorAll('details')].map((d) => d.open);
        el.querySelectorAll('details').forEach((d, i) => {
          if (open[i]) d.open = true;
        });
        const all = [...had.el.querySelectorAll<HTMLElement>('.tool-body')].map((b) => b.dataset.all === '1');
        el.querySelectorAll<HTMLElement>('.tool-body').forEach((b, i) => {
          if (all[i]) b.querySelector<HTMLButtonElement>('.tool-all')?.click();
        });
        const before = [...had.el.querySelectorAll<HTMLElement>(SIDE_SCROLL)].map((x) => x.scrollLeft);
        if (before.some((x) => x > 0)) {
          restore.push(() => {
            [...el.querySelectorAll<HTMLElement>(SIDE_SCROLL)].forEach((x, i) => {
              if (before[i]) x.scrollLeft = before[i];
            });
          });
        }
        had.el.replaceWith(el);
      }
      fresh.set(b.key, { sig: b.sig, textSig: b.textSig, el });
    }
    let order = [...kept, ...next.map((b) => b.key)];
    if (order.length > KEEP_BLOCKS) {
      const drop = order.slice(0, order.length - KEEP_BLOCKS);
      // Not while the reader is among them: later, once they have moved on.
      if (!o.trimmable || o.trimmable(drop.map((k) => fresh.get(k)!.el))) order = order.slice(drop.length);
    }
    const keep = new Set(order);
    for (const [k, v] of this.items) {
      if (fresh.has(k)) continue;
      v.el.remove();
      changed = true;
    }
    for (const [k, v] of fresh) {
      if (keep.has(k)) continue;
      v.el.remove();
      changed = true;
    }
    this.items.clear();
    for (const k of order) this.items.set(k, fresh.get(k)!);
    for (const k of this.held.keys()) if (!keep.has(k)) this.held.delete(k);
    // In order, moving only what is out of place.
    let at: ChildNode | null = this.el.firstChild;
    for (const k of order) {
      const el = this.items.get(k)!.el;
      if (at === el) at = el.nextSibling;
      else {
        this.el.insertBefore(el, at);
        changed = true;
      }
    }
    this.order = order;
    for (const fn of restore) fn();
    return { changed };
  }
}
