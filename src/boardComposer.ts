import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import * as vscode from 'vscode';
import { BoardSessions } from './board/boardSessions';
import { CliListings } from './board/cliListings';
import { dispatch } from './board/dispatch';
import { attachFiles, FileMentions } from './board/fileMentions';
import { startedOutcome } from './board/outcomes';
import type { BoardUi, SubmitOutcome } from './board/types';
import { type BacklogItem, type Launch, launchKey, liveLaunches } from './core/board';
import { BUILTINS, classifySubmission, isPromptKind, spelledText, type Submission, type SubmissionKind, unknownCommandNotice } from './core/builtins';
import {
  aliasChoices,
  allowedModels,
  choiceArgs,
  type ComposeAllowed,
  DEFAULT_CHOICE,
  type LaunchChoice,
  launchPrompt,
  missingWorktree,
  modelChoices,
  type ModelChoice,
  modeTone,
  type ModeTone,
  parseChoice,
  planMode,
  specPrefix,
  typedModels,
} from './core/composer';
import { addDirArgs } from './core/launchFlags';
import { joinArgs, type LaunchMode, pickMode } from './core/modes';
import { promptDecoration } from './core/effort';
import { commandRow, type CommandRow, MAX_STACKED, menuCommands, UNSTACKABLE } from './core/commandMenu';
import { filterCommands, type SlashCommand, withBuiltins } from './core/slashCommands';
import { claudeNeedsTrust } from './claudeTrust';
import { sessionName } from './core/tmux';
import { MementoValue } from './state/mementoState';
import { trustNotice } from './core/trust';
import { prefillArg, promptArg } from './core/shell';
import { claudeAccount, claudeAccounts, claudeDefaultAccount, shownPath, boardModels, boardOpensSession, boardPromptPlacement, boardSpecPrompt, sessionsClaudeCommand, sessionsDefaultMode, sessionsModes, sessionsStateDir, sessionsTmuxServer, webProjectDays, workspaceRoot } from './config';
import { startFolderOf, startFolders, type StartFolder } from './core/startFolders';
import { parseProjects, projectMaxAgeMs, projectsPath, recentProjects } from './core/web/projects';
import { webDir } from './core/web/webState';
import { log } from './log';
import type { SessionCard } from './core/sessions';
import type { SessionsModel } from './sessionsModel';
import type { ClaudeAccount } from './core/accounts';
import { hooksInstalled } from './hooksCommands';
import { startNumbered, type SessionRowSelector } from './sessionsCommands';
import type { SessionViewState } from './sessionViewState';
import { newWorktreeLaunchDir, newWorktreeSession, noWorktreesReason, type WorktreeTaskStore } from './worktreeSessions';

export const NO_FOLDER = 'No folder to start in: choose one under Start in, or open a folder in this window.';
/** Why Start in offers no new worktree in a window with no folder open. */
export const NO_FOLDER_WORKTREES = 'No new worktrees: no folder is open in this window';
const MAX_COMPLETIONS = 50;
/** `globalState` key of the models typed with `/model` that the pill offers (`BoardComposer.customModels`). */
const CUSTOM_MODELS_KEY = 'devdesk.board.customModels';
/** `globalState` key of the folder chosen under Start in with no folder open (`BoardComposer.startFolder`). */
const START_FOLDER_KEY = 'devdesk.board.startFolder';

/** The composer's choices, posted with the board. */
export interface ComposerInfo {
  /** Why sessions cannot start (no folder open), or empty. */
  notReady: string;
  /** Why Start in offers no new worktree (a plain folder, neither a package workspace nor a git repository), or empty. */
  noWorktrees: string;
  /** Enter opens the new session (`devdesk.board.afterStart`: `session`) instead of staying on the board. */
  opensSession: boolean;
  /** Where the prompt box sits (`devdesk.board.promptPlacement`). */
  placement: 'bottom' | 'top';
  modes: { name: string; description: string; tone: ModeTone }[];
  defaultMode: string;
  /** The model pill's rows, Default first: from the CLI's model picker, `devdesk.board.models`, or Claude's aliases. */
  models: ModelChoice[];
  /**
   * Claude's aliases `models` has no row for (`aliasChoices`), and models typed with `/model` it does not list (all of
   * them when `devdesk.board.models` replaces the list), which the box keeps when chosen; never listed in the pill.
   */
  aliases: ModelChoice[];
  /** The models typed with `/model` the box remembers, which the model pill's **Forget typed models** removes. */
  typedModels: string[];
  /**
   * The CLI's models for main may still come (it is asked, or will be, and has not answered yet): meanwhile the pill
   * keeps a remembered model it does not offer yet, rather than showing Default (and `compose` waits for the answer).
   */
  modelsListing: boolean;
  /** Existing worktrees (main excluded) by name and directory. */
  worktrees: { name: string; dir: string }[];
  /** Directories added with `/add-dir` that the next session gets with `--add-dir` (chips in the box). */
  addDirs: string[];
  /** Goes up each time the `/` list changes (the CLI answered, or a `commands_changed` came): an open `/` menu asks again. */
  commandsVersion: number;
  /** Built-ins (names and aliases, lower case) after which `/` opens no stacked-skills menu: `UNSTACKABLE`. */
  unstackable: readonly string[];
  /** How many skills a message can stack: `MAX_STACKED`. */
  maxStacked: number;
  /**
   * The Claude accounts (`devdesk.claude.accounts`), the default first: the account pill shows only with more than one.
   * `description` is its config directory, as shown.
   */
  accounts: { name: string; description: string }[];
  /** The account a session starts in when none is picked (`devdesk.claude.defaultAccount`). */
  defaultAccount: string;
  /** No folder is open in this window: Start in offers `startFolders` instead of main and its worktrees. */
  noFolder: boolean;
  /** With no folder open, the folders Start in offers (the one chosen last, then the projects recorded lately). */
  startFolders: StartFolder[];
  /** With no folder open, the folder sessions start in (one of `startFolders`), or empty for none. */
  startFolder: string;
}

/** A row in the composer's `/` or `@` popup: what it shows, and what picking it puts in the prompt (`@` rows use some fields). */
export type Completion = CommandRow;

/**
 * How a prompt for later is started: as saved, in plan mode, behind the spec instruction, or as a draft (typed at the
 * new session's prompt, not sent).
 */
export type StartHow = 'start' | 'plan' | 'spec' | 'draft';

/** How `start` launches a session besides the choice. */
export interface StartOptions {
  /** Instead of the choice's mode. */
  mode?: LaunchMode;
  /** Put before the prompt (Spec). */
  prefix?: string;
  /** Adds "ultracode" to the prompt (default: not). Only prompts (F, plain text) get it: see `promptDecoration`. */
  ultracode?: boolean;
  /** More `claude` arguments in shell syntax, after `--model`/`--effort` (`--add-dir '/x'`). */
  extraArgs?: string;
  /** Open the new session's terminal (true) or not, whatever `devdesk.board.afterStart` says (category D opens it). */
  open?: boolean;
  /** The box, for what to tell the user before the launch (Claude will ask to trust the folder). */
  ui?: BoardUi;
  /**
   * The prompt starts a turn (default), so the card shows the session as working on it while Claude starts; false for
   * a command that opens a panel instead (category D).
   */
  turn?: boolean;
  /**
   * The prompt is typed at the new session's prompt, not sent (Claude's `--prefill`), as a draft to edit there: no turn
   * starts, and the session's terminal opens.
   */
  draft?: boolean;
}

/**
 * What the Claude Board's composer does on the extension side: its choices, completions, and what a submitted text
 * does (`submit`: classified, then run by its handler in `board/`). `info`, `allowed`, `start`, and what goes by where
 * a session runs (`dirOf`: `classify`, `commands`, `complete`, `attach`) use the worktrees the sessions model knows:
 * `await model.loadFeatures()` first.
 */
export class BoardComposer implements vscode.Disposable {
  /** What the CLI listed (models, `/` commands) per folder. */
  private readonly listings = new CliListings(() => this.changed.fire());
  /**
   * Models typed with `/model` that are not in the list: offered from then on, kept in `globalState` (the user's, in
   * every window) so a reload still offers (and starts saved prompts with) them. Read afresh each time, as another
   * window adds and forgets them too. The extension's own state, never Claude's settings.
   */
  private readonly customModels: MementoValue<string[]>;
  /**
   * The folder chosen under Start in in a window with no folder open (one of the recent projects, or Choose folder…),
   * kept in `globalState` for the next window with no folder.
   */
  private readonly startFolder: MementoValue<string>;
  /** The project roots other windows recorded lately (projects.json), newest first: `loadStartFolders`. */
  private recentRoots: string[] = [];
  /** The Claude accounts (not the default one) the board started sessions in, by `launchKey` (`model` holds the account's name; see `launchedAccountNames`). */
  private launchedAccounts = new Map<string, Launch>();
  /** The models the board started sessions with, until their session is gone (see `launchedModels`). */
  private launches = new Map<string, Launch>();
  /** Added with `/add-dir`: the next session started gets `--add-dir` for each, then they are gone. */
  private launchDirs: string[] = [];
  /** A prompt for a session in an existing worktree, with its ticket line (`TicketLinks.promptFor`), set once it exists. */
  ticketPrompt: ((dir: string, prompt: string) => string) | undefined;
  private readonly files = new FileMentions();
  private readonly changed = new vscode.EventEmitter<void>();
  /** What `info` returns changed: the CLI answered, or a model was added. */
  readonly onDidChange = this.changed.event;

  constructor(
    readonly model: SessionsModel,
    /** The Claude view, to select the row of a session started from the box. */
    readonly tree: SessionRowSelector,
    /** What the board shows of the sessions besides the model (`/resume` lists them in attention order). */
    readonly viewState: SessionViewState,
    private readonly tasks: WorktreeTaskStore,
    state: vscode.Memento,
  ) {
    this.sessions = new BoardSessions(model, tree);
    this.customModels = new MementoValue(state, CUSTOM_MODELS_KEY, (kept) =>
      Array.isArray(kept) ? [...new Set(kept.filter((m): m is string => typeof m === 'string' && m.length > 0))] : [],
    );
    this.startFolder = new MementoValue(state, START_FOLDER_KEY, (kept) => (typeof kept === 'string' ? kept : ''));
  }

  /**
   * Where sessions start: the workspace root, or with no folder open the folder chosen under Start in (`startFolderOf`);
   * undefined when there is none.
   */
  root(): string | undefined {
    return workspaceRoot() ?? startFolderOf(this.startFolder.get(), this.startFolders());
  }

  /** The folders Start in offers with no folder open (none with one open). */
  private startFolders(): StartFolder[] {
    return workspaceRoot() ? [] : startFolders(this.startFolder.get(), this.recentRoots, existsSync);
  }

  /** Reads the projects other windows recorded lately (projects.json), for Start in with no folder open. */
  async loadStartFolders(): Promise<void> {
    if (workspaceRoot()) return;
    const path = projectsPath(webDir(sessionsStateDir()));
    const text = await readFile(path, 'utf8').catch(() => '');
    const roots = recentProjects(parseProjects(text), Date.now(), projectMaxAgeMs(webProjectDays()), existsSync).map((e) => e.root);
    if (roots.join('\n') === this.recentRoots.join('\n')) return;
    this.recentRoots = roots;
    this.changed.fire();
  }

  /** Start in's choice with no folder open: one of the folders it offers (anything else is ignored). */
  async pickStartFolder(dir: string): Promise<void> {
    if (!this.startFolders().some((f) => f.dir === dir)) return;
    await this.startFolder.set(dir);
    this.changed.fire();
  }

  /** Start in's Choose folder…: asks for a folder to start sessions in, and starts in it from now on. */
  async browseStartFolder(): Promise<void> {
    const current = this.root();
    const picked = await vscode.window.showOpenDialog({
      canSelectFolders: true,
      canSelectFiles: false,
      canSelectMany: false,
      openLabel: 'Start Sessions Here',
      title: 'Choose the folder Claude sessions start in',
      defaultUri: current ? vscode.Uri.file(current) : undefined,
    });
    const dir = picked?.[0]?.fsPath;
    if (!dir) return;
    log.info(`board: sessions start in ${dir} (no folder open)`);
    await this.startFolder.set(dir);
    this.changed.fire();
  }

  /** The running sessions a command can go to: pick one, check its prompt, type into it, open it. */
  readonly sessions: BoardSessions;

  /** Runs before `start` launches a session whose terminal opens (the panel makes room for it beside the board). */
  beforeOpen: () => Promise<unknown> = async () => undefined;
  private plainFolder: { root: string | undefined; features: readonly unknown[]; reason: string } | undefined;

  info(): ComposerInfo {
    const modes = sessionsModes();
    const models = this.modelRows();
    return {
      notReady: this.root() ? '' : NO_FOLDER,
      noWorktrees: workspaceRoot() ? this.noWorktrees(workspaceRoot()) : NO_FOLDER_WORKTREES,
      opensSession: boardOpensSession(),
      placement: boardPromptPlacement(),
      modes: modes.map((m) => ({ name: m.name, description: m.description ?? m.args, tone: modeTone(m) })),
      defaultMode: sessionsDefaultMode().name,
      models,
      aliases: this.unlisted(models),
      typedModels: [...this.customModels.get()],
      modelsListing: this.modelsListing(),
      worktrees: this.worktrees().map((f) => ({ name: f.name, dir: f.dir })),
      addDirs: [...this.launchDirs],
      commandsVersion: this.listings.version,
      unstackable: UNSTACKABLE,
      maxStacked: MAX_STACKED,
      ...this.accountsInfo(),
      noFolder: !workspaceRoot(),
      startFolders: this.startFolders(),
      startFolder: workspaceRoot() ? '' : (this.root() ?? ''),
    };
  }

  /** The account pill's rows, the default first. */
  private accountsInfo(): Pick<ComposerInfo, 'accounts' | 'defaultAccount'> {
    const fallback = claudeDefaultAccount();
    const accounts = [fallback, ...claudeAccounts().filter((a) => a.name !== fallback.name)];
    return { accounts: accounts.map((a) => ({ name: a.name, description: shownPath(a.configDir) })), defaultAccount: fallback.name };
  }

  /** Gives the next session started `--add-dir dir`; false when it already has it. */
  addLaunchDir(dir: string): boolean {
    if (this.launchDirs.includes(dir)) return false;
    this.launchDirs = [...this.launchDirs, dir];
    this.changed.fire();
    return true;
  }

  /** Takes back a directory added with `/add-dir` (its chip's ×). */
  removeLaunchDir(dir: string): void {
    if (!this.launchDirs.includes(dir)) return;
    this.launchDirs = this.launchDirs.filter((d) => d !== dir);
    this.changed.fire();
  }

  /** The mode `/plan` and a prompt for later's Plan start in. */
  planMode(): LaunchMode {
    return planMode(sessionsModes());
  }

  /** The model pill's rows: `devdesk.board.models`, else the CLI's (as last listed for main), else Claude's aliases. */
  modelRows(): ModelChoice[] {
    const root = this.root();
    const listing = root ? this.listings.listing(root) : undefined;
    return modelChoices(boardModels(), listing?.models, [...this.customModels.get()]);
  }

  /** The models the box takes: the pill's rows, then the ones it lacks (`unlisted`), each with the efforts it offers. */
  allowedRows(): ModelChoice[] {
    const rows = this.modelRows();
    return [...rows, ...this.unlisted(rows)];
  }

  /** The models the box takes that the pill's `rows` lack: Claude's aliases, then models typed with `/model`. */
  private unlisted(rows: ModelChoice[]): ModelChoice[] {
    const aliases = aliasChoices(boardModels(), rows);
    return [...aliases, ...typedModels([...rows, ...aliases], [...this.customModels.get()])];
  }

  /** Whether the CLI's models for main are not listed yet but may come (see `ComposerInfo.modelsListing`). */
  private modelsListing(): boolean {
    const root = this.root();
    if (!root || boardModels().length) return false;
    return this.listings.mayList(root);
  }

  /**
   * Waits until the model pill offers `model` (remembered by the box, or saved with a prompt for later, from the CLI's
   * rows) or the CLI answered for main: while it is asked (after a reload, or when its settings changed), the pill has
   * Claude's aliases only.
   * Returns at once for Default, a model offered (or one of Claude's aliases), or with `devdesk.board.models` set.
   */
  async modelsListed(model: string | undefined): Promise<void> {
    const root = this.root();
    if (!model || !root || model === DEFAULT_CHOICE || boardModels().length || this.allowedRows().some((r) => r.value === model)) return;
    await this.commands(root);
    await this.listings.listed(root);
  }

  /** Offers `value` in the model pill from now on (typed with `/model`, not in the list). */
  addCustomModel(value: string): void {
    if (this.modelRows().some((r) => r.value === value)) return;
    // On the models saved now: one another window typed since is kept.
    void this.customModels.update((saved) => (saved.includes(value) ? saved : [...saved, value]));
    this.changed.fire();
  }

  /** Forgets the models typed with `/model` (the model pill's **Forget typed models**): a typo is not offered forever. */
  forgetCustomModels(): void {
    if (!this.customModels.get().length) return;
    void this.customModels.set([]);
    this.changed.fire();
  }

  /** What a compose message or saved prompt may choose. */
  allowed(): ComposeAllowed {
    return {
      modes: sessionsModes().map((m) => m.name),
      defaultMode: sessionsDefaultMode().name,
      ...allowedModels(this.allowedRows()),
      worktrees: this.worktrees().map((f) => f.dir),
      accounts: claudeAccounts().map((a) => a.name),
    };
  }

  /** What `text` is for a session in `where`: a command of a category, an unknown one, or a prompt. */
  async classify(text: string, where: string): Promise<Submission> {
    // Only a command needs the list (which may ask the CLI).
    if (!text.trimStart().startsWith('/')) return classifySubmission(text, BUILTINS, []);
    // The folders read afresh: a skill added since the CLI listed them is not called unknown.
    const submission = classifySubmission(text, BUILTINS, await this.commands(where, { rescan: true }));
    if (submission.kind !== 'unknown') return submission;
    // Until the CLI listed its commands, the folders miss its bundled skills and MCP prompts (`/init`, `/review`): wait
    // for its answer before calling a command unknown. Still not listed (it did not answer, or the workspace is not
    // trusted, where it is not asked): unknown all the same, as sent it would cost a model turn ("Send as text anyway").
    const dir = this.dirOf(where);
    if (dir !== undefined && (await this.listings.waitForFirstListing(dir))) return classifySubmission(text, BUILTINS, await this.commands(where));
    return submission;
  }

  /**
   * Runs what the box submitted: classified (or as `options.as` says, such as `F` for "Send as text anyway"), then
   * handled by its command's or category's handler (`board/dispatch.ts`).
   */
  async submit(text: string, choice: LaunchChoice, ui: BoardUi, options: { as?: SubmissionKind } = {}): Promise<SubmitOutcome> {
    const trimmed = text.trim();
    const classified = await this.classify(trimmed, choice.where);
    const submission = options.as ? { ...classified, kind: options.as } : classified;
    return dispatch({ text: trimmed, submission, choice, composer: this, ui });
  }

  /**
   * Starts a prompt for later with its saved choice (checked against today's), in plan mode, or behind the spec prefix
   * (both for prompts only: a saved command runs as if submitted; an unknown one warns, and its "Send as text anyway"
   * keeps Plan or Spec). True when it is done and leaves the lane.
   */
  async startSaved(item: BacklogItem, how: StartHow, ui: BoardUi): Promise<boolean> {
    const saved = item.choice?.model;
    // Saved from the CLI's rows: they may not be listed yet (a reload, or the CLI's settings changed).
    await this.modelsListed(saved);
    // Saved when the pill offered Claude's aliases (before it listed the CLI's models): `allowed` still takes it.
    const allowed = this.allowed();
    const missing = missingWorktree(item.choice ?? {}, allowed);
    // Never run a prompt meant for a worktree in main instead.
    if (missing) throw new Error(`The worktree ${missing} is not there any more: Edit the prompt to pick where it starts.`);
    // Nor on another model than the one saved.
    if (saved && !allowed.models.includes(saved)) throw new Error(`The model ${saved} is not offered any more: Edit the prompt to pick its model.`);
    // Nor in another Claude account than the one saved.
    const account = item.choice?.account;
    if (account && (allowed.accounts?.length ?? 0) > 1 && !allowed.accounts?.includes(account)) throw new Error(`The Claude account ${account} is not listed any more: Edit the prompt to pick its account.`);
    const choice = parseChoice(item.choice ?? {}, allowed);
    // A draft is text to edit at Claude's prompt, whatever it holds (a command too): typed in as saved, not run.
    if (how === 'draft') return this.start(item.prompt.trim(), choice, { draft: true, ui });
    const submission = await this.classify(item.prompt, choice.where);
    if (how !== 'start' && submission.kind === 'unknown') {
      // As the unknown-command handler does, but sent as text it still starts as Plan or Spec said.
      const asText = { ...submission, kind: 'F' as const };
      ui.notice({
        text: unknownCommandNotice(submission),
        tone: 'warning',
        actions: [{ label: 'Send as text anyway', run: async () => startedOutcome(await this.startPrompt(item.prompt, asText, choice, how, ui)) }],
      });
      return false;
    }
    if (how === 'start' || !isPromptKind(submission.kind)) {
      const outcome = await dispatch({ text: item.prompt.trim(), submission, choice, composer: this, ui, fromCard: true });
      if (outcome.error) throw new Error(outcome.error);
      return outcome.clear;
    }
    return this.startPrompt(item.prompt, submission, choice, how, ui);
  }

  /** Starts a saved prompt in plan mode (Plan) or behind the spec prefix (Spec). */
  private async startPrompt(prompt: string, submission: Submission, choice: LaunchChoice, how: 'plan' | 'spec', ui: BoardUi): Promise<boolean> {
    const mode = how === 'plan' ? this.planMode() : undefined;
    const spec = how === 'spec' ? specPrefix(boardSpecPrompt(), (await this.commands(choice.where)).map((c) => c.name)) : undefined;
    return this.start(spelledText(prompt, submission), choice, { mode, ...promptDecoration(submission.kind, { ultracode: choice.ultracode, prefix: spec }), ui });
  }

  /**
   * Completions for `/` (skills and commands; `stacked`: after other commands, skills only) or `@` (files) as typed so
   * far, for where the session will run.
   */
  async complete(kind: '/' | '@', query: string, where: string, options: { stacked?: boolean } = {}): Promise<Completion[]> {
    if (kind === '/') {
      return filterCommands(menuCommands(await this.commands(where), options.stacked), query, MAX_COMPLETIONS).map(commandRow);
    }
    const base = this.dirOf(where);
    return base ? this.files.complete(base, query, MAX_COMPLETIONS) : [];
  }

  /** Asks for files to attach; their `@` mentions, relative to where the session runs when inside it. */
  attach(where: string): Promise<string> {
    return attachFiles(this.dirOf(where));
  }

  /**
   * Starts Claude on `prompt` where `choice` says, in its mode (or `options.mode`), with its model and effort (and
   * `options.extraArgs`); true when it started.
   */
  async start(prompt: string, choice: LaunchChoice, options: StartOptions = {}): Promise<boolean> {
    const root = this.root();
    if (!root) throw new Error(NO_FOLDER);
    // With no folder open there are no worktrees to make: the window knows none of the chosen folder's.
    if (choice.where === 'new' && !workspaceRoot()) throw new Error(NO_FOLDER_WORKTREES);
    // Checks before a launch go here, or in a handler before it calls start.
    const feature = this.worktrees().find((f) => f.dir === choice.where) ?? { name: 'main', dir: root, isMain: true };
    // Untrusted: the session must open. A new worktree's session is checked where it starts (its package for a Claude
    // Code worktree), which is known only once the worktree is made.
    // Claude asks to trust the folder first, and reports no turn until answered: its card shows as it is meanwhile.
    let asksTrust = false;
    // The Claude account picked in the account pill, else the default one (devdesk.claude.accounts).
    const account = claudeAccount(choice.account);
    const untrusted = async (dir: string) => (asksTrust = await this.warnIfUntrusted(dir, options.ui, account));
    const open = options.draft || (options.open ?? boardOpensSession());
    const launchMode = options.mode ?? pickMode(sessionsModes(), choice.mode);
    // The directories added with /add-dir go to this launch only.
    const dirs = this.launchDirs;
    const extraArgs = joinArgs(choiceArgs(choice), addDirArgs(dirs), options.extraArgs ?? '');
    // devdesk.tickets.includeInPrompt: the worktree's linked ticket after the prompt (a new worktree has none yet).
    const ticketed = choice.where === 'new' || !this.ticketPrompt ? prompt : this.ticketPrompt(feature.dir, prompt);
    const text = launchPrompt(ticketed, { ultracode: options.ultracode === true, prefix: options.prefix });
    const launched = this.launched(choice.model, account, options.turn === false || options.draft ? undefined : prompt, () => asksTrust);
    let started = true;
    if (choice.where === 'new') {
      const noWorktrees = noWorktreesReason(root);
      if (noWorktrees) throw new Error(noWorktrees);
      if (open) await this.beforeOpen();
      started = await newWorktreeSession(this.model, this.tree, this.tasks, prompt, { name: choice.worktreeName, prompt: text, draft: options.draft, mode: launchMode, extraArgs, open, account, started: launched, untrusted });
    } else {
      const opens = (await untrusted(feature.dir)) || open;
      if (opens) await this.beforeOpen();
      await startNumbered(this.model, this.tree, sessionName(feature), feature.dir, sessionsClaudeCommand(joinArgs(extraArgs, options.draft ? prefillArg(text) : promptArg(text)), launchMode, account), opens, launched);
    }
    if (started && dirs.length) {
      this.launchDirs = this.launchDirs.filter((d) => !dirs.includes(d));
      this.changed.fire();
    }
    return started;
  }

  /**
   * Remembers (or, for Default, forgets) the model a session started with, by its name on DevDesk's tmux server, and
   * shows its card as working on `prompt` (a first turn) while Claude starts, when DevDesk's hooks will report the turn
   * and Claude does not ask to trust the folder first.
   */
  private launched(model: string, account: ClaudeAccount, prompt: string | undefined, asksTrust: () => boolean): (session: string) => void {
    const server = sessionsTmuxServer();
    const label = this.modelRows().find((r) => r.value === model)?.label ?? model;
    // Its card names its account (not the default one) until the transcript says where it runs.
    const accountLabel = account.name !== claudeDefaultAccount().name ? account.name : undefined;
    const reported = prompt?.trim() ? hooksInstalled(account).catch(() => false) : Promise.resolve(false);
    return (session) => {
      if (!asksTrust()) void reported.then((yes) => yes && this.model.expectTurn(server, session, prompt!));
      const key = launchKey(server, session);
      if (accountLabel) this.launchedAccounts.set(key, { model: accountLabel, at: Date.now() });
      else this.launchedAccounts.delete(key);
      if (model === DEFAULT_CHOICE) this.launches.delete(key);
      else this.launches.set(key, { model: label, at: Date.now() });
    };
  }

  /** The Claude accounts the board started the `cards`' sessions in (not the default), by `launchKey`; forgets sessions that are gone. */
  launchedAccountNames(cards: readonly SessionCard[]): Map<string, string> {
    const listed = new Set(cards.filter((c) => c.tmuxSession).map((c) => launchKey(c.tmuxServer, c.tmuxSession!)));
    this.launchedAccounts = liveLaunches(this.launchedAccounts, listed, Date.now());
    return new Map([...this.launchedAccounts].map(([key, l]) => [key, l.model]));
  }

  /** The models the board started the `cards`' sessions with (by `launchKey`); forgets sessions that are gone. */
  launchedModels(cards: readonly SessionCard[]): Map<string, string> {
    const listed = new Set(cards.filter((c) => c.tmuxSession).map((c) => launchKey(c.tmuxServer, c.tmuxSession!)));
    this.launches = liveLaunches(this.launches, listed, Date.now());
    return new Map([...this.launches].map(([key, l]) => [key, l.model]));
  }

  /**
   * When Claude has not trusted `dir` yet, says so in the box (or a VS Code warning without one) and returns true: the
   * session asks first, so it must open for the user to answer (the board never answers for them).
   */
  private async warnIfUntrusted(dir: string, ui: BoardUi | undefined, account?: ClaudeAccount): Promise<boolean> {
    if (!(await claudeNeedsTrust(dir, account))) return false;
    const text = trustNotice(dir);
    if (ui) ui.notice({ text, tone: 'warning' });
    else void vscode.window.showWarningMessage(text);
    return true;
  }

  /**
   * `noWorktreesReason(root)`, kept until the root changes or worktrees are discovered again (it walks the file system,
   * and `info` runs on every board post).
   */
  private noWorktrees(root: string | undefined): string {
    const features = this.model.featureList;
    const known = this.plainFolder;
    if (known && known.root === root && known.features === features) return known.reason;
    this.plainFolder = { root, features, reason: noWorktreesReason(root) };
    return this.plainFolder.reason;
  }

  private worktrees() {
    return this.model.featureList.filter((f) => !f.isMain);
  }

  /**
   * The directory a session for `where` runs in: main (the workspace root) or an existing worktree; for a new one,
   * where New Worktree Session starts Claude (the package of a Claude Code worktree), as far as known before it runs.
   */
  dirOf(where: string): string | undefined {
    const root = this.root();
    if (where === 'new' && root) return newWorktreeLaunchDir(root, this.model.featureList.find((f) => f.isMain)?.packages ?? []);
    return this.worktrees().find((f) => f.dir === where)?.dir ?? root;
  }

  /** Asks the CLI again the next time a list is wanted (the Claude settings its lists came from changed): `CliListings.clear`. */
  clearCommands(): void {
    this.listings.clear();
  }

  /** What `/` offers for sessions in `where` (`CliListings.commands`), without waiting for Claude. */
  async commands(where: string, options: { rescan?: boolean } = {}): Promise<SlashCommand[]> {
    const dir = this.dirOf(where);
    return dir ? this.listings.commands(dir, options) : withBuiltins([]);
  }

  dispose(): void {
    this.changed.dispose();
  }
}
