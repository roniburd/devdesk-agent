import type { PermissionOptionKind } from '../acp';
import { parseObject } from '../json';
import { truncate } from '../text';
import { type ScreenDialog, sameText } from './dialogScreen';
import type { AnswerSheet, SheetCall, SheetOption, SheetQuestion } from './types';

/**
 * The answer sheet the page shows for an open question or dialog: built from the tool call Claude waits on (its own
 * input: AskUserQuestion's questions, ExitPlanMode's plan, the command a permission prompt asks about) and checked
 * against what the screen shows, so the sheet never offers what the keys would not pick.
 */

/** A tool call in the transcript with no result yet. */
export interface PendingTool {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

interface Line {
  type?: unknown;
  isSidechain?: unknown;
  message?: { content?: unknown };
}

/** The main chain's tool calls that have no result yet, oldest first. */
export function pendingTools(lines: readonly string[]): PendingTool[] {
  const calls = new Map<string, PendingTool>();
  for (const raw of lines) {
    const e = parseObject(raw) as Line | undefined;
    if (!e || e.isSidechain === true || !Array.isArray(e.message?.content)) continue;
    for (const b of e.message.content as Array<Record<string, unknown> | null>) {
      if (!b || typeof b !== 'object') continue;
      if (e.type === 'assistant' && b.type === 'tool_use' && typeof b.id === 'string' && typeof b.name === 'string') {
        calls.set(b.id, { id: b.id, name: b.name, input: b.input && typeof b.input === 'object' ? (b.input as Record<string, unknown>) : {} });
      } else if (e.type === 'user' && b.type === 'tool_result' && typeof b.tool_use_id === 'string') calls.delete(b.tool_use_id);
    }
  }
  return [...calls.values()];
}

const str = (v: unknown) => (typeof v === 'string' ? v : '');

/** AskUserQuestion's questions from its input; undefined when they are not as Claude Code takes them. */
export function askQuestions(input: Record<string, unknown>): SheetQuestion[] | undefined {
  if (!Array.isArray(input.questions) || !input.questions.length) return undefined;
  const out: SheetQuestion[] = [];
  for (const q of input.questions as Array<Record<string, unknown> | null>) {
    if (!q || typeof q !== 'object' || !str(q.question) || !Array.isArray(q.options) || !q.options.length) return undefined;
    const options: SheetOption[] = [];
    for (const o of q.options as Array<Record<string, unknown> | null>) {
      if (!o || typeof o !== 'object' || !str(o.label)) return undefined;
      options.push({ label: str(o.label), ...(str(o.description) ? { description: str(o.description) } : {}) });
    }
    out.push({ question: str(q.question), header: str(q.header) || str(q.question), multiSelect: q.multiSelect === true, options });
  }
  return out;
}

/**
 * Whether a choice grants more than this one call, so one tap must not be enough (checked against Claude Code
 * 2.1.337's prompts): it turns on auto mode or bypasses permissions (`Yes, and switch to auto mode`), switches to
 * accepting edits for the session (`Yes, and switch to accept edits … for this session`), or stops asking
 * (`Yes, and don't ask again for example.com`, `Yes, and always allow access to … from this project`, `Yes, allow all
 * edits during this session`). A "No" never is.
 */
export function riskyChoice(label: string): boolean {
  const l = label.replace(/\s+/g, ' ').trim();
  if (/^no\b/i.test(l)) return false;
  return /\bauto mode\b|\bbypass\b|\baccept edits\b|\bdon'?t ask again\b|\bdo not ask again\b|\balways allow\b|\ballow all\b|\bduring this session\b|\bfor this session\b|\bfrom now on\b|\bpermanently\b/i.test(l);
}

/**
 * The ACP kind of each row of a permission prompt, by its place and its first word, when the session's hook record
 * names the call the prompt is about (`structured`); undefined otherwise. The first row is `allow_once` when it says
 * only "Yes". A row that starts with "No" is `reject_once`. Every other row grants more than this call
 * (`allow_always`): don't ask again, always allow, switch to auto mode or to accepting edits.
 */
export function rowKinds(labels: string[], structured: boolean): PermissionOptionKind[] | undefined {
  if (!structured) return undefined;
  return labels.map((raw, i) => {
    const l = raw.replace(/\s+/g, ' ').trim();
    if (/^no\b/i.test(l)) return 'reject_once';
    return i === 0 && /^yes[.!]?$/i.test(l) ? 'allow_once' : 'allow_always';
  });
}

/** What the session's hook record says about the call a dialog waits on (`SessionCard.waitToolUseId`, `waitSuggestions`). */
export interface SheetHints {
  toolUseId?: string;
  suggestions?: unknown[];
}

/** `options` with the risky ones marked (`confirm`). */
const marked = (options: SheetOption[]): SheetOption[] => options.map((o) => (riskyChoice(o.label) ? { ...o, confirm: true as const } : o));

/** `options` with their kinds and ids, a row that grants more than this call marked (`confirm`); `marked` without kinds. */
function kinded(options: SheetOption[], kinds: PermissionOptionKind[] | undefined): SheetOption[] {
  if (!kinds) return marked(options);
  return options.map((o, i) => ({ ...o, kind: kinds[i], optionId: `o${i}`, ...(kinds[i] === 'allow_always' || riskyChoice(o.label) ? { confirm: true as const } : {}) }));
}

/** The tab bar's header for a question: Claude Code may cut a long one short. */
const sameHeader = (screen: string, header: string) => sameText(screen, header) || (screen.length >= 4 && header.toLowerCase().startsWith(screen.replace(/…$/, '').toLowerCase()));

/**
 * Whether the screen shows these questions: its tab bar has their headers (then Submit), and the question showing is
 * one of them with its options first, then its text row (`Type something.`, from 2.1.339 `Type something else`, or
 * the text typed there), and in 2.1.330 to 2.1.337 "Chat about this" last; or the review of the answers.
 */
export function screenShowsQuestions(d: ScreenDialog, qs: readonly SheetQuestion[]): boolean {
  // One question alone has a tab of its own and no Submit tab (and no review).
  const tabs = d.tabs?.length === qs.length + 1 || (qs.length === 1 && d.tabs?.length === 1);
  if (!d.tabs || !tabs || !qs.every((q, i) => sameHeader(d.tabs![i].header, q.header))) return false;
  if (d.review) return true;
  const q = qs.find((x) => d.question !== undefined && sameText(x.question, d.question));
  if (!q) return false;
  const n = q.options.length;
  if (!q.options.every((o, i) => sameText(d.options[i]?.label ?? '', o.label))) return false;
  return d.options.length === n + 1 || (d.options.length === n + 2 && chatRow(d, n) === n + 1);
}

/**
 * The row of "Chat about this" on a question with `n` options, or -1: Claude Code 2.1.330 to 2.1.337 draw it right
 * under the text row (row `n + 1`), and 2.1.339 none. Only that row counts, so an option of the question's own that
 * starts with "Chat about" is never taken for it.
 */
export const chatRow = (d: ScreenDialog, n: number): number => (/^chat about/i.test(d.options[n + 1]?.label ?? '') ? n + 1 : -1);

/**
 * The row of a plan's approval that takes what to change: by its label (`Tell Claude what to change`, `No, keep
 * planning`), or by Claude Code's hint under it (`shift+tab to approve with this feedback`), which stays when text typed
 * there replaced the label. A permission prompt's `No, and tell Claude what to do differently` is not one.
 */
export function feedbackChoice(options: readonly { label: string; more?: readonly string[]; description?: string }[]): number | undefined {
  const i = options.findIndex(
    (o) => /what to change|keep planning/i.test(o.label) || [...(o.more ?? []), o.description ?? ''].some((l) => /approve with this feedback/i.test(l)),
  );
  return i < 0 ? undefined : i;
}

const DIFF_LINES = 12;
const ARG_KEYS = ['command', 'file_path', 'notebook_path', 'url', 'pattern', 'query', 'path'] as const;

/** What a permission prompt asks about, from its tool call: the command or path, and an edit's lines. */
export function toolCall(t: PendingTool): SheetCall {
  const key = ARG_KEYS.find((k) => str(t.input[k]).trim());
  const call: SheetCall = { name: t.name, ...(key ? { arg: truncate(str(t.input[key]).trim(), 2000) } : {}) };
  if (str(t.input.description)) call.note = truncate(str(t.input.description), 200);
  const lines = (s: string, mark: string) => (s ? s.replace(/\n$/, '').split('\n').map((l) => `${mark}${l}`) : []);
  let diff: string[] = [];
  if (t.name === 'Edit' || t.name === 'MultiEdit') {
    const edits = Array.isArray(t.input.edits) ? (t.input.edits as Array<Record<string, unknown>>) : [t.input];
    for (const e of edits) diff.push(...lines(str(e?.old_string), '-'), ...lines(str(e?.new_string), '+'));
  } else if (t.name === 'Write') diff = lines(str(t.input.content), '+');
  if (diff.length) call.diff = diff.length > DIFF_LINES ? [...diff.slice(0, DIFF_LINES), ` … ${diff.length - DIFF_LINES} more lines`] : diff;
  return call;
}

/**
 * Whether the screen's dialog is about this call: its command's first line, its file's name, or its URL's host shows
 * above the rows; for any other call, its tool's name.
 */
export function dialogIsAbout(d: ScreenDialog, t: PendingTool): boolean {
  const head = d.head.join('\n');
  const command = str(t.input.command).trim().split('\n')[0];
  if (command) return head.includes(command.slice(0, 60));
  const path = str(t.input.file_path) || str(t.input.notebook_path) || str(t.input.path);
  if (path) return head.includes(path.split('/').pop()!);
  const host = hostOf(str(t.input.url));
  if (host) return head.includes(host);
  return head.toLowerCase().includes(t.name.toLowerCase());
}

/** The host of `url`, or '' when it is not a URL with one. */
function hostOf(url: string): string {
  try {
    return url ? new URL(url).hostname : '';
  } catch {
    return '';
  }
}

const NOT_BODY = /^(tip:|esc to|enter to)/i;

/**
 * The sheet for the open dialog `d` (undefined when none can be made: the page shows the dialog keys):
 * - AskUserQuestion waiting, and the screen shows its questions: its questions (`noChat` when the screen offers no
 *   "Chat about this", as from Claude Code 2.1.339).
 * - ExitPlanMode waiting, and the screen shows a list without tabs with a row that takes what to change
 *   (`feedbackChoice`): the plan (`planText`, its plan file as Claude Code shows it, else the call's input), with the
 *   screen's choices. Such a dialog without the call in the transcript yet (`isPlanApproval`): a `wait`.
 * - Else a list of two rows or more: the screen's rows, its first line as title and its last as the question, and the
 *   tool call it asks about: one waiting that the screen names (`dialogIsAbout`). When that call is the one the hook
 *   record names (`hints.toolUseId`) and the screen names no other call waiting, each row also gets its ACP kind
 *   (`rowKinds`) and an id (`o<index>`), and every row that grants more than this call asks for a second tap. The
 *   record names its newest prompt, which need not be the one on screen (two calls can ask at once), so its call is
 *   never taken without the screen's word for it. The folder-trust dialog never takes a call from the hook record.
 */
export function answerSheet(pending: readonly PendingTool[], d: ScreenDialog | undefined, planText?: string, hints?: SheetHints): AnswerSheet | undefined {
  if (!d || d.options.length < 2) return undefined;
  // Every key names the calls waiting (and a waiting plan's text): a new call, or a revised plan, is a new sheet,
  // whatever the screen looks like.
  const exit = pending.find((t) => t.name === 'ExitPlanMode');
  const waitingFor = `${pending.map((t) => t.id).join(',')}:${exit ? hash(planText || str(exit.input.plan)) : ''}`;
  const ask = pending.find((t) => t.name === 'AskUserQuestion');
  if (d.tabs) {
    const questions = ask && askQuestions(ask.input);
    // Claude Code shows the questions before their tool call reaches the transcript: wait for it (a poll or two).
    if (!ask || !questions) return { kind: 'wait', key: `w:${waitingFor}:${screenHash(d)}` };
    if (!screenShowsQuestions(d, questions)) return undefined;
    // One question with one choice answers with a tap: its risky choices take two.
    const shown = questions.length === 1 && !questions[0].multiSelect ? [{ ...questions[0], options: marked(questions[0].options) }] : questions;
    // 2.1.339's layout (its `Ask` tab bar) has no "Chat about this", on a question or on the review.
    const noChat = d.tabStyle === 'ask';
    return { kind: 'question', key: `q:${ask.id}:${hash(JSON.stringify(questions))}:${waitingFor}`, tool: ask.id, questions: shown, ...(noChat ? { noChat: true as const } : {}) };
  }
  const options: SheetOption[] = d.options.map((o) => ({ label: o.label, ...(o.more.length ? { description: o.more.join(' ') } : {}) }));
  const asksPermission = (t: PendingTool) => t.name !== 'AskUserQuestion' && t.name !== 'ExitPlanMode';
  const onScreen = pending.filter((t) => asksPermission(t) && dialogIsAbout(d, t));
  const named = hints?.toolUseId && !isTrustDialog(d) && onScreen.length === 1 && onScreen[0].id === hints.toolUseId ? onScreen[0] : undefined;
  const about = named ?? onScreen[0];
  // A plan's approval is told by the ExitPlanMode call waiting and the dialog's rows (one takes what to change), not by
  // its wording, which Claude Code changes (2.1.337 asks only "Would you like to proceed?").
  const planLike = !about && !d.tabs && (exit ? feedbackChoice(d.options) !== undefined : isPlanApproval(d));
  const text = exit ? planText || str(exit.input.plan) : '';
  if (planLike && exit && text) {
    const feedback = feedbackChoice(d.options);
    // Claude Code's hints for its own keys (`shift+tab to approve with this feedback`) do nothing here.
    const shown = options.map((o) => (o.description && /shift\+tab|ctrl\+/i.test(o.description) ? { label: o.label } : o));
    return { kind: 'plan', key: `p:${exit.id}:${screenHash(d)}:${hash(text)}:${waitingFor}`, tool: exit.id, plan: text, options: shown, ...(feedback !== undefined ? { feedback } : {}) };
  }
  // A plan's approval shows before its tool call reaches the transcript: wait for it.
  if (planLike) return { kind: 'wait', key: `w:${waitingFor}:${screenHash(d)}` };
  // Claude Code's hints (`Tip: …`, `Esc to cancel`) are no part of what it asks; a paragraph after one starts anew.
  const kept = d.head.map((l, i) => ({ l, i })).filter((x) => !NOT_BODY.test(x.l));
  const breaks = kept.flatMap((x, k) => (k > 0 && (d.breaks?.includes(x.i) || kept[k - 1].i !== x.i - 1) ? [k] : []));
  const head = reflow(
    kept.map((x) => x.l),
    d.width,
    breaks,
  );
  const title = head[0] ?? 'Claude asks';
  const last = head.length > 1 ? head[head.length - 1] : undefined;
  const prompt = last && /\?$/.test(last) ? last : undefined;
  const body = head.slice(1, prompt ? -1 : undefined);
  return {
    kind: 'dialog',
    key: `d:${about?.id ?? ''}:${screenHash(d)}:${waitingFor}`,
    title,
    ...(prompt ? { prompt } : {}),
    body: about ? [] : body.slice(0, 12),
    options: kinded(options, rowKinds(options.map((o) => o.label), !!named)),
    ...(about ? { call: toolCall(about) } : {}),
  };
}

/**
 * A plan's approval, by its own layout: no question tabs, its question (one to three lines, as the pane's width wraps
 * it: `Claude has written up a plan … proceed?`, or only `Would you like to proceed?`) over its rows, one of which takes
 * what to change (`feedbackChoice`). A permission prompt has its title, what it asks about and its question over its
 * rows, and no such row, however often it says "plan".
 */
export function isPlanApproval(d: ScreenDialog): boolean {
  const said = d.head.join(' ');
  return !d.tabs && d.head.length >= 1 && d.head.length <= 3 && /\?$/.test(said) && feedbackChoice(d.options) !== undefined;
}

/** The folder-trust dialog Claude Code opens in a folder it was not told to trust (`Yes, I trust this folder`). */
export const isTrustDialog = (d: ScreenDialog): boolean => d.options.some((o) => /\btrust (this|the) (folder|files)\b/i.test(o.label));

/**
 * Whether the dialog `d` with its sheet is one DevDesk knows for sure: Claude's questions (by their tab bar), a plan's
 * approval, a permission prompt about a tool call waiting in the transcript, or the folder-trust dialog. While a
 * session starts up its screen (the welcome screen's lists, its tips) is read as a dialog only when it is one of these.
 */
export function knownDialog(d: ScreenDialog, sheet: AnswerSheet | undefined): boolean {
  if (isTrustDialog(d) || !!d.tabs) return true;
  return sheet?.kind === 'question' || sheet?.kind === 'plan' || sheet?.kind === 'wait' || (sheet?.kind === 'dialog' && !!sheet.call);
}

/** FNV-1a of `text`, as 8 hex digits: a sheet's identity, short enough for its key. */
export function hash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return h.toString(16).padStart(8, '0');
}

/** What identifies a dialog on the screen: the lines over its rows and its rows (not where the cursor is). */
export const screenHash = (d: ScreenDialog) => hash(JSON.stringify([d.head, d.options.map((o) => o.label), d.tabs?.map((t) => t.header) ?? []]));

/**
 * Lines Claude Code wrapped at the screen's edge, joined into the sentences they were (the trust dialog's text). A
 * line that reached the edge goes on in the next one, but never across a blank line (`breaks`: a new paragraph), and
 * not into the question under it (a line of its own that starts with a capital and ends with `?`): those stay lines
 * of their own, so two sentences never run into one.
 */
export function reflow(lines: readonly string[], width: number, breaks: readonly number[] = []): string[] {
  const out: string[] = [];
  let wrapped = false;
  lines.forEach((l, i) => {
    const question = i === lines.length - 1 && /^[A-Z]/.test(l) && /\?$/.test(l);
    if (wrapped && out.length && !breaks.includes(i) && !question) out[out.length - 1] += ` ${l}`;
    else out.push(l);
    wrapped = !!width && l.length >= width - 24 && !/[.?!:]$/.test(l);
  });
  return out;
}

/** The tool result's text: a string, or its text blocks joined. */
function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((b) => str((b as { text?: unknown } | null)?.text)).join('\n');
}

/** What Claude Code writes after "the user said:" when you answer a tool call with your own words. */
const SAID = /the user said:\n([\s\S]*)$/;
const USER_SKIPPED = /user (doesn't want to proceed|rejected|declined)/i;

/**
 * What you answered, for the Transcript tab, from the tool call and its result: AskUserQuestion's questions each with
 * its answer (`Which language? → Spanish`, from the result's `answers`), or that you chose to chat about them or
 * declined; ExitPlanMode's `Plan approved`, or `Plan not approved` and what you told Claude to change. Undefined for
 * other tools, or a result it cannot read.
 */
export function answerText(name: string, result: { content?: unknown; is_error?: unknown }, extra?: unknown): string | undefined {
  const text = resultText(result.content);
  const said = SAID.exec(text)?.[1]?.trim();
  if (name === 'AskUserQuestion') {
    const answers = (extra as { answers?: unknown } | undefined)?.answers;
    if (answers && typeof answers === 'object' && !Array.isArray(answers)) {
      const lines = Object.entries(answers as Record<string, unknown>).map(([q, a]) => `${q} → ${str(a).replace(/\r\n?/g, ' ')}`);
      if (lines.length) return lines.join('\n');
    }
    if (result.is_error !== true) {
      // Older Claude Code: `"Question"="Answer", …` in the text.
      const pairs = [...text.matchAll(/"([^"]+)"="([^"]*)"/g)].map((m) => `${m[1]} → ${m[2].replace(/\r\n?/g, ' ')}`);
      return pairs.length ? pairs.join('\n') : undefined;
    }
    if (said && /wants to clarify/i.test(said)) return 'You chose to chat about the questions';
    if (said) return `Not answered: ${truncate(said.split('\n')[0], 300)}`;
    // Esc: Claude Code says the user rejected or declined it. Any other error (bad tool input) is not an answer.
    return USER_SKIPPED.test(text) || USER_SKIPPED.test(str(extra)) ? 'Skipped' : undefined;
  }
  if (name === 'ExitPlanMode') {
    if (result.is_error !== true && /approved/i.test(text)) return 'Plan approved';
    if (result.is_error === true && said) return `Plan not approved: ${truncate(said, 600)}`;
    if (result.is_error === true) return USER_SKIPPED.test(text) || USER_SKIPPED.test(str(extra)) ? 'Plan not approved' : undefined;
    return undefined;
  }
  return undefined;
}

/** The plan file the ExitPlanMode call waiting among `pending` names (`input.planFilePath`), unchecked. */
export function planFilePath(pending: readonly PendingTool[]): string | undefined {
  return str(pending.find((t) => t.name === 'ExitPlanMode')?.input.planFilePath) || undefined;
}

/** The result of tool call `id` in `lines` (its block and the line's toolUseResult), if it is there. */
export function toolResultOf(lines: readonly string[], id: string): { content?: unknown; is_error?: unknown; extra?: unknown } | undefined {
  for (let i = lines.length - 1; i >= 0; i--) {
    const e = parseObject(lines[i]) as (Line & { toolUseResult?: unknown }) | undefined;
    if (e?.type !== 'user' || !Array.isArray(e.message?.content)) continue;
    for (const b of e.message.content as Array<Record<string, unknown> | null>) {
      if (b?.type === 'tool_result' && b.tool_use_id === id) return { content: b.content, is_error: b.is_error, extra: e.toolUseResult };
    }
  }
  return undefined;
}
