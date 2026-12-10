import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { attachArgs, captureCommand, ControlParser, geometryCommand, parseControlLine, parseGeometry, reclaimCommand } from '../../src/core/web/screenStream';
import { isMutating, parseKeyBody, parseRoute } from '../../src/core/web/routes';
import { seedBytes } from '../../src/core/web/terminal';
import type { ScreenEnd, TermSize } from '../../src/core/web/types';
import { type ControlProcess, GUARD_MS, MAX_SCREENS, ScreenHub, type ScreenSink } from '../../src/web/screenStream';

describe('control-mode protocol', () => {
  it('classifies lines, with the bytes of output', () => {
    expect(parseControlLine('%output %3 hi\\012')).toEqual({ kind: 'output', pane: '%3', bytes: Buffer.from('hi\n') });
    expect(parseControlLine('%layout-change @1 x')).toEqual({ kind: 'layout' });
    expect(parseControlLine('%begin 1 2 0')).toEqual({ kind: 'begin' });
    expect(parseControlLine('%end 1 2 0')).toEqual({ kind: 'end', error: false });
    expect(parseControlLine('%error 1 2 0')).toEqual({ kind: 'end', error: true });
    expect(parseControlLine('%exit')).toEqual({ kind: 'exit', reason: '' });
    expect(parseControlLine('%window-renamed @1 x')).toEqual({ kind: 'other' });
  });

  it('splits replies from notifications across chunks, skipping the attach reply; a captured `%end` line is not the end', () => {
    const got: string[] = [];
    const p = new ControlParser({
      output: (pane, b) => got.push(`output ${pane} ${b.toString('latin1')}`),
      layout: () => got.push('layout'),
      reply: (lines, error) => got.push(`reply ${error} ${lines.join('|')}`),
      exit: (r) => got.push(`exit ${r}`),
    });
    p.push('%begin 1 1 0\n%end 1 1 0\n%output %1 a\\012\n%beg');
    p.push('in 1 2 1\nline one\n%end 9 9 9\n%output %1 not output\n%end 1 2 1\n%layout-change @1 x\n%begin 1 3 1\nbad\n%error 1 3 1\n%exit detached\n');
    expect(got).toEqual(['output %1 a\n', 'reply false line one|%end 9 9 9|%output %1 not output', 'layout', 'reply true bad', 'exit detached']);
  });

  it('attaches by session id and builds its commands only for real ids', () => {
    expect(attachArgs('$3')).toEqual(['-C', 'attach-session', '-t', '$3']);
    expect(() => attachArgs('=x; kill-server')).toThrow();
    expect(captureCommand('%7')).toBe('capture-pane -p -e -S -200 -t %7');
    expect(geometryCommand('%7')).toBe("display-message -p -t %7 '#{pane_width} #{pane_height} #{cursor_x} #{cursor_y}'");
    expect(reclaimCommand('%7')).toBe('switch-client -t %7');
    for (const f of [captureCommand, geometryCommand, reclaimCommand]) expect(() => f('%7;kill-server')).toThrow();
    expect(parseGeometry('180 50 3 49')).toEqual({ cols: 180, rows: 50, x: 3, y: 49 });
    expect(parseGeometry('180 50')).toBeUndefined();
    expect(parseGeometry('0 50 0 0')).toBeUndefined();
  });
});

describe('screen routes', () => {
  it('routes the screen stream, its input and size, and the old terminal routes stay gone', () => {
    expect(parseRoute('GET', '/api/sessions/abc/screen')).toEqual({ kind: 'screen', id: 'abc' });
    expect(parseRoute('GET', '/api/sessions/abc/screen?cols=80&rows=24')).toEqual({ kind: 'screen', id: 'abc' });
    expect(parseRoute('POST', '/api/sessions/abc/screen')).toEqual({ status: 405 });
    expect(parseRoute('POST', '/api/sessions/abc/screen/input')).toEqual({ kind: 'screenInput', id: 'abc' });
    expect(parseRoute('POST', '/api/sessions/abc/screen/size')).toEqual({ kind: 'screenSize', id: 'abc' });
    expect(parseRoute('GET', '/api/sessions/abc/screen/input')).toEqual({ status: 405 });
    expect(parseRoute('GET', '/api/sessions/abc/screen/size')).toEqual({ status: 405 });
    expect(isMutating({ kind: 'screen', id: 'a' })).toBe(false);
    expect(isMutating({ kind: 'screenInput', id: 'a' })).toBe(true);
    expect(isMutating({ kind: 'screenSize', id: 'a' })).toBe(true);
    for (const p of ['/api/sessions/abc/term', '/api/sessions/abc/term/input', '/api/sessions/abc/screen/other', '/api/settings', '/term.css']) {
      expect(parseRoute('GET', p)).toEqual({ status: 404 });
      expect(parseRoute('POST', p)).toEqual({ status: 404 });
    }
  });

  it('takes the tray flag on a key, and nothing else', () => {
    expect(parseKeyBody({ key: 'Up', tray: true })).toEqual({ key: 'Up', tray: true });
    expect(parseKeyBody({ key: 'Up', tray: false })).toEqual({ key: 'Up' });
    expect(parseKeyBody({ key: 'C-z' })).toMatchObject({ status: 400 });
  });
});

/**
 * A fake control client: it answers each command line written to it as tmux would (a reply block per command, the
 * capture from `screen` and the geometry from `geo`), records the lines, and plays %output when the test asks.
 */
function fakeTmux() {
  const ran: string[][] = [];
  const spawned: string[][] = [];
  const procs: Array<{ data?: (c: string) => void; exit?: (r: string | undefined) => void; ended: boolean; written: string[] }> = [];
  const screen = ['one', 'two'];
  let geo = '120 40 3 1';
  let n = 10;
  const block = (lines: string[]) => {
    n++;
    return `%begin 1 ${n} 1\n${lines.map((l) => `${l}\n`).join('')}%end 1 ${n} 1\n`;
  };
  const spawn = (_bin: string, args: string[]): ControlProcess => {
    spawned.push(args);
    const p: (typeof procs)[number] = { ended: false, written: [] };
    procs.push(p);
    // The attach's own reply, once the stream listens.
    queueMicrotask(() => p.data?.('%begin 1 1 0\n%end 1 1 0\n'));
    return {
      write: (line) => {
        p.written.push(line);
        const replies = line.split(' ; ').map((c) => (c.startsWith('capture-pane') ? block(screen) : c.startsWith('display-message') ? block([geo]) : block([])));
        queueMicrotask(() => p.data?.(replies.join('')));
      },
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
    if (args[0] === 'display-message' && args[4] === '#{session_id}') return '$2\n';
    throw new Error(`unknown command ${args.join(' ')}`);
  };
  return {
    spawn,
    run,
    ran,
    spawned,
    procs,
    setGeo: (g: string) => (geo = g),
    output: (data: string, pane = '%5', i = procs.length - 1) => procs[i].data?.(`%output ${pane} ${data}\n`),
    written: (i = procs.length - 1) => procs[i].written,
  };
}

const flush = async (ms = 0) => {
  await vi.advanceTimersByTimeAsync(ms);
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

describe('ScreenHub with a fake tmux', () => {
  afterEach(() => vi.useRealTimers());

  const SIZE: TermSize = { cols: 60, rows: 20 };
  const setup = (t: ReturnType<typeof fakeTmux>, o: { idleMs?: number; guard?: (s: string, p: string) => Promise<string | undefined> } = {}) =>
    new ScreenHub({ bin: 'tmux', log: () => {}, run: t.run, spawn: t.spawn, idleMs: o.idleMs ?? 60_000, flushMs: 16, guard: o.guard ?? (async () => undefined) });
  const sink = () => {
    const sizes: TermSize[] = [];
    const data: Buffer[] = [];
    const ends: ScreenEnd[] = [];
    const s: ScreenSink = { size: (x) => sizes.push(x), data: (b) => data.push(b), end: (e) => ends.push(e) };
    return { sizes, data, ends, sink: s };
  };
  const opened = async (hub: ScreenHub, s: ReturnType<typeof sink>, user = 'roni') => {
    const open = hub.open('uxlab', '%5', SIZE, user, s.sink);
    await flush();
    return (await open) as string;
  };

  it('attaches without ignore-size, takes the page size, then sends the pane size and its picture', async () => {
    vi.useFakeTimers();
    const t = fakeTmux();
    const hub = setup(t);
    const s = sink();
    const id = await opened(hub, s);
    expect(typeof id).toBe('string');
    expect(t.spawned[0]).toEqual(['-L', 'uxlab', '-C', 'attach-session', '-t', '$2']);
    expect(t.written()).toEqual(['refresh-client -C 60x20', 'switch-client -t %5', `${captureCommand('%5')} ; ${geometryCommand('%5')}`]);
    expect(s.sizes).toEqual([{ cols: 120, rows: 40 }]);
    expect(s.data).toHaveLength(1);
    expect(s.data[0]).toEqual(seedBytes(Buffer.from('one\ntwo'), { x: 3, y: 1 }));
    hub.closeAll();
    expect(s.ends).toEqual([{ code: 'ended', reason: 'Web access stopped.' }]);
    expect(t.procs[0].ended).toBe(true);
  });

  it('forwards output bytes exactly, gathered, only for its pane, a character split across lines whole', async () => {
    vi.useFakeTimers();
    const t = fakeTmux();
    const hub = setup(t);
    const s = sink();
    await opened(hub, s);
    t.output('h\xc3');
    t.output('\xa9\\033[1m');
    t.output('other pane', '%9');
    await flush(5);
    expect(s.data).toHaveLength(1);
    await flush(20);
    expect(s.data).toHaveLength(2);
    expect(s.data[1]).toEqual(Buffer.from('hé\x1b[1m', 'utf8'));
    hub.closeAll();
  });

  it('sends the pane size again when a layout change resized it, and not when it did not', async () => {
    vi.useFakeTimers();
    const t = fakeTmux();
    const hub = setup(t);
    const s = sink();
    await opened(hub, s);
    t.procs[0].data?.('%layout-change @1 abc\n');
    await flush(5);
    expect(s.sizes).toHaveLength(1);
    t.setGeo('60 20 0 0');
    t.procs[0].data?.('%layout-change @1 abc\n');
    await flush(5);
    expect(s.sizes).toEqual([{ cols: 120, rows: 40 }, { cols: 60, rows: 20 }]);
    hub.closeAll();
  });

  it('types a batch once, in order, taking the window back first; another user or stream is refused', async () => {
    vi.useFakeTimers();
    const t = fakeTmux();
    const hub = setup(t);
    const s = sink();
    const id = await opened(hub, s);
    const before = t.written().length;
    expect(await hub.input(id, 'roni', '%5', 1, [{ text: 'hi' }, { key: 'Enter' }])).toEqual({ status: 200 });
    expect(t.written().slice(before)).toEqual(['switch-client -t %5', 'send-keys -t %5 -H 68 69', 'send-keys -t %5 Enter']);
    // The same batch again (a retried POST), or an older one: nothing typed.
    expect(await hub.input(id, 'roni', '%5', 1, [{ text: 'hi' }])).toEqual({ status: 200 });
    expect(await hub.input(id, 'roni', '%5', 0, [{ text: 'hi' }])).toEqual({ status: 200 });
    expect(t.written()).toHaveLength(before + 3);
    expect(await hub.input(id, 'someone', '%5', 2, [{ text: 'x' }])).toMatchObject({ status: 404 });
    expect(await hub.input(id, 'roni', '%6', 2, [{ text: 'x' }])).toMatchObject({ status: 404 });
    expect(await hub.input('nope', 'roni', '%5', 2, [{ text: 'x' }])).toMatchObject({ status: 404 });
    expect(t.written()).toHaveLength(before + 3);
    hub.closeAll();
  });

  it('types batches sent at once in seq order', async () => {
    vi.useFakeTimers();
    const t = fakeTmux();
    const hub = setup(t);
    const s = sink();
    const id = await opened(hub, s);
    const before = t.written().length;
    const a = hub.input(id, 'roni', '%5', 1, [{ text: 'a' }]);
    const b = hub.input(id, 'roni', '%5', 2, [{ text: 'b' }]);
    await flush();
    await Promise.all([a, b]);
    expect(t.written().slice(before).filter((l) => l.startsWith('send-keys'))).toEqual(['send-keys -t %5 -H 61', 'send-keys -t %5 -H 62']);
    hub.closeAll();
  });

  it('refuses input when Claude is not running in the pane, typing nothing, and checks again only after GUARD_MS', async () => {
    vi.useFakeTimers();
    const t = fakeTmux();
    const refused = "Claude isn't running in this pane, so nothing was typed.";
    let why: string | undefined = refused;
    let checks = 0;
    const hub = setup(t, {
      guard: async () => {
        checks++;
        return why;
      },
    });
    const s = sink();
    const id = await opened(hub, s);
    const before = t.written().length;
    expect(await hub.input(id, 'roni', '%5', 1, [{ text: 'rm -rf x' }, { key: 'Enter' }])).toEqual({ status: 409, error: refused });
    expect(await hub.input(id, 'roni', '%5', 1, [{ text: 'x' }])).toMatchObject({ status: 409 });
    expect(checks).toBe(1);
    expect(t.written()).toHaveLength(before);
    why = undefined;
    await flush(GUARD_MS);
    // The refused batch's seq was not used up: the page's retry types it.
    expect(await hub.input(id, 'roni', '%5', 1, [{ text: 'x' }])).toEqual({ status: 200 });
    expect(checks).toBe(2);
    expect(t.written().slice(before)).toContain('send-keys -t %5 -H 78');
    hub.closeAll();
  });

  it('resizes through the control client', async () => {
    vi.useFakeTimers();
    const t = fakeTmux();
    const hub = setup(t);
    const s = sink();
    const id = await opened(hub, s);
    const before = t.written().length;
    expect(await hub.resize(id, 'roni', '%5', { cols: 40, rows: 30 })).toEqual({ status: 200 });
    expect(t.written().slice(before)).toEqual(['refresh-client -C 40x30', 'switch-client -t %5']);
    expect(await hub.resize(id, 'other', '%5', { cols: 40, rows: 30 })).toMatchObject({ status: 404 });
    hub.closeAll();
  });

  it('closes after its idle time without input, and input keeps it open', async () => {
    vi.useFakeTimers();
    const t = fakeTmux();
    const hub = setup(t, { idleMs: 5000 });
    const s = sink();
    const id = await opened(hub, s);
    await flush(4000);
    await hub.input(id, 'roni', '%5', 1, [{ text: 'x' }]);
    await flush(4000);
    expect(hub.size).toBe(1);
    await flush(1100);
    expect(s.ends.map((e) => e.code)).toEqual(['idle']);
    expect(hub.size).toBe(0);
  });

  it(`refuses past MAX_SCREENS (${MAX_SCREENS}) and frees a slot on close`, async () => {
    vi.useFakeTimers();
    const t = fakeTmux();
    const hub = setup(t);
    const ids: string[] = [];
    for (let i = 0; i < MAX_SCREENS; i++) ids.push(await opened(hub, sink()));
    expect(await hub.open('uxlab', '%5', SIZE, 'roni', sink().sink)).toBe('busy');
    hub.close(ids[0]);
    expect(await opened(hub, sink())).not.toBe('busy');
    hub.closeAll();
    expect(hub.size).toBe(0);
  });

  it('ends when tmux exits, and fails a pane id that is not one', async () => {
    vi.useFakeTimers();
    const t = fakeTmux();
    const hub = setup(t);
    const s = sink();
    await opened(hub, s);
    t.procs[0].exit?.(undefined);
    expect(s.ends.map((e) => e.code)).toEqual(['ended']);
    await expect(hub.open('uxlab', '%5; kill-server', SIZE, 'roni', s.sink)).rejects.toThrow();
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
  let desk: ChildProcess | undefined;
  afterEach(() => {
    desk?.kill();
    desk = undefined;
    try {
      t('kill-server');
    } catch {
      // already gone
    }
  });
  const hubFor = () =>
    new ScreenHub({
      bin: 'tmux',
      configFile: '/dev/null',
      configServer: server,
      log: () => {},
      run: async (_s, args) => execFileSync('tmux', ['-L', server, ...args]).toString(),
      guard: async () => undefined,
    });
  const size = (pane: string) => t('display', '-p', '-t', pane, '#{pane_width}x#{pane_height}');

  it('sizes the pane to the page, streams its picture and output, types into it, and gives the size back on close', async () => {
    t('new-session', '-d', '-s', 'claude', '-x', '150', '-y', '40', 'sh');
    const pane = t('display', '-p', '-t', '=claude:', '#{pane_id}');
    t('send-keys', '-t', pane, 'for i in $(seq 1 60); do echo row-$i; done', 'Enter');
    await wait(() => t('capture-pane', '-p', '-t', pane).includes('row-60'));
    // The desktop: another client, 100x30, attached before the page.
    desk = spawn('tmux', ['-L', server, '-C', 'attach-session', '-t', '=claude'], { stdio: ['pipe', 'ignore', 'ignore'] });
    desk.stdin?.write('refresh-client -C 100x30\n');
    await wait(() => size(pane) === '100x30');
    expect(size(pane)).toBe('100x30');
    const hub = hubFor();
    const data: Buffer[] = [];
    const sizes: TermSize[] = [];
    let ended: ScreenEnd | undefined;
    const id = (await hub.open(server, pane, { cols: 60, rows: 20 }, 'roni', { size: (s) => sizes.push(s), data: (b) => data.push(b), end: (e) => (ended = e) })) as string;
    expect(typeof id).toBe('string');
    expect(size(pane)).toBe('60x20');
    expect(sizes[0]).toEqual({ cols: 60, rows: 20 });
    const text = () => Buffer.concat(data).toString('utf8');
    // History above the visible 20 rows came in the picture.
    expect(text()).toContain('row-30');
    expect(await hub.input(id, 'roni', pane, 1, [{ text: 'echo héllo' }, { key: 'Enter' }])).toEqual({ status: 200 });
    await wait(() => text().includes('\r\nhéllo'));
    expect(text()).toContain('\r\nhéllo');
    hub.close(id);
    await wait(() => size(pane) !== '60x20');
    expect(size(pane)).toBe('100x30');
    expect(ended?.code).toBe('ended');
    expect(hub.size).toBe(0);
  });

  it('ends with the session', async () => {
    t('new-session', '-d', '-s', 'claude', '-x', '100', '-y', '20', 'sh');
    const pane = t('display', '-p', '-t', '=claude:', '#{pane_id}');
    const hub = hubFor();
    let ended: ScreenEnd | undefined;
    await hub.open(server, pane, { cols: 60, rows: 20 }, 'roni', { size: () => {}, data: () => {}, end: (e) => (ended = e) });
    t('kill-session', '-t', '=claude');
    await wait(() => ended !== undefined);
    expect(ended).toBeDefined();
    expect(hub.size).toBe(0);
  });
});
