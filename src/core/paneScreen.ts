import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { claudeIsWorking, claudePromptIsEmpty, claudePromptShown, paneScreenArgs, parsePaneScreen } from './claudePrompt';
import { findDescendant, listProcesses, type ProcessTable } from './processes';
import { type ProgramStatus, programStatusBlocksArrow } from './programStatus';
import { isClaudeCommand } from './sessions';
import type { PromptScreen } from './sessionSend';
import { commandLine, commandParts, FIELD_SEP, isShellCommand, pastedText, pasteArgs, pasteBufferName, pasteSubmitDelayMs, type TmuxRunner, typeArgs } from './tmux';

/** Reading a Claude session's tmux pane, and typing into it: what the Claude Board and web access do to a session. */

/**
 * Whether Claude runs in a pane whose process is `pid` and whose foreground command tmux names `command`: a Claude
 * process under it (tmux names a `claude; exec $SHELL -l` wrapper shell `sh` while Claude runs), else, when the process
 * list cannot be read, a foreground command that is not a shell.
 */
export async function claudeRunsIn(pid: number, command: string, list: () => Promise<ProcessTable | undefined> = listProcesses): Promise<boolean> {
  const procs = Number.isInteger(pid) && pid > 0 ? await list() : undefined;
  if (procs) return findDescendant(procs, pid, isClaudeCommand) !== undefined;
  return isClaudeCommand(command) || (command !== '' && !isShellCommand(command));
}

/**
 * The pane's capture (`capture-pane -p -e`, with its colours) and what it shows: Claude's prompt empty (no question or
 * dialog open), Claude in a turn, the pane in a tmux mode (copy mode), Claude exited (its old prompt box can stay above
 * the shell prompt). The screen and the pane's flags (tmux mode, bracketed paste, cursor) come from one tmux call, so
 * they agree. Claude is looked for after the capture, so a capture taken while it still ran is not taken for its prompt
 * once gone. Throws what tmux throws (see `tmuxTargetGone`).
 */
export async function readPaneScreen(
  tmux: TmuxRunner,
  target: string,
  list: () => Promise<ProcessTable | undefined> = listProcesses,
): Promise<{ capture: string; screen: Required<PromptScreen>; promptShown: boolean }> {
  const out = await tmux(paneScreenArgs(target, FIELD_SEP, ['#{pane_pid}', '#{pane_current_command}']));
  const { capture, flags, extra } = parsePaneScreen(out, FIELD_SEP);
  const [pid, command = ''] = extra;
  return {
    capture,
    promptShown: claudePromptShown(capture),
    screen: {
      empty: claudePromptIsEmpty(capture, flags),
      working: claudeIsWorking(capture),
      exited: !(await claudeRunsIn(Number(pid), command.trim(), list)),
      inMode: flags?.inMode ?? false,
    },
  };
}

/** What the pane shows (see `readPaneScreen`). */
export async function readPromptScreen(tmux: TmuxRunner, target: string, list: () => Promise<ProcessTable | undefined> = listProcesses): Promise<PromptScreen> {
  return (await readPaneScreen(tmux, target, list)).screen;
}

export interface TypeOptions {
  /** Where the file tmux loads the text from goes (os.tmpdir()). */
  tmpDir: string;
  /** How long Claude gets to take in a paste before Enter (`devdesk.board.pasteSettleMs`). */
  settleMs: number;
  /** Text that is not a `/command` keeps its line breaks (a bracketed paste of several lines is one prompt). */
  multiline?: boolean;
  /**
   * Asked right before Enter: false keeps the Enter back (the text stays typed, unsent), as when a dialog opened while
   * the paste settled, which would take the Enter as its answer.
   */
  beforeSubmit?: () => Promise<boolean>;
}

/**
 * Enters `text` (as one command line: `commandLine`) at Claude's prompt in pane `target`: the `/name ` before an
 * argument typed, the rest as one bracketed paste through a tmux paste buffer of its own (`commandParts`), then Enter
 * once Claude has taken it in (`o.settleMs`, and more for a long paste). With `o.multiline`, text that is not a
 * `/command` keeps its line breaks (only a `/command` must be one line). False when `o.beforeSubmit` kept the Enter back.
 */
export async function typeIntoPane(tmux: TmuxRunner, target: string, text: string, o: TypeOptions): Promise<boolean> {
  const keepLines = o.multiline && !text.trimStart().startsWith('/');
  const { lead, rest } = keepLines ? { lead: '', rest: pastedText(text).replace(/\\$/, '\\ ') } : commandParts(commandLine(text));
  // A file only this user reads, gone once loaded: tmux reads it, as an argument this long would be too long for it.
  const dir = await mkdtemp(join(o.tmpDir, 'devdesk-send-'));
  const { load, paste, drop, submit } = pasteArgs(target, pasteBufferName(randomBytes(8).toString('hex')), join(dir, 'text'));
  try {
    await writeFile(load.at(-1)!, rest, { mode: 0o600 });
    await tmux(load);
    try {
      if (lead) await tmux(typeArgs(target, lead));
      await tmux(paste);
    } catch (err) {
      await tmux(drop).catch(() => undefined);
      throw err;
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  await new Promise((r) => setTimeout(r, pasteSubmitDelayMs(o.settleMs, Buffer.byteLength(rest))));
  if (o.beforeSubmit && !(await o.beforeSubmit())) return false;
  await tmux(submit);
  return true;
}

/**
 * True when a question or dialog is open in the pane: Claude's prompt box is not shown (`promptShown` from
 * `readPaneScreen`), or Claude's own report (OSC 7501) says it is blocked on one. Enter would answer it.
 */
export const paneShowsDialog = (promptShown: boolean, status: ProgramStatus | undefined): boolean => !promptShown || programStatusBlocksArrow(status);

/** Thrown by `typeIntoClaudePrompt` when a question or dialog opened while the paste settled: the text is typed, not sent. */
export class DialogOpenedError extends Error {
  constructor(title: string) {
    super(`A question or dialog opened in "${title}" before the text was sent: it is typed at Claude's prompt, not sent. Answer it, clear what is typed, then send again.`);
    this.name = 'DialogOpenedError';
  }
}

export interface ClaudePromptOptions extends Omit<TypeOptions, 'beforeSubmit'> {
  /** The session's name in the message of a `DialogOpenedError`. */
  title: string;
  /** Claude's own report for the pane (OSC 7501), read again right before Enter; undefined without one. */
  programStatus?: () => Promise<ProgramStatus | undefined>;
  /** The process table (`listProcesses`), for tests. */
  listProcesses?: () => Promise<ProcessTable | undefined>;
}

/**
 * `typeIntoPane`, with the pane and Claude's report read again right before Enter: a question or dialog that opened
 * while the paste settled would take the Enter as its answer (a permission dialog's "Yes"), so then no Enter is sent
 * and it throws `DialogOpenedError`. The text stays typed at Claude's prompt.
 */
export async function typeIntoClaudePrompt(tmux: TmuxRunner, target: string, text: string, o: ClaudePromptOptions): Promise<void> {
  const { title, programStatus, listProcesses: list, ...type } = o;
  const sent = await typeIntoPane(tmux, target, text, {
    ...type,
    beforeSubmit: async () => {
      const { promptShown } = await readPaneScreen(tmux, target, list);
      return !paneShowsDialog(promptShown, await programStatus?.());
    },
  });
  if (!sent) throw new DialogOpenedError(title);
}
