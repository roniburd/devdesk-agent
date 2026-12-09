import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  ANSWER_HOOK_MIN,
  ANSWER_HOOK_TIMEOUT_S,
  ANSWER_SCRIPT,
  ANSWER_SCRIPT_NAME,
  ANSWER_SCRIPT_VERSION,
  answerHookApplies,
  answerHookCommand,
  answerScriptVersion,
  HOOK_ANSWER_SINCE,
  replacesAnswerScript,
} from '../src/core/answerHook';
import { HOOK_SCRIPT } from '../src/core/hooks';
import { readClaim } from '../src/core/answerFiles';
import type { SessionCard } from '../src/core/sessions';
import { type ActionDeps, answerSession, sessionDetail } from '../src/core/web/actions';
import { DECLINE_MESSAGE } from '../src/core/web/hookAnswer';
import type { AnswerRequest } from '../src/core/web/types';
import { fakeTmux, processTable } from './web/fakes';

const SID = 'sess-1';
const TOOL_ID = 'toolu_1';
const BASH = { command: 'curl -s https://example.com\necho second-line-secret', description: 'Fetch the page' };
const QUESTION = { questions: [{ question: 'Which color?', header: 'Color', multiSelect: false, options: [{ label: 'Blue', description: '' }, { label: 'Red', description: '' }] }] };
const MULTI = { questions: [{ question: 'Which colors?', header: 'Colors', multiSelect: true, options: [{ label: 'Blue', description: '' }, { label: 'Red', description: '' }] }] };
const PLAN = { plan: '# Plan\n\nDo the thing.', planFilePath: '/home/u/.claude/plans/p.md' };
const SUGGESTIONS = [
  { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'curl -s https://example.com' }], behavior: 'allow', destination: 'localSettings' },
  { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'curl:*' }], behavior: 'allow', destination: 'localSettings' },
];

/** What the tests leave behind, removed once all have run (the tests run concurrently, so not per test). */
const dirs: string[] = [];
const children = new Set<ChildProcess>();
afterAll(async () => {
  for (const child of children) child.kill('SIGKILL');
  await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })));
});

interface Options {
  tool?: string;
  input?: unknown;
  suggestions?: unknown[];
  version?: string | null;
  /** The record's recentTools names this call (linked); false: no call, so the request is unlinked. */
  linked?: boolean;
  /** The record shows the wait already (armed from the first check). */
  waiting?: boolean;
  env?: Record<string, string | undefined>;
  cwd?: string;
  /** Floors to raise in the script's SINCE, as a later probe would (HOOK_ANSWER_SINCE otherwise). */
  since?: Partial<Record<keyof typeof HOOK_ANSWER_SINCE, string>>;
}

/** A temporary state directory with web access running (this process's pid), a session record and a transcript. */
async function fixture(o: Options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'devdesk-answer-'));
  dirs.push(dir);
  const state = join(dir, 'state');
  const answers = join(state, 'answers');
  const folder = join(answers, SID);
  const transcript = join(dir, 'transcript.jsonl');
  const script = join(dir, ANSWER_SCRIPT_NAME);
  const work = join(dir, 'work');
  await mkdir(join(state, 'web-v2'), { recursive: true });
  await mkdir(answers, { mode: 0o700 });
  await chmod(answers, 0o700);
  await mkdir(work);
  const since = `SINCE = json.loads('${JSON.stringify(HOOK_ANSWER_SINCE)}')`;
  if (o.since && !ANSWER_SCRIPT.includes(since)) throw new Error('the script does not say SINCE as the test expects');
  await writeFile(script, o.since ? ANSWER_SCRIPT.replace(since, `SINCE = json.loads('${JSON.stringify({ ...HOOK_ANSWER_SINCE, ...o.since })}')`) : ANSWER_SCRIPT);
  const tool = o.tool ?? 'Bash';
  const input = o.input ?? BASH;
  const web = { version: 1, pid: process.pid, host: '127.0.0.1', port: 7691, startedAt: Date.now(), configPath: '/c', tunnel: 'none', hookAnswers: true };
  const writeWeb = (patch: Record<string, unknown> = {}) => writeFile(join(state, 'web-v2', 'web.json'), JSON.stringify({ ...web, ...patch }));
  await writeWeb();
  const now = Date.now();
  const base = {
    sessionId: SID,
    state: 'working',
    detail: 'Running Bash',
    recentTools: o.linked === false ? null : [{ id: TOOL_ID, name: tool, inputKey: 'x', at: now - 100 }],
    turnStartedAt: now - 5000,
    sessionStartedAt: now - 60_000,
    updatedAt: now - 100,
  };
  const waitingRecord = { ...base, state: 'waiting', wait: { kind: 'permission', detail: 'Needs permission', since: now, toolUseId: TOOL_ID, toolName: tool } };
  const writeRecord = (r: Record<string, unknown>) => writeFile(join(state, `${SID}.json`), JSON.stringify(r));
  await writeRecord(o.waiting ? waitingRecord : base);
  const version = o.version === undefined ? '2.1.339' : o.version;
  await writeFile(transcript, `${JSON.stringify({ type: 'assistant', ...(version ? { version } : {}), timestamp: new Date(now - 1000).toISOString(), message: { content: [] } })}\n`);
  const payload = {
    session_id: SID,
    transcript_path: transcript,
    cwd: o.cwd ?? work,
    hook_event_name: 'PermissionRequest',
    permission_mode: 'default',
    tool_name: tool,
    tool_input: input,
    ...(o.suggestions ? { permission_suggestions: o.suggestions } : {}),
  };
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    DEVDESK_STATE_DIR: state,
    TMUX: '/tmp/tmux-1/devdesk,1,0',
    TMUX_PANE: '%7',
    DEVDESK_ANSWER_POLL_MS: '20',
    DEVDESK_TEST_CLAUDE_PID: String(process.pid),
  };
  delete env.DEVDESK_NO_ANSWER_HOOK;
  for (const [k, v] of Object.entries(o.env ?? {})) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }

  /** Starts the hook; `done` resolves when it exits. */
  const start = () => {
    const child = spawn('python3', ['-I', script], { env, cwd: work });
    children.add(child);
    let stdout = '';
    let exited = false;
    child.stdout.on('data', (b: Buffer) => (stdout += b.toString()));
    const done = new Promise<{ code: number | null; stdout: string }>((resolve) =>
      child.on('close', (code) => {
        exited = true;
        children.delete(child);
        resolve({ code, stdout });
      }),
    );
    child.stdin.end(JSON.stringify(payload));
    return { child, done, running: () => !exited };
  };
  const files = async () => (existsSync(folder) ? (await readdir(folder)).sort() : []);
  /** Waits for the hook's request file and reads it. */
  const request = async (): Promise<Record<string, unknown> & { nonce: string }> => {
    for (let i = 0; i < 200; i++) {
      const name = (await files()).find((f) => f.endsWith('.req.json'));
      if (name) return JSON.parse(await readFile(join(folder, name), 'utf8'));
      await sleep(20);
    }
    throw new Error('no request file');
  };
  /** Writes web access's claim on the request, as answerFiles.ts does. */
  const writeClaim = async (key: string, fields: Record<string, unknown>) => {
    const claim = { v: 1, key, state: 'answering', by: 'web', via: 'hook', pid: process.pid, token: '0'.repeat(32), at: Date.now(), ...fields };
    const tmp = join(folder, `.${key}.tmp`);
    await writeFile(tmp, JSON.stringify(claim), { mode: 0o600 });
    await rename(tmp, join(folder, `${key}.claim.json`));
  };
  const settle = async (nonce: string) => readFile(join(folder, `${nonce}.settle`), 'utf8').catch(() => undefined);
  const say = (entry: Record<string, unknown>) => appendFileSync(transcript, `${JSON.stringify({ timestamp: new Date().toISOString(), ...entry })}\n`);
  return { dir, state, answers, folder, transcript, start, request, writeClaim, settle, files, writeRecord, writeWeb, base, waitingRecord, say };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const decided = (decision: unknown) => JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } });

describe('answer hook constants', () => {
  it('says its version in its second line and has the timeouts and floors of the plan', () => {
    expect(ANSWER_SCRIPT_VERSION).toBe(201);
    expect(ANSWER_SCRIPT.split('\n')[1]).toBe('# devdesk-answer-version: 201');
    expect(answerScriptVersion(ANSWER_SCRIPT)).toBe(ANSWER_SCRIPT_VERSION);
    expect(ANSWER_HOOK_TIMEOUT_S).toBe(1800);
    expect(ANSWER_HOOK_MIN).toBe('2.1.339');
    expect(HOOK_ANSWER_SINCE['question.text']).toBe('2.1.339');
    expect(HOOK_ANSWER_SINCE['plan.feedback']).toBe('2.1.339');
    expect(ANSWER_SCRIPT).toContain(`SINCE = json.loads('${JSON.stringify(HOOK_ANSWER_SINCE)}')`);
    expect(ANSWER_SCRIPT).toContain("os.path.join(STATE_DIR, 'web-v2', 'web.json')");
  });

  it('applies from 2.1.339, never to an unknown version', () => {
    expect(answerHookApplies('2.1.339')).toBe(true);
    expect(answerHookApplies('2.2.0')).toBe(true);
    expect(answerHookApplies('2.1.338')).toBe(false);
    expect(answerHookApplies(undefined)).toBe(false);
  });

  it('keeps stdout in its command, drops stderr and always exits 0', () => {
    expect(answerHookCommand("/a b/it's.py", '/s')).toBe(`[ -f '/a b/it'\\''s.py' ] && DEVDESK_STATE_DIR='/s' python3 -I '/a b/it'\\''s.py' 2>/dev/null; exit 0`);
    expect(answerHookCommand('/x.py', '/s')).not.toContain('>/dev/null 2>&1');
  });

  it('replaces a missing, older or differing script, never a newer one', () => {
    const v = (n: number) => `#!/usr/bin/env python3\n# devdesk-answer-version: ${n}\n`;
    expect(replacesAnswerScript(undefined)).toBe(true);
    expect(replacesAnswerScript(ANSWER_SCRIPT)).toBe(false);
    expect(replacesAnswerScript(v(200))).toBe(true);
    expect(replacesAnswerScript(v(202))).toBe(false);
  });

  it('computes input_key exactly as the status hook does', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'devdesk-inputkey-'));
    dirs.push(dir);
    await writeFile(join(dir, 'a.py'), HOOK_SCRIPT);
    await writeFile(join(dir, 'b.py'), ANSWER_SCRIPT);
    const values = [BASH, QUESTION, PLAN, { command: 'ünïcödé ✓', n: 1.5, list: [3, 1, { z: null, a: true }] }, 'text', null];
    const program = `
import importlib.util, json, sys
def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module
a, b = load('a', sys.argv[1]), load('b', sys.argv[2])
values = json.loads(sys.argv[3])
print(json.dumps([[a.input_key(v), b.input_key(v)] for v in values]))
`;
    const r = spawnSync('python3', ['-I', '-c', program, join(dir, 'a.py'), join(dir, 'b.py'), JSON.stringify(values)], { encoding: 'utf8' });
    expect(r.stderr).toBe('');
    const pairs = JSON.parse(r.stdout) as [string, string][];
    expect(pairs).toHaveLength(values.length);
    for (const [a, b] of pairs) {
      expect(a).toMatch(/^[0-9a-f]{16}$/);
      expect(b).toBe(a);
    }
  });
});

describe.concurrent('answer hook gates: exits at once, printing nothing and writing no request', () => {
  const gate = async (name: string, f: Awaited<ReturnType<typeof fixture>>) => {
    const startedAt = Date.now();
    const { done } = f.start();
    const r = await done;
    expect(r, name).toEqual({ code: 0, stdout: '' });
    expect(Date.now() - startedAt, name).toBeLessThan(3000);
    expect((await f.files()).filter((n) => n.endsWith('.req.json')), name).toEqual([]);
  };

  it('without web.json', async () => {
    const f = await fixture();
    await rm(join(f.state, 'web-v2', 'web.json'));
    await gate('no web.json', f);
  });

  it('when the daemon is not running', async () => {
    const dead = spawnSync('sh', ['-c', 'echo $$']).stdout.toString().trim();
    const f = await fixture();
    await f.writeWeb({ pid: Number(dead) });
    await gate('dead pid', f);
  });

  it('with hookAnswers off', async () => {
    const f = await fixture();
    await f.writeWeb({ hookAnswers: undefined });
    await gate('hookAnswers off', f);
  });

  it('when the answers folder is open to others', async () => {
    const f = await fixture();
    await chmod(f.answers, 0o755);
    await gate('0755', f);
  });

  it('when the answers folder is a symlink', async () => {
    const f = await fixture();
    const real = join(f.dir, 'real-answers');
    await mkdir(real, { mode: 0o700 });
    await rm(f.answers, { recursive: true });
    await symlink(real, f.answers);
    await gate('symlink', f);
    expect(await readdir(real)).toEqual([]);
  });

  it('when the answers folder is inside the session folder', async () => {
    // The session works in the folder that holds the state directory.
    const f = await fixture();
    const g = await fixture({ cwd: f.dir, env: { DEVDESK_STATE_DIR: f.state } });
    await gate('inside cwd', g);
    expect(await f.files()).toEqual([]);
  });

  it('when the session runs an older Claude Code, or one that does not say', async () => {
    await gate('2.1.300', await fixture({ version: '2.1.300' }));
    await gate('no version', await fixture({ version: null }));
  });

  it('outside tmux', async () => {
    await gate('no TMUX', await fixture({ env: { TMUX: undefined } }));
    await gate('no TMUX_PANE', await fixture({ env: { TMUX_PANE: undefined } }));
  });

  it('when DEVDESK_NO_ANSWER_HOOK is 1', async () => {
    await gate('DEVDESK_NO_ANSWER_HOOK', await fixture({ env: { DEVDESK_NO_ANSWER_HOOK: '1' } }));
  });

  it('when 8 requests wait in the session already', async () => {
    const f = await fixture();
    await mkdir(f.folder, { mode: 0o700 });
    for (let i = 0; i < 8; i++) await writeFile(join(f.folder, `${String(i).repeat(32)}.req.json`), JSON.stringify({ pid: process.pid }));
    const { done } = f.start();
    expect(await done).toEqual({ code: 0, stdout: '' });
    expect((await f.files()).filter((n) => n.endsWith('.req.json'))).toHaveLength(8);
  });

  it('for another event or a session id that names no file', async () => {
    const f = await fixture();
    const script = join(f.dir, ANSWER_SCRIPT_NAME);
    const env = { ...process.env, DEVDESK_STATE_DIR: f.state, TMUX: 't', TMUX_PANE: '%1' };
    for (const input of [{ session_id: SID, hook_event_name: 'PreToolUse' }, { session_id: '../x', hook_event_name: 'PermissionRequest' }, 'not json']) {
      const r = spawnSync('python3', ['-I', script], { input: typeof input === 'string' ? input : JSON.stringify(input), env, encoding: 'utf8' });
      expect(r).toMatchObject({ status: 0, stdout: '' });
    }
    expect(await f.files()).toEqual([]);
  });
});

describe.concurrent('answer hook request', () => {
  it('is private, names its nonce and linked call, and keeps the tool input out', async () => {
    const f = await fixture({ suggestions: SUGGESTIONS });
    const { done } = f.start();
    const req = await f.request();
    const name = `${req.nonce}.req.json`;
    expect(((await stat(join(f.folder, name))).mode & 0o777).toString(8)).toBe('600');
    expect(((await stat(f.folder)).mode & 0o777).toString(8)).toBe('700');
    expect(req).toMatchObject({
      v: 1,
      sessionId: SID,
      toolUseId: TOOL_ID,
      toolName: 'Bash',
      agentId: null,
      detail: 'curl -s https://example.com',
      suggestionCount: 2,
      suggestionRules: ['curl -s https://example.com', 'curl:*'],
      permissionMode: 'default',
      claudeVersion: '2.1.339',
      claudePid: process.pid,
      tmuxPane: '%7',
    });
    expect(req.nonce).toMatch(/^[0-9a-f]{32}$/);
    expect(req.inputKey).toMatch(/^[0-9a-f]{16}$/);
    expect(req.deadline as number).toBe((req.createdAt as number) + 1770_000);
    const text = await readFile(join(f.folder, name), 'utf8');
    expect(text).not.toContain('tool_input');
    expect(text).not.toContain('second-line-secret');
    expect(text).not.toContain('localSettings');
    await f.writeRecord({ ...f.base, sessionId: 'another' });
    expect(await done).toEqual({ code: 0, stdout: '' });
  });

  it('is unlinked when the record names no call', async () => {
    const f = await fixture({ linked: false });
    const { done } = f.start();
    expect((await f.request()).toolUseId).toBeNull();
    await f.writeRecord({ ...f.base, sessionId: 'another' });
    await done;
  });
});

describe.concurrent('answer hook decisions', () => {
  /** Runs the hook, claims its request with `decision`, and returns what it printed and the settle file. */
  const answer = async (o: Options, decision: unknown, claim: (nonce: string, createdAt: number) => [string, Record<string, unknown>] = (nonce) => [`t-${TOOL_ID}`, { nonce }]) => {
    const f = await fixture({ ...o, waiting: true, env: { DEVDESK_ANSWER_DEADLINE_S: '4', ...o.env } });
    const { done } = f.start();
    const req = await f.request();
    const [key, fields] = claim(req.nonce, req.createdAt as number);
    await f.writeClaim(key, { decision, ...fields });
    const r = await done;
    expect(r.code).toBe(0);
    expect((await f.files()).filter((n) => n.endsWith('.req.json'))).toEqual([]);
    return { stdout: r.stdout, settle: await f.settle(req.nonce) };
  };

  it('allows a Bash call', async () => {
    expect(await answer({}, { behavior: 'allow', kind: 'permission.allow' })).toEqual({ stdout: decided({ behavior: 'allow' }), settle: 'taken' });
  });

  it('allows a Bash call and switches to auto mode for the session', async () => {
    expect((await answer({}, { behavior: 'allow', kind: 'permission.mode', setMode: 'auto' })).stdout).toBe(
      decided({ behavior: 'allow', updatedPermissions: [{ type: 'setMode', mode: 'auto', destination: 'session' }] }),
    );
  });

  it('allows a Bash call with one received suggestion, echoed as it came', async () => {
    expect((await answer({ suggestions: SUGGESTIONS }, { behavior: 'allow', kind: 'permission.rule', suggestionIndex: 1 })).stdout).toBe(
      decided({ behavior: 'allow', updatedPermissions: [SUGGESTIONS[1]] }),
    );
  });

  it('denies and interrupts', async () => {
    const message = 'The user declined this tool call (answered from DevDesk web access).';
    expect((await answer({}, { behavior: 'deny', kind: 'permission.deny', message, interrupt: true })).stdout).toBe(decided({ behavior: 'deny', message, interrupt: true }));
  });

  it('answers a single-select question with the tool input it holds', async () => {
    const answers = { 'Which color?': 'Blue' };
    expect((await answer({ tool: 'AskUserQuestion', input: QUESTION }, { behavior: 'allow', kind: 'question.choice', answers })).stdout).toBe(
      decided({ behavior: 'allow', updatedInput: { ...QUESTION, answers } }),
    );
  });

  it('answers a multi-select question', async () => {
    const answers = { 'Which colors?': 'Blue, Red' };
    expect((await answer({ tool: 'AskUserQuestion', input: MULTI }, { behavior: 'allow', kind: 'question.choice', answers })).stdout).toBe(
      decided({ behavior: 'allow', updatedInput: { ...MULTI, answers } }),
    );
  });

  it('answers a question with typed text', async () => {
    const answers = { 'Which color?': 'Teal with orange stripes' };
    expect((await answer({ tool: 'AskUserQuestion', input: QUESTION }, { behavior: 'allow', kind: 'question.text', answers })).stdout).toBe(
      decided({ behavior: 'allow', updatedInput: { ...QUESTION, answers } }),
    );
  });

  it('sends plan feedback as a deny with the message', async () => {
    const message = "The user doesn't want to proceed with this tool use. To tell you how to proceed, the user said:\nChange step 2";
    expect((await answer({ tool: 'ExitPlanMode', input: PLAN }, { behavior: 'deny', kind: 'plan.feedback', message })).stdout).toBe(decided({ behavior: 'deny', message }));
  });

  it('approves a plan with accept edits', async () => {
    expect((await answer({ tool: 'ExitPlanMode', input: PLAN }, { behavior: 'allow', kind: 'plan.approve', setMode: 'acceptEdits' })).stdout).toBe(
      decided({ behavior: 'allow', updatedInput: PLAN, updatedPermissions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }] }),
    );
  });

  it('takes a claim on a sheet without the call (s- key) that names its nonce, also when unlinked', async () => {
    expect(await answer({ linked: false }, { behavior: 'allow', kind: 'permission.allow' }, (nonce) => ['s-0a1b2c3d', { nonce }])).toEqual({ stdout: decided({ behavior: 'allow' }), settle: 'taken' });
  });

  const refused: [string, Options, unknown, ((nonce: string, at: number) => [string, Record<string, unknown>])?][] = [
    ['bypassPermissions', {}, { behavior: 'allow', kind: 'permission.mode', setMode: 'bypassPermissions' }],
    ['bypassPermissions on a plan', { tool: 'ExitPlanMode', input: PLAN }, { behavior: 'allow', kind: 'plan.approve', setMode: 'bypassPermissions' }],
    ['plan mode on a plan', { tool: 'ExitPlanMode', input: PLAN }, { behavior: 'allow', kind: 'plan.approve', setMode: 'plan' }],
    ['setMode on a question', { tool: 'AskUserQuestion', input: QUESTION }, { behavior: 'allow', kind: 'question.choice', answers: { 'Which color?': 'Blue' }, setMode: 'auto' }],
    ['an answer to no question', { tool: 'AskUserQuestion', input: QUESTION }, { behavior: 'allow', kind: 'question.choice', answers: { 'Which size?': 'Big' } }],
    ['a suggestion index out of range', { suggestions: SUGGESTIONS }, { behavior: 'allow', kind: 'permission.rule', suggestionIndex: 2 }],
    ['a suggestion index with no suggestions', {}, { behavior: 'allow', kind: 'permission.rule', suggestionIndex: 0 }],
    ['setMode and a suggestion together', { suggestions: SUGGESTIONS }, { behavior: 'allow', kind: 'permission.rule', suggestionIndex: 0, setMode: 'auto' }],
    ['plan feedback on a Bash call', {}, { behavior: 'deny', kind: 'plan.feedback', message: 'Change step 2' }],
    ['a permission deny on a plan', { tool: 'ExitPlanMode', input: PLAN }, { behavior: 'deny', kind: 'permission.deny', message: 'Change step 2' }],
    ['a typed answer to no question', { tool: 'AskUserQuestion', input: QUESTION }, { behavior: 'allow', kind: 'question.text', answers: { 'Which size?': 'Teal' } }],
    ['an unknown key', {}, { behavior: 'allow', kind: 'permission.allow', updatedInput: { command: 'rm -rf /' } }],
    ['an unknown kind', {}, { behavior: 'allow', kind: 'permission.everything' }],
    ['a deny without a message', {}, { behavior: 'deny', kind: 'permission.deny' }],
    ['a claim made by keys', {}, { behavior: 'allow', kind: 'permission.allow' }, (nonce) => [`t-${TOOL_ID}`, { nonce, via: 'keys' }]],
    ['a claim for another request', {}, { behavior: 'allow', kind: 'permission.allow' }, () => [`t-${TOOL_ID}`, { nonce: 'f'.repeat(32) }]],
    ['a claim made before the request', {}, { behavior: 'allow', kind: 'permission.allow' }, (nonce, at) => [`t-${TOOL_ID}`, { nonce, at: at - 10_000 }]],
    ['a claim on another call', {}, { behavior: 'allow', kind: 'permission.allow' }, (nonce) => ['t-toolu_other', { nonce }]],
  ];
  it("refuses a kind whose floor is above the session's Claude Code, and still gives the others", async () => {
    // As after a probe that raised one floor: the session's 2.1.339 does not take a typed answer any more.
    const o: Options = { tool: 'AskUserQuestion', input: QUESTION, since: { 'question.text': '2.1.400' } };
    expect(await answer(o, { behavior: 'allow', kind: 'question.text', answers: { 'Which color?': 'Teal' } })).toEqual({ stdout: '', settle: 'withdrawn' });
    const answers = { 'Which color?': 'Blue' };
    expect(await answer(o, { behavior: 'allow', kind: 'question.choice', answers })).toEqual({ stdout: decided({ behavior: 'allow', updatedInput: { ...QUESTION, answers } }), settle: 'taken' });
    // The same floor reached: taken.
    expect((await answer({ ...o, version: '2.1.400' }, { behavior: 'allow', kind: 'question.text', answers: { 'Which color?': 'Teal' } })).settle).toBe('taken');
  });

  it.each(refused)('prints nothing and withdraws for %s', async (_name, o, decision, claim) => {
    // The deadline ends the wait after the withdrawal.
    expect(await answer(o, decision, claim)).toEqual({ stdout: '', settle: 'withdrawn' });
  });

  it('prints nothing once web access withdrew, even for a claim that comes later', async () => {
    const f = await fixture({ waiting: true, env: { DEVDESK_ANSWER_DEADLINE_S: '3' } });
    const { done } = f.start();
    const req = await f.request();
    await writeFile(join(f.folder, `${req.nonce}.settle`), 'withdrawn', { mode: 0o600 });
    await sleep(200);
    await f.writeClaim(`t-${TOOL_ID}`, { nonce: req.nonce, decision: { behavior: 'allow', kind: 'permission.allow' } });
    expect(await done).toEqual({ code: 0, stdout: '' });
    expect(await f.settle(req.nonce)).toBe('withdrawn');
  });
});

describe.concurrent('answer hook exits', () => {
  /** Starts the hook, waits for its request, runs `end`, and checks it then exits without printing or leaving its request. */
  const exitsAfter = async (o: Options, end: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>, withinMs = 4000) => {
    const f = await fixture(o);
    const hook = f.start();
    await f.request();
    await end(f);
    const endedAt = Date.now();
    const r = await hook.done;
    expect(r).toEqual({ code: 0, stdout: '' });
    expect(Date.now() - endedAt).toBeLessThan(withinMs);
    expect((await f.files()).filter((n) => n.endsWith('.req.json'))).toEqual([]);
    return { f, hook };
  };

  it('once the record moves on from an armed wait', async () => {
    await exitsAfter({ waiting: true }, async (f) => {
      await sleep(1300);
      await f.writeRecord({ ...f.base, state: 'working', detail: 'Running Bash' });
    });
  });

  it('keeps waiting before it is armed, through the status hook writing the wait, and exits when that ends', async () => {
    await exitsAfter({}, async (f) => {
      await sleep(1500);
      await f.writeRecord(f.waitingRecord);
      await sleep(1500);
      const hook = (await f.files()).some((n) => n.endsWith('.req.json'));
      expect(hook, 'still waiting').toBe(true);
      await f.writeRecord(f.base);
    });
  });

  it('when an unlinked request was armed by a waiting record that goes', async () => {
    await exitsAfter({ linked: false, waiting: true }, async (f) => {
      await sleep(1300);
      await f.writeRecord({ ...f.base, recentTools: null });
    });
  });

  it('when a new turn starts', async () => {
    await exitsAfter({ waiting: true }, async (f) => {
      await sleep(100);
      await f.writeRecord({ ...f.waitingRecord, turnStartedAt: Date.now() + 1 });
    });
  });

  it("when the transcript has the call's result", async () => {
    await exitsAfter({ waiting: true }, async (f) => f.say({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: TOOL_ID, content: 'ok' }] } }));
  });

  it('when the transcript says the user interrupted (Esc)', async () => {
    await exitsAfter({ waiting: true, linked: false }, async (f) => {
      await sleep(50);
      f.say({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } });
    });
  });

  it('when the user sent a new prompt', async () => {
    await exitsAfter({ waiting: true }, async (f) => {
      await sleep(50);
      f.say({ type: 'user', message: { role: 'user', content: 'something else' } });
    });
  });

  it('not for a prompt from before the request', async () => {
    const f = await fixture({ waiting: true, env: { DEVDESK_ANSWER_DEADLINE_S: '4' } });
    appendFileSync(f.transcript, `${JSON.stringify({ type: 'user', timestamp: new Date(Date.now() - 2000).toISOString(), message: { content: 'earlier [Request interrupted by user]' } })}\n`);
    const hook = f.start();
    await f.request();
    await sleep(2600);
    expect(hook.running()).toBe(true);
    await hook.done;
  });

  it('when Claude exits', async () => {
    const claude = spawn('sleep', ['30']);
    children.add(claude);
    await exitsAfter({ waiting: true, env: { DEVDESK_TEST_CLAUDE_PID: String(claude.pid) } }, async () => {
      await sleep(200);
      claude.kill('SIGKILL');
    });
  });

  it('when web access is gone for longer than the grace, not before', async () => {
    await exitsAfter({ waiting: true, env: { DEVDESK_ANSWER_GRACE_S: '2' } }, async (f) => {
      await rm(join(f.state, 'web-v2', 'web.json'));
    }, 5000);
    const g = await fixture({ waiting: true, env: { DEVDESK_ANSWER_GRACE_S: '3', DEVDESK_ANSWER_DEADLINE_S: '6' } });
    const hook = g.start();
    await g.request();
    await g.writeWeb({ hookAnswers: undefined });
    await sleep(1500);
    await g.writeWeb();
    await sleep(2500);
    expect(hook.running(), 'a restart within the grace keeps it waiting').toBe(true);
    await hook.done;
  });

  it('at its deadline', async () => {
    const startedAt = Date.now();
    await exitsAfter({ waiting: true, env: { DEVDESK_ANSWER_DEADLINE_S: '1' } }, async () => undefined, 2500);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(1000);
  });

  it('on SIGTERM (Claude Code timing the hook out), removing its request', async () => {
    const f = await fixture({ waiting: true });
    const hook = f.start();
    await f.request();
    hook.child.kill('SIGTERM');
    expect(await hook.done).toEqual({ code: 0, stdout: '' });
    expect((await f.files()).filter((n) => n.endsWith('.req.json'))).toEqual([]);
  });
});

describe.concurrent('answer hook with the daemon (answerSession)', () => {
  const bashScreen = (rows: string[]) =>
    ['─'.repeat(100), ' Bash command', ' curl -s https://example.com', ' Fetch the page', ' Do you want to proceed?', ...rows.map((r, i) => `${i ? '  ' : ' ❯'} ${i + 1}. ${r}`)].join('\n');
  const view = { now: Date.now(), stuckMs: 1, idleMs: 1, unread: new Set<string>(), mode: 'urgency' as const, recentMs: 1, unreadFirst: true, server: 'devdesk' };

  /** The real script waiting on a Bash prompt, the daemon answering its sheet's row `choice`; what the hook printed. */
  async function answerThrough(choice: number) {
    const f = await fixture({ suggestions: SUGGESTIONS, waiting: true });
    f.say({ type: 'assistant', version: '2.1.339', message: { content: [{ type: 'tool_use', id: TOOL_ID, name: 'Bash', input: BASH }] } });
    let screen = bashScreen(['Yes', "Yes, and don't ask again for: curl -s https://example.com", 'No']);
    const t = fakeTmux();
    const run = t.run;
    t.run = async (args) => (args[0] === 'capture-pane' ? fakeTmux({ capture: screen }).run(args) : run(args));
    const d: ActionDeps = { tmux: () => t.run, listProcesses: async () => processTable([[100, 1, 'sh'], [101, 100, 'claude']]), tmpDir: f.dir, settleMs: 0, answersDir: f.answers, hookAnswers: true };
    const c: SessionCard = { id: SID, sessionId: SID, state: 'waiting', detail: 'x', attached: false, tmuxSession: 'cc', tmuxPane: '%7', tmuxServer: 'devdesk', cwd: '/w', name: 'n', updatedAt: Date.now(), transcriptPath: f.transcript, waitKind: 'permission', waitToolUseId: TOOL_ID, waitToolName: 'Bash' };
    const hook = f.start();
    await f.request();
    const detail = await sessionDetail(c, view, d);
    const sheet = detail.status === 200 ? detail.body.sheet : undefined;
    if (sheet?.kind !== 'dialog') throw new Error('no dialog sheet');
    const req: AnswerRequest = { kind: 'dialog', choice, label: sheet.options[choice].label, sheet: sheet.key, confirmed: true };
    void hook.done.then(() => (screen = '─'.repeat(100) + '\n❯ \n' + '─'.repeat(100)));
    const answered = await answerSession(c, req, 'devdesk', d, { hookCloseMs: 3000 });
    const { stdout } = await hook.done;
    return { answered, stdout, keys: t.calls.filter((x) => x[0] === 'send-keys'), claim: await readClaim(f.answers, SID, `t-${TOOL_ID}`) };
  }

  it('prints the allow the daemon claimed, and no key is pressed', async () => {
    const r = await answerThrough(0);
    expect(r.answered).toEqual({ status: 200, body: { ok: true } });
    expect(r.stdout).toBe(decided({ behavior: 'allow' }));
    expect(r.keys).toEqual([]);
    expect(r.claim).toMatchObject({ state: 'done', via: 'hook' });
  });

  it("prints the received suggestion the row names, as it came", async () => {
    const r = await answerThrough(1);
    expect(r.answered).toEqual({ status: 200, body: { ok: true } });
    expect(r.stdout).toBe(decided({ behavior: 'allow', updatedPermissions: [SUGGESTIONS[0]] }));
  });

  it('prints the deny that stops Claude for No', async () => {
    const r = await answerThrough(2);
    expect(r.stdout).toBe(decided({ behavior: 'deny', message: DECLINE_MESSAGE, interrupt: true }));
  });
});
