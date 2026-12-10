import type { PermissionOptionKind } from '../acp';
import type { SessionState } from '../sessions';
import type { StateLook } from '../stateLooks';
import type { ClaudeMode } from './claudeMode';
import type { TermOp } from './terminal';

/**
 * The web access JSON API, shared by the daemon (`src/web`) and the page (`src/web/page`). Only `WEB_KEYS`, `DIALOG_KEYS` and `TRAY_KEYS` are values,
 * so the page can import this file without pulling in Node code.
 */

export type WebTone = 'yellow' | 'orange' | 'red' | 'blue' | 'green' | 'purple' | 'dim';
/**
 * The inbox's groups, in this order (`webGroup` in cards.ts): waiting (a question, plan or permission is open, or the
 * turn failed: Claude waits for you), working, unread (a finished turn you have not opened since), earlier (read, idle),
 * parked (no longer running: opening one resumes it).
 */
export type WebGroup = 'waiting' | 'working' | 'unread' | 'earlier' | 'parked';

export interface WebCard {
  /** SessionCard.id (session id, or tmux:<server>:<pane|session>); URL-encode it in paths. */
  id: string;
  /** webTitle(card): the session's name, else its first prompt; it stays while the conversation goes on. */
  title: string;
  state: SessionState;
  /** stateLook(card, { now, stuckMs }) */
  look: StateLook;
  /** LOOKS[look].label */
  label: string;
  /** LOOKS[look].glyph */
  glyph: string;
  /** First class of LOOKS[look].glyphClass ('blue spin' -> 'blue'); 'dim' when none. */
  tone: WebTone;
  /** glyphClass contains 'spin'. */
  spin: boolean;
  /** featureName */
  feature?: string;
  /** askSummary || liveStatus || detail, oneLine'd, truncated to 200. */
  line: string;
  /** The latest prompt (one line, at most 200), when it is not the title. */
  prompt?: string;
  group: WebGroup;
  updatedAt?: number;
  /** timeAgo(updatedAt, now) */
  ago: string;
  /** tmuxPane: the page follows a card whose id changes (tmux:… -> session id). */
  pane?: string;
  tmuxSession?: string;
  /** !!paneTarget(card) && !claudeGone(card) */
  canSend: boolean;
  /** It runs in a tmux session, which End ends (POST api/sessions/<id>/end), as End in the Claude view does. */
  canEnd?: true;
  /** When the hooks saw the turn under way start (ms); absent when unknown. */
  turnStartedAt?: number;
  /** A parked session with a known conversation: opening it resumes it (POST api/sessions/<id>/resume). */
  resumable?: true;
  /** The root of the project it works in (projectOf); absent when it works in none of them. */
  project?: string;
  /**
   * It started moments ago and no hook has said what it does yet (`startingUp`): its label says STARTING…, its screen
   * counts as a dialog only when one is known for sure, and the page switches no tab for it.
   */
  starting?: true;
}

export interface CardsResponse {
  cards: WebCard[];
  at: number;
}

/**
 * The user's words (a slash command as typed: `/greet Ana`), Claude's text, a tool call, what a command run in Claude
 * Code printed (`/context`), a note of Claude Code's own (`Interrupted`), or what you answered Claude's questions or plan
 * with ('answer', after the tool call: `Which language? → Spanish`, `Plan approved`).
 */
export type TurnKind = 'user' | 'assistant' | 'tool' | 'output' | 'system' | 'answer';
/** A tool call's outcome: running until its result is in the transcript. */
export type ToolState = 'running' | 'done' | 'error';
/** One transcript entry: the user's words, Claude's text, or one line per tool call (`- Bash npm test`). */
export interface Turn {
  kind: TurnKind;
  text: string;
  /** Stable across reads: the transcript line's uuid (with the block's index in an assistant line); absent without one. */
  id?: string;
  /** A tool call's. */
  state?: ToolState;
  /** A prompt's or note's time (ms), from its transcript line. */
  at?: number;
  /** A message sent while Claude worked, taken in during its turn: it starts no turn of its own. */
  queued?: true;
  /** A note's text shown folded under it (the summary of a compacted conversation). */
  detail?: string;
  /** A tool call's: what it works on, the command first (`wc -l src/*.js`), as the status strip shows it. */
  arg?: string;
  /** A tool call's name (`Read`, `Bash`). */
  tool?: string;
  /** A tool call's own description of itself (Bash's `description`), shown under its line. */
  note?: string;
  /** What the call returned, as text: its first TOOL_RESULT_LINES lines (at most TOOL_RESULT_CHARS characters). */
  result?: string;
  /** How many lines the whole result had, when `result` holds fewer. */
  resultLines?: number;
  /** An Edit's or a Write's change, from the call's input: lines starting `-` (removed) or `+` (added), capped. */
  diff?: string[];
  /** How many lines an Edit or Write added and removed (all of them, not only those `diff` holds). */
  added?: number;
  removed?: number;
  /** A user turn's: the `msgId` of the send from this user's page that typed it (core/web/sends.ts). */
  msgId?: string;
}

/** A run of screen text with one style. Colours: 0–255 (xterm palette) or `#rrggbb`. */
export interface Span {
  text: string;
  fg?: number | string;
  bg?: number | string;
  bold?: true;
  dim?: true;
  italic?: true;
  underline?: true;
  inverse?: true;
}
export type ScreenLine = Span[];

/** PromptScreen as JSON (see core/sessionSend.ts). */
export interface ScreenState {
  empty: boolean;
  /** A dialog or menu is open instead of Claude's prompt box (a permission prompt, a choice): it waits for a key. */
  dialog: boolean;
  working: boolean;
  inMode: boolean;
  exited: boolean;
}

export interface SessionDetail {
  card: WebCard;
  /** The last DETAIL_TURNS (40) entries, oldest first. */
  turns: Turn[];
  /** capture-pane -p -e of the pane; [] outside tmux. */
  screen: ScreenLine[];
  prompt: ScreenState;
  /** The pane is gone or Claude exited: the page says "session ended" and goes back. */
  ended: boolean;
  /** The folder the session works in (featureDir), for its reply box's `/` menu (`api/composer?dir=`). */
  dir?: string;
  /** How Claude's turn goes, while its spinner shows or the hooks say it works (see `workProgress`). */
  progress?: WorkProgress;
  /**
   * The open question or dialog as choices to tap (core/web/answerSheet.ts), when the page can answer it with
   * POST api/sessions/<id>/answer; absent when none is open or the screen is not as the sheet expects (the page
   * shows the dialog keys then).
   */
  sheet?: AnswerSheet;
  /** How many numbered rows the open dialog shows (for the dialog keys' digits); absent when none could be read. */
  choices?: number;
  /**
   * Claude's permission mode: from the status line under its prompt (`claudeMode`), else (a dialog covers it) the mode
   * the session's hooks last reported; absent when neither says.
   */
  mode?: ClaudeMode;
  /** Where `mode` came from: the screen, or the hook record. */
  modeFrom?: 'screen' | 'hook';
  /** The model, effort and context the session runs with, as far as its transcript and screen tell (`sessionMeta`). */
  meta?: SessionMeta;
  /**
   * This user's sends that named their tab and themselves and are not in the transcript yet (typed, or queued while
   * Claude works), oldest first. Always present from a daemon that keeps them; [] after it restarts. A page that
   * finds it absent (an older daemon) matches its queued replies by their text.
   */
  pendingSends?: PendingSend[];
}

/** A send the daemon typed and has not found in the transcript yet (`SessionDetail.pendingSends`). */
export interface PendingSend {
  msgId: string;
  clientId: string;
  text: string;
  /** When the daemon took the send (ms). */
  at: number;
}

/**
 * Why the detail stream (GET api/sessions/<id>/events) ended: `busy` (too many open), `not-found` (no such session in
 * scope), `ended` (the session ended), `idle` (nobody acted on it for DETAIL_IDLE_MS).
 */
export interface DetailEnd {
  code: 'busy' | 'not-found' | 'ended' | 'idle';
}

/** What `sessionMeta` (core/web/sessionMeta.ts) reads; each absent when unknown. */
export interface SessionMeta {
  /** `Opus 5.5`, from the model id the last request named. */
  model?: string;
  /** The reasoning effort the last request asked for (`medium`). */
  effort?: string;
  /** How full the context window is (0–100), as Claude's status line under its prompt shows it. */
  contextPct?: number;
  /** How many tokens the last reply's context took, from its usage (when no percentage shows). */
  contextTokens?: number;
}

/** A choice of an answer sheet. */
export interface SheetOption {
  label: string;
  description?: string;
  /** A choice that grants more than this once (auto mode, "don't ask again", bypass permissions): a one-tap sheet asks for a second tap (`riskyChoice`). */
  confirm?: true;
  /** A permission prompt's row, by ACP's kinds, when the hook record names the call it asks about (`rowKinds`). */
  kind?: PermissionOptionKind;
  /** The row's id while it has a kind: `o<index>`. */
  optionId?: string;
}
/** One of an AskUserQuestion's questions, from the tool call's input. */
export interface SheetQuestion {
  question: string;
  header: string;
  multiSelect: boolean;
  options: SheetOption[];
}
/** The tool call a permission prompt asks about, from the transcript: `Bash` and its command, an Edit and its change. */
export interface SheetCall {
  name: string;
  /** The command, the file path, the URL. */
  arg?: string;
  /** A short description (Bash's `description`). */
  note?: string;
  /** An edit's lines, each `-` (removed), `+` (added) or ` ` first; capped. */
  diff?: string[];
}
/**
 * question: AskUserQuestion's questions (from its input); plan: ExitPlanMode's plan, with the choices Claude Code's
 * screen offers (`feedback`: the one that takes what to change); dialog: any other numbered (or cursor) list on the
 * screen, a permission prompt with the tool call it asks about. `key` changes when the sheet does.
 */
export type AnswerSheet =
  /** `noChat`: the question on screen offers no "Chat about this" (Claude Code 2.1.339 and later), so neither does the page. */
  | { kind: 'question'; key: string; tool: string; questions: SheetQuestion[]; noChat?: true }
  | { kind: 'plan'; key: string; tool: string; plan: string; options: SheetOption[]; feedback?: number }
  | { kind: 'dialog'; key: string; title: string; prompt?: string; body: string[]; options: SheetOption[]; call?: SheetCall }
  /** A question or plan whose tool call has not reached the transcript yet: the page waits a moment for it. */
  | { kind: 'wait'; key: string };

/** A question's answer: the options picked (indexes into its options), and/or your own text ("Type something"). */
export interface QuestionAnswer {
  choices: number[];
  text?: string;
}
/**
 * POST api/sessions/<id>/answer: the daemon presses Claude Code's keys for it, step by step, checking the screen after
 * each (409 when it is not as expected). question: every question's answer; chat: "Chat about this"; plan and dialog:
 * the choice (index) with its label as the sheet showed it, and for the plan's feedback choice what to change. Every
 * request names its sheet (`sheet`, its key), so an answer meant for one dialog never answers the next.
 */
export type AnswerRequest = (
  | { kind: 'question'; tool: string; answers: QuestionAnswer[] }
  | { kind: 'chat'; tool: string }
  | { kind: 'plan'; tool: string; choice: number; label: string; text?: string }
  | { kind: 'dialog'; choice: number; label: string }
) & RequestIds & {
  /** The answered sheet's `key`: the daemon refuses the answer when the question or dialog open now has another. */
  sheet: string;
  /** The second tap on a choice marked `confirm`: a page that sends `clientId` must send it for such a choice. */
  confirmed?: true;
};

/** Claude's spinner as core/claudePrompt.ts's `claudeSpinner` reads it; seconds from the hooks' turn start without one. */
export interface WorkProgress {
  verb?: string;
  seconds?: number;
  tokens?: string;
}

export interface WebFolder {
  dir: string;
  name: string;
  isMain: boolean;
  /** The root of the project it belongs to. */
  project: string;
}
/** Project by project (as ProjectsResponse lists them), main first, then the others by name. */
export interface FoldersResponse {
  folders: WebFolder[];
}

export interface WebProject {
  root: string;
  /** projectNames(): the root's folder name. */
  name: string;
  /** The project of the window that ran Start. */
  isDefault: boolean;
}
/** `api/projects`: the daemon's own project first, then the others most recently opened first. */
export interface ProjectsResponse {
  projects: WebProject[];
}

/** POST api/sessions/<id>/read: the page opened the session; `at`, its card's `updatedAt` as shown. */
export interface ReadRequest {
  at?: number;
}

/** 1..MAX_TEXT_BYTES (65536) UTF-8 bytes. */
export interface SendRequest extends RequestIds {
  text: string;
}
/**
 * GET api/sessions/<id>/screen?cols=&rows= is the Screen tab's terminal, an event stream: `hello` (`ScreenHello`, the
 * stream's id, for its input), `size` (`TermSize`, the pane's size, which the page's terminal takes), `data` (`ScreenData`,
 * the pane's output bytes in order, the first one its whole picture), and `end` (`ScreenEnd`) when it closes.
 */
export interface ScreenHello {
  stream: string;
}
export interface TermSize {
  cols: number;
  rows: number;
}
export interface ScreenData {
  /** Bytes, base64. */
  data: string;
}
/** POST api/sessions/<id>/screen/input: what the terminal box typed, batch `seq` of the stream (see core/web/terminal.ts). */
export interface ScreenInputRequest {
  stream: string;
  seq: number;
  ops: TermOp[];
}
/** POST api/sessions/<id>/screen/size: the page's terminal fits this size now. */
export interface ScreenSizeRequest extends TermSize {
  stream: string;
}
/** Why the screen stream ended: `idle` (SCREEN_IDLE_MS without typing), `busy` (too many open), `ended`, or tmux failed. */
export interface ScreenEnd {
  reason: string;
  code: 'idle' | 'busy' | 'ended' | 'failed';
}

/**
 * The keys the page may press, as tmux names them: a dialog's choices, its arrows and Enter (refused while no dialog is
 * open, so a late tap never types into Claude's prompt), Escape (also to interrupt), Tab, Shift+Tab (`BTab`), Ctrl+C
 * (`C-c`), and `clear`, which empties Claude's prompt (what is typed there), not a key of its own.
 */
export const WEB_KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'Enter', 'Escape', 'Up', 'Down', 'Left', 'Right', 'Tab', 'BTab', 'C-c', 'clear'] as const;
export type WebKey = (typeof WEB_KEYS)[number];
/** The keys that answer a dialog: refused when none is open. */
export const DIALOG_KEYS: ReadonlySet<WebKey> = new Set(['1', '2', '3', '4', '5', '6', '7', '8', '9', 'Enter', 'Up', 'Down', 'Left', 'Right']);
/** The Keys tray's keys (next to the reply box's `/`): sent with `tray`, they go to the prompt too, not only to a dialog. */
export const TRAY_KEYS: readonly WebKey[] = ['Escape', 'Up', 'Down', 'Left', 'Right', 'Tab', 'BTab', 'C-c', 'clear'];
/**
 * `tray`: tapped in the Keys tray, where the arrows are meant for whatever shows (a dialog, or Claude's prompt, where
 * ↑ ↓ go through earlier prompts and ← → move the cursor), so they are not refused without a dialog.
 */
export interface KeyRequest extends RequestIds {
  key: WebKey;
  tray?: boolean;
}
/**
 * prompt may be ''; <= MAX_TEXT_BYTES. mode, model and effort as `ComposerResponse` offers them (absent: the default
 * mode, Claude's own model and effort).
 */
export interface NewSessionRequest {
  dir: string;
  prompt: string;
  mode?: string;
  model?: string;
  effort?: string;
}

/** A command the prompt box's `/` menu offers (core/slashCommands.ts's SlashCommand). */
export interface WebCommand {
  name: string;
  description: string;
  argumentHint?: string;
  origin: string;
  aliases?: readonly string[];
  /** core/builtins.ts's categories; absent: a skill or prompt command (F). */
  category?: 'A' | 'B' | 'C' | 'D' | 'E' | 'F';
  hidden?: boolean;
}
/** A row of the model pill (core/composer.ts's ModelChoice): `value` is what `--model` gets, `Default` none. */
export interface WebModel {
  value: string;
  label: string;
  description: string;
  /** Effort levels besides Default; [] when the model takes none. */
  efforts: string[];
}
export interface WebMode {
  name: string;
  description: string;
  /** The model and effort its arguments start Claude with (`--model haiku`), what the pills' Default means then. */
  model?: string;
  effort?: string;
}
/** GET api/composer?dir=…: what the prompt box offers for a session in that folder. */
export interface ComposerResponse {
  commands: WebCommand[];
  /** Default first. */
  models: WebModel[];
  modes: WebMode[];
  defaultMode: string;
  /** The mode that starts Claude in plan mode (`--permission-mode plan`), for `/plan <task>`; absent when none does. */
  planMode?: string;
  /** The Claude CLI is still being asked for its commands and models: ask again in a few seconds for its rows. */
  listing: boolean;
}
export interface NewSessionResponse {
  tmuxSession: string;
  server: string;
}

export type ErrorCode = 'bad-request' | 'forbidden' | 'not-found' | 'blocked' | 'ended' | 'too-large' | 'unsupported-type' | 'tmux' | 'answered';
/**
 * Who answered a question or dialog before this answer came (with `code: 'answered'`): a page of web access (`web`; `self`
 * when it was this tab) or the session's own terminal, by the answer hook or by keys, and when.
 */
export interface AnsweredInfo {
  by: 'web' | 'terminal';
  via?: 'hook' | 'keys';
  at: number;
  self?: true;
}
export interface ErrorResponse {
  error: string;
  code: ErrorCode;
  answered?: AnsweredInfo;
}
/**
 * What names a page tab and one of its requests: `clientId` stays the same in a tab, `msgId` is new for each tap. A
 * request sent again with both (a retry) gets the first one's answer, and an answer tells the tab's own earlier answer
 * from another device's. Both optional, so a page loaded before they existed keeps working.
 */
export interface RequestIds {
  clientId?: string;
  msgId?: string;
}
/** A resume that worked: the session runs again (its id stays the session id). */
export interface ResumeResponse {
  id: string;
}
export interface OkResponse {
  ok: true;
  /** A reply sent while Claude works: Claude Code queues it and takes it in when it can. */
  queued?: true;
}
