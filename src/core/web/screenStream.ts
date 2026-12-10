import { isPaneId } from '../tmux';
import { parseOutput } from './terminal';

/**
 * The Screen tab's terminal stream, the control-mode protocol part. The daemon attaches one tmux control-mode client
 * per open Screen tab (`tmux -C attach-session -t <session id>`), sizes it to the page, and forwards each `%output`
 * line's bytes to the page's xterm.js; what the page types goes back through the same client as `send-keys`
 * (see terminal.ts). tmux's `window-size latest` makes the window follow the client used last, so the pane takes the
 * phone's size while the page is open and the desktop's again once the page closes.
 */

/** History lines captured above the visible screen for the terminal's first picture, so the reader can scroll up. */
export const SCREEN_HISTORY = 200;

const assertPane = (pane: string) => {
  if (!isPaneId(pane)) throw new Error(`not a tmux pane id: ${pane}`);
};

/** A tmux session id (`$3`), as `#{session_id}` gives it. */
export const isSessionId = (s: string) => /^\$\d+$/.test(s);

/** The control client's arguments (before serverArgs): attached to the pane's session by its id, so the attach does not select another window or pane there. */
export function attachArgs(sessionId: string): string[] {
  if (!isSessionId(sessionId)) throw new Error(`not a tmux session id: ${sessionId}`);
  return ['-C', 'attach-session', '-t', sessionId];
}

/** The pane's size and cursor, `"<cols> <rows> <x> <y>"` (a control-mode command line). */
export const geometryCommand = (pane: string) => {
  assertPane(pane);
  return `display-message -p -t ${pane} '#{pane_width} #{pane_height} #{cursor_x} #{cursor_y}'`;
};

/** The pane's screen with colours and SCREEN_HISTORY lines above it (a control-mode command line). */
export const captureCommand = (pane: string) => {
  assertPane(pane);
  return `capture-pane -p -e -S -${SCREEN_HISTORY} -t ${pane}`;
};

/**
 * Makes this client the window's latest again, so the window takes the page's size back after someone typed on the
 * desktop: keys sent with send-keys do not count as this client's typing, so `window-size latest` would not follow them.
 */
export const reclaimCommand = (pane: string) => {
  assertPane(pane);
  return `switch-client -t ${pane}`;
};

/** `"<cols> <rows> <x> <y>"` as numbers; undefined unless the size is positive and the cursor is not negative. */
export function parseGeometry(reply: string | undefined): { cols: number; rows: number; x: number; y: number } | undefined {
  const [cols, rows, x, y] = (reply ?? '').trim().split(/\s+/).map(Number);
  const ok = [cols, rows, x, y].every((n) => Number.isInteger(n) && n >= 0) && cols > 0 && rows > 0;
  return ok ? { cols, rows, x, y } : undefined;
}

/** One line from the control client, as it matters here. */
export type ControlLine =
  | { kind: 'output'; pane: string; bytes: Buffer }
  | { kind: 'layout' }
  | { kind: 'begin' }
  | { kind: 'end'; error: boolean }
  | { kind: 'exit'; reason: string }
  | { kind: 'other' };

/** Classifies one control-mode line (latin1, no trailing newline). Inside a %begin…%end block, lines are a command's output. */
export function parseControlLine(line: string): ControlLine {
  if (line.startsWith('%output ')) {
    const o = parseOutput(line);
    return o ? { kind: 'output', ...o } : { kind: 'other' };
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
 * were written, each as `%begin`, its lines, `%end` (or `%error`); notifications (`%output`, `%exit`, …) come between,
 * in the order tmux sent them, so output before a reply happened before that command ran. tmux answers the attach
 * itself with one empty block first, so `expectAttachReply` drops it.
 */
export class ControlParser {
  private buf = '';
  private block: string[] | undefined;
  /** The open block's `%begin` arguments (time, command number, flags): only an `%end` or `%error` with the same ones closes it. */
  private blockTag = '';
  private skipFirst: boolean;

  constructor(
    private readonly on: {
      output(pane: string, bytes: Buffer): void;
      /** The window's layout changed, which may have resized the pane. */
      layout(): void;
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
      // A captured line of the pane can read `%end …` too: only the closing line with the block's own tag ends it.
      const p = line === `%end ${this.blockTag}` || line === `%error ${this.blockTag}` ? parseControlLine(line) : undefined;
      if (p?.kind === 'end') {
        const lines = this.block;
        this.block = undefined;
        if (this.skipFirst) this.skipFirst = false;
        else this.on.reply(lines, p.error);
      } else this.block.push(line);
      return;
    }
    const p = parseControlLine(line);
    if (p.kind === 'begin') {
      this.block = [];
      this.blockTag = line.slice(7);
    }
    else if (p.kind === 'output') this.on.output(p.pane, p.bytes);
    else if (p.kind === 'layout') this.on.layout();
    else if (p.kind === 'exit') this.on.exit(p.reason);
  }
}
