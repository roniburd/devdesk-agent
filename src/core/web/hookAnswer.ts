import { type ToolCall, toolCallOf } from '../acp';
import { HOOK_ANSWER_SINCE, type HookAnswerKind } from '../answerHook';
import { versionAtLeast } from '../edition';
import { dialogIsAbout, rowKinds } from './answerSheet';
import type { ScreenDialog } from './dialogScreen';
import type { AnswerRequest, AnswerSheet } from './types';

/**
 * The daemon's side of the answer hook (`devdesk_answer.py`, see `answerHook.ts`): reading the requests the hook
 * publishes in `answers/<sid>/<nonce>.req.json`, finding the one an open answer sheet is about, and turning a tap on the
 * sheet into the small decision record the hook checks and prints. Pure: the files are read in `answerFiles.ts`.
 */

/** A hook request as the hook writes it, with the tool call it is about in ACP's shape (status `pending`). */
export interface HookRequest {
  v: 1;
  sessionId: string;
  /** 32 hex digits; names the request's files (`<nonce>.req.json`, `<nonce>.settle`). */
  nonce: string;
  /** The tool call, when the hook found it among the session's recent tool calls; null otherwise. */
  toolUseId: string | null;
  toolName: string;
  agentId: string | null;
  inputKey: string | null;
  /** What the prompt is about: the first line of the command, the path, the first question or the plan. */
  detail: string;
  suggestionCount: number;
  /** One entry per permission suggestion the hook received: the one rule it adds, or '' when it is not one rule. */
  suggestionRules: string[];
  permissionMode: string | null;
  claudeVersion: string;
  /** The hook's own process. */
  pid: number;
  claudePid: number | null;
  tmuxPane: string;
  createdAt: number;
  deadline: number;
  toolCall: ToolCall;
}

/**
 * What the daemon asks the hook to print, as a claim's `decision`. The hook rebuilds Claude Code's decision from it and
 * the tool input it holds, after checking each field against the tool (see `validate` in the script).
 */
export type HookDecision = {
  behavior: 'allow' | 'deny';
  kind: HookAnswerKind;
  /** AskUserQuestion's answers, by question text. */
  answers?: Record<string, string>;
  setMode?: 'auto' | 'acceptEdits' | 'default';
  /** Which of the received permission suggestions to apply, echoed as it came. */
  suggestionIndex?: number;
  message?: string;
  interrupt?: boolean;
};

const SID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const NONCE_RE = /^[0-9a-f]{32}$/;
const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const VERSION_RE = /^\d+\.\d+\.\d+$/;
/** The hook cuts `detail` to 200 characters (code points); a string of them takes at most twice as many UTF-16 units. */
const DETAIL_MAX = 400;
const RULE_MAX = 400;
const MAX_RULES = 8;
/** The hook refuses an answer over 4 KiB or a message over 8 KiB (UTF-8): such an answer goes by keys. */
const MAX_ANSWER_BYTES = 4096;
const MAX_MESSAGE_BYTES = 8192;

const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);
const strOrNull = (v: unknown, max: number): v is string | null => v === null || (typeof v === 'string' && v.length <= max);

/** The tool input a request's `detail` stands for, as far as `dialogIsAbout` and `toolCallOf` read one. */
function inputOf(toolName: string, detail: string): Record<string, unknown> {
  if (!detail) return {};
  if (toolName === 'Bash') return { command: detail };
  if (/^(Edit|MultiEdit|Write|Read|NotebookEdit|NotebookRead)$/.test(toolName)) return { file_path: detail };
  return {};
}

/**
 * The hook request in `json` (a `.req.json` file's text), or undefined when it is not one exactly as the hook writes
 * it: every field present with its type, ids fit for file names, sizes within the hook's own limits.
 */
export function parseHookRequest(json: string): HookRequest | undefined {
  let r: Record<string, unknown>;
  try {
    const v = JSON.parse(json) as unknown;
    if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
    r = v as Record<string, unknown>;
  } catch {
    return undefined;
  }
  if (r.v !== 1 || typeof r.sessionId !== 'string' || !SID_RE.test(r.sessionId) || typeof r.nonce !== 'string' || !NONCE_RE.test(r.nonce)) return undefined;
  if (!(r.toolUseId === null || (typeof r.toolUseId === 'string' && ID_RE.test(r.toolUseId)))) return undefined;
  if (typeof r.toolName !== 'string' || r.toolName.length > 256 || !strOrNull(r.agentId, 256) || !strOrNull(r.inputKey, 64)) return undefined;
  if (typeof r.detail !== 'string' || r.detail.length > DETAIL_MAX) return undefined;
  if (!isInt(r.suggestionCount) || r.suggestionCount < 0) return undefined;
  const rules = r.suggestionRules;
  if (!Array.isArray(rules) || rules.length > MAX_RULES || !rules.every((x) => typeof x === 'string' && x.length <= RULE_MAX)) return undefined;
  if (!strOrNull(r.permissionMode, 32) || typeof r.claudeVersion !== 'string' || !VERSION_RE.test(r.claudeVersion)) return undefined;
  if (!isInt(r.pid) || r.pid <= 0 || !(r.claudePid === null || (isInt(r.claudePid) && r.claudePid > 0))) return undefined;
  if (typeof r.tmuxPane !== 'string' || r.tmuxPane.length > 64 || !isInt(r.createdAt) || !isInt(r.deadline)) return undefined;
  const base = {
    v: 1 as const,
    sessionId: r.sessionId,
    nonce: r.nonce,
    toolUseId: r.toolUseId,
    toolName: r.toolName,
    agentId: r.agentId,
    inputKey: r.inputKey,
    detail: r.detail,
    suggestionCount: r.suggestionCount,
    suggestionRules: rules as string[],
    permissionMode: r.permissionMode,
    claudeVersion: r.claudeVersion,
    pid: r.pid,
    claudePid: r.claudePid,
    tmuxPane: r.tmuxPane,
    createdAt: r.createdAt,
    deadline: r.deadline,
  };
  return { ...base, toolCall: toolCallOf({ id: base.toolUseId ?? `request-${base.nonce}`, name: base.toolName, input: inputOf(base.toolName, base.detail) }, 'pending') };
}

/** The tool use id a sheet answers (a question's or plan's tool; a permission prompt's call, from its key). */
function sheetTool(sheet: AnswerSheet): string | undefined {
  if (sheet.kind === 'question' || sheet.kind === 'plan') return sheet.tool;
  if (sheet.kind !== 'dialog' || !sheet.call) return undefined;
  const id = /^d:([^:]*):/.exec(sheet.key)?.[1];
  return id && ID_RE.test(id) ? id : undefined;
}

/** The tool a sheet's prompt is from. */
const sheetToolName = (sheet: AnswerSheet): string | undefined =>
  sheet.kind === 'question' ? 'AskUserQuestion' : sheet.kind === 'plan' ? 'ExitPlanMode' : sheet.kind === 'dialog' ? sheet.call?.name : undefined;

const firstLine = (s: string) => s.trim().split(/\r\n|\r|\n/)[0] ?? '';

/** Whether a request's `detail` (cut short by the hook) is the start of `text`'s first line. */
const sameStart = (detail: string, text: string) => !!detail && firstLine(text).startsWith(detail.slice(0, 60));

/** The newest open wait of a session's hook record (`SessionCard.waitToolUseId`, `waitToolName`, `waitAgentId`). */
export interface RecordWait {
  toolUseId?: string;
  toolName?: string;
  agentId?: string;
}

/** Whether hook request `r` is about the record's newest wait `w`: the same subagent (or none), tool and tool call. */
const fitsWait = (r: HookRequest, w: RecordWait): boolean =>
  (r.agentId ?? undefined) === w.agentId && (!w.toolName || r.toolName === w.toolName) && (!w.toolUseId || !r.toolUseId || r.toolUseId === w.toolUseId);

/**
 * The hook request the open sheet (`sheet`, drawn from `dialog`) is about, among the live `requests` of its session:
 * the one linked to the sheet's tool call; else the single unlinked one from the same tool that the screen names (a
 * permission prompt's command or path, by `dialogIsAbout`; a question's first question; a plan's first line). Undefined
 * when none is, or more than one could be: the answer then goes by keys.
 *
 * Only a request about the record's newest wait (`wait`) counts, and none without one. A prompt answered in the
 * terminal fires no hook, so its hook keeps waiting, with its request live, until the approved tool finishes. A new
 * prompt for the same command (a subagent's, whose hook has not published its request yet) would otherwise match
 * that old request, whose hook prints a decision Claude Code ignores. The new prompt's PermissionRequest makes it the
 * record's newest wait, so the old request no longer fits. Requests about any other wait go by keys too.
 */
export function matchRequest(sheet: AnswerSheet, dialog: ScreenDialog, all: readonly HookRequest[], wait: RecordWait | undefined): HookRequest | undefined {
  const tool = sheetTool(sheet);
  const name = sheetToolName(sheet);
  if (!tool || !name || !wait) return undefined;
  const requests = all.filter((r) => fitsWait(r, wait));
  const linked = requests.find((r) => r.toolUseId === tool);
  if (linked) return linked.toolName === name ? linked : undefined;
  const fits = requests.filter((r) => {
    if (r.toolUseId !== null || r.toolName !== name) return false;
    if (sheet.kind === 'question') return sameStart(r.detail, sheet.questions[0]?.question ?? '');
    if (sheet.kind === 'plan') return sameStart(r.detail, sheet.plan);
    return dialogIsAbout(dialog, { id: tool, name, input: inputOf(name, r.detail) });
  });
  return fits.length === 1 ? fits[0] : undefined;
}

/**
 * What a plan approval's row asks of the session's mode: auto mode, accepting edits, or approving each edit by hand
 * (`default`). Undefined for a row the hook cannot answer the same way: one that clears the context (a hook keeps the
 * conversation), one that bypasses permissions, or any other.
 */
export function planRowMode(label: string): 'auto' | 'acceptEdits' | 'default' | undefined {
  const l = label.replace(/\s+/g, ' ').trim();
  if (!/^yes\b/i.test(l) || /\bclear\b.*\bcontext\b|\bbypass\b/i.test(l)) return undefined;
  if (/\bauto mode\b/i.test(l)) return 'auto';
  if (/\baccept edits\b|\bauto-accept\b|\ballow all edits\b/i.test(l)) return 'acceptEdits';
  if (/\bmanually approve\b|\bmanual\b/i.test(l)) return 'default';
  return undefined;
}

/** What the hook's message says to Claude for plan feedback, ending as the terminal's does so `answerText` reads it. */
export const planFeedbackMessage = (text: string): string =>
  `The user did not approve the plan yet (answered from DevDesk web access). To tell you how to proceed, the user said:\n${text}`;

/** What the hook's message says to Claude when a permission prompt is declined. */
export const DECLINE_MESSAGE = 'The user declined this tool call (answered from DevDesk web access).';

const bytes = (s: string) => Buffer.byteLength(s, 'utf8');
const lower = (a: string, b: string | undefined) => (b === undefined || versionAtLeast(b, a) ? a : b);

/**
 * The decision for answer `req` to sheet `sheet` through the hook `request`, or why it goes by keys instead
 * (`fallback`). `claudeVersion` is the session's Claude Code version from its transcript, a second opinion to the
 * request's: the lower of the two must reach the answer kind's floor (HOOK_ANSWER_SINCE).
 *
 * - question: each question's picks (labels; a multi-select's joined with ", ") or, alone on a single-select question,
 *   its typed text. "Chat about this", typed text with picks, and typed text on a multi-select question go by keys.
 * - plan: a row that approves in auto mode, accepting edits or by hand (`planRowMode`); the row that takes what to
 *   change, with the text, as a deny Claude reads as the user's feedback. Other rows go by keys.
 * - permission prompt with its call: Yes (`allow_once`); "switch to auto mode"; another row that grants for good, only
 *   when exactly one rule the hook received shows in it word for word (that suggestion is applied); No (`reject_once`),
 *   which declines and stops Claude as the terminal's No does. Any other dialog goes by keys.
 */
export function hookDecision(sheet: AnswerSheet, request: HookRequest, req: AnswerRequest, claudeVersion?: string): { decision: HookDecision } | { fallback: string } {
  const made = madeDecision(sheet, request, req);
  if ('fallback' in made) return made;
  const { decision } = made;
  const version = lower(request.claudeVersion, claudeVersion);
  // Typed answers are checked against the floor of picked ones too: one decision carries both.
  const kinds: HookAnswerKind[] = decision.kind === 'question.text' ? ['question.text', 'question.choice'] : [decision.kind];
  for (const kind of kinds) {
    const floor: string | null = HOOK_ANSWER_SINCE[kind];
    if (floor === null || !versionAtLeast(version, floor)) return { fallback: `Claude Code ${version} does not take ${kind} from the hook` };
  }
  return made;
}

function madeDecision(sheet: AnswerSheet, request: HookRequest, req: AnswerRequest): { decision: HookDecision } | { fallback: string } {
  if (sheet.kind === 'question' && req.kind === 'question') {
    if (req.tool !== sheet.tool || req.answers.length !== sheet.questions.length) return { fallback: 'the answers do not fit the questions' };
    const answers: Record<string, string> = {};
    let typed = false;
    for (const [i, q] of sheet.questions.entries()) {
      const a = req.answers[i];
      if (Object.hasOwn(answers, q.question)) return { fallback: 'two questions ask the same' };
      const text = a.text?.trim();
      let value: string;
      if (text) {
        if (a.choices.length || q.multiSelect) return { fallback: 'typed text with picks' };
        value = text;
        typed = true;
      } else {
        const picks = [...new Set(a.choices)].sort((x, y) => x - y);
        if (!picks.length || (!q.multiSelect && picks.length !== 1) || picks.some((c) => !q.options[c])) return { fallback: 'not a choice of the question' };
        value = picks.map((c) => q.options[c].label).join(', ');
      }
      if (bytes(value) > MAX_ANSWER_BYTES) return { fallback: 'an answer too long for the hook' };
      answers[q.question] = value;
    }
    return { decision: { behavior: 'allow', kind: typed ? 'question.text' : 'question.choice', answers } };
  }
  if (sheet.kind === 'plan' && req.kind === 'plan') {
    const row = sheet.options[req.choice];
    if (req.tool !== sheet.tool || !row || row.label !== req.label) return { fallback: 'not a row of the plan' };
    if (req.choice === sheet.feedback) {
      const text = req.text?.trim();
      if (!text) return { fallback: 'no feedback typed' };
      const message = planFeedbackMessage(text);
      if (bytes(message) > MAX_MESSAGE_BYTES) return { fallback: 'feedback too long for the hook' };
      return { decision: { behavior: 'deny', kind: 'plan.feedback', message } };
    }
    const mode = planRowMode(row.label);
    return mode ? { decision: { behavior: 'allow', kind: 'plan.approve', setMode: mode } } : { fallback: 'a plan row the hook cannot answer' };
  }
  if (sheet.kind === 'dialog' && req.kind === 'dialog') {
    if (!sheet.call) return { fallback: 'a dialog about no tool call' };
    const row = sheet.options[req.choice];
    if (!row || row.label !== req.label) return { fallback: 'not a row of the dialog' };
    const kind = row.kind ?? rowKinds(sheet.options.map((o) => o.label), true)?.[req.choice];
    const said = [row.label, row.description ?? ''].join(' ').replace(/\s+/g, ' ');
    if (kind === 'allow_once') return { decision: { behavior: 'allow', kind: 'permission.allow' } };
    if (kind === 'reject_once') return { decision: { behavior: 'deny', kind: 'permission.deny', message: DECLINE_MESSAGE, interrupt: true } };
    if (kind !== 'allow_always') return { fallback: 'a row the hook cannot answer' };
    if (/\bswitch to auto mode\b/i.test(said)) return { decision: { behavior: 'allow', kind: 'permission.mode', setMode: 'auto' } };
    const shown = request.suggestionRules.flatMap((rule, i) => (rule && i < request.suggestionCount && said.includes(rule) ? [i] : []));
    if (shown.length === 1) return { decision: { behavior: 'allow', kind: 'permission.rule', suggestionIndex: shown[0] } };
    return { fallback: shown.length ? 'more than one rule fits the row' : 'no rule the hook received fits the row' };
  }
  return { fallback: 'not an answer the hook gives' };
}
