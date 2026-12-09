import type { AnswerIo, AnswerScreen } from '../../src/core/web/answer';
import { parseDialog } from '../../src/core/web/dialogScreen';
import type { SheetQuestion } from '../../src/core/web/types';

/**
 * Claude Code's dialogs as a test plays them: the screens it draws (as in test/web/fixtures/screens) and what its keys
 * do, as checked against Claude Code 2.1.330, and AskUserQuestion's 2.1.339 layout as checked in 2.1.340 (see
 * core/web/answer.ts). `keys` records every key and paste.
 */

const RULE = '─'.repeat(100);

export interface FakeTui extends AnswerIo {
  keys: string[];
  /** What the dialog ended with: the answers (by question), `chat`, a row picked, or what was typed. */
  result?: { answers?: string[]; chat?: true; picked?: number; text?: string };
  screen(): string;
  /** Makes the next keys do nothing (a dialog that stopped taking keys). */
  freeze(): void;
}

/**
 * AskUserQuestion with `qs`: question tabs, then the review. `layout` `2.1.340`: the `Ask  Size   Submit` tab bar (the tab
 * shown in reverse video), `Type something else`, no "Chat about this", the Next/Submit row last, and one question
 * alone (multi-select too) sent at once.
 */
export function fakeQuestions(qs: readonly SheetQuestion[], o: { layout?: '2.1.330' | '2.1.340' } = {}): FakeTui {
  const v340 = o.layout === '2.1.340';
  let tab = 0;
  const cursor = qs.map(() => 0);
  const picks = qs.map(() => new Set<number>());
  const texts = qs.map(() => '');
  const chosen = qs.map((): number | undefined => undefined);
  let reviewCursor = 0;
  const alone = qs.length === 1 && (v340 || !qs[0].multiSelect);
  /** On to the next tab; after a question alone, its answer goes at once (no review). */
  const next = () => {
    tab++;
    if (alone) tui.result = { answers: [answerOf(0)] };
  };
  let frozen = false;
  const keys: string[] = [];
  const tui: FakeTui = {
    keys,
    freeze: () => (frozen = true),
    screen() {
      if (tui.result) return `${RULE}\n❯ \n${RULE}\n  ? for shortcuts`;
      if (v340) return screen340();
      const tabsText = qs.map((q, i) => `${picks[i].size || chosen[i] !== undefined || texts[i] ? '☒' : '☐'} ${q.header}`).join('  ');
      // One single-choice question: its tab alone, no arrows, no Submit tab.
      const bar = alone ? ` ${tabsText}` : `←  ${tabsText}  ✔ Submit  →`;
      const out = ['❯ the prompt', RULE, bar, ''];
      if (tab === qs.length) {
        out.push('Review your answers', '');
        qs.forEach((q, i) => out.push(` ● ${q.question}`, `   → ${answerOf(i)}`));
        out.push('', `${reviewCursor === 0 ? '❯' : ' '} 1. Submit answers`, `${reviewCursor === 1 ? '❯' : ' '} 2. Cancel`);
        return out.join('\n');
      }
      const q = qs[tab];
      const n = q.options.length;
      out.push(q.question, '');
      const mark = (k: number) => (cursor[tab] === k ? '❯' : ' ');
      q.options.forEach((o, k) => {
        const label = q.multiSelect ? `[${picks[tab].has(k) ? '✔' : ' '}] ${o.label}` : `${o.label}${chosen[tab] === k ? ' ✔' : ''}`;
        out.push(`${mark(k)} ${k + 1}. ${label}`);
        if (o.description) out.push(`${q.multiSelect ? '         ' : '     '}${o.description}`);
      });
      const own = texts[tab] || (q.multiSelect ? 'Type something' : 'Type something.');
      const ownLines = own.split('\n');
      out.push(`${mark(n)} ${n + 1}. ${q.multiSelect ? `[${texts[tab] || picks[tab].has(n) ? '✔' : ' '}] ` : ''}${ownLines[0]}`, ...ownLines.slice(1).map((l) => `     ${l}`));
      if (q.multiSelect) out.push(`${cursor[tab] === n + 1 ? '❯' : ' '}    ${tab === qs.length - 1 ? 'Submit' : 'Next'}`);
      const chatRow = q.multiSelect ? n + 2 : n + 1;
      out.push(RULE, `${cursor[tab] === chatRow ? '❯' : ' '} ${n + 2}. Chat about this`, '', 'Enter to select · Tab/Arrow keys to navigate · Esc to cancel');
      return out.join('\n');
    },
    async read(): Promise<AnswerScreen> {
      return tui.result ? { closed: true } : { closed: false, dialog: parseDialog(tui.screen()) };
    },
    async key(k) {
      keys.push(k);
      if (frozen || tui.result) return;
      if (tab === qs.length) {
        if (k === '1' || (k === 'Enter' && reviewCursor === 0)) tui.result = { answers: qs.map((_, i) => answerOf(i)) };
        else if (k === 'Left') tab = qs.length - 1;
        else if (k === 'Down') reviewCursor = 1;
        else if (k === 'Up') reviewCursor = 0;
        return;
      }
      const q = qs[tab];
      const n = q.options.length;
      const onText = cursor[tab] === n;
      if (/^\d$/.test(k)) {
        if (onText) return void (texts[tab] += k);
        // No row for Chat about this.
        if (v340 && Number(k) - 1 > n) return;
        if (q.multiSelect && cursor[tab] >= n + 1) return; // the Submit/Next row and Chat about this take no digits
        if (!q.multiSelect && cursor[tab] === n + 1) return;
        const d = Number(k) - 1;
        if (d === n + 1) return void (tui.result = { chat: true });
        if (q.multiSelect) {
          if (d <= n) picks[tab].has(d) ? picks[tab].delete(d) : picks[tab].add(d);
        } else if (d < n) {
          chosen[tab] = d;
          cursor[tab] = d;
          next();
        } else if (d === n) cursor[tab] = n;
        return;
      }
      // The cursor goes down to "Chat about this" too.
      const last = (q.multiSelect ? n + 2 : n + 1) - (v340 ? 1 : 0);
      if (k === 'Down') cursor[tab] = Math.min(last, cursor[tab] + 1);
      else if (k === 'Up') cursor[tab] = Math.max(0, cursor[tab] - 1);
      else if (k === 'Left' && !onText) tab = Math.max(0, tab - 1);
      else if (k === 'Right' && !onText && !alone) tab++;
      else if (k === 'Enter') {
        if (q.multiSelect && cursor[tab] === n + 1) next();
        else if (q.multiSelect && cursor[tab] < n) picks[tab].has(cursor[tab]) ? picks[tab].delete(cursor[tab]) : picks[tab].add(cursor[tab]);
        else if (!q.multiSelect && onText && texts[tab]) next();
        else if (!q.multiSelect && cursor[tab] < n) {
          chosen[tab] = cursor[tab];
          next();
        }
      }
    },
    async paste(text) {
      keys.push(`paste:${text}`);
      if (frozen || tui.result || tab === qs.length) return;
      if (cursor[tab] === qs[tab].options.length) {
        texts[tab] += text;
        if (qs[tab].multiSelect) picks[tab].add(qs[tab].options.length);
      }
    },
    async sleep() {},
  };
  /** The 2.1.340 screen (test/web/fixtures/screens/ask340-*.txt). */
  function screen340(): string {
    const answered = (i: number) => picks[i].size > 0 || chosen[i] !== undefined || !!texts[i];
    const tabs = [...qs.map((q, i) => `${q.header}${answered(i) ? ' ✔' : ''}`), 'Submit'];
    const bar = alone ? `  Ask · ${qs[0].header}` : `  Ask ${tabs.map((t, i) => (i === tab ? `\u001b[1;7m ${t} \u001b[0m` : ` ${t} `)).join(' ')}`;
    const out = ['❯ the prompt', RULE, bar, ''];
    if (tab === qs.length) {
      const w = Math.max(...qs.map((q) => q.header.length)) + 3;
      qs.forEach((q, i) => out.push(`  ${`${q.header}:`.padEnd(w)}${answerOf(i) || 'Not answered'}`));
      out.push('', `  ${reviewCursor === 0 ? '❯' : ' '} 1. Submit answers`, `  ${reviewCursor === 1 ? '❯' : ' '} 2. Cancel`, '', '  ↑/↓ to navigate · ←/→ to switch · Enter to select · Esc to cancel');
      return out.join('\n');
    }
    const q = qs[tab];
    const n = q.options.length;
    out.push(`  ${q.question}`);
    const mark = (k: number) => (cursor[tab] === k ? '❯' : ' ');
    q.options.forEach((opt, k) => {
      out.push(`  ${mark(k)} ${k + 1}. ${q.multiSelect ? `[${picks[tab].has(k) ? '✔' : ' '}] ` : ''}${opt.label}`);
      if (opt.description) out.push(`${q.multiSelect ? '           ' : '       '}${opt.description}`);
    });
    const ownLines = (texts[tab] || 'Type something else').split('\n');
    out.push(`  ${mark(n)} ${n + 1}. ${q.multiSelect ? `[${texts[tab] || picks[tab].has(n) ? '✔' : ' '}] ` : ''}${ownLines[0]}`, ...ownLines.slice(1).map((l) => `       ${l}`));
    if (q.multiSelect) out.push(`  ${cursor[tab] === n + 1 ? '❯' : ' '}    ${alone ? 'Submit' : 'Next'}`);
    out.push('', '  ↑/↓ to navigate · ←/→ to switch · Enter to select · Esc to cancel');
    return out.join('\n');
  }
  function answerOf(i: number): string {
    const q = qs[i];
    if (!q.multiSelect) return chosen[i] !== undefined ? q.options[chosen[i]!].label : texts[i];
    return [...[...picks[i]].filter((k) => k < q.options.length).sort().map((k) => q.options[k].label), ...(texts[i] ? [texts[i]] : [])].join(', ');
  }
  return tui;
}

/**
 * A list dialog (a permission prompt, a plan approval) with `rows`: a digit picks its row at once, but for row
 * `textRow`, which takes text (its digit puts the cursor there; Enter sends what is typed).
 */
export function fakeList(head: string[], rows: string[], o: { textRow?: number; numbered?: boolean } = {}): FakeTui {
  let cursor = 0;
  let text = '';
  let frozen = false;
  const numbered = o.numbered ?? true;
  const keys: string[] = [];
  const tui: FakeTui = {
    keys,
    freeze: () => (frozen = true),
    screen() {
      if (tui.result) return `${RULE}\n❯ \n${RULE}`;
      const lines = rows.map((r, k) => {
        const label = k === o.textRow && text ? text : r;
        return ` ${cursor === k ? '❯' : ' '} ${numbered ? `${k + 1}. ` : ''}${label}`;
      });
      return ['⏺ Bash(date)', RULE, ...head.map((l) => ` ${l}`), ...lines, '', ' Esc to cancel'].join('\n');
    },
    async read(): Promise<AnswerScreen> {
      return tui.result ? { closed: true } : { closed: false, dialog: parseDialog(tui.screen()) };
    },
    async key(k) {
      keys.push(k);
      if (frozen || tui.result) return;
      if (/^\d$/.test(k) && numbered) {
        if (cursor === o.textRow) return void (text += k);
        const d = Number(k) - 1;
        if (d >= rows.length) return;
        if (d === o.textRow) cursor = d;
        else tui.result = { picked: d };
      } else if (k === 'Down') cursor = Math.min(rows.length - 1, cursor + 1);
      else if (k === 'Up') cursor = Math.max(0, cursor - 1);
      else if (k === 'Enter') tui.result = cursor === o.textRow ? (text ? { picked: cursor, text } : undefined) : { picked: cursor };
    },
    async paste(t) {
      keys.push(`paste:${t}`);
      if (!frozen && cursor === o.textRow) text += t;
    },
    async sleep() {},
  };
  return tui;
}
