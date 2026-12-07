import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { ansiToSpans } from '../core/web/ansi';
import { isPaneId, serverArgs } from '../core/tmux';
import { ControlParser, focusEventsArgs, isSessionId, isWatchArgs, paneSizeArgs, parsePaneSize, screenCaptureArgs, watchArgs } from '../core/web/screenStream';
import { lineKey, screenDiff } from '../core/web/screenDiff';
import type { ScreenEnd, ScreenFrame } from '../core/web/types';

/**
 * The live Screen tab's tmux side, one watcher per open stream. A watcher learns that the pane printed from a
 * control-mode client attached with `ignore-size` to the pane's session (`%output`), which it never writes to; on a
 * server with `focus-events on`, where attaching would tell the pane it gained the focus, it reads the pane every
 * SCREEN_POLL_MS instead (and less often while nothing changes). Each change is captured through the tmux runner (after
 * SCREEN_DEBOUNCE_MS, so a burst of output is one capture) and what changed goes to the page as a ScreenFrame. Every
 * command it runs is a read (`isWatchArgs`, checked on each): nothing sizes the window or types. It ends when the page
 * goes, when the session ends, or after SCREEN_IDLE_MS (the page opens a new one while the reader is there).
 */

/** At most this many screen streams at once, across every page. */
export const MAX_SCREENS = 6;
/** A stream is closed this long after it opened (the page reopens it while someone uses it). */
export const SCREEN_IDLE_MS = 10 * 60_000;
/** A change waits this long for more output before it is captured. */
export const SCREEN_DEBOUNCE_MS = 120;
/** Without a control client: how often the pane is read while it changes, and at most while it does not. */
export const SCREEN_POLL_MS = 250;
export const SCREEN_POLL_IDLE_MS = 1000;
/** A watcher that cannot start in this long is given up. */
const START_TIMEOUT_MS = 10_000;

export interface ScreenSink {
  frame(f: ScreenFrame): void;
  /** The stream is over: the session ended, tmux went away, or it sat idle. */
  end(e: ScreenEnd): void;
}

/** A control-mode tmux process, as the watcher uses it (a fake in the tests). It is only read from. */
export interface ControlProcess {
  end(): void;
  kill(): void;
  /** stdout, as latin1. */
  onData(fn: (chunk: string) => void): void;
  onExit(fn: (reason: string | undefined) => void): void;
}

export interface ScreenSetup {
  bin: string;
  /** Passed with -f only on `configServer` (as main.ts runs tmux). */
  configFile?: string;
  configServer?: string;
  log: (line: string) => void;
  /** Runs tmux on `server` (the daemon's runner): only reads (isWatchArgs) and the session id lookup. */
  run: (server: string, args: string[]) => Promise<string>;
  idleMs?: number;
  debounceMs?: number;
  pollMs?: number;
  /** Starts tmux with these arguments (spawnControl by default). */
  spawn?: (bin: string, args: string[]) => ControlProcess;
}

/** `bin args` as a ControlProcess; its stdin stays open (closing it detaches) and is never written. */
export function spawnControl(bin: string, args: string[]): ControlProcess {
  const child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'], env: process.env });
  let err = '';
  child.stdout.setEncoding('latin1');
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (c: string) => (err = (err + c).slice(-500)));
  const exits: Array<(reason: string | undefined) => void> = [];
  const exited = (reason: string | undefined) => {
    for (const fn of exits.splice(0)) fn(reason);
  };
  child.on('error', (e) => exited(`cannot run tmux: ${e.message}`));
  child.on('exit', () => exited(err.trim() ? `tmux: ${err.trim()}` : undefined));
  child.stdin.on('error', () => exited('tmux went away.'));
  return {
    end: () => {
      child.stdin.end();
      const kill = setTimeout(() => child.kill(), 1000);
      kill.unref();
      child.once('exit', () => clearTimeout(kill));
    },
    kill: () => child.kill(),
    onData: (fn) => child.stdout.on('data', fn),
    onExit: (fn) => exits.push(fn),
  };
}

class Watcher {
  readonly id = randomBytes(12).toString('base64url');
  private proc: ControlProcess | undefined;
  private idle: NodeJS.Timeout | undefined;
  private debounce: NodeJS.Timeout | undefined;
  private poll: NodeJS.Timeout | undefined;
  private quiet = 0;
  private closed = false;
  private capturing = false;
  private dirty = false;
  /** The lines the page has (their keys), and the size it was sent. */
  private keys: string[] = [];
  private size = '';

  constructor(
    readonly pane: string,
    private readonly server: string,
    private readonly sink: ScreenSink,
    private readonly s: ScreenSetup,
    private readonly onClose: (w: Watcher) => void,
  ) {}

  /** A read on the pane's server; anything but a read throws. */
  private read(args: string[]): Promise<string> {
    if (!isWatchArgs(args)) throw new Error(`not a command the screen stream runs: ${args.join(' ')}`);
    return this.s.run(this.server, args);
  }

  /** Attaches (or starts reading), then sends the first frame. Rejects when tmux does not answer. */
  async start(): Promise<void> {
    const timeout = setTimeout(() => this.close({ code: 'failed', reason: 'tmux did not answer.' }), START_TIMEOUT_MS);
    try {
      const focus = (await this.read(focusEventsArgs()).catch(() => 'off')).trim();
      if (focus === 'on') {
        // Attaching would make the pane focused (an `\e[I` to Claude): read it every so often instead.
        this.s.log(`screen on ${this.pane}: focus-events is on, reading the pane instead of attaching`);
      } else {
        const session = (await this.s.run(this.server, ['display-message', '-p', '-t', this.pane, '#{session_id}'])).trim();
        if (!isSessionId(session)) throw new Error(`no tmux session for ${this.pane}`);
        if (this.closed) return;
        const args = serverArgs(this.server, watchArgs(session), this.server === this.s.configServer ? this.s.configFile : undefined);
        const proc = (this.s.spawn ?? spawnControl)(this.s.bin, args);
        this.proc = proc;
        const parser = new ControlParser({
          changed: (p) => {
            if (p === undefined || p === this.pane) this.schedule();
          },
          reply: () => {},
          exit: (reason) => this.close({ code: 'ended', reason: reason ? `tmux: ${reason}` : 'The session ended.' }),
        });
        proc.onData((c) => parser.push(c));
        proc.onExit((reason) => this.close({ code: reason ? 'failed' : 'ended', reason: reason ?? 'The session ended.' }));
      }
      if (this.closed) return;
      this.idle = setTimeout(() => this.close({ code: 'idle', reason: 'Paused after 10 minutes.' }), this.s.idleMs ?? SCREEN_IDLE_MS);
      await this.capture();
      if (!this.proc) this.next();
    } finally {
      clearTimeout(timeout);
    }
  }

  /** Without a control client: the next read, soon while the pane changes, slower while it does not. */
  private next(): void {
    if (this.closed) return;
    const fast = this.s.pollMs ?? SCREEN_POLL_MS;
    const ms = Math.min(SCREEN_POLL_IDLE_MS, fast * (1 + Math.floor(this.quiet / 4)));
    this.poll = setTimeout(() => {
      void this.capture()
        .then((changed) => {
          this.quiet = changed ? 0 : this.quiet + 1;
          this.next();
        })
        .catch((err: unknown) => this.failed(err));
    }, ms);
  }

  private failed(err: unknown): void {
    if (this.closed) return;
    const m = (err as Error).message;
    this.close(/can't find|no server/i.test(m) ? { code: 'ended', reason: 'The session ended.' } : { code: 'failed', reason: `tmux failed: ${m}` });
  }

  private schedule(): void {
    if (this.closed || this.debounce) return;
    this.debounce = setTimeout(() => {
      this.debounce = undefined;
      void this.capture().catch((err: unknown) => this.failed(err));
    }, this.s.debounceMs ?? SCREEN_DEBOUNCE_MS);
  }

  /** Captures the pane and sends what changed (nothing when nothing did). One at a time: output meanwhile captures again after. */
  private async capture(): Promise<boolean> {
    if (this.capturing) {
      this.dirty = true;
      return false;
    }
    this.capturing = true;
    let sent = false;
    try {
      do {
        this.dirty = false;
        const [sizeOut, text] = await Promise.all([this.read(paneSizeArgs(this.pane)), this.read(screenCaptureArgs(this.pane))]);
        if (this.closed) return sent;
        const size = parsePaneSize(sizeOut.split('\n')[0]);
        const lines = ansiToSpans(text);
        const keys = lines.map(lineKey);
        const sizeKey = size ? `${size.cols}x${size.rows}` : '';
        if (sizeKey === this.size && keys.length === this.keys.length && keys.every((k, i) => k === this.keys[i])) continue;
        const { drop, keep } = screenDiff(this.keys, keys);
        this.keys = keys;
        this.size = sizeKey;
        this.sink.frame({ cols: size?.cols ?? 0, rows: size?.rows ?? 0, drop, keep, lines: lines.slice(keep) });
        sent = true;
      } while (this.dirty && !this.closed);
    } finally {
      this.capturing = false;
    }
    return sent;
  }

  close(e: ScreenEnd = { code: 'ended', reason: 'Closed.' }): void {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.idle);
    clearTimeout(this.debounce);
    clearTimeout(this.poll);
    // Closing stdin detaches the control client; the kill is in case tmux does not notice.
    this.proc?.end();
    this.sink.end(e);
    this.onClose(this);
  }
}

export class ScreenHub {
  private readonly watchers = new Map<string, Watcher>();

  constructor(private readonly s: ScreenSetup) {}

  get size(): number {
    return this.watchers.size;
  }

  /**
   * Streams `pane` of tmux server `server` into `sink`: 'busy' at MAX_SCREENS, else its id once the first frame is
   * sent. Throws when tmux cannot attach (the sink gets end() too).
   */
  async open(server: string, pane: string, sink: ScreenSink): Promise<string | 'busy'> {
    if (!isPaneId(pane)) throw new Error(`not a tmux pane id: ${pane}`);
    if (this.watchers.size >= MAX_SCREENS) return 'busy';
    const w = new Watcher(pane, server, sink, this.s, (x) => this.watchers.delete(x.id));
    this.watchers.set(w.id, w);
    try {
      await w.start();
    } catch (err) {
      w.close({ code: 'failed', reason: (err as Error).message });
      throw err;
    }
    return w.id;
  }

  close(id: string): void {
    this.watchers.get(id)?.close();
  }

  closeAll(): void {
    for (const w of [...this.watchers.values()]) w.close({ code: 'ended', reason: 'Web access stopped.' });
  }
}
