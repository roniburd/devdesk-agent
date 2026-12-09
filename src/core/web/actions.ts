import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, sep } from 'node:path';
import { claudeModeOf } from '../acp';
import { type Claim, claim, claimKey, claimStale, claimToolId, createSettle, finishClaim, type HookDecision, readClaim, readHookRequests, readSettle, releaseClaim, withPaneLock } from '../answerFiles';
import { FileLockBusy } from '../fileLock';
import { configDirOfTranscript } from '../accounts';
import { accountEnv, accountOfTranscript } from '../accounts';
import { claudeSpinner } from '../claudePrompt';
import { paneShowsDialog, readPaneScreen, typeIntoPane } from '../paneScreen';
import { type ProgramStatus, screenWithProgramStatus } from '../programStatus';
import type { ProcessTable } from '../processes';
import { processAlive, runningCopy, type SessionCard } from '../sessions';
import type { RegistryEntry } from '../sessionInfo';
import { claudeGone, claudeWorking, replyBlocker, sessionTitle } from '../sessionSend';
import { claudeLaunchCommand, tmuxStartCommand } from '../sessionStart';
import { promptArg } from '../shell';
import {
  attachArgs,
  DEFAULT_PASTE_SETTLE_MS,
  isSessionId,
  killSessionArgs,
  launchTags,
  nextSessionName,
  paneTarget,
  resumeArgs,
  sessionName,
  tmuxTargetGone,
  type TmuxRunner,
  typedLine,
} from '../tmux';
import { readTail } from '../transcriptTail';
import type { Feature } from '../worktrees';
import { ansiToSpans } from './ansi';
import { ANSWER_TIMEOUT_MS, type AnswerIo, driveAnswer } from './answer';
import { answerSheet, answerText, knownDialog, type PendingTool, pendingTools, planFilePath, screenHash, type SheetHints, toolResultOf } from './answerSheet';
import { parseDialog } from './dialogScreen';
import { hookDecision, matchRequest, type RecordWait } from './hookAnswer';
import { claudeMode } from './claudeMode';
import { screenContextPct, transcriptClaudeVersion, transcriptMeta } from './sessionMeta';
import { startingUp, toWebCard, type WebView } from './cards';
import type { DaemonConfig } from './config';
import { clearLineArgs, keyArgs } from './keys';
import { workProgress } from './progress';
import { DETAIL_MAX_TAIL_BYTES, DETAIL_TAIL_BYTES, DETAIL_TURNS, transcriptTurns } from './transcript';
import { launchArgs, webModels } from './composer';
import type {
  AnsweredInfo,
  AnswerRequest,
  AnswerSheet,
  ErrorCode,
  ErrorResponse,
  NewSessionRequest,
  NewSessionResponse,
  OkResponse,
  ResumeResponse,
  ScreenState,
  SessionDetail,
  SessionMeta,
  Turn,
  WebKey,
  WebModel,
} from './types';
import { DIALOG_KEYS, TRAY_KEYS } from './types';

/** What the web access routes do to a session: read it, type into it, press a key in it, or start a new one. */

export interface ActionDeps {
  tmux: (server: string) => TmuxRunner;
  listProcesses: () => Promise<ProcessTable | undefined>;
  /** os.tmpdir(), for scripted long commands. */
  tmpDir: string;
  /** How long Claude gets to take in a paste before Enter (`devdesk.board.pasteSettleMs`; DEFAULT_PASTE_SETTLE_MS). */
  settleMs?: number;
  /** Claude's own report for the card's pane (Program Status, `readCardProgramStatus`), when it runs under the relay. */
  programStatus?: (card: SessionCard) => Promise<ProgramStatus | undefined>;
  /**
   * Claude's config directories (cfg.claude.configDir, its accounts', the ambient one): a plan file is read only from
   * a `plans` folder in one of them (or in the session's own, from its transcript's path). Default: ~/.claude.
   */
  claudeDirs?: readonly string[];
  /**
   * `<stateDir>/answers` once `ensureAnswersDir` found it safe: every action in a pane then also holds the pane's lock
   * there (the Claude Board and other daemons take it too), and every answer claims its sheet first, so of two answers to
   * one question only the first is sent. Unset: neither, as before.
   */
  answersDir?: string;
  /**
   * `devdesk.web.hookAnswers` (DaemonConfig.hookAnswers): with `answersDir`, an answer the session's answer hook can
   * give goes through it (`hookDecision`) rather than keys.
   */
  hookAnswers?: boolean;
  /** The daemon's log: how each answer went (`answer <card> via hook|keys|hook->keys`), never what it said. */
  log?: (line: string) => void;
}

/**
 * What the pane shows, with Claude's own report on top where there is one (`screenWithProgramStatus`), as the Claude
 * Board reads a session before typing into it: whether it works or a dialog is open.
 */
async function paneScreen(card: SessionCard, tmux: TmuxRunner, target: string, d: ActionDeps, mark?: (step: string) => void) {
  const read = await readPaneScreen(tmux, target, d.listProcesses);
  mark?.('pane');
  const status = await d.programStatus?.(card);
  mark?.('program status');
  const screen = screenWithProgramStatus(read.screen, status);
  return { ...read, screen: { ...read.screen, ...screen }, dialogOpen: paneShowsDialog(read.promptShown, status) };
}

export type ActionResult<T> = { status: 200 | 201; body: T } | { status: 400 | 404 | 409 | 410 | 413 | 502; body: ErrorResponse };

type ErrorStatus = 400 | 404 | 409 | 410 | 413 | 502;
const fail = (status: ErrorStatus, code: ErrorCode, error: string): { status: ErrorStatus; body: ErrorResponse } => ({ status, body: { error, code } });
/** 409 `answered`: someone answered the question or dialog first. */
const answeredFail = (info: AnsweredInfo): { status: ErrorStatus; body: ErrorResponse } => ({
  status: 409,
  body: { error: info.self ? 'Already answered.' : info.by === 'terminal' ? 'Already answered in the terminal.' : 'Already answered on another device.', code: 'answered', answered: info },
});
const ended = () => fail(410, 'ended', 'The session has ended.');
const tmuxFailed = (err: unknown) => fail(502, 'tmux', `tmux failed: ${(err as Error).message}`);
const NO_SCREEN: ScreenState = { empty: false, dialog: false, working: false, inMode: false, exited: false };

/** The card's transcript turns, its pane's screen and what that shows. `o.server`: card.tmuxServer ?? cfg.tmux.server. */
/**
 * The detail's turns from the end of a transcript. Tool output (screenshots, file reads) can fill the first read, so while
 * it holds fewer than DETAIL_TURNS messages and the file goes on further back, it reads twice as far, up to
 * DETAIL_MAX_TAIL_BYTES.
 */
export async function detailTurns(path: string): Promise<Turn[]> {
  return (await detailTail(path)).turns;
}

/**
 * `detailTurns`, with the tool calls still waiting for their result (an AskUserQuestion, a permission prompt's), the
 * model, effort and context the transcript's end names (`transcriptMeta`), and its Claude Code version.
 */
export async function detailTail(path: string): Promise<{ turns: Turn[]; pending: PendingTool[]; meta: SessionMeta; version?: string }> {
  for (let bytes = DETAIL_TAIL_BYTES; ; bytes *= 2) {
    const tail = await readTail(path, bytes);
    if (!tail) return { turns: [], pending: [], meta: {} };
    const turns = transcriptTurns(tail.lines);
    if (turns.filter((t) => t.kind !== 'tool').length >= DETAIL_TURNS || tail.bytes <= bytes || bytes >= DETAIL_MAX_TAIL_BYTES) {
      const version = transcriptClaudeVersion(tail.lines);
      return { turns, pending: pendingTools(tail.lines), meta: transcriptMeta(tail.lines), ...(version ? { version } : {}) };
    }
  }
}

/** How much of a plan file the sheet shows at most. */
export const PLAN_MAX_BYTES = 262144;

/**
 * The waiting plan's file (`input.planFilePath`), as Claude Code shows it. Read only when it is an absolute path whose
 * real path (links followed) is a regular file, at most PLAN_MAX_BYTES, in the `plans` folder of one of Claude's config
 * directories (`dirs`, and the session's own); undefined otherwise, or when it cannot be read. Never waits on a FIFO or
 * a device: it is opened non-blocking, only after lstat says it is a file, and read up to its size.
 */
export async function readPlan(pending: readonly PendingTool[], dirs: readonly string[]): Promise<string | undefined> {
  const path = planFilePath(pending);
  if (!path || !path.startsWith('/') || !path.endsWith('.md')) return undefined;
  try {
    const real = await realpath(path);
    const roots = await Promise.all(dirs.map((d) => realpath(join(d, 'plans')).catch(() => undefined)));
    if (!roots.some((r) => r && real.startsWith(r + sep) && !real.slice(r.length + 1).includes(sep))) return undefined;
    const st = await lstat(real);
    if (!st.isFile() || st.size === 0 || st.size > PLAN_MAX_BYTES) return undefined;
    const fh = await open(real, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
    try {
      const again = await fh.stat();
      if (!again.isFile() || again.size > PLAN_MAX_BYTES) return undefined;
      const buf = Buffer.alloc(Math.min(again.size, PLAN_MAX_BYTES));
      const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
      const text = buf.subarray(0, bytesRead).toString('utf8');
      return text.trim() ? text : undefined;
    } finally {
      await fh.close();
    }
  } catch {
    return undefined;
  }
}

/** Where a session's plans may be: Claude's config directories (`d.claudeDirs`, else ~/.claude) and the session's own. */
function planDirs(card: SessionCard, d: ActionDeps): string[] {
  const own = configDirOfTranscript(card.transcriptPath);
  return [...new Set([...(d.claudeDirs?.length ? d.claudeDirs : [join(homedir(), '.claude')]), ...(own ? [own] : [])])];
}

/**
 * One action at a time in a pane (an answer, a key, a reply, clearing the prompt), whichever page or client sends it,
 * so their keys never interleave. A second one waits for the first: for a whole answer (up to PANE_ANSWER_WAIT_MS),
 * else up to PANE_WAIT_MS, then gets 409. A key that waited on an answer is not pressed (409): it was meant for the
 * question the answer just closed, and Esc would interrupt the turn the answer started.
 */
type PaneAction = 'answer' | 'key' | 'send';
const paneBusy = new Map<string, { run: Promise<unknown>; kind: PaneAction }>();
export const PANE_WAIT_MS = 1500;
export const PANE_ANSWER_WAIT_MS = 30_000;
/**
 * With `d.answersDir`, the action also holds the pane's lock there (`withPaneLock`), which other daemons and the Claude
 * Board take too; it waits for it as long as for an action of this process, and a lock still held then is 409 too.
 */
async function onePerPane<T>(server: string, target: string, title: string, kind: PaneAction, d: ActionDeps, fn: () => Promise<ActionResult<T>>): Promise<ActionResult<T>> {
  const key = `${server}\n${target}`;
  const start = Date.now();
  const busyFail = () => fail(409, 'blocked', `DevDesk is still answering or typing in "${title}": try again in a moment.`);
  let afterAnswer = false;
  while (paneBusy.has(key)) {
    const busy = paneBusy.get(key)!;
    afterAnswer ||= busy.kind === 'answer';
    const left = start + (busy.kind === 'answer' ? PANE_ANSWER_WAIT_MS : PANE_WAIT_MS) - Date.now();
    if (left <= 0) return busyFail();
    await Promise.race([busy.run.catch(() => undefined), new Promise((r) => setTimeout(r, left))]);
  }
  if (afterAnswer && kind === 'key') return fail(409, 'blocked', `Your answer to Claude's question in "${title}" went first, so the key was not pressed.`);
  const dir = d.answersDir;
  const run = dir
    ? withPaneLock(dir, server, target, fn, kind === 'answer' ? PANE_ANSWER_WAIT_MS : PANE_WAIT_MS).catch((err: unknown) => {
        if (err instanceof FileLockBusy) return busyFail();
        throw err;
      })
    : fn();
  const entry = { run, kind };
  paneBusy.set(key, entry);
  try {
    return await run;
  } finally {
    if (paneBusy.get(key) === entry) paneBusy.delete(key);
  }
}

/** What the card's hook record says about the call its open dialog is about, for `answerSheet`. */
const sheetHints = (card: SessionCard): SheetHints => ({ toolUseId: card.waitToolUseId, suggestions: card.waitSuggestions });

/** The card's newest open wait, for `matchRequest`; undefined when its hook record says it waits on nothing. */
const recordWait = (card: SessionCard): RecordWait | undefined =>
  card.state === 'waiting' && card.waitKind ? { toolUseId: card.waitToolUseId, toolName: card.waitToolName, agentId: card.waitAgentId } : undefined;

/** `mark` ends each step it takes (`turns`, `pane`), for the daemon's request timings. */
export async function sessionDetail(card: SessionCard, o: WebView & { server: string }, d: ActionDeps, mark?: (step: string) => void): Promise<ActionResult<SessionDetail>> {
  const { turns, pending, meta } = card.transcriptPath ? await detailTail(card.transcriptPath) : { turns: [], pending: [], meta: {} };
  mark?.('turns');
  const detail: SessionDetail = { card: toWebCard(card, o), turns, screen: [], prompt: NO_SCREEN, ended: claudeGone(card), ...(card.featureDir ? { dir: card.featureDir } : {}) };
  if (Object.keys(meta).length) detail.meta = meta;
  const target = paneTarget(card);
  if (!target) return { status: 200, body: { ...detail, ended: true } };
  try {
    const { capture, screen, dialogOpen } = await paneScreen(card, d.tmux(o.server), target, d, mark);
    detail.screen = ansiToSpans(capture);
    detail.prompt = { ...screen, dialog: dialogOpen && !screen.exited && !screen.inMode };
    let dialog = detail.prompt.dialog ? parseDialog(capture) : undefined;
    const sheet = dialog ? answerSheet(pending, dialog, await readPlan(pending, planDirs(card, d)), sheetHints(card)) : undefined;
    // Starting up, Claude's welcome screen shows no prompt box yet (and lists of its own): no dialog but a known one.
    if (detail.prompt.dialog && startingUp(card, o.now) && !(dialog && knownDialog(dialog, sheet))) {
      detail.prompt = { ...detail.prompt, dialog: false };
      dialog = undefined;
    } else if (sheet) detail.sheet = sheet;
    const numbered = dialog?.options.filter((x) => x.n !== undefined).length;
    if (numbered) detail.choices = numbered;
    detail.ended ||= screen.exited;
    // The screen wins whenever its status line shows the mode: Shift+Tab changes the mode and fires no hook, so the
    // hook record can be behind. While a dialog covers the status line, or a frame is half drawn, the mode the hooks
    // last reported stands in.
    const screenMode = detail.prompt.dialog ? undefined : claudeMode(capture);
    const mode = screenMode ?? claudeModeOf(card.permissionMode);
    if (mode) {
      detail.mode = mode;
      detail.modeFrom = screenMode ? 'screen' : 'hook';
    }
    const pct = screenContextPct(capture);
    if (pct !== undefined) detail.meta = { ...detail.meta, contextPct: pct };
    const progress = workProgress(card, claudeSpinner(capture), o.now);
    if (progress) detail.progress = progress;
  } catch (err) {
    if (!tmuxTargetGone((err as Error).message)) return tmuxFailed(err);
    detail.ended = true;
  }
  return { status: 200, body: detail };
}

/**
 * claudeGone / no pane -> 410; the pane's screen (with Claude's own report); exited -> 410; replyBlocker -> 409 (a
 * plain reply may go while Claude works: Claude Code queues it, and the answer says `queued`); typeIntoPane with its
 * line breaks kept (one bracketed paste, then Enter), the pane read again before Enter: a dialog open then -> 409 and
 * no Enter; tmuxTargetGone -> 410; other tmux error -> 502.
 */
export async function sendText(card: SessionCard, text: string, server: string, d: ActionDeps): Promise<ActionResult<OkResponse>> {
  const target = paneTarget(card);
  if (!target || claudeGone(card)) return ended();
  return onePerPane(server, target, sessionTitle(card), 'send', d, () => sendTextNow(card, text, server, d));
}

async function sendTextNow(card: SessionCard, text: string, server: string, d: ActionDeps): Promise<ActionResult<OkResponse>> {
  const target = paneTarget(card);
  if (!target || claudeGone(card)) return ended();
  if (!typedLine(text)) return fail(400, 'bad-request', 'There is nothing to send.');
  const tmux = d.tmux(server);
  let queued = false;
  try {
    const { screen } = await paneScreen(card, tmux, target, d);
    if (screen.exited) return ended();
    const blocker = replyBlocker(card, text, screen);
    if (blocker) return fail(409, 'blocked', blocker);
    queued = claudeWorking(card, screen);
    // A question or dialog that opened while the paste settled would take the Enter as its answer: no Enter then.
    const sent = await typeIntoPane(tmux, target, text, {
      tmpDir: d.tmpDir,
      settleMs: d.settleMs ?? DEFAULT_PASTE_SETTLE_MS,
      multiline: true,
      beforeSubmit: async () => !(await paneScreen(card, tmux, target, d)).dialogOpen,
    });
    if (!sent) {
      return fail(
        409,
        'blocked',
        `A question opened in "${sessionTitle(card)}" before your reply was sent: it is typed at Claude's prompt, not sent. Answer the question, then send your reply again (clear what is typed first).`,
      );
    }
  } catch (err) {
    return tmuxTargetGone((err as Error).message) ? ended() : tmuxFailed(err);
  }
  return { status: 200, body: queued ? { ok: true, queued: true } : { ok: true } };
}

/** How many times `clear` deletes a line of Claude's prompt before it gives up; a long paste shows as one line. */
export const CLEAR_ROUNDS = 40;

/**
 * No pane / claudeGone -> 410; a bad key -> 400; Escape goes at once (to interrupt, or to close a dialog). The others
 * read the pane first: a dialog key (a digit, an arrow, Enter) with no dialog open -> 409, so a tap that comes after the
 * dialog closed never types into Claude's prompt, except an arrow from the Keys tray (`o.tray`), meant for the prompt
 * too (↑ ↓ go through earlier prompts, ← → move the cursor); copy mode -> 409. Tab and Shift+Tab (`BTab`, which
 * changes the permission mode) go to whatever shows. Ctrl+C (`C-c`) interrupts Claude, closes a dialog or clears what is
 * typed, but at Claude's empty prompt, idle, it only starts to exit Claude (a second one exits): 409 there. `clear`
 * deletes what is typed at Claude's prompt, line by line (`clearLineArgs`), until the prompt is empty (409 with a
 * dialog open, or when it stays typed); tmuxTargetGone -> 410.
 */
export async function pressKey(card: SessionCard, key: WebKey, server: string, d: ActionDeps, o: { tray?: boolean } = {}): Promise<ActionResult<OkResponse>> {
  const target = paneTarget(card);
  if (!target || claudeGone(card)) return ended();
  return onePerPane(server, target, sessionTitle(card), 'key', d, () => pressKeyNow(card, key, server, d, o.tray === true));
}

async function pressKeyNow(card: SessionCard, key: WebKey, server: string, d: ActionDeps, tray: boolean): Promise<ActionResult<OkResponse>> {
  const target = paneTarget(card);
  if (!target || claudeGone(card)) return ended();
  let args: string[] | undefined;
  try {
    args = key === 'clear' ? undefined : keyArgs(target, key);
  } catch (err) {
    return fail(400, 'bad-request', (err as Error).message);
  }
  const tmux = d.tmux(server);
  const title = sessionTitle(card);
  try {
    if (key !== 'Escape') {
      const { screen, dialogOpen } = await paneScreen(card, tmux, target, d);
      if (screen.exited) return ended();
      if (screen.inMode) return fail(409, 'blocked', `"${title}" is scrolled back (tmux copy mode): leave it (q or Escape in its terminal), then try again.`);
      const forPrompt = tray && TRAY_KEYS.includes(key);
      if (DIALOG_KEYS.has(key) && !dialogOpen && !forPrompt) return fail(409, 'blocked', `No question or dialog is open in "${title}" any more, so ${KEY_NAMES[key] ?? key} was not pressed.`);
      if (key === 'C-c' && !dialogOpen && screen.empty && !claudeWorking(card, screen)) {
        return fail(409, 'blocked', `Claude's prompt in "${title}" is empty and Claude is not working, where Ctrl+C only starts to exit Claude, so it was not pressed.`);
      }
      if (key === 'clear') return await clearPrompt(card, tmux, target, d, screen.empty, dialogOpen);
    }
    await tmux(args!);
  } catch (err) {
    return tmuxTargetGone((err as Error).message) ? ended() : tmuxFailed(err);
  }
  return { status: 200, body: { ok: true } };
}

const KEY_NAMES: Partial<Record<WebKey, string>> = { Enter: 'Enter', Up: '↑', Down: '↓', Left: '←', Right: '→', Tab: 'Tab', BTab: 'Shift+Tab', 'C-c': 'Ctrl+C' };

/** The keys the answer driver presses (`driveAnswer`), as tmux names them. */
const ANSWER_KEYS = new Set(['1', '2', '3', '4', '5', '6', '7', '8', '9', 'Up', 'Down', 'Left', 'Right', 'Enter']);

/**
 * Answers the open question or dialog as the page's answer sheet asks (`driveAnswer`): one key at a time, the pane read
 * again after each, through to the dialog closing. No pane / claudeGone / exited -> 410; copy mode -> 409; no dialog
 * open, or a screen that is not as the step expects -> 409 saying what it shows (what was pressed until then stays
 * pressed: the user finishes on the Screen tab); tmuxTargetGone -> 410; other tmux error -> 502.
 */
export async function answerSession(card: SessionCard, req: AnswerRequest, server: string, d: ActionDeps, o: AnswerOptions = {}): Promise<ActionResult<OkResponse>> {
  const target = paneTarget(card);
  if (!target || claudeGone(card)) return ended();
  const tmux = d.tmux(server);
  const title = sessionTitle(card);
  return onePerPane(server, target, title, 'answer', d, () => answerNow(card, req, target, tmux, title, d, o));
}

export interface AnswerOptions {
  timeoutMs?: number;
  resultWaitMs?: number;
  /** HOOK_PICKUP_MS and HOOK_CLOSE_MS, shorter in tests. */
  hookPickupMs?: number;
  hookCloseMs?: number;
  /** Who answers (the proxy's user), for the claim. */
  user?: string;
}

/** The session id the card's answer files go under (`answers/<sid>/`), when it has one fit for a folder name. */
const claimSid = (card: SessionCard): string | undefined => (card.sessionId && /^[A-Za-z0-9_-]{1,128}$/.test(card.sessionId) ? card.sessionId : undefined);

/** A claim as `AnsweredInfo`, `self` when the tab that sent `req` made it. */
const claimInfo = (c: Claim, req: AnswerRequest): AnsweredInfo => ({
  by: c.by,
  via: c.via,
  at: c.doneAt ?? c.at,
  ...(req.clientId && c.clientId === req.clientId ? { self: true as const } : {}),
});

/**
 * Who answered the sheet `req` was meant for, now that it is no longer the one open (`now`, the sheet open now, if
 * any): its claim, when one is done or still being answered (not `claimStale`), else, for a sheet about a tool call
 * (`t-` claim key), the session's terminal when the transcript's end (`lines`) has the call's result or no longer has it
 * waiting. Undefined when neither tells (the question changed for another reason).
 */
export async function answeredElsewhere(card: SessionCard, req: AnswerRequest, now: AnswerSheet | undefined, lines: readonly string[], dir: string | undefined, at = Date.now()): Promise<AnsweredInfo | undefined> {
  const key = claimKey(req.sheet);
  const sid = claimSid(card);
  if (dir && sid) {
    const c = await readClaim(dir, sid, key).catch(() => undefined);
    if (c && !claimStale(c, at)) return claimInfo(c, req);
  }
  const tool = claimToolId(key);
  // The same call is still asked about (a new call joined it, or its screen was redrawn): not answered.
  if (!tool || !lines.length || (now && claimKey(now) === key)) return undefined;
  if (toolResultOf(lines, tool) || !pendingTools(lines).some((t) => t.id === tool)) return { by: 'terminal', at };
  return undefined;
}

/**
 * Whether the choice `req` picks is marked `confirm` on sheet `s` (it grants more than this once): a permission
 * prompt's row, or the choice of a one-tap question (one question, one choice, no text of your own).
 */
function picksRisky(s: AnswerSheet, req: AnswerRequest): boolean {
  if (s.kind === 'dialog' && req.kind === 'dialog') return s.options[req.choice]?.confirm === true;
  if (s.kind !== 'question' || req.kind !== 'question' || s.questions.length !== 1 || req.answers.length !== 1) return false;
  const [q, a] = [s.questions[0], req.answers[0]];
  return !q.multiSelect && a.choices.length === 1 && !a.text && q.options[a.choices[0]]?.confirm === true;
}

/** How long an answer waits for its tool result in the transcript, to check what Claude Code made of it. */
export const RESULT_WAIT_MS = 1200;

/**
 * Why the transcript says the answer was not taken (Claude Code recorded the questions declined, or the plan
 * rejected when it was approved), from tool call `tool`'s result; undefined when it was taken, or no result showed
 * within `waitMs`.
 */
export async function notTaken(path: string, tool: string, req: AnswerRequest, waitMs: number): Promise<string | undefined> {
  const end = Date.now() + waitMs;
  for (;;) {
    const tail = await readTail(path, DETAIL_TAIL_BYTES);
    const lines = tail?.lines ?? [];
    const result = toolResultOf(lines, tool);
    if (result) {
      const name = req.kind === 'plan' ? 'ExitPlanMode' : 'AskUserQuestion';
      const said = answerText(name, result, result.extra) ?? 'its tool reported an error';
      // A plan sent back with what to change, or questions you chose to chat about, end in an error by design.
      const byDesign = (req.kind === 'plan' && !!req.text) || req.kind === 'chat';
      return result.is_error === true && !byDesign ? said : undefined;
    }
    if (Date.now() >= end) return undefined;
    await new Promise((r) => setTimeout(r, 150));
  }
}

/** How long an answer through the hook waits for the hook to take it (its settle file) before it presses keys instead. */
export const HOOK_PICKUP_MS = 2000;
/** How long an answer the hook took waits for the dialog to close before it says Claude did not take it. */
export const HOOK_CLOSE_MS = 4000;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * The answer, step by step: the pane's screen (exited -> 410, copy mode -> 409); the sheet open now, rebuilt from the
 * screen and the transcript; when it is not the one answered, who answered it (`answeredElsewhere`: 409 `answered`),
 * else 409 "changed"; a choice marked `confirm` without the second tap's `confirmed` (from a page that sends
 * `clientId`) -> 400; with answer hooks on (`d.hookAnswers`), the hook request the sheet is about and the decision it
 * would print (`matchRequest`, `hookDecision`), the sheet read once more; the sheet's claim (lost -> 409 `answered`),
 * naming the request and the decision when there is one. Then either the hook prints it (`answerByHook`) or the keys
 * go (`driveAnswer`), and what Claude Code made of the answer is checked (`notTaken`). The claim is done once the
 * dialog closed, and released when the answer failed with the dialog still open, so another tap can answer it.
 */
async function answerNow(card: SessionCard, req: AnswerRequest, target: string, tmux: TmuxRunner, title: string, d: ActionDeps, o: AnswerOptions): Promise<ActionResult<OkResponse>> {
  const sid = claimSid(card);
  const dir = sid ? d.answersDir : undefined;
  let held: { key: string; token: string } | undefined;
  /** Ends the claim held: done when the dialog closed (the sheet is gone either way), else released. */
  const settle = async (closed: boolean) => {
    if (!held || !dir || !sid) return;
    const { key, token } = held;
    held = undefined;
    if (closed) await finishClaim(dir, sid, key, token, { state: 'done', doneAt: Date.now() }).catch(() => undefined);
    else await releaseClaim(dir, sid, key, token).catch(() => undefined);
  };
  const dialogClosed = async () => {
    try {
      const r = await paneScreen(card, tmux, target, d);
      return !r.dialogOpen || r.screen.exited;
    } catch {
      return false;
    }
  };
  /** The pane and, while a dialog is open, the sheet it makes with the transcript, as the page's detail builds it. */
  const sheetNow = async () => {
    const read = await paneScreen(card, tmux, target, d);
    if (read.screen.exited || read.screen.inMode || !read.dialogOpen) return { read };
    const tail = card.transcriptPath ? await detailTail(card.transcriptPath) : { pending: [] as PendingTool[], version: undefined };
    const dialog = parseDialog(read.capture);
    const sheet = answerSheet(tail.pending, dialog, await readPlan(tail.pending, planDirs(card, d)), sheetHints(card));
    return { read, dialog, sheet, pending: tail.pending, version: tail.version };
  };
  /** Who answered first, when the sheet answered is not the one open now (`now`). */
  const elsewhere = async (now: AnswerSheet | undefined) => {
    const lines = card.transcriptPath ? ((await readTail(card.transcriptPath, DETAIL_TAIL_BYTES))?.lines ?? []) : [];
    return answeredElsewhere(card, req, now, lines, dir);
  };
  /** 409 for an answer to a sheet that is not the one open (`now`): who answered it, else that it changed. */
  const notOpen = async (now: AnswerSheet | undefined) => {
    const info = await elsewhere(now);
    if (info) return answeredFail(info);
    return fail(409, 'blocked', `The question changed before your answer was sent, so nothing was answered. Look at it again${now ? '' : ' on the Screen tab'}.`);
  };
  const logRoute = (route: 'hook' | 'keys' | 'hook->keys') => d.log?.(`answer ${card.id} via ${route}`);
  try {
    const first = await sheetNow();
    if (first.read.screen.exited) return ended();
    if (first.read.screen.inMode) return fail(409, 'blocked', `"${title}" is scrolled back (tmux copy mode): leave it (q or Escape in its terminal), then try again.`);
    if (!first.read.dialogOpen || !first.dialog) {
      const info = await elsewhere(undefined);
      return info ? answeredFail(info) : fail(409, 'blocked', `No question or dialog is open in "${title}" any more, so nothing was answered.`);
    }
    // The sheet as the screen and the transcript make it now must be the one answered: another prompt with the same
    // choices (the desktop answered the first) is never answered with what was meant for the first.
    const { dialog, pending } = first;
    const now = first.sheet;
    if (!now || now.key !== req.sheet) return notOpen(now);
    // A page that names its tab sends the second tap of a risky choice as `confirmed`; one loaded before that never does.
    if (req.clientId && req.confirmed !== true && picksRisky(now, req)) return fail(400, 'bad-request', 'Tap again to confirm.');
    let hook: { nonce: string; decision: HookDecision } | undefined;
    if (dir && sid && d.hookAnswers) {
      const requests = await readHookRequests(dir, sid, Date.now(), processAlive, card.turnStartedAt);
      const request = requests.length ? matchRequest(now, dialog, requests, recordWait(card)) : undefined;
      const made = request ? hookDecision(now, request, req, first.version) : undefined;
      if (request && made && 'decision' in made) {
        // Finding the request took a moment: the sheet must still be the one answered.
        const again = await sheetNow();
        if (again.read.screen.exited) return ended();
        if (!again.read.dialogOpen || !again.sheet || again.sheet.key !== req.sheet) return notOpen(again.sheet);
        hook = { nonce: request.nonce, decision: made.decision };
      }
    }
    if (dir && sid) {
      const key = claimKey(now);
      const got = await claim(
        dir,
        sid,
        key,
        {
          state: 'answering',
          by: 'web',
          via: hook ? 'hook' : 'keys',
          ...(o.user !== undefined ? { user: o.user } : {}),
          ...(req.clientId ? { clientId: req.clientId } : {}),
          ...(req.msgId ? { msgId: req.msgId } : {}),
          ...(hook ? { nonce: hook.nonce, decision: hook.decision } : {}),
        },
        // Under the pane's lock, a sheet open again after an answer by keys closed it is a new one.
        { replaceDone: true },
      );
      if (!got.won) return answeredFail(got.claim ? claimInfo(got.claim, req) : { by: 'web', at: Date.now() });
      held = { key, token: got.token };
    }
    if (hook && held && dir && sid) {
      const taken = await hookTakes(dir, sid, hook.nonce, o.hookPickupMs ?? HOOK_PICKUP_MS);
      if (taken) {
        logRoute('hook');
        // The hook printed the decision: never keys after that, which would answer whatever opens next.
        const end = Date.now() + (o.hookCloseMs ?? HOOK_CLOSE_MS);
        let closed = false;
        for (;;) {
          const r = await sheetNow().catch(() => undefined);
          if (r && (r.read.screen.exited || !r.read.dialogOpen || !r.sheet || r.sheet.key !== req.sheet)) {
            closed = true;
            break;
          }
          if (Date.now() >= end) break;
          await sleep(150);
        }
        if (!closed) {
          await settle(false);
          return fail(409, 'blocked', 'Claude did not take the answer; finish on the Screen tab.');
        }
        const tool = req.kind === 'dialog' ? undefined : req.tool;
        const refused = tool && card.transcriptPath ? await notTaken(card.transcriptPath, tool, req, o.resultWaitMs ?? RESULT_WAIT_MS) : undefined;
        if (refused) {
          await settle(false);
          return fail(409, 'blocked', `Claude did not take the answer: ${refused}`);
        }
        await settle(true);
        return { status: 200, body: { ok: true } };
      }
      // Withdrawn (by this daemon, as the hook did not take it in time, or by the hook, which refused the decision): keys.
      await finishClaim(dir, sid, held.key, held.token, { via: 'keys', nonce: undefined, decision: undefined }).catch(() => undefined);
      logRoute('hook->keys');
    } else logRoute('keys');
    const io: AnswerIo = {
      read: async () => {
        const r = await paneScreen(card, tmux, target, d);
        const closed = !r.dialogOpen || r.screen.exited;
        return closed ? { closed } : { closed, dialog: parseDialog(r.capture) };
      },
      key: async (k) => {
        if (!ANSWER_KEYS.has(k)) throw new Error(`not a key the answer driver presses: ${k}`);
        await tmux(['send-keys', '-t', target, k]);
      },
      paste: async (text) => {
        // The text goes where the cursor is; the driver presses Enter itself once the row shows it.
        await typeIntoPane(tmux, target, text, { tmpDir: d.tmpDir, settleMs: d.settleMs ?? DEFAULT_PASTE_SETTLE_MS, multiline: true, beforeSubmit: async () => false });
      },
      sleep,
    };
    const done = await driveAnswer(req, pending ?? [], io, { timeoutMs: o.timeoutMs ?? ANSWER_TIMEOUT_MS, ...(now.kind !== 'question' ? { screen: screenHash(dialog) } : {}) });
    if (!done.ok) {
      await settle(await dialogClosed());
      return fail(409, 'blocked', done.error);
    }
    await settle(true);
    // What Claude Code made of it: a question or a plan's tool result, when it shows within RESULT_WAIT_MS.
    const tool = req.kind === 'dialog' ? undefined : req.tool;
    const refused = tool && card.transcriptPath ? await notTaken(card.transcriptPath, tool, req, o.resultWaitMs ?? RESULT_WAIT_MS) : undefined;
    if (refused) return fail(409, 'blocked', `Claude did not take the answer: ${refused}`);
  } catch (err) {
    await settle(await dialogClosed());
    return tmuxTargetGone((err as Error).message) ? ended() : tmuxFailed(err);
  }
  return { status: 200, body: { ok: true } };
}

/**
 * Whether the answer hook takes the decision of the claim on its request `nonce`: it says `taken` in the request's
 * settle file within `pickupMs` (polled every 50 ms). When it has not, this daemon writes `withdrawn` there first (the
 * file is made with O_EXCL, so the hook can no longer print), and the answer goes by keys; when the hook made the file
 * in the meantime, what it says decides. A file the hook made but has not written yet counts as `taken` after a second:
 * keys must never follow a decision the hook may have printed.
 */
async function hookTakes(dir: string, sid: string, nonce: string, pickupMs: number): Promise<boolean> {
  const end = Date.now() + pickupMs;
  for (;;) {
    const s = await readSettle(dir, sid, nonce);
    if (s) return s === 'taken';
    if (Date.now() >= end) break;
    await sleep(50);
  }
  if (await createSettle(dir, sid, nonce, 'withdrawn')) return false;
  const written = Date.now() + 1000;
  for (;;) {
    const s = await readSettle(dir, sid, nonce);
    if (s) return s === 'taken';
    if (Date.now() >= written) return true;
    await sleep(50);
  }
}

async function clearPrompt(card: SessionCard, tmux: TmuxRunner, target: string, d: ActionDeps, empty: boolean, dialogOpen: boolean): Promise<ActionResult<OkResponse>> {
  const title = sessionTitle(card);
  if (dialogOpen) return fail(409, 'blocked', `A question or dialog is open in "${title}": answer it with the keys instead.`);
  for (let round = 0; !empty; round++) {
    if (round === CLEAR_ROUNDS) return fail(409, 'blocked', `DevDesk could not clear what is typed at "${title}"'s prompt: clear it in the session's terminal.`);
    await tmux(clearLineArgs(target));
    const read = await paneScreen(card, tmux, target, d);
    if (read.dialogOpen || read.screen.exited) break;
    empty = read.screen.empty;
  }
  return { status: 200, body: { ok: true } };
}

/** The feature `dir` is (its dir, or its realDir), if it is one of `features`. */
export function featureOf(dir: string, features: readonly Feature[]): Feature | undefined {
  return features.find((f) => f.dir === dir || (f.realDir !== undefined && f.realDir === dir));
}

/**
 * Starts Claude in a new detached tmux session in one of `features` (`req.dir` must be its dir, or its realDir: else
 * 400), named after the feature (`cc-main`, then `cc-main-2`, … past `existing`), on cfg.tmux.server, as the Claude
 * view starts one (`newSessionShell` in claudeSessions.ts): DevDesk's environment and the session's launch tags, its
 * tmux options, and Claude as `cfg.claude` says (`claudeLaunchCommand`: the Claude account, the Program Status relay)
 * in the mode, with the model and effort chosen (only what `models`, the model pill's rows, and the configured modes
 * offer: else 400); the prompt, when given, as Claude's first prompt.
 */
export async function startSession(
  req: NewSessionRequest,
  features: readonly Feature[],
  existing: readonly string[],
  cfg: Pick<DaemonConfig, 'tmux' | 'claude'>,
  d: ActionDeps,
  models: readonly WebModel[] = webModels(cfg.claude, undefined),
): Promise<ActionResult<NewSessionResponse>> {
  const feature = featureOf(req.dir, features);
  if (!feature) return fail(400, 'bad-request', 'Sessions can only start in one of the listed folders.');
  const launch = launchArgs(req, cfg.claude, models);
  if ('error' in launch) return fail(400, 'bad-request', launch.error);
  let name = nextSessionName(sessionName(feature), existing);
  const server = cfg.tmux.server;
  const shell = claudeLaunchCommand({ ...cfg.claude, modeArgs: launch.args }, req.prompt ? promptArg(req.prompt) : '');
  const env = { ...cfg.tmux.env, ...launchTags(name, server) };
  const run = tmuxStartCommand(shell, d.tmpDir);
  // Two starts at once pick the same name from the same list: the second takes the next free one.
  const taken = [...existing];
  for (let tries = 0; ; tries++) {
    try {
      await d.tmux(server)(attachArgs(name, feature.dir, run, { ...env, ...launchTags(name, server) }, cfg.tmux.options, true));
      break;
    } catch (err) {
      if (tries >= 4 || !/duplicate session/i.test((err as Error).message)) return tmuxFailed(err);
      taken.push(name);
      name = nextSessionName(sessionName(feature), taken);
    }
  }
  return { status: 201, body: { tmuxSession: name, server: cfg.tmux.server } };
}

/**
 * Ends a running session as End in the Claude view does (`killSession` in sessionsCommands.ts): kills its tmux session
 * (`kill-session -t =<name>`) on its server, so Claude stops whatever it is doing and its terminal closes. The
 * conversation stays on disk, so the session can be resumed. A parked session, or one outside tmux -> 409; a tmux
 * session already gone -> 410; another tmux error -> 502.
 */
export async function endSession(card: SessionCard, server: string, d: ActionDeps): Promise<ActionResult<OkResponse>> {
  if (card.state === 'parked') return fail(409, 'blocked', `"${sessionTitle(card)}" is not running.`);
  if (!card.tmuxSession) return fail(409, 'blocked', `"${sessionTitle(card)}" does not run in a tmux session, so DevDesk cannot end it: end it where it runs.`);
  try {
    await d.tmux(server)(killSessionArgs(card.tmuxSession));
  } catch (err) {
    return tmuxTargetGone((err as Error).message) ? ended() : tmuxFailed(err);
  }
  return { status: 200, body: { ok: true } };
}

/** What resuming a parked session looks at: the cards as just read, Claude's registries, and the tmux session names. */
export interface ResumeContext {
  cards: readonly SessionCard[];
  registry: readonly RegistryEntry[];
  /** tmux session names on cfg.tmux.server. */
  existing: readonly string[];
  features: readonly Feature[];
  /** existsSync */
  exists: (dir: string) => boolean;
  /** processAlive */
  alive: (pid: number) => boolean;
}

/**
 * Resumes a parked session as the Claude view does when you open one (`resumeSession` in sessionsCommands.ts):
 * `claude --resume <id>` (same session id) in the Claude account its transcript is in, in its tmux pane when Claude
 * exited to a shell there, else in the DevDesk tmux session it had when still free, else in a new one named after its
 * worktree. A session that runs (here, or the conversation in a DevDesk tmux session) gives its id instead; one running
 * outside DevDesk's tmux sessions, or whose folder is gone, 409; an unknown conversation 400.
 */
export async function resumeSession(
  card: SessionCard,
  ctx: ResumeContext,
  cfg: Pick<DaemonConfig, 'tmux' | 'claude'>,
  d: ActionDeps,
): Promise<ActionResult<ResumeResponse>> {
  if (card.state !== 'parked') return { status: 200, body: { id: card.id } };
  const id = card.sessionId;
  const cwd = card.cwd;
  if (!isSessionId(id) || !cwd) return fail(400, 'bad-request', 'DevDesk does not know which conversation this session had, so it cannot resume it.');
  if (!ctx.exists(cwd)) return fail(409, 'blocked', `Cannot resume this Claude session: its folder ${cwd} is gone.`);
  const copy = runningCopy(ctx.cards, ctx.registry, id, ctx.alive);
  if (copy === 'elsewhere') {
    return fail(409, 'blocked', "This Claude conversation is already running outside DevDesk's tmux sessions, so DevDesk does not resume it again.");
  }
  if (copy) return { status: 200, body: { id: copy.id } };
  // Without the accounts (a config from an older extension, or a daemon started by hand), the default account's env:
  // telling Claude's own directory apart from another account's needs the ambient one.
  const ambient = cfg.claude.ambientConfigDir;
  const account = ambient ? accountOfTranscript(cfg.claude.accounts ?? [], card.transcriptPath, ambient) : undefined;
  const command = claudeLaunchCommand({ ...cfg.claude, ...(account ? { env: accountEnv(account) } : {}) }, resumeArgs(id));
  const run = tmuxStartCommand(command, d.tmpDir);
  if (card.tmuxSession && card.tmuxPane) {
    try {
      // The pane runs only the shell Claude exited to: run Claude there again, so a terminal open on it follows.
      await d.tmux(card.tmuxServer ?? cfg.tmux.server)(['respawn-pane', '-k', '-t', card.tmuxPane, '-c', cwd, run]);
      return { status: 201, body: { id } };
    } catch {
      // Gone meanwhile: a new tmux session below.
    }
  }
  const server = cfg.tmux.server;
  const former = card.formerTmuxSession;
  const feature = ctx.features.find((f) => f.dir === card.featureDir);
  const name =
    former?.startsWith('cc-') && card.formerTmuxServer === server && !ctx.existing.includes(former)
      ? former
      : nextSessionName(feature ? sessionName(feature) : 'cc-resumed', ctx.existing);
  try {
    await d.tmux(server)(attachArgs(name, cwd, run, { ...cfg.tmux.env, ...launchTags(name, server) }, cfg.tmux.options, true));
  } catch (err) {
    return tmuxFailed(err);
  }
  return { status: 201, body: { id } };
}
