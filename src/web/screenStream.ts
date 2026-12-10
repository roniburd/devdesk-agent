import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { claudeRunsIn } from '../core/paneScreen';
import { isPaneId, serverArgs } from '../core/tmux';
import { attachArgs, captureCommand, ControlParser, geometryCommand, isSessionId, parseGeometry, reclaimCommand } from '../core/web/screenStream';
import { opCommands, seedBytes, sizeCommand, type TermOp } from '../core/web/terminal';
import type { ScreenEnd, TermSize } from '../core/web/types';

/**
 * The Screen tab's terminal, its tmux side: one control-mode client per open Screen tab, attached to the pane's
 * session. It takes the page's size (`refresh-client -C`), sends the page the pane's picture once and then the pane's
 * output bytes as they come, and types what the page's terminal box sends into that pane only, after checking that
 * Claude still runs there. It ends when the page goes, when the session ends, or after SCREEN_IDLE_MS without input,
 * so a forgotten phone does not keep the desktop's window at its size.
 */

/** At most this many screen streams at once, across every page. */
export const MAX_SCREENS = 6;
/** A stream with no input or resize for this long is closed (the page opens it again while someone uses it). */
export const SCREEN_IDLE_MS = 10 * 60_000;
/** Output is gathered this long into one event, so a redraw is one message and not hundreds. */
export const SCREEN_FLUSH_MS = 16;
/** How long the check that Claude runs in the pane is trusted, so typing does not list the processes on every batch. */
export const GUARD_MS = 1000;
/** A control client that does not answer its first commands in this long is given up. */
const START_TIMEOUT_MS = 10_000;
const FIELD = '\t';

export interface ScreenSink {
  /** The pane's size, first and whenever it changes. */
  size(s: TermSize): void;
  /** Output bytes for the page's terminal, in order (the first call is the pane's whole picture). */
  data(bytes: Buffer): void;
  /** The stream is over: the session ended, tmux went away, or it sat idle. */
  end(e: ScreenEnd): void;
}

/** A control-mode tmux process, as the stream uses it (a fake in the tests). */
export interface ControlProcess {
  /** One command line (without the newline). */
  write(line: string): void;
  end(): void;
  kill(): void;
  /** stdout, as latin1. */
  onData(fn: (chunk: string) => void): void;
  onExit(fn: (reason: string | undefined) => void): void;
}

export type InputResult = { status: 200 } | { status: 404 | 409; error: string };

export interface ScreenSetup {
  bin: string;
  /** Passed with -f only on `configServer` (as main.ts runs tmux). */
  configFile?: string;
  configServer?: string;
  log: (line: string) => void;
  /** Runs tmux on `server` (the daemon's runner): the session id lookup and the pane check before input. */
  run: (server: string, args: string[]) => Promise<string>;
  idleMs?: number;
  flushMs?: number;
  /** Starts tmux with these arguments (spawnControl by default). */
  spawn?: (bin: string, args: string[]) => ControlProcess;
  /** Why the page may not type into `pane` now, or undefined when it may (paneGuard by default). */
  guard?: (server: string, pane: string) => Promise<string | undefined>;
}

/** `bin args` as a ControlProcess: stdin takes command lines, and closing it detaches. */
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
    write: (line) => void child.stdin.write(`${line}\n`),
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

/**
 * The default guard: the page types only while Claude runs in the pane (not its shell after Claude exited, nor a
 * program a `!` command started) and the pane is not in a tmux mode such as copy mode.
 */
export function paneGuard(run: ScreenSetup['run']): NonNullable<ScreenSetup['guard']> {
  return async (server, pane) => {
    if (!isPaneId(pane)) return 'Not a tmux pane.';
    const out = await run(server, ['display-message', '-p', '-t', pane, ['#{pane_pid}', '#{pane_current_command}', '#{pane_in_mode}'].join(FIELD)]);
    const [pid, command = '', inMode = '0'] = out.replace(/\n$/, '').split(FIELD);
    if (inMode.trim() === '1') return 'The pane is scrolled back (tmux copy mode): leave it (q or Escape in its terminal), then type again.';
    if (!(await claudeRunsIn(Number(pid), command.trim()))) return "Claude isn't running in this pane, so nothing was typed.";
    return undefined;
  };
}

class Watcher {
  readonly id = randomBytes(12).toString('base64url');
  private proc: ControlProcess | undefined;
  private replies: Array<(lines: string[], error: boolean) => void> = [];
  private idle: NodeJS.Timeout | undefined;
  private flushTimer: NodeJS.Timeout | undefined;
  private out: Buffer[] = [];
  private held: Buffer[] = [];
  /** 'before': output the capture shows anyway, dropped; 'held': after the capture, kept for after the picture. */
  private phase: 'before' | 'held' | 'live' = 'before';
  private closed = false;
  private shown: TermSize | undefined;
  private lastSeq = -1;
  /** Input batches one after the other, so a batch's seq is checked only once the batch before it is typed. */
  private queue: Promise<unknown> = Promise.resolve();
  private guarded: { at: number; why: string | undefined } | undefined;

  constructor(
    readonly pane: string,
    readonly user: string,
    private size: TermSize,
    private readonly server: string,
    private readonly sink: ScreenSink,
    private readonly s: ScreenSetup,
    private readonly onClose: (w: Watcher) => void,
  ) {}

  /** Attaches, takes the page's size, then sends the pane's picture. Rejects when tmux does not answer. */
  async start(): Promise<void> {
    const timeout = setTimeout(() => this.close({ code: 'failed', reason: 'tmux did not answer.' }), START_TIMEOUT_MS);
    try {
      const session = (await this.s.run(this.server, ['display-message', '-p', '-t', this.pane, '#{session_id}'])).trim();
      if (!isSessionId(session)) throw new Error(`no tmux session for ${this.pane}`);
      if (this.closed) return;
      const args = serverArgs(this.server, attachArgs(session), this.server === this.s.configServer ? this.s.configFile : undefined);
      const proc = (this.s.spawn ?? spawnControl)(this.s.bin, args);
      this.proc = proc;
      const parser = new ControlParser({
        output: (p, bytes) => this.output(p, bytes),
        layout: () => void this.checkSize(),
        reply: (lines, error) => this.replies.shift()?.(lines, error),
        exit: (reason) => this.close({ code: 'ended', reason: reason ? `tmux: ${reason}` : 'The session ended.' }),
      });
      proc.onData((c) => parser.push(c));
      proc.onExit((reason) => this.close({ code: reason ? 'failed' : 'ended', reason: reason ?? 'The session ended.' }));
      this.touch();
      await this.command(sizeCommand(this.size));
      await this.command(reclaimCommand(this.pane));
      // The capture and the cursor in one command line (two replies), which tmux runs without reading the pane in
      // between, so the cursor belongs to the picture. Output after its reply is held for after the picture (set while parsing, not
      // after the await, which only runs once the whole chunk is parsed).
      const [capture, geometry] = await this.commands(`${captureCommand(this.pane)} ; ${geometryCommand(this.pane)}`, 2, () => (this.phase = 'held'));
      if (this.closed) return;
      const geo = parseGeometry(geometry[0]);
      if (!geo) throw new Error('tmux did not give the pane its size.');
      this.shown = { cols: geo.cols, rows: geo.rows };
      this.sink.size(this.shown);
      this.sink.data(seedBytes(Buffer.from(capture.join('\n'), 'latin1'), geo));
      for (const b of this.held.splice(0)) this.sink.data(b);
      this.phase = 'live';
    } finally {
      clearTimeout(timeout);
    }
  }

  /** One command line; resolves with its reply lines (an error reply rejects). */
  private command(line: string, onReply?: () => void): Promise<string[]> {
    return this.commands(line, 1, onReply).then((r) => r[0]);
  }

  /**
   * One command line of `n` commands (`a ; b`), which tmux answers with a reply each; resolves with their lines once
   * the last one came. `onFirst` runs as the first reply is parsed.
   */
  private commands(line: string, n: number, onFirst?: () => void): Promise<string[][]> {
    const proc = this.proc;
    if (this.closed || !proc) return Promise.reject(new Error('the screen stream is closed'));
    return new Promise((resolve, reject) => {
      const got: string[][] = [];
      let failed = false;
      for (let i = 0; i < n; i++) {
        this.replies.push((lines, error) => {
          if (i === 0 && !error) onFirst?.();
          if (error && !failed) {
            failed = true;
            reject(new Error(lines.join(' ') || 'tmux refused the command'));
          }
          got.push(lines);
          if (got.length === n && !failed) resolve(got);
        });
      }
      proc.write(line);
    });
  }

  private output(pane: string, bytes: Buffer): void {
    if (pane !== this.pane || this.closed || !bytes.length) return;
    if (this.phase === 'before') return;
    if (this.phase === 'held') {
      this.held.push(bytes);
      return;
    }
    this.out.push(bytes);
    this.flushTimer ??= setTimeout(() => this.flush(), this.s.flushMs ?? SCREEN_FLUSH_MS);
  }

  private flush(): void {
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    if (this.closed || !this.out.length) return;
    this.sink.data(Buffer.concat(this.out.splice(0)));
  }

  /** After a layout change: the pane's size again, sent when it changed. */
  private async checkSize(): Promise<void> {
    if (this.phase !== 'live') return;
    const geo = parseGeometry((await this.command(geometryCommand(this.pane)).catch(() => []))[0]);
    if (!geo || this.closed) return;
    if (this.shown && geo.cols === this.shown.cols && geo.rows === this.shown.rows) return;
    this.flush();
    this.shown = { cols: geo.cols, rows: geo.rows };
    this.sink.size(this.shown);
  }

  private touch(): void {
    clearTimeout(this.idle);
    this.idle = setTimeout(() => this.close({ code: 'idle', reason: 'Paused after 10 minutes without typing.' }), this.s.idleMs ?? SCREEN_IDLE_MS);
  }

  private async why(): Promise<string | undefined> {
    if (this.guarded && Date.now() - this.guarded.at < GUARD_MS) return this.guarded.why;
    const why = await (this.s.guard ?? paneGuard(this.s.run))(this.server, this.pane).catch((err: unknown) => `tmux failed: ${(err as Error).message}`);
    this.guarded = { at: Date.now(), why };
    return why;
  }

  /** Types batch `seq` (once: a batch it already typed is not typed again). */
  input(seq: number, ops: readonly TermOp[]): Promise<InputResult> {
    const run = this.queue.then(async (): Promise<InputResult> => {
      if (this.closed) return { status: 404, error: 'The screen stream is closed: open the Screen tab again.' };
      if (this.phase !== 'live') return { status: 409, error: 'The terminal is not ready yet.' };
      if (seq <= this.lastSeq) return { status: 200 };
      const why = await this.why();
      if (why) return { status: 409, error: why };
      if (this.closed) return { status: 404, error: 'The screen stream is closed: open the Screen tab again.' };
      this.lastSeq = seq;
      this.touch();
      const lines = [reclaimCommand(this.pane), ...ops.flatMap((op) => opCommands(this.pane, op))];
      const done = await Promise.allSettled(lines.map((l) => this.command(l)));
      const failed = done.find((d): d is PromiseRejectedResult => d.status === 'rejected');
      if (failed) this.s.log(`screen ${this.id} on ${this.pane}: tmux refused input: ${(failed.reason as Error).message}`);
      return { status: 200 };
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  async resize(size: TermSize): Promise<void> {
    this.size = size;
    this.touch();
    await this.command(sizeCommand(size));
    await this.command(reclaimCommand(this.pane));
  }

  close(e: ScreenEnd = { code: 'ended', reason: 'Closed.' }): void {
    if (this.closed) return;
    this.flush();
    this.closed = true;
    clearTimeout(this.idle);
    for (const r of this.replies.splice(0)) r([e.reason], true);
    // Closing stdin detaches the control client (and the window goes back to the desktop's size); the kill is in case
    // tmux does not notice.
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
   * Streams `pane` of tmux server `server` into `sink` at `size`, for `user`: 'busy' at MAX_SCREENS, else its id once
   * the pane's picture is sent. Throws when tmux cannot attach (the sink gets end() too).
   */
  async open(server: string, pane: string, size: TermSize, user: string, sink: ScreenSink): Promise<string | 'busy'> {
    if (!isPaneId(pane)) throw new Error(`not a tmux pane id: ${pane}`);
    if (this.watchers.size >= MAX_SCREENS) return 'busy';
    const w = new Watcher(pane, user, size, server, sink, this.s, (x) => this.watchers.delete(x.id));
    this.watchers.set(w.id, w);
    try {
      await w.start();
    } catch (err) {
      w.close({ code: 'failed', reason: (err as Error).message });
      throw err;
    }
    return w.id;
  }

  /** The open stream `id` of `user` on `pane`; undefined when it is closed, or someone else's or another session's. */
  private mine(id: string, user: string, pane: string): Watcher | undefined {
    const w = this.watchers.get(id);
    return w && w.user === user && w.pane === pane ? w : undefined;
  }

  input(id: string, user: string, pane: string, seq: number, ops: readonly TermOp[]): Promise<InputResult> {
    const w = this.mine(id, user, pane);
    return w ? w.input(seq, ops) : Promise.resolve({ status: 404, error: 'The screen stream is closed: open the Screen tab again.' });
  }

  async resize(id: string, user: string, pane: string, size: TermSize): Promise<InputResult> {
    const w = this.mine(id, user, pane);
    if (!w) return { status: 404, error: 'The screen stream is closed: open the Screen tab again.' };
    await w.resize(size).catch(() => undefined);
    return { status: 200 };
  }

  close(id: string): void {
    this.watchers.get(id)?.close();
  }

  closeAll(): void {
    for (const w of [...this.watchers.values()]) w.close({ code: 'ended', reason: 'Web access stopped.' });
  }
}
