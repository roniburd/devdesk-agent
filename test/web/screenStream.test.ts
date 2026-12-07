import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyScreenFrame, screenDiff } from '../../src/core/web/screenDiff';
import { ControlParser, focusEventsArgs, isWatchArgs, paneSizeArgs, parseControlLine, parsePaneSize, screenCaptureArgs, watchArgs } from '../../src/core/web/screenStream';
import { isMutating, parseKeyBody, parseRoute } from '../../src/core/web/routes';
import type { ScreenEnd, ScreenFrame } from '../../src/core/web/types';
import { type ControlProcess, MAX_SCREENS, ScreenHub } from '../../src/web/screenStream';

describe('control-mode protocol', () => {
  it('classifies lines', () => {
    expect(parseControlLine('%output %3 hi\\012')).toEqual({ kind: 'output', pane: '%3' });
    expect(parseControlLine('%layout-change @1 x')).toEqual({ kind: 'layout' });
    expect(parseControlLine('%begin 1 2 0')).toEqual({ kind: 'begin' });
    expect(parseControlLine('%end 1 2 0')).toEqual({ kind: 'end', error: false });
    expect(parseControlLine('%error 1 2 0')).toEqual({ kind: 'end', error: true });
    expect(parseControlLine('%exit')).toEqual({ kind: 'exit', reason: '' });
    expect(parseControlLine('%window-renamed @1 x')).toEqual({ kind: 'other' });
  });

  it('splits replies from notifications across chunks, skipping the attach reply', () => {
    const got: string[] = [];
    const p = new ControlParser({
      changed: (pane) => got.push(`changed ${pane}`),
      reply: (lines, error) => got.push(`reply ${error} ${lines.join('|')}`),
      exit: (r) => got.push(`exit ${r}`),
    });
    p.push('%begin 1 1 0\n%end 1 1 0\n%output %1 a\\012\n%beg');
    p.push('in 1 2 1\nline one\n%output %1 not output\n%end 1 2 1\n%layout-change @1 x\n%begin 1 3 1\nbad\n%error 1 3 1\n%exit detached\n');
    expect(got).toEqual(['changed %1', 'reply false line one|%output %1 not output', 'changed undefined', 'reply true bad', 'exit detached']);
  });

  it('attaches by session id with ignore-size, and reads only', () => {
    expect(watchArgs('$3')).toEqual(['-C', 'attach-session', '-f', 'ignore-size', '-t', '$3']);
    expect(() => watchArgs('=x; kill-server')).toThrow();
    expect(screenCaptureArgs('%7')).toEqual(['capture-pane', '-p', '-e', '-S', '-200', '-t', '%7']);
    expect(paneSizeArgs('%7')).toEqual(['display-message', '-p', '-t', '%7', '#{pane_width} #{pane_height}']);
    expect(() => screenCaptureArgs('=x; kill-server')).toThrow();
    for (const ok of [screenCaptureArgs('%7'), paneSizeArgs('%7'), focusEventsArgs()]) expect(isWatchArgs(ok)).toBe(true);
    for (const bad of [['refresh-client', '-C', '40x20'], ['send-keys', '-t', '%7', '-H', '61'], ['switch-client', '-t', '%7'], ['resize-window', '-x', '40'], ['capture-pane', '-p', '-e', '-S', '-200', '-t', '%7;kill-server'], ['display-message', '-p', '-t', '%7', '#{pane_pid}']]) {
      expect(isWatchArgs(bad)).toBe(false);
    }
    expect(parsePaneSize('180 50')).toEqual({ cols: 180, rows: 50 });
    expect(parsePaneSize('x')).toBeUndefined();
  });
});

describe('screenDiff', () => {
  it('finds a scroll, an append, a change at the bottom and a redraw', () => {
    expect(screenDiff([], ['a'])).toEqual({ drop: 0, keep: 0 });
    expect(screenDiff(['a', 'b', 'c'], ['a', 'b', 'c', 'd'])).toEqual({ drop: 0, keep: 3 });
    expect(screenDiff(['a', 'b', 'c', 'd'], ['b', 'c', 'd', 'e'])).toEqual({ drop: 1, keep: 3 });
    expect(screenDiff(['a', 'b', 'c', 'd'], ['a', 'b', 'x', 'y'])).toEqual({ drop: 0, keep: 2 });
    expect(screenDiff(['a', 'b'], ['x', 'y'])).toEqual({ drop: 0, keep: 0 });
  });

  it('applies frames back to the same lines', () => {
    const cases: [string[], string[]][] = [
      [['a', 'b', 'c', 'd'], ['b', 'c', 'd', 'e', 'f']],
      [['a', 'b', 'c'], ['a', 'x']],
      [[], ['a']],
    ];
    for (const [prev, next] of cases) {
      const { drop, keep } = screenDiff(prev, next);
      expect(applyScreenFrame(prev, { drop, keep, lines: next.slice(keep) })).toEqual(next);
    }
  });
});

describe('screen routes', () => {
  it('routes the screen stream, and the terminal routes and settings are gone', () => {
    expect(parseRoute('GET', '/api/sessions/abc/screen')).toEqual({ kind: 'screen', id: 'abc' });
    expect(parseRoute('POST', '/api/sessions/abc/screen')).toEqual({ status: 405 });
    expect(isMutating({ kind: 'screen', id: 'a' })).toBe(false);
    for (const p of ['/api/sessions/abc/term', '/api/sessions/abc/term/input', '/api/sessions/abc/term/resize', '/api/settings', '/term.js', '/term.css']) {
      expect(parseRoute('GET', p)).toEqual({ status: 404 });
      expect(parseRoute('POST', p)).toEqual({ status: 404 });
    }
  });

  it('takes the tray flag on a key, and nothing else', () => {
    expect(parseKeyBody({ key: 'Up', tray: true })).toEqual({ key: 'Up', tray: true });
    expect(parseKeyBody({ key: 'Up', tray: false })).toEqual({ key: 'Up' });
    expect(parseKeyBody({ key: 'C-c' })).toEqual({ key: 'C-c' });
    expect(parseKeyBody({ key: 'Up', tray: 'yes' })).toMatchObject({ status: 400 });
    expect(parseKeyBody({ key: 'C-z' })).toMatchObject({ status: 400 });
  });
});

/**
 * A fake control client: it answers the capture and size reads from `screen` and `size`, records every line written,
 * and plays %output when the test calls `output()`.
 */
function fakeTmux(o: { focus?: 'on' | 'off' } = {}) {
  const ran: string[][] = [];
  const spawned: string[][] = [];
  const procs: Array<{ data?: (c: string) => void; exit?: (r: string | undefined) => void; ended: boolean }> = [];
  let screen = ['one', 'two'];
  let size = '120 40';
  const spawn = (_bin: string, args: string[]): ControlProcess => {
    spawned.push(args);
    const p: (typeof procs)[number] = { ended: false };
    procs.push(p);
    // The attach's own reply, once the watcher listens.
    queueMicrotask(() => p.data?.('%begin 1 1 0\n%end 1 1 0\n'));
    return {
      end: () => {
        p.ended = true;
        queueMicrotask(() => p.exit?.(undefined));
      },
      kill: () => {},
      onData: (fn) => (p.data = fn),
      onExit: (fn) => (p.exit = fn),
    };
  };
  const run = async (_server: string, args: string[]) => {
    ran.push(args);
    if (args[0] === 'capture-pane') return `${screen.join('\n')}\n`;
    if (args[0] === 'show-options') return `${o.focus ?? 'off'}\n`;
    if (args[0] === 'display-message' && args[4] === '#{session_id}') return '$2\n';
    if (args[0] === 'display-message') return `${size}\n`;
    throw new Error(`unknown command ${args[0]}`);
  };
  return {
    spawn,
    run,
    ran,
    spawned,
    procs,
    setScreen: (s: string[]) => (screen = s),
    setSize: (s: string) => (size = s),
    output: (pane = '%5', i = procs.length - 1) => procs[i].data?.(`%output ${pane} x\\012\n`),
  };
}

const flush = async (ms = 0) => {
  await vi.advanceTimersByTimeAsync(ms);
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

describe('ScreenHub with a fake tmux', () => {
  afterEach(() => vi.useRealTimers());

  const setup = (t: ReturnType<typeof fakeTmux>, idleMs = 60_000) =>
    new ScreenHub({ bin: 'tmux', log: () => {}, run: t.run, spawn: t.spawn, idleMs, debounceMs: 120, pollMs: 250 });
  const sink = () => {
    const frames: ScreenFrame[] = [];
    const ends: ScreenEnd[] = [];
    return { frames, ends, sink: { frame: (f: ScreenFrame) => frames.push(f), end: (e: ScreenEnd) => ends.push(e) } };
  };

  it('sends the screen, then what changed after a burst of output, debounced; never sizes or types', async () => {
    vi.useFakeTimers();
    const t = fakeTmux();
    const hub = setup(t);
    const s = sink();
    const open = hub.open('uxlab', '%5', s.sink);
    await flush();
    expect(typeof (await open)).toBe('string');
    expect(t.spawned[0]).toEqual(['-L', 'uxlab', '-C', 'attach-session', '-f', 'ignore-size', '-t', '$2']);
    expect(s.frames).toHaveLength(1);
    expect(s.frames[0]).toMatchObject({ cols: 120, rows: 40, drop: 0, keep: 0 });
    expect(s.frames[0].lines.map((l) => l.map((x) => x.text).join(''))).toEqual(['one', 'two']);

    t.setScreen(['two', 'three', 'four']);
    t.output();
    t.output();
    t.output('%9'); // another pane of the session: not this screen
    await flush(50);
    expect(s.frames).toHaveLength(1);
    await flush(100);
    expect(s.frames).toHaveLength(2);
    expect(s.frames[1]).toMatchObject({ drop: 1, keep: 1 });
    expect(s.frames[1].lines.map((l) => l.map((x) => x.text).join(''))).toEqual(['three', 'four']);

    // Output that changed nothing sends nothing.
    t.output();
    await flush(200);
    expect(s.frames).toHaveLength(2);
    // A resize of the pane (a layout change) sends its new size.
    t.setSize('80 24');
    t.procs[0].data?.('%layout-change @1 abc\n');
    await flush(200);
    expect(s.frames.at(-1)).toMatchObject({ cols: 80, rows: 24, drop: 0, keep: 3, lines: [] });

    // Every command run is a read (the session id lookup aside); nothing is ever written to the control client.
    const reads = t.ran.filter((a) => a[4] !== '#{session_id}');
    expect(reads.length).toBeGreaterThan(0);
    for (const a of reads) expect(isWatchArgs(a)).toBe(true);
    expect(t.ran.some((a) => /refresh-client|send-keys|resize|switch-client/.test(a[0]))).toBe(false);
    hub.closeAll();
    expect(s.ends).toEqual([{ code: 'ended', reason: 'Web access stopped.' }]);
    expect(t.procs[0].ended).toBe(true);
  });

  it('with focus-events on, never attaches (that would focus the pane): it reads the pane, faster while it changes', async () => {
    vi.useFakeTimers();
    const t = fakeTmux({ focus: 'on' });
    const hub = setup(t);
    const s = sink();
    const open = hub.open('uxlab', '%5', s.sink);
    await flush();
    await open;
    expect(t.spawned).toEqual([]);
    expect(s.frames).toHaveLength(1);
    t.setScreen(['one', 'two', 'three']);
    await flush(260);
    expect(s.frames).toHaveLength(2);
    expect(s.frames[1]).toMatchObject({ drop: 0, keep: 2 });
    const before = t.ran.length;
    await flush(5000);
    // Unchanged, it reads less often (at most once a second).
    expect(t.ran.length - before).toBeLessThan(2 * 2 * 20);
    for (const a of t.ran) expect(isWatchArgs(a)).toBe(true);
    hub.closeAll();
    const after = t.ran.length;
    await flush(3000);
    expect(t.ran.length).toBe(after);
  });

  it('closes after its idle time', async () => {
    vi.useFakeTimers();
    const t = fakeTmux();
    const hub = setup(t, 5000);
    const s = sink();
    const open = hub.open('uxlab', '%5', s.sink);
    await flush();
    await open;
    expect(hub.size).toBe(1);
    await flush(5000);
    expect(s.ends.map((e) => e.code)).toEqual(['idle']);
    expect(hub.size).toBe(0);
  });

  it(`refuses past MAX_SCREENS (${MAX_SCREENS}) and frees a slot on close`, async () => {
    vi.useFakeTimers();
    const t = fakeTmux();
    const hub = setup(t);
    const ids: string[] = [];
    for (let i = 0; i < MAX_SCREENS; i++) {
      const open = hub.open('uxlab', '%5', sink().sink);
      await flush();
      ids.push((await open) as string);
    }
    expect(await hub.open('uxlab', '%5', sink().sink)).toBe('busy');
    hub.close(ids[0]);
    const again = hub.open('uxlab', '%5', sink().sink);
    await flush();
    expect(await again).not.toBe('busy');
    hub.closeAll();
    expect(hub.size).toBe(0);
  });

  it('ends when tmux exits, and fails a pane id that is not one', async () => {
    vi.useFakeTimers();
    const t = fakeTmux();
    const hub = setup(t);
    const s = sink();
    const open = hub.open('uxlab', '%5', s.sink);
    await flush();
    await open;
    t.procs[0].exit?.(undefined);
    expect(s.ends.map((e) => e.code)).toEqual(['ended']);
    await expect(hub.open('uxlab', '%5; kill-server', s.sink)).rejects.toThrow();
  });
});

let hasTmux = true;
try {
  execFileSync('tmux', ['-V']);
} catch {
  hasTmux = false;
}

describe.skipIf(!hasTmux)('ScreenHub against a real tmux', () => {
  const server = `devdesk-screen-test-${process.pid}`;
  const t = (...a: string[]) => execFileSync('tmux', ['-L', server, '-f', '/dev/null', ...a]).toString().trim();
  const wait = async (ok: () => boolean, ms = 3000) => {
    for (const end = Date.now() + ms; Date.now() < end && !ok(); ) await new Promise((r) => setTimeout(r, 30));
  };
  afterEach(() => {
    try {
      t('kill-server');
    } catch {
      // already gone
    }
  });

  it('streams the pane with its history, keeps the window size, and ends with the session', async () => {
    t('new-session', '-d', '-s', 'claude', '-x', '150', '-y', '20', 'sh');
    const pane = t('display', '-p', '-t', '=claude:', '#{pane_id}');
    const hub = new ScreenHub({
      bin: 'tmux',
      configFile: '/dev/null',
      configServer: server,
      log: () => {},
      run: async (_s, args) => execFileSync('tmux', ['-L', server, ...args]).toString(),
    });
    const frames: ScreenFrame[] = [];
    let ended: ScreenEnd | undefined;
    let lines: ScreenFrame['lines'] = [];
    const id = await hub.open(server, pane, {
      frame: (f) => {
        frames.push(f);
        lines = applyScreenFrame(lines, f);
      },
      end: (e) => (ended = e),
    });
    expect(typeof id).toBe('string');
    expect(frames[0]).toMatchObject({ cols: 150, rows: 20 });
    t('send-keys', '-t', pane, 'for i in $(seq 1 60); do echo row-$i; done; echo héllo', 'Enter');
    const text = () => lines.map((l) => l.map((s) => s.text).join(''));
    await wait(() => text().includes('héllo'));
    expect(text()).toContain('héllo');
    // History above the visible 20 rows came too.
    expect(text()).toContain('row-30');
    expect(t('display', '-p', '-t', pane, '#{window_width}x#{window_height}')).toBe('150x20');
    t('kill-session', '-t', '=claude');
    await wait(() => ended !== undefined);
    expect(ended).toBeDefined();
    expect(hub.size).toBe(0);
  });

  it('sends the pane no focus event with focus-events on (it reads instead of attaching), and still streams it', async () => {
    t('new-session', '-d', '-s', 'claude', '-x', '100', '-y', '20', "printf '\\033[?1004h'; cat -v");
    t('set', '-g', 'focus-events', 'on');
    const pane = t('display', '-p', '-t', '=claude:', '#{pane_id}');
    const hub = new ScreenHub({ bin: 'tmux', configFile: '/dev/null', configServer: server, log: () => {}, run: async (_s, args) => execFileSync('tmux', ['-L', server, ...args]).toString() });
    let lines: ScreenFrame['lines'] = [];
    await hub.open(server, pane, { frame: (f) => (lines = applyScreenFrame(lines, f)), end: () => {} });
    t('send-keys', '-t', pane, 'hello', 'Enter');
    await wait(() => lines.some((l) => l.map((s) => s.text).join('').includes('hello')));
    expect(lines.some((l) => l.map((s) => s.text).join('').includes('hello'))).toBe(true);
    expect(t('capture-pane', '-p', '-t', pane)).not.toContain('^[[I');
    expect(t('list-clients', '-F', '#{client_flags}')).toBe('');
    hub.closeAll();
  });
});
