import { isPaneId } from '../tmux';

/**
 * The live Screen tab's pure part. The daemon learns when a session's pane prints from a tmux control-mode client
 * (`tmux -C attach-session -f ignore-size`), which it never writes to, or, where attaching would send the pane a focus
 * event (`focus-events on`), by reading the pane often; it then captures the pane (with colours and some history)
 * through the tmux runner and sends the page what changed. Nothing sets a size (`ignore-size`, no `refresh-client
 * -C`), so the desktop's window keeps its size, and nothing types: the only commands run are the reads below
 * (`isWatchArgs`).
 */

/** History lines captured above the visible screen, so the reader can scroll up through earlier output. */
export const SCREEN_HISTORY = 200;

const assertPane = (pane: string) => {
  if (!isPaneId(pane)) throw new Error(`not a tmux pane id: ${pane}`);
};

/** A tmux session id (`$3`), as `#{session_id}` gives it. */
export const isSessionId = (s: string) => /^\$\d+$/.test(s);

/**
 * The control client's arguments (before serverArgs): attached to the pane's session by its id, so the attach does not
 * select another window or pane there, with `ignore-size`, so its size never counts for the window's.
 */
export function watchArgs(sessionId: string): string[] {
  if (!isSessionId(sessionId)) throw new Error(`not a tmux session id: ${sessionId}`);
  return ['-C', 'attach-session', '-f', 'ignore-size', '-t', sessionId];
}

/** The visible screen with colours and up to `history` lines above it (run through the tmux runner, never typed). */
export const screenCaptureArgs = (pane: string, history = SCREEN_HISTORY) => {
  assertPane(pane);
  return ['capture-pane', '-p', '-e', '-S', `-${Math.max(0, Math.floor(history))}`, '-t', pane];
};

/** The pane's size, `"<cols> <rows>"`. */
export const paneSizeArgs = (pane: string) => {
  assertPane(pane);
  return ['display-message', '-p', '-t', pane, '#{pane_width} #{pane_height}'];
};

/** Whether the server sends focus events to panes (`focus-events`): then a watcher must not attach (see ScreenHub). */
export const focusEventsArgs = () => ['show-options', '-gv', 'focus-events'];

/** The only tmux commands a screen stream runs: reads of the pane and the server, nothing that types or sizes. */
export function isWatchArgs(args: readonly string[]): boolean {
  if (args.length === 3 && args.join(' ') === focusEventsArgs().join(' ')) return true;
  if (args[0] === 'display-message') return args.length === 5 && args[1] === '-p' && args[2] === '-t' && isPaneId(args[3]) && args[4] === '#{pane_width} #{pane_height}';
  return args[0] === 'capture-pane' && args.length === 7 && args[1] === '-p' && args[2] === '-e' && args[3] === '-S' && /^-\d+$/.test(args[4]) && args[5] === '-t' && isPaneId(args[6]);
}

/** One line from the control client, as it matters here. */
export type ControlLine =
  | { kind: 'output'; pane: string }
  | { kind: 'layout' }
  | { kind: 'begin' }
  | { kind: 'end'; error: boolean }
  | { kind: 'exit'; reason: string }
  | { kind: 'other' };

/** Classifies one control-mode line (latin1, no trailing newline). Inside a %begin…%end block, lines are a command's output. */
export function parseControlLine(line: string): ControlLine {
  if (line.startsWith('%output ')) {
    const sp = line.indexOf(' ', 8);
    return sp < 0 ? { kind: 'other' } : { kind: 'output', pane: line.slice(8, sp) };
  }
  if (line.startsWith('%layout-change ')) return { kind: 'layout' };
  if (line.startsWith('%begin ')) return { kind: 'begin' };
  if (line.startsWith('%end ')) return { kind: 'end', error: false };
  if (line.startsWith('%error ')) return { kind: 'end', error: true };
  if (line === '%exit' || line.startsWith('%exit ')) return { kind: 'exit', reason: line.slice(6) };
  return { kind: 'other' };
}

/**
 * Splits the control client's output into command replies and notifications. Replies arrive in the order the commands
 * were written, each as `%begin`, its lines, `%end` (or `%error`); notifications (`%output`, `%exit`, …) come between.
 * tmux answers the attach itself with one empty block first, so `expectAttachReply` drops it.
 */
export class ControlParser {
  private buf = '';
  private block: string[] | undefined;
  private skipFirst: boolean;

  constructor(
    private readonly on: {
      /** Output in `pane`, or (no pane) a layout change, which may have resized it. */
      changed(pane: string | undefined): void;
      reply(lines: string[], error: boolean): void;
      exit(reason: string): void;
    },
    expectAttachReply = true,
  ) {
    this.skipFirst = expectAttachReply;
  }

  /** `chunk`: stdout as latin1. */
  push(chunk: string): void {
    this.buf += chunk;
    let nl: number;
    while ((nl = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, nl).replace(/\r$/, '');
      this.buf = this.buf.slice(nl + 1);
      this.line(line);
    }
  }

  private line(line: string): void {
    if (this.block) {
      const p = line.startsWith('%end ') || line.startsWith('%error ') ? parseControlLine(line) : undefined;
      if (p?.kind === 'end') {
        const lines = this.block;
        this.block = undefined;
        if (this.skipFirst) this.skipFirst = false;
        else this.on.reply(lines, p.error);
      } else this.block.push(line);
      return;
    }
    const p = parseControlLine(line);
    if (p.kind === 'begin') this.block = [];
    else if (p.kind === 'output') this.on.changed(p.pane);
    else if (p.kind === 'layout') this.on.changed(undefined);
    else if (p.kind === 'exit') this.on.exit(p.reason);
  }
}

/** `"<cols> <rows>"` as numbers; undefined unless both are positive integers. */
export function parsePaneSize(reply: string | undefined): { cols: number; rows: number } | undefined {
  const [cols, rows] = (reply ?? '').trim().split(/\s+/).map(Number);
  return Number.isInteger(cols) && Number.isInteger(rows) && cols > 0 && rows > 0 ? { cols, rows } : undefined;
}
