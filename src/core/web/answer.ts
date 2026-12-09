import { cursorAt, describeDialog, type ScreenDialog, sameText } from './dialogScreen';
import { askQuestions, chatRow, feedbackChoice, type PendingTool, screenHash, screenShowsQuestions } from './answerSheet';
import type { AnswerRequest, QuestionAnswer, SheetQuestion } from './types';

/**
 * Answers Claude Code's open question or dialog the way a person at its terminal would, one key at a time, reading
 * the screen after each key and going on only when it shows what that key should have done: the cursor on the row
 * meant, the next question, the dialog closed. Anything else stops it, with what the screen shows, so the user can
 * finish on the Screen tab; nothing is guessed.
 *
 * What Claude Code's keys do (2.1.330, checked in a terminal; the plan approval again in 2.1.337, unchanged):
 * - AskUserQuestion: questions are tabs (`← ☐ Language  ☐ Toppings  ✔ Submit →`). On a single-choice question a digit
 *   picks its row and goes to the next tab; on a multi-select one a digit toggles its row's checkbox and the cursor
 *   stays. "Type something" is a text row: its digit puts the cursor there (single choice) or toggles it (multi);
 *   with the cursor there, text typed or pasted goes into it (and checks it), and digits are typed too. Enter on it
 *   takes the text and goes on (single choice). ↑/↓ move the cursor, a multi-select's Submit row is under its text row
 *   (Enter there goes to the next tab), ←/→ change tabs except on a text row. After the last question, "Review your
 *   answers" offers `1. Submit answers`, `2. Cancel`. "Chat about this" (its digit) closes the questions at once.
 * - Plan approval and permission prompts: a digit picks its row at once. The plan's "Tell Claude what to change" is a
 *   text row (its digit puts the cursor there; Enter sends the text).
 * - Rows without numbers (the folder-trust dialog): ↑/↓, then Enter.
 *
 * Claude Code 2.1.339 draws AskUserQuestion anew (checked in 2.1.340 in a terminal, with one single-choice question,
 * one multi-select question, two, three and four questions, and a pane narrow enough to wrap the tab bar). The keys
 * do the same; what changed is the screen (see dialogScreen.ts):
 * - The tab bar is `Ask  Size ✔   Toppings   Submit` (the tab shown in reverse video), one question alone `Ask · Pet`.
 * - The text row is `Type something else` (a checkbox row on a multi-select), and there is no "Chat about this":
 *   a chat request is refused, and the page offers none (`noChat` on the sheet).
 * - A multi-select's Next/Submit row is under its text row, after the last numbered row: `Next` on every question
 *   of several, `Submit` on one alone, which then sends at once (no review).
 * - A single-choice question's digit picks its row and goes to the next tab (one question alone: sends at once); its
 *   text row's digit puts the cursor there, text pasted shows in place of the label, Enter takes it and goes on. ←/→
 *   on the text row do not change tabs. A multi-select's digit toggles its row, the cursor stays (also the text
 *   row's checkbox); text pasted on its text row checks it.
 * - The review lists `Size:   Large` (`Not answered` for one skipped), then `1. Submit answers`, `2. Cancel`; ← from
 *   it goes back to the last question, and `1` sends the answers.
 */

/** The pane as the driver sees it after a key: the dialog on it, or none (Claude's prompt shows, or Claude exited). */
export interface AnswerScreen {
  dialog?: ScreenDialog;
  /** No question or dialog is open (the prompt box shows, or Claude exited). */
  closed: boolean;
}

export interface AnswerIo {
  read(): Promise<AnswerScreen>;
  /** One tmux key: a digit, `Up`, `Down`, `Left`, `Right`, `Enter`. */
  key(key: string): Promise<void>;
  /** Pastes text where the cursor is (a bracketed paste, no Enter). */
  paste(text: string): Promise<void>;
  sleep(ms: number): Promise<void>;
}

export interface DriveOptions {
  /** How long a key's effect may take to show before the driver gives up. */
  timeoutMs?: number;
  /** How often the screen is read while waiting. */
  pollMs?: number;
  /** For a plan or dialog: the screen's `screenHash` the sheet was made from; another dialog is not answered. */
  screen?: string;
}

export type DriveResult = { ok: true } | { ok: false; error: string };

export const ANSWER_TIMEOUT_MS = 2000;
const POLL_MS = 80;
/** How many ↑/↓ the driver presses at most to bring the cursor to a row. */
const MAX_MOVES = 24;

const FINISH = 'Finish on the Screen tab.';
const CHANGED = 'The question changed before your answer was sent, so nothing was answered. Look at it again.';

class Stop extends Error {}

/** A driver run: its io and how long it waits for each key's effect. */
class Run {
  last: AnswerScreen = { closed: true };
  constructor(
    readonly io: AnswerIo,
    readonly o: Required<DriveOptions>,
  ) {}

  async read(): Promise<AnswerScreen> {
    this.last = await this.io.read();
    return this.last;
  }

  /** Reads the screen until `ok` holds for it; stops the run, saying what was expected and what shows, when it never does. */
  async until(ok: (s: AnswerScreen) => boolean, expected: string): Promise<AnswerScreen> {
    const end = Date.now() + this.o.timeoutMs;
    for (;;) {
      const s = await this.read();
      if (ok(s)) return s;
      if (Date.now() >= end) this.stop(expected);
      await this.io.sleep(this.o.pollMs);
    }
  }

  stop(expected: string): never {
    const shows = this.last.closed ? "Claude's prompt (the dialog closed)" : describeDialog(this.last.dialog);
    if (!this.last.closed && !this.last.dialog) throw new Stop(`DevDesk stopped answering: it expected ${expected}, but it could not read the screen. ${FINISH}`);
    throw new Stop(`DevDesk stopped answering: it expected ${expected}, but the screen shows ${shows}. ${FINISH}`);
  }

  /** The open dialog now, or a stop. */
  dialog(expected: string): ScreenDialog {
    if (this.last.closed || !this.last.dialog) this.stop(expected);
    return this.last.dialog;
  }

  /** Presses ↑/↓ until the cursor is on row `index` (or the Submit row), checking each move. */
  async moveTo(index: number | 'submit', name: string): Promise<void> {
    for (let moves = 0; ; moves++) {
      const d = this.dialog(`the cursor on "${name}"`);
      const at = cursorAt(d);
      if (at === index) return;
      if (moves >= MAX_MOVES || at === -1) this.stop(`the cursor on "${name}"`);
      const down = index === 'submit' || (at !== 'submit' && at < index);
      await this.io.key(down ? 'Down' : 'Up');
      await this.until((s) => !!s.dialog && cursorAt(s.dialog) !== at, `the cursor to move toward "${name}"`);
    }
  }

  /** Puts the cursor on text row `row` with its digit (or ↑/↓), pastes `text` into it, and checks that the row shows it. */
  async typeInto(row: number, raw: string, name: string, byDigit: boolean): Promise<void> {
    // Claude Code's text rows take one line: a line break pasted there reaches Claude as a carriage return.
    const text = oneLine(raw);
    const d = this.dialog(`the row "${name}"`);
    if (cursorAt(d) !== row) {
      if (byDigit) {
        await this.io.key(String(row + 1));
        await this.until((s) => !!s.dialog && cursorAt(s.dialog) === row, `the cursor on "${name}"`);
      } else await this.moveTo(row, name);
    }
    const first = firstWords(text);
    const shows = (d: ScreenDialog | undefined) => !!d && cursorAt(d) === row && rowText(d, row).startsWith(first);
    // Typed there already (an answer stopped short and sent again): kept.
    if (shows(this.last.dialog)) return;
    // Other text typed there before (in the terminal) would run on into this: the user clears it there.
    const shown = this.dialog(`the row "${name}"`).options[row]?.label ?? '';
    if (!squash(shown).toLowerCase().startsWith(squash(name).toLowerCase().replace(/\.$/, ''))) this.stop(`"${name}" with nothing typed in it`);
    await this.io.paste(text);
    await this.until((s) => shows(s.dialog), `your text in "${name}"`);
  }

  /**
   * Brings the cursor into the option rows (0 to textRow - 1), checking each move: a digit is typed on the text row,
   * and does nothing on the Submit/Next row or on "Chat about this" (checked in Claude Code 2.1.330).
   */
  async offTextRow(textRow: number): Promise<void> {
    const d = this.dialog('a question or dialog');
    const at = cursorAt(d);
    if (at === 'submit' || at < 0 || at >= textRow) await this.moveTo(textRow - 1, d.options[textRow - 1]?.label ?? 'the row above');
  }
}

const squash = (s: string) => s.replace(/\s+/g, '');
/** Text for one of Claude Code's text rows: its lines joined with spaces. */
export const oneLine = (s: string) => s.trim().replace(/\s*[\r\n]+\s*/g, ' ');
/** A text row's text as the screen shows it: its label and the lines under it (text with line breaks). */
const rowText = (d: ScreenDialog, row: number) => squash([d.options[row]?.label ?? '', ...(d.options[row]?.more ?? [])].join(''));
/** The start of `text` as a row shows it: Claude Code draws line breaks as new lines (or drops them), so compared without spaces. */
const firstWords = (text: string) => squash(text).slice(0, 24);

/** The screen's dialog changed from `before`: closed, or another dialog (another prompt can follow at once). */
const changedFrom = (before: ScreenDialog) => (s: AnswerScreen) =>
  s.closed || !s.dialog || s.dialog.head.join('\n') !== before.head.join('\n') || s.dialog.options.map((o) => o.label).join('\n') !== before.options.map((o) => o.label).join('\n');

const NO_CHAT = 'This Claude Code offers no "Chat about this", so nothing was sent.';

/** The index of the question the screen shows (-1 on the review, or none). */
const questionShown = (d: ScreenDialog | undefined, qs: readonly SheetQuestion[]) =>
  d?.question === undefined || d.review ? -1 : qs.findIndex((q) => sameText(q.question, d.question!));

async function answerQuestions(run: Run, qs: readonly SheetQuestion[], answers: readonly QuestionAnswer[]): Promise<void> {
  const shows = (s: AnswerScreen) => !s.closed && !!s.dialog && screenShowsQuestions(s.dialog, qs);
  await run.until(shows, "Claude's questions");
  // To the first question (the user may have gone on in the terminal).
  for (let moves = 0; questionShown(run.last.dialog, qs) !== 0; moves++) {
    const at = questionShown(run.last.dialog, qs);
    if (moves > qs.length + 1) run.stop(`the question "${qs[0].question}"`);
    if (at > 0) {
      const textRow = qs[at].options.length;
      await run.offTextRow(textRow);
    }
    await run.io.key('Left');
    await run.until((s) => shows(s) && questionShown(s.dialog, qs) !== at, `the question before "${at >= 0 ? qs[at].question : 'the review'}"`);
  }
  for (let i = 0; i < qs.length; i++) {
    const q = qs[i];
    const a = answers[i];
    const n = q.options.length;
    const next = i + 1 < qs.length ? `the question "${qs[i + 1].question}"` : 'the review of your answers';
    const isNext = (s: AnswerScreen) =>
      i + 1 < qs.length ? shows(s) && questionShown(s.dialog, qs) === i + 1 : s.closed || (shows(s) && !!s.dialog!.review);
    await run.until((s) => shows(s) && questionShown(s.dialog, qs) === i, `the question "${q.question}"`);
    const text = a.text?.trim();
    if (!q.multiSelect) {
      if (text) {
        await run.typeInto(n, a.text!, 'Type something', true);
        await run.io.key('Enter');
      } else {
        await run.offTextRow(n);
        await run.io.key(String(a.choices[0] + 1));
      }
      await run.until(isNext, next);
      continue;
    }
    // Multi-select: each row's checkbox as asked (digits toggle them, with the cursor off the text row).
    await run.offTextRow(n);
    for (let k = 0; k < n; k++) {
      const want = a.choices.includes(k);
      if (!!run.dialog(`the question "${q.question}"`).options[k].checked === want) continue;
      await run.io.key(String(k + 1));
      await run.until((s) => shows(s) && questionShown(s.dialog, qs) === i && !!s.dialog!.options[k].checked === want, `"${q.options[k].label}" ${want ? 'checked' : 'unchecked'}`);
    }
    if (text) await run.typeInto(n, a.text!, 'Type something', false);
    else if (run.dialog(`the question "${q.question}"`).options[n].checked) {
      await run.io.key(String(n + 1));
      await run.until((s) => shows(s) && !s.dialog!.options[n].checked, '"Type something" unchecked');
    }
    await run.moveTo('submit', 'Submit');
    await run.io.key('Enter');
    await run.until(isNext, next);
  }
  if (run.last.closed) return;
  const review = run.dialog('the review of your answers');
  const submit = review.options.findIndex((o) => /^submit/i.test(o.label));
  if (submit < 0) run.stop('"Submit answers"');
  await run.io.key(String(review.options[submit].n ?? submit + 1));
  await run.until((s) => s.closed || !s.dialog?.tabs, 'your answers sent (the questions closed)');
}

async function chooseRow(run: Run, choice: number, label: string, text?: string, textRow?: number): Promise<void> {
  const d = run.dialog('a question or dialog');
  const row = d.options[choice];
  if (!row || !sameText(row.label, label)) run.stop(`"${label}" as choice ${choice + 1}`);
  if (text?.trim() && choice === textRow) {
    await run.typeInto(choice, text, label, row.n !== undefined);
    const before = run.dialog(`your text in "${label}"`);
    await run.io.key('Enter');
    await run.until(changedFrom(before), 'the dialog to close');
    return;
  }
  if (row.n !== undefined && row.n <= 9) {
    if (textRow !== undefined) await run.offTextRow(textRow);
    await run.io.key(String(row.n));
  } else {
    await run.moveTo(choice, label);
    await run.io.key('Enter');
  }
  await run.until(changedFrom(d), 'the dialog to close');
}

/**
 * Answers the open question or dialog as `req` asks, through `io`. `pending` are the transcript's tool calls without a
 * result (the AskUserQuestion or ExitPlanMode one the request names must be among them).
 */
export async function driveAnswer(req: AnswerRequest, pending: readonly PendingTool[], io: AnswerIo, o: DriveOptions = {}): Promise<DriveResult> {
  const run = new Run(io, { timeoutMs: o.timeoutMs ?? ANSWER_TIMEOUT_MS, pollMs: o.pollMs ?? POLL_MS, screen: o.screen ?? '' });
  try {
    const s = await run.read();
    if (s.closed) return { ok: false, error: 'No question or dialog is open any more, so nothing was answered.' };
    if (!s.dialog) return { ok: false, error: `DevDesk could not read the dialog on the screen, so nothing was answered. ${FINISH}` };
    if (o.screen && req.kind !== 'question' && req.kind !== 'chat' && screenHash(s.dialog) !== o.screen) return { ok: false, error: CHANGED };
    if (req.kind === 'question' || req.kind === 'chat') {
      const tool = pending.find((t) => t.id === req.tool && t.name === 'AskUserQuestion');
      const qs = tool && askQuestions(tool.input);
      if (!qs) return { ok: false, error: 'Claude is no longer waiting for these answers, so nothing was sent.' };
      if (req.kind === 'chat') {
        // 2.1.339's layout has no "Chat about this" on any tab or on the review: refuse at once, not after waiting for a question.
        if (s.dialog.tabStyle === 'ask') return { ok: false, error: NO_CHAT };
        await run.until((x) => !!x.dialog && screenShowsQuestions(x.dialog, qs) && questionShown(x.dialog, qs) >= 0, "Claude's questions");
        const d = run.dialog("Claude's questions");
        if (d.tabStyle === 'ask') return { ok: false, error: NO_CHAT };
        const chat = chatRow(d, qs[questionShown(d, qs)].options.length);
        if (chat < 1) run.stop('"Chat about this"');
        await chooseRow(run, chat, d.options[chat].label, undefined, chat - 1);
        return { ok: true };
      }
      if (req.answers.length !== qs.length) return { ok: false, error: 'Answer every question.' };
      for (const [i, a] of req.answers.entries()) {
        const n = qs[i].options.length;
        if (a.choices.some((c) => !Number.isInteger(c) || c < 0 || c >= n) || (!qs[i].multiSelect && a.choices.length + (a.text?.trim() ? 1 : 0) !== 1)) {
          return { ok: false, error: `The answer to "${qs[i].question}" is not one of its choices.` };
        }
        if (!a.choices.length && !a.text?.trim()) return { ok: false, error: `Answer "${qs[i].question}".` };
      }
      await answerQuestions(run, qs, req.answers);
      return { ok: true };
    }
    if (req.kind === 'plan') {
      if (!pending.some((t) => t.id === req.tool && t.name === 'ExitPlanMode')) return { ok: false, error: 'Claude is no longer waiting for this plan to be approved, so nothing was sent.' };
      const feedback = feedbackChoice(s.dialog.options) ?? -1;
      if (req.choice === feedback && !req.text?.trim()) return { ok: false, error: 'Say what Claude should change in the plan.' };
      await chooseRow(run, req.choice, req.label, req.text, feedback < 0 ? undefined : feedback);
      return { ok: true };
    }
    if (s.dialog.tabs) return { ok: false, error: 'The screen shows Claude\'s questions now, not this dialog. ' + FINISH };
    await chooseRow(run, req.choice, req.label);
    return { ok: true };
  } catch (err) {
    if (err instanceof Stop) return { ok: false, error: err.message };
    throw err;
  }
}
