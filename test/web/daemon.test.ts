import { type ChildProcess, spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { connect, createServer } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { webBuild } from '../../scripts/webBuild.mjs';
import type { HookRecord } from '../../src/core/sessions';
import { type DaemonConfig, defaultDaemonConfig, resolveWebSettings } from '../../src/core/web/config';
import { EXIT_BAD_CONFIG, EXIT_PORT_IN_USE, parseWebState, type WebState } from '../../src/core/web/webState';
import { runTunnel } from '../../src/web/tunnel';
import { EMPTY_SCREEN, paneLine, WORKING_SCREEN } from './fakes';

/**
 * The web access daemon as it ships: dist/web.js built into a temporary folder, run with plain Node against a fake tmux
 * (fixtures/fake-tmux.mjs) and a hook record for a fake Claude (a `claude` process: `sleep` through a symlink), and
 * driven over HTTP.
 */

const ROOT = join(__dirname, '..', '..');
const USER_HEADER = 'x-test-user';

let tmp: string;
let webJs: string;
let tmuxBin: string;
let repo: string;
let tmuxLog: string;
let tmuxState: string;
let claude: ChildProcess;
const daemons: ChildProcess[] = [];

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      s.close(() => resolve(typeof addr === 'object' && addr ? addr.port : 0));
    });
  });

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function until<T>(what: string, check: () => Promise<T | undefined> | T | undefined, timeoutMs = 10_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await check();
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

const readState = async (stateDir: string) => {
  const text = await readFile(join(stateDir, 'web', 'web.json'), 'utf8').catch(() => undefined);
  return text === undefined ? undefined : parseWebState(text);
};

interface Daemon {
  child: ChildProcess;
  port: number;
  stateDir: string;
  state: WebState;
  stderr: () => string;
}

/** Starts `node web.js --config <file>` with `over` on the config, waits for its web.json. */
async function startDaemon(over: Partial<DaemonConfig> = {}, env: Record<string, string> = {}): Promise<Daemon> {
  const stateDir = await mkdtemp(join(tmp, 'state-'));
  const port = over.port ?? (await freePort());
  const record: HookRecord = {
    sessionId: 'sess-1',
    pid: claude.pid,
    tmuxSession: 'cc-repo',
    tmuxPane: '%1',
    tmuxServer: 'devdesk',
    cwd: repo,
    event: 'Stop',
    state: 'done',
    detail: 'Finished',
    updatedAt: Date.now() - 1000,
  };
  await writeFile(join(stateDir, 'sess-1.json'), JSON.stringify(record));
  const config: DaemonConfig = {
    ...defaultDaemonConfig(tmp, 'roni'),
    stateDir,
    webDir: join(stateDir, 'web'),
    root: repo,
    scopeDirs: [repo],
    scope: 'workspace',
    claudeSessionsDirs: [join(tmp, 'no-registry')],
    insights: false,
    identityHeader: USER_HEADER,
    allowedUsers: ['roni'],
    pollMs: 500,
    tmux: { bin: tmuxBin, server: 'devdesk', options: [], env: {} },
    // A Claude that is not there: asking it for its `/` list fails at once, never the real one.
    claude: { modeArgs: '', env: {}, path: join(tmp, 'no-claude'), configDir: join(tmp, 'claude-home') },
    ...over,
    port,
  };
  const configPath = join(stateDir, 'config.json');
  await writeFile(configPath, JSON.stringify(config), { mode: 0o600 });
  const child = spawn(process.execPath, [webJs, '--config', configPath], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, DEVDESK_FAKE_TMUX_LOG: tmuxLog, DEVDESK_FAKE_TMUX_STATE: tmuxState, ...env },
  });
  daemons.push(child);
  let err = '';
  child.stderr?.setEncoding('utf8').on('data', (c: string) => (err += c));
  const state = await until('web.json', async () => {
    if (child.exitCode !== null) throw new Error(`the daemon exited ${child.exitCode}: ${err}`);
    const s = await readState(stateDir);
    return s?.pid === child.pid ? s : undefined;
  });
  return { child, port, stateDir, state, stderr: () => err };
}

const exited = (child: ChildProcess) =>
  new Promise<number | null>((resolve) => (child.exitCode !== null ? resolve(child.exitCode) : child.once('exit', (code) => resolve(code))));

interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

/** One HTTP request to the daemon (node:http, so Host can be set). */
function call(port: number, o: { method?: string; path?: string; headers?: Record<string, string>; body?: string | Buffer } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method: o.method ?? 'GET', path: o.path ?? '/', headers: o.headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end(o.body);
  });
}

const as = (user: string) => ({ [USER_HEADER]: user });
const post = (port: number, path: string, body: unknown, headers: Record<string, string> = {}) =>
  call(port, {
    method: 'POST',
    path,
    headers: { 'content-type': 'application/json', origin: `http://127.0.0.1:${port}`, ...as('roni'), ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

const tmuxCalls = async () =>
  (await readFile(tmuxLog, 'utf8').catch(() => ''))
    .split('\n')
    .filter(Boolean)
    .map((l) => (JSON.parse(l) as string[]).join(' '));

interface SseEvent {
  event?: string;
  id?: string;
  data?: string;
}

/** An event stream from the daemon, read as it comes: its status, its events (pings left out), and whether it ended. */
function openSse(port: number, path: string, headers: Record<string, string>) {
  const s = { status: 0, events: [] as SseEvent[], ended: false, close: () => undefined as void };
  let buf = '';
  const req = request({ host: '127.0.0.1', port, path, headers }, (res) => {
    s.status = res.statusCode ?? 0;
    res.setEncoding('utf8');
    res.on('data', (c: string) => {
      buf += c;
      for (let i = buf.indexOf('\n\n'); i >= 0; i = buf.indexOf('\n\n')) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (block.startsWith(':')) continue;
        const e: SseEvent = {};
        for (const line of block.split('\n')) {
          const at = line.indexOf(': ');
          const k = line.slice(0, at);
          if (k === 'event' || k === 'id' || k === 'data') e[k] = line.slice(at + 2);
        }
        s.events.push(e);
      }
    });
    res.on('end', () => (s.ended = true));
  });
  req.on('error', () => (s.ended = true));
  req.end();
  s.close = () => void req.destroy();
  return s;
}

const quiet = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'web-daemon-'));
  const out = join(tmp, 'out');
  await webBuild(ROOT, { outdir: out });
  webJs = join(out, 'web.js');
  // The fake Claude: a process ps names `claude`.
  await symlink('/bin/sleep', join(tmp, 'claude'));
  claude = spawn(join(tmp, 'claude'), ['600'], { stdio: 'ignore' });
  repo = join(tmp, 'repo');
  await mkdir(join(repo, '.git'), { recursive: true });
  tmuxBin = join(tmp, 'tmux');
  await writeFile(tmuxBin, `#!/bin/sh\nexec '${process.execPath}' '${join(__dirname, 'fixtures', 'fake-tmux.mjs')}' "$@"\n`);
  await chmod(tmuxBin, 0o755);
  tmuxLog = join(tmp, 'tmux.log');
  tmuxState = join(tmp, 'tmux.json');
  await writeFile(
    tmuxState,
    JSON.stringify({ panes: [paneLine({ session: 'cc-repo', pane: '%1', pid: claude.pid!, command: 'claude', cwd: repo })], capture: EMPTY_SCREEN, pid: claude.pid }),
  );
}, 60_000);

afterAll(async () => {
  for (const d of daemons) if (d.exitCode === null) d.kill('SIGKILL');
  claude?.kill('SIGKILL');
  await rm(tmp, { recursive: true, force: true });
});

describe('web access daemon (header auth, tunnel)', () => {
  let d: Daemon;
  beforeAll(async () => {
    d = await startDaemon({ tunnelCommand: 'echo https://tunnel.example/x; sleep 30' });
  }, 30_000);

  it('writes web.json for itself on 127.0.0.1', () => {
    expect(d.state).toMatchObject({ version: 1, host: '127.0.0.1', port: d.port, pid: d.child.pid });
  });

  it('listens on loopback only', async () => {
    const others = Object.values(networkInterfaces())
      .flat()
      .filter((a) => a && !a.internal && a.family === 'IPv4')
      .map((a) => a!.address);
    // A firewall may drop the packets instead of refusing: no answer within 2 s is not a listener either.
    const results = await Promise.all(
      [...others, '::1'].map(
        (host) =>
          new Promise<[string, string | undefined]>((resolve) => {
            const s = connect({ host, port: d.port });
            s.setTimeout(2000, () => {
              s.destroy();
              resolve([host, 'ETIMEDOUT']);
            });
            s.once('connect', () => {
              s.destroy();
              resolve([host, 'connected']);
            });
            s.once('error', (e: NodeJS.ErrnoException) => resolve([host, e.code]));
          }),
      ),
    );
    for (const [host, code] of results) expect(code, `connecting on ${host}`).toMatch(/ECONNREFUSED|EADDRNOTAVAIL|ENETUNREACH|EHOSTUNREACH|ETIMEDOUT/);
  });

  it('lets in only the allowed user', async () => {
    const none = await call(d.port, { path: '/api/sessions' });
    expect(none.status).toBe(403);
    const page = await call(d.port, { path: '/' });
    expect(page.status).toBe(403);
    expect(page.headers['content-type']).toMatch(/text\/html/);
    expect(page.body).toContain('devdesk.web.identityHeader');
    expect(page.body).not.toContain('roni');
    expect((await call(d.port, { path: '/api/sessions', headers: as('mallory') })).status).toBe(403);
    expect((await call(d.port, { path: '/api/sessions', headers: as('Roni') })).status).toBe(403);
    const ok = await call(d.port, { path: '/api/sessions', headers: as('roni') });
    expect(ok.status).toBe(200);
    expect(ok.headers['content-type']).toBe('application/json; charset=utf-8');
    const cards = JSON.parse(ok.body).cards as { id: string; pane?: string; canSend: boolean }[];
    expect(cards).toEqual([expect.objectContaining({ id: 'sess-1', pane: '%1', canSend: true })]);
  });

  it("answers a new session's first link (tmux:<server>:<pane>) with the session under its id now, a reload included", async () => {
    const r = await call(d.port, { path: `/api/sessions/${encodeURIComponent('tmux:devdesk:%1')}`, headers: as('roni') });
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body).card.id).toBe('sess-1');
    expect((await call(d.port, { path: `/api/sessions/${encodeURIComponent('tmux:devdesk:%9')}`, headers: as('roni') })).status).toBe(404);
  });

  it('has no settings, terminal script or old terminal routes, and guards the screen stream, its input and its size', async () => {
    for (const path of ['/api/settings', '/term.js', '/term.css', '/api/sessions/sess-1/term']) expect((await call(d.port, { path, headers: as('roni') })).status, path).toBe(404);
    expect((await post(d.port, '/api/sessions/sess-1/term/input', { term: 'abcdefgh1234', data: 'x' })).status).toBe(404);
    expect((await post(d.port, '/api/sessions/sess-1/term/resize', { term: 'abcdefgh1234', cols: 40, rows: 20 })).status).toBe(404);
    // The screen stream: not from another site, nor for anyone not allowed.
    const cross = await call(d.port, { path: '/api/sessions/sess-1/screen', headers: { ...as('roni'), 'sec-fetch-site': 'cross-site' } });
    expect(cross.status).toBe(403);
    expect((await call(d.port, { path: '/api/sessions/sess-1/screen' })).status).toBe(403);
    expect((await call(d.port, { path: '/api/sessions/nope/screen', headers: as('roni') })).status).toBe(404);
    // An Origin that is not the page's, with no Sec-Fetch-Site (an older browser): refused too, on both streams.
    for (const path of ['/api/sessions/sess-1/screen', '/api/events']) {
      expect((await call(d.port, { path, headers: { ...as('roni'), origin: 'http://evil.example' } })).status, path).toBe(403);
    }
    // Its input and size: only from the page, for an allowed user, with a JSON body naming an open stream.
    const input = { stream: 'abcdefgh1234', seq: 1, ops: [{ text: 'x' }] };
    for (const path of ['/api/sessions/sess-1/screen/input', '/api/sessions/sess-1/screen/size']) {
      const body = path.endsWith('input') ? input : { stream: 'abcdefgh1234', cols: 40, rows: 20 };
      expect((await post(d.port, path, body, { origin: 'http://evil.example' })).status, path).toBe(403);
      expect((await post(d.port, path, body, { 'content-type': 'text/plain' })).status, path).toBe(415);
      expect((await call(d.port, { method: 'POST', path, headers: { 'content-type': 'application/json', origin: `http://127.0.0.1:${d.port}` }, body: JSON.stringify(body) })).status, path).toBe(403);
      expect((await post(d.port, path, { stream: 'abcdefgh1234' })).status, path).toBe(400);
      expect((await post(d.port, path, body)).status, path).toBe(404);
      expect((await post(d.port, path.replace('sess-1', 'nope'), body)).status, path).toBe(404);
    }
    expect((await post(d.port, '/api/sessions/sess-1/screen/input', { ...input, ops: [{ key: 'C-z' }] })).status).toBe(400);
    expect(await tmuxCalls()).not.toContainEqual(expect.stringMatching(/-H|refresh-client|resize/));
  });

  it('refuses a Host it does not answer on', async () => {
    const r = await call(d.port, { path: '/api/sessions', headers: { ...as('roni'), host: 'evil.example' } });
    expect(r.status).toBe(403);
  });

  it('checks Origin and Content-Type before typing, then types and submits', async () => {
    const noOrigin = await call(d.port, {
      method: 'POST',
      path: '/api/sessions/sess-1/send',
      headers: { ...as('roni'), 'content-type': 'application/json' },
      body: '{"text":"hello"}',
    });
    expect(noOrigin.status).toBe(403);
    expect((await post(d.port, '/api/sessions/sess-1/send', { text: 'hello' }, { origin: 'http://evil.example' })).status).toBe(403);
    expect((await post(d.port, '/api/sessions/sess-1/send', { text: 'hello' }, { 'content-type': 'text/plain' })).status).toBe(415);
    expect(await tmuxCalls()).not.toContainEqual(expect.stringMatching(/^send-keys/));
    const ok = await post(d.port, '/api/sessions/sess-1/send', { text: 'hello' });
    expect(ok.status, ok.body).toBe(200);
    expect(JSON.parse(ok.body)).toEqual({ ok: true });
    // Pasted through a tmux buffer of its own, as the Claude Board types, then Enter.
    const sent = (await tmuxCalls()).filter((c) => /^(load-buffer|paste-buffer|send-keys)/.test(c));
    expect(sent).toEqual([
      expect.stringMatching(/^load-buffer -b devdesk-send-\w+ /),
      expect.stringMatching(/^paste-buffer -d -p -b devdesk-send-\w+ -t %1$/),
      'send-keys -t %1 Enter',
    ]);
    expect(d.stderr()).toMatch(/POST send sess-1 200 user=roni/);
    expect(d.stderr()).not.toContain('hello');
  });

  it('presses only the fixed keys', async () => {
    expect((await post(d.port, '/api/sessions/sess-1/key', { key: 'Escape' })).status).toBe(200);
    expect(await tmuxCalls()).toContain('send-keys -t %1 Escape');
    expect((await post(d.port, '/api/sessions/sess-1/key', { key: 'C-z' })).status).toBe(400);
    expect(await tmuxCalls()).not.toContain('send-keys -t %1 C-z');
    // Ctrl+C at Claude's empty prompt, idle, would only start to exit it.
    expect((await post(d.port, '/api/sessions/sess-1/key', { key: 'C-c', tray: true })).status).toBe(409);
    expect(await tmuxCalls()).not.toContain('send-keys -t %1 C-c');
  });

  it("ends a session only for an allowed user, from the page's Origin, by killing its tmux session", async () => {
    expect((await post(d.port, '/api/sessions/sess-1/end', {}, { origin: 'http://evil.example' })).status).toBe(403);
    expect((await post(d.port, '/api/sessions/sess-1/end', {}, as('mallory'))).status).toBe(403);
    expect((await post(d.port, '/api/sessions/sess-1/end', {}, { 'content-type': 'text/plain' })).status).toBe(415);
    expect((await call(d.port, { method: 'GET', path: '/api/sessions/sess-1/end', headers: as('roni') })).status).toBe(405);
    expect((await post(d.port, '/api/sessions/nope/end', {})).status).toBe(404);
    expect(await tmuxCalls()).not.toContain('kill-session -t =cc-repo');
    const ok = await post(d.port, '/api/sessions/sess-1/end', {});
    expect(ok.status, ok.body).toBe(200);
    expect(await tmuxCalls()).toContain('kill-session -t =cc-repo');
    expect(d.stderr()).toMatch(/POST end sess-1 200 user=roni/);
  });

  it("keeps each user's read marks in read.json: a first visit counts what is there as read, and opening a session marks it", async () => {
    const first = JSON.parse((await call(d.port, { path: '/api/sessions', headers: as('roni') })).body).cards as { id: string; group: string; updatedAt: number }[];
    expect(first.find((c) => c.id === 'sess-1')).toMatchObject({ group: 'earlier' });
    expect((await post(d.port, '/api/sessions/sess-1/read', { at: 'x' })).status).toBe(400);
    expect((await post(d.port, '/api/sessions/sess-1/read', {}, { origin: 'http://evil.example' })).status).toBe(403);
    const ok = await post(d.port, '/api/sessions/sess-1/read', { at: first[0].updatedAt });
    expect(ok.status, ok.body).toBe(200);
    const saved = JSON.parse(await readFile(join(d.stateDir, 'web', 'read.json'), 'utf8'));
    expect(saved.version).toBe(1);
    expect(saved.users.roni.map((e: [string, string]) => e[0])).toContain('sess-1');
  });

  it('404s an unknown session and 405s a wrong method', async () => {
    expect((await post(d.port, '/api/sessions/nope/key', { key: 'Enter' })).status).toBe(404);
    expect((await call(d.port, { path: '/api/sessions/nope', headers: as('roni') })).status).toBe(404);
    expect((await call(d.port, { method: 'DELETE', path: '/api/sessions', headers: as('roni') })).status).toBe(405);
  });

  it('refuses a body over 128 KiB', async () => {
    const r = await post(d.port, '/api/sessions/sess-1/send', JSON.stringify({ text: 'x'.repeat(200 * 1024) }));
    expect(r.status).toBe(413);
  });

  it('serves the session detail', async () => {
    const r = await call(d.port, { path: '/api/sessions/sess-1', headers: as('roni') });
    expect(r.status).toBe(200);
    const detail = JSON.parse(r.body);
    expect(detail).toMatchObject({ card: { id: 'sess-1' }, ended: false, prompt: { empty: true } });
    expect(detail.screen.length).toBeGreaterThan(0);
  });

  it('lists a parked session, and resumes it: answers once it runs again', async () => {
    const ended = join(d.stateDir, 'ended');
    await mkdir(ended, { recursive: true });
    const was: HookRecord = { sessionId: 'sess-2', pid: 999999, tmuxSession: 'cc-repo-2', tmuxServer: 'devdesk', cwd: repo, event: 'Stop', state: 'done', detail: 'Finished', updatedAt: Date.now() - 60_000 };
    await writeFile(join(ended, 'sess-2.json'), JSON.stringify({ ...was, endedAt: Date.now() - 30_000, endReason: 'parked' }));
    try {
      const listed = await until('the parked card', async () => {
        const cards = JSON.parse((await call(d.port, { path: '/api/sessions', headers: as('roni') })).body).cards as { id: string }[];
        return cards.find((c) => c.id === 'sess-2');
      });
      expect(listed).toMatchObject({ state: 'parked', group: 'parked', resumable: true, canSend: false });
      const resumed = post(d.port, '/api/sessions/sess-2/resume', {});
      // Claude starts in the tmux session it had, and its hooks report it running.
      await until('the resume', async () => ((await tmuxCalls()).some((c) => c.includes('new-session -d -s cc-repo-2') && c.includes('--resume sess-2')) ? true : undefined));
      await writeFile(join(d.stateDir, 'sess-2.json'), JSON.stringify({ ...was, pid: claude.pid, event: 'SessionStart', updatedAt: Date.now() }));
      const r = await resumed;
      expect(r.status).toBe(201);
      expect(JSON.parse(r.body)).toEqual({ id: 'sess-2' });
      expect((await post(d.port, '/api/sessions/sess-2/resume', {}, { origin: 'https://evil.example' })).status).toBe(403);
    } finally {
      await rm(join(ended, 'sess-2.json'), { force: true });
      await rm(join(d.stateDir, 'sess-2.json'), { force: true });
    }
  });

  it('lists the folders', async () => {
    const r = await call(d.port, { path: '/api/folders', headers: as('roni') });
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body).folders).toEqual([expect.objectContaining({ dir: repo, isMain: true })]);
  });

  it('serves the projects other windows recorded: lists them, their folders, and names each card its project', async () => {
    const other = join(tmp, 'other-project');
    await mkdir(join(other, '.git'), { recursive: true });
    const path = join(d.stateDir, 'web', 'projects.json');
    const now = Date.now();
    const recorded = [
      { root: other, seenAt: now },
      { root: join(tmp, 'gone-project'), seenAt: now },
      { root: repo, seenAt: now - 60 * 24 * 60 * 60_000 },
    ];
    await writeFile(path, JSON.stringify({ version: 1, projects: recorded }));
    try {
      const projects = await call(d.port, { path: '/api/projects', headers: as('roni') });
      expect(projects.status).toBe(200);
      expect(JSON.parse(projects.body).projects).toEqual([
        { root: repo, name: 'repo', isDefault: true },
        { root: other, name: 'other-project', isDefault: false },
      ]);
      const folders = JSON.parse((await call(d.port, { path: '/api/folders', headers: as('roni') })).body).folders;
      expect(folders.map((f: { dir: string; project: string }) => [f.dir, f.project])).toEqual([
        [repo, repo],
        [other, other],
      ]);
      const composer = await call(d.port, { path: `/api/composer?dir=${encodeURIComponent(other)}`, headers: as('roni') });
      expect(composer.status).toBe(200);
      const cards = JSON.parse((await call(d.port, { path: '/api/sessions', headers: as('roni') })).body).cards;
      expect(cards.find((c: { id: string }) => c.id === 'sess-1')).toMatchObject({ project: repo });
      expect((await call(d.port, { path: '/api/projects' })).status).toBe(403);
    } finally {
      await rm(path, { force: true });
    }
    expect(JSON.parse((await call(d.port, { path: '/api/projects', headers: as('roni') })).body).projects).toEqual([{ root: repo, name: 'repo', isDefault: true }]);
  });

  it("offers the prompt box's commands, models and modes for a listed folder only", async () => {
    const r = await call(d.port, { path: `/api/composer?dir=${encodeURIComponent(repo)}`, headers: as('roni') });
    expect(r.status).toBe(200);
    const info = JSON.parse(r.body);
    expect(info.commands.map((c: { name: string }) => c.name)).toEqual(expect.arrayContaining(['model', 'plan', 'compact']));
    expect(info.models[0]).toMatchObject({ value: 'Default' });
    expect(info.modes).toEqual([{ name: 'Default', description: '' }]);
    const other = await call(d.port, { path: `/api/composer?dir=${encodeURIComponent('/etc')}`, headers: as('roni') });
    expect(other.status).toBe(400);
    expect((await call(d.port, { path: `/api/composer?dir=${encodeURIComponent(repo)}` })).status).toBe(403);
  });

  it('streams the cards', async () => {
    const text = await new Promise<string>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: d.port, path: '/api/events', headers: as('roni') }, (res) => {
        expect(res.statusCode).toBe(200);
        expect(res.headers['content-type']).toMatch(/^text\/event-stream/);
        expect(res.headers['x-accel-buffering']).toBe('no');
        expect(res.headers['cache-control']).toBe('no-store');
        let got = '';
        res.setEncoding('utf8');
        res.on('data', (c: string) => {
          got += c;
          if (got.includes('\n\n')) {
            req.destroy();
            resolve(got);
          }
        });
      });
      req.on('error', reject);
      req.end();
    });
    expect(text).toMatch(/^id: [a-z0-9]+\.\d+\nevent: cards\ndata: /);
    expect(JSON.parse(text.split('\n')[2].slice('data: '.length)).cards[0].id).toBe('sess-1');
  });

  it('sends the security headers with the page and its assets', async () => {
    for (const path of ['/', '/app.js', '/app.css']) {
      const r = await call(d.port, { path, headers: as('roni') });
      expect(r.status, path).toBe(200);
      expect(r.headers['content-security-policy']).toContain("default-src 'self'");
      expect(r.headers['x-frame-options']).toBe('DENY');
      expect(r.headers['referrer-policy']).toBe('no-referrer');
      expect(r.headers['cache-control']).toBe('no-store');
      expect(r.headers['x-content-type-options']).toBe('nosniff');
    }
    expect((await call(d.port, { path: '/', headers: as('roni') })).body).toContain('app.js');
  });

  it('records the tunnel URL and answers on its host', async () => {
    const s = await until('tunnel up', async () => {
      const st = await readState(d.stateDir);
      return st?.tunnel === 'up' ? st : undefined;
    });
    expect(s.url).toBe('https://tunnel.example/x');
    expect(s.tunnelPid).toBeGreaterThan(0);
    expect((await call(d.port, { path: '/api/sessions', headers: { ...as('roni'), host: 'tunnel.example' } })).status).toBe(200);
  });

  it('restarts the tunnel on SIGUSR1', async () => {
    const before = (await readState(d.stateDir))!.tunnelPid!;
    d.child.kill('SIGUSR1');
    const after = await until('a new tunnel', async () => {
      const st = await readState(d.stateDir);
      return st?.tunnel === 'up' && st.tunnelPid !== before ? st : undefined;
    });
    expect(after.pid).toBe(d.child.pid);
    await until('the old tunnel gone', () => (alive(before) ? undefined : true));
  });

  it('exits 3 when its port is taken', async () => {
    const child = spawn(process.execPath, [webJs, '--auth', 'loopback', '--port', String(d.port), '--state-dir', join(tmp, 'second')], {
      stdio: 'ignore',
    });
    daemons.push(child);
    expect(await exited(child)).toBe(EXIT_PORT_IN_USE);
  });

  it('removes web.json and stops the tunnel on SIGTERM', async () => {
    const tunnelPid = (await readState(d.stateDir))!.tunnelPid!;
    d.child.kill('SIGTERM');
    expect(await exited(d.child)).toBe(0);
    expect(await readState(d.stateDir)).toBeUndefined();
    await until('the tunnel gone', () => (alive(tunnelPid) ? undefined : true));
  });
});

describe('web access daemon (event ids, the detail stream, sends)', () => {
  let d: Daemon;
  const others = Array.from({ length: 12 }, (_, i) => `u${String(i + 1).padStart(2, '0')}`);
  // A poll that never comes in a test: every event after the first one is a kick's.
  beforeAll(async () => {
    d = await startDaemon({ pollMs: 60_000, allowedUsers: ['roni', ...others] });
  }, 30_000);
  afterAll(() => {
    if (d?.child.exitCode === null) d.child.kill('SIGKILL');
  });

  it('records hookAnswers in web.json', () => {
    expect(d.state.hookAnswers).toBe(true);
  });

  it('names each cards event; a stream naming the current one gets nothing at connect, a stale one or another boot the list', async () => {
    const a = openSse(d.port, '/api/events', as('roni'));
    const first = await until('the first cards event', () => a.events[0]);
    expect(first.event).toBe('cards');
    expect(first.id).toMatch(/^[a-z0-9]{1,16}\.\d{1,12}$/);
    const [boot, n] = first.id!.split('.');
    const current = openSse(d.port, '/api/events', { ...as('roni'), 'last-event-id': first.id! });
    const byQuery = openSse(d.port, `/api/events?last=${first.id}`, as('roni'));
    const stale = openSse(d.port, '/api/events', { ...as('roni'), 'last-event-id': `${boot}.${Number(n) + 7}` });
    const otherBoot = openSse(d.port, '/api/events', { ...as('roni'), 'last-event-id': `zz${boot}.${n}`.slice(0, 16) });
    try {
      await until('the stale streams', () => (stale.events.length && otherBoot.events.length ? true : undefined));
      expect(JSON.parse(stale.events[0].data!).cards[0].id).toBe('sess-1');
      expect(otherBoot.events[0].event).toBe('cards');
      await quiet(500);
      expect([current.status, byQuery.status]).toEqual([200, 200]);
      expect(current.events).toEqual([]);
      expect(byQuery.events).toEqual([]);
    } finally {
      for (const x of [a, current, byQuery, stale, otherBoot]) x.close();
    }
  });

  it('guards the detail stream as the other streams: auth, the cross-site check, and a session the user can see', async () => {
    expect((await call(d.port, { path: '/api/sessions/sess-1/events' })).status).toBe(403);
    expect((await call(d.port, { path: '/api/sessions/sess-1/events', headers: as('mallory') })).status).toBe(403);
    expect((await call(d.port, { path: '/api/sessions/sess-1/events', headers: { ...as('roni'), 'sec-fetch-site': 'cross-site' } })).status).toBe(403);
    expect((await call(d.port, { path: '/api/sessions/sess-1/events', headers: { ...as('roni'), origin: 'http://evil.example' } })).status).toBe(403);
    expect((await call(d.port, { path: '/api/sessions/sess-1/events', headers: { ...as('roni'), host: 'evil.example' } })).status).toBe(403);
    expect((await call(d.port, { path: '/api/sessions/nope/events', headers: as('roni') })).status).toBe(404);
    expect((await call(d.port, { method: 'POST', path: '/api/sessions/sess-1/events', headers: as('roni') })).status).toBe(405);
  });

  it('pushes the detail, sends nothing new while it is the same, and reads it again at once after an action', async () => {
    const a = openSse(d.port, '/api/sessions/sess-1/events', as('roni'));
    let b: ReturnType<typeof openSse> | undefined;
    try {
      const first = await until('the first detail event', () => a.events[0]);
      expect(first.event).toBe('detail');
      expect(first.id).toMatch(/^[a-z0-9]{1,16}\.\d{1,12}\.\d{1,12}$/);
      const detail = JSON.parse(first.data!);
      expect(detail).toMatchObject({ card: { id: 'sess-1' }, ended: false, prompt: { working: false } });
      expect(Array.isArray(detail.pendingSends)).toBe(true);
      // A second page with that detail gets nothing; a key that changes nothing sends nothing new.
      b = openSse(d.port, '/api/sessions/sess-1/events', { ...as('roni'), 'last-event-id': first.id! });
      expect((await post(d.port, '/api/sessions/sess-1/key', { key: 'Escape' })).status).toBe(200);
      await quiet(500);
      expect(a.events).toHaveLength(1);
      expect(b.events).toEqual([]);
      // Claude starts working: the next action's kick sends it, long before the minute-long poll.
      await writeFile(tmuxState, JSON.stringify({ ...JSON.parse(await readFile(tmuxState, 'utf8')), capture: WORKING_SCREEN }));
      expect((await post(d.port, '/api/sessions/sess-1/key', { key: 'Escape' })).status).toBe(200);
      const next = await until('the kicked detail', () => a.events[1], 5000);
      expect(JSON.parse(next.data!).prompt.working).toBe(true);
      expect(next.id).not.toBe(first.id);
      await until('the second page too', () => b!.events[0], 5000);
    } finally {
      await writeFile(tmuxState, JSON.stringify({ ...JSON.parse(await readFile(tmuxState, 'utf8')), capture: EMPTY_SCREEN }));
      a.close();
      b?.close();
    }
  });

  it('types a send retried with the same msgId once, and lists it in pendingSends until the transcript has it', async () => {
    const pastes = async () => (await tmuxCalls()).filter((c) => c.startsWith('paste-buffer')).length;
    const before = await pastes();
    const body = { text: 'only once please', clientId: 'tab-aaaaaaaa', msgId: 'msg-00000001' };
    const [one, two] = [await post(d.port, '/api/sessions/sess-1/send', body), await post(d.port, '/api/sessions/sess-1/send', body)];
    expect([one.status, two.status]).toEqual([200, 200]);
    expect(two.body).toBe(one.body);
    expect(await pastes()).toBe(before + 1);
    const detail = JSON.parse((await call(d.port, { path: '/api/sessions/sess-1', headers: as('roni') })).body);
    expect(detail.pendingSends).toEqual([expect.objectContaining({ msgId: 'msg-00000001', clientId: 'tab-aaaaaaaa', text: 'only once please' })]);
    // Another user does not see it.
    const theirs = JSON.parse((await call(d.port, { path: '/api/sessions/sess-1', headers: as('u01') })).body);
    expect(theirs.pendingSends).toEqual([]);
  });

  it(`ends a detail stream past ${12} watchers with end busy`, async () => {
    const users = ['roni', ...others.slice(0, 11)];
    const open = users.map((u) => openSse(d.port, '/api/sessions/sess-1/events', as(u)));
    try {
      for (const [i, x] of open.entries()) await until(`stream ${users[i]}`, () => x.events[0]);
      const extra = openSse(d.port, '/api/sessions/sess-1/events', as(others[11]));
      open.push(extra);
      const end = await until('end busy', () => extra.events[0]);
      expect(end).toEqual({ event: 'end', data: '{"code":"busy"}' });
      await until('the busy stream closed', () => (extra.ended ? true : undefined));
      // The first ones keep theirs.
      expect(open[0].ended).toBe(false);
    } finally {
      for (const x of open) x.close();
    }
  });
});

describe('web access daemon (fail closed, loopback, tunnel down)', () => {
  it('denies everyone when no user is allowed', async () => {
    const d = await startDaemon({ allowedUsers: [] });
    const r = await call(d.port, { path: '/api/sessions', headers: as('roni') });
    expect(r.status).toBe(403);
    expect((await call(d.port, { path: '/', headers: as('roni') })).body).toContain('devdesk.web.allowedUsers');
    d.child.kill('SIGTERM');
    await exited(d.child);
  });

  it('needs no header in loopback mode, and answers only on loopback hosts', async () => {
    const d = await startDaemon({ auth: 'loopback', identityHeader: '', allowedUsers: [] });
    expect((await call(d.port, { path: '/api/sessions' })).status).toBe(200);
    expect((await call(d.port, { path: '/api/sessions', headers: { host: 'me.example.com' } })).status).toBe(403);
    d.child.kill('SIGTERM');
    expect(await exited(d.child)).toBe(0);
  });

  it('refuses to start in loopback mode with a tunnel command or a public host', async () => {
    for (const flag of [['--tunnel-command', 'echo https://tunnel.example/x; sleep 30'], ['--public-host', 'me.example.com']]) {
      const child = spawn(process.execPath, [webJs, '--auth', 'loopback', ...flag, '--port', String(await freePort()), '--state-dir', join(tmp, 'conflict')], {
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      daemons.push(child);
      let err = '';
      child.stderr?.setEncoding('utf8').on('data', (c: string) => (err += c));
      expect(await exited(child)).toBe(EXIT_BAD_CONFIG);
      expect(err).toContain("devdesk.web.auth 'loopback'");
    }
  });

  it('reports a tunnel that fails', async () => {
    const d = await startDaemon({ tunnelCommand: 'echo starting; echo boom >&2; exit 1' });
    expect((await call(d.port, { path: '/api/sessions', headers: as('roni') })).status).toBe(200);
    const s = await until('tunnel down', async () => {
      const st = await readState(d.stateDir);
      return st?.tunnel === 'down' ? st : undefined;
    });
    expect(s.tunnelError).toBe('boom');
    expect(s.url).toBeUndefined();
    expect((await call(d.port, { path: '/api/sessions', headers: as('roni') })).status).toBe(200);
    d.child.kill('SIGTERM');
    expect(await exited(d.child)).toBe(0);
  });
});

describe('runTunnel', () => {
  const events = (command: string, timeoutMs?: number) =>
    new Promise<{ url?: string; down?: string; pid?: number }>((resolve) => {
      const t = runTunnel(
        command,
        {
          onUrl: (url) => {
            t.stop();
            resolve({ url, pid: t.pid });
          },
          onDown: (down) => resolve({ down, pid: t.pid }),
        },
        timeoutMs,
      );
    });

  it('takes a URL printed in pieces whole', async () => {
    const r = await events("printf 'ready at https://a.exa'; sleep 0.2; printf 'mple/x\\n'; sleep 30");
    expect(r.url).toBe('https://a.example/x');
    await until('the tunnel stopped', () => (alive(r.pid!) ? undefined : true));
  });

  it('skips URLs the rules do not take, reports action links once, and takes a ready line', async () => {
    const actions: string[] = [];
    const r = await new Promise<{ url?: string; down?: string }>((resolve) => {
      const t = runTunnel(
        'echo https://docs.example/a; echo https://act.example/x; echo https://act.example/x; echo https://me.ts.net/; sleep 30',
        { onUrl: (url) => (t.stop(), resolve({ url })), onDown: (down) => resolve({ down }), onAction: (u) => actions.push(u) },
        undefined,
        { classify: (u) => (u.includes('ts.net') ? 'url' : u.includes('act.') ? 'action' : 'other') },
      );
    });
    expect(r.url).toBe('https://me.ts.net/');
    expect(actions).toEqual(['https://act.example/x']);
    const ready = await new Promise<{ url?: string }>((resolve) => {
      const t = runTunnel('echo https://docs.example/a >&2; echo "Registered tunnel connection" >&2; sleep 30', { onUrl: (url) => (t.stop(), resolve({ url })), onDown: () => resolve({}) }, undefined, {
        classify: () => 'other',
        ready: /Registered tunnel connection/,
        readyUrl: 'https://d.example.com/',
      });
    });
    expect(ready.url).toBe('https://d.example.com/');
  });

  it('is down, and stopped, when no URL comes in time', async () => {
    const r = await events('echo waiting >&2; sleep 30', 300);
    expect(r.down).toMatch(/^no URL within .*: waiting$/);
    await until('the tunnel stopped', () => (alive(r.pid!) ? undefined : true));
  });
});

describe('web access daemon (tunnel presets, with fake tools on PATH)', () => {
  let bin = '';
  const PATH = () => ({ PATH: `${bin}:${process.env.PATH}` });
  const tool = async (name: string, script: string) => {
    await writeFile(join(bin, name), `#!/bin/sh\n${script}\n`);
    await chmod(join(bin, name), 0o755);
  };
  /** The settings a preset resolves to, for the daemon config. */
  const preset = (s: Record<string, unknown>) => {
    const { port: _, ...r } = resolveWebSettings({ port: undefined, auth: undefined, identityHeader: '', allowedUsers: [], publicHost: '', tunnelCommand: '', pollMs: 500, ...s }, { user: 'roni' });
    return r;
  };
  const stateOf = (d: Daemon, f: (s: WebState) => boolean) =>
    until('web.json', async () => {
      const s = await readState(d.stateDir);
      return s && f(s) ? s : undefined;
    });

  beforeAll(async () => {
    bin = await mkdtemp(join(tmp, 'bin-'));
    // Serve's first run on a tailnet without HTTPS: a link to turn it on, then the URL.
    await tool('tailscale', 'echo "To enable, visit: https://login.tailscale.com/f/serve?node=n1"; echo "see https://tailscale.com/kb/1312/serve"; sleep 1; echo "Available within your tailnet:"; echo "https://mac.tail1.ts.net/"; sleep 30');
    await tool('devtunnel', 'echo "Connect via browser: https://inspect9-$3-inspect.usw2.devtunnels.ms"; echo "Connect via browser: https://abc1-$3.usw2.devtunnels.ms"; sleep 30');
    await tool('cloudflared', 'case "$2" in run) echo "see https://developers.cloudflare.com/x" >&2; echo "INF Registered tunnel connection connIndex=0" >&2; sleep 30;; *) exit 0;; esac');
    await tool('ngrok', 'cp "$4" "$(dirname "$4")/policy-seen.yml"; echo \'msg="started tunnel" url=https://abc.ngrok-free.app\'; sleep 30');
  });

  it('tailscale: shows the link to open, then comes up on its ts.net URL and lets in only the login', async () => {
    const d = await startDaemon(preset({ tunnel: 'tailscale', allowedUsers: ['me@github'] }), PATH());
    const asked = await stateOf(d, (s) => !!s.tunnelAction || s.tunnel === 'up');
    expect(asked.tunnelAction ?? '').toMatch(/^https:\/\/login\.tailscale\.com\/f\/serve/);
    const up = await stateOf(d, (s) => s.tunnel === 'up');
    expect(up.url).toBe('https://mac.tail1.ts.net/');
    expect(up.tunnelAction).toBeUndefined();
    const via = { host: 'mac.tail1.ts.net' };
    expect((await call(d.port, { path: '/api/sessions', headers: { ...via, 'tailscale-user-login': 'me@github' } })).status).toBe(200);
    expect((await call(d.port, { path: '/api/sessions', headers: { ...via, 'tailscale-user-login': 'you@github' } })).status).toBe(403);
    expect((await call(d.port, { path: '/api/sessions', headers: { ...via, [USER_HEADER]: 'roni' } })).status).toBe(403);
  }, 30_000);

  it('devtunnel: comes up on the browser URL (not inspect) and checks no one itself', async () => {
    const d = await startDaemon(preset({ tunnel: 'devtunnel' }), PATH());
    const up = await stateOf(d, (s) => s.tunnel === 'up');
    expect(up.url).toBe(`https://abc1-${d.port}.usw2.devtunnels.ms`);
    expect((await call(d.port, { path: '/api/sessions', headers: { host: `abc1-${d.port}.usw2.devtunnels.ms` } })).status).toBe(200);
    expect((await call(d.port, { path: '/api/sessions', headers: { host: 'evil.example' } })).status).toBe(403);
  }, 30_000);

  it('cloudflare: up on the public host once connected, and denies all without a verified Access token', async () => {
    const d = await startDaemon(preset({ tunnel: 'cloudflare', publicHost: 'd.example.com', allowedUsers: ['me@example.com'], cloudflareTeam: 'devdesk-e2e-none', cloudflareAudience: 'a'.repeat(64) }), PATH());
    const up = await stateOf(d, (s) => s.tunnel === 'up');
    expect(up.url).toBe('https://d.example.com/');
    const via = { host: 'd.example.com' };
    expect((await call(d.port, { path: '/api/sessions', headers: via })).status).toBe(403);
    // The email header alone is never trusted, nor a token no key signed.
    expect((await call(d.port, { path: '/api/sessions', headers: { ...via, 'cf-access-authenticated-user-email': 'me@example.com' } })).status).toBe(403);
    expect((await call(d.port, { path: '/api/sessions', headers: { ...via, 'cf-access-jwt-assertion': 'eyJhbGciOiJSUzI1NiJ9.e30.c2ln' } })).status).toBe(403);
  }, 30_000);

  it('ngrok: writes its private policy, comes up, and lets in only the email the policy names', async () => {
    const d = await startDaemon(preset({ tunnel: 'ngrok', allowedUsers: ['me@example.com'], ngrokProvider: 'github' }), PATH());
    const up = await stateOf(d, (s) => s.tunnel === 'up');
    expect(up.url).toBe('https://abc.ngrok-free.app');
    const policy = await readFile(join(d.stateDir, 'web', 'policy-seen.yml'), 'utf8');
    expect(policy).toContain("['me@example.com']");
    expect(policy).toContain('provider: github');
    const { stat } = await import('node:fs/promises');
    expect(((await stat(join(d.stateDir, 'web', 'ngrok-policy.yml'))).mode & 0o777).toString(8)).toBe('600');
    const via = { host: 'abc.ngrok-free.app' };
    expect((await call(d.port, { path: '/api/sessions', headers: { ...via, 'x-devdesk-user': 'me@example.com' } })).status).toBe(200);
    expect((await call(d.port, { path: '/api/sessions', headers: { ...via, 'x-devdesk-user': 'you@example.com' } })).status).toBe(403);
  }, 30_000);
});
