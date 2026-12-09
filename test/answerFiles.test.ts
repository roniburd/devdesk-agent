import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ANSWER_FILES_KEEP_MS,
  answersDir,
  CLAIM_ANSWERING_MS,
  claim,
  claimKey,
  cleanupAnswers,
  createSettle,
  ensureAnswersDir,
  finishClaim,
  PaneBusy,
  paneLockBase,
  readClaim,
  readHookRequests,
  readSettle,
  releaseClaim,
  SHEET_CLAIM_MS,
  typeWithPaneLock,
  withPaneLock,
} from '../src/core/answerFiles';
import { FileLockBusy } from '../src/core/fileLock';

let state: string;
let dir: string;
beforeEach(async () => {
  state = await mkdtemp(join(tmpdir(), 'devdesk-answers-'));
  dir = answersDir(state);
  expect(await ensureAnswersDir(state)).toBe(true);
});
afterEach(async () => {
  await rm(state, { recursive: true, force: true });
});

const web = { state: 'answering' as const, by: 'web' as const, via: 'keys' as const };

describe('claimKey', () => {
  it("names the tool call a sheet answers, else hashes the sheet's key", () => {
    expect(claimKey('q:toolu_1:abc:toolu_1:')).toBe('t-toolu_1');
    expect(claimKey({ key: 'p:toolu_2:1:2:toolu_2:' })).toBe('t-toolu_2');
    expect(claimKey('d:toolu_3:1:toolu_3:')).toBe('t-toolu_3');
    expect(claimKey('d::0badf00d::')).toMatch(/^s-[0-9a-f]{8}$/);
    expect(claimKey('d::0badf00d::')).toBe(claimKey('d::0badf00d::'));
    expect(claimKey('d::0badf00d::')).not.toBe(claimKey('d::0badf00e::'));
    // An id that could not be a file name is hashed with the rest.
    expect(claimKey('d:../x:1:')).toMatch(/^s-/);
  });
});

describe('claim', () => {
  it('gives one winner among 20 at once, and every loser reads a whole claim', async () => {
    const all = await Promise.all(Array.from({ length: 20 }, (_, i) => claim(dir, 's1', 't-toolu_1', { ...web, clientId: `tab_${i}_0000` })));
    const won = all.filter((r) => r.won);
    expect(won).toHaveLength(1);
    const winner = await readClaim(dir, 's1', 't-toolu_1');
    expect(winner).toMatchObject({ v: 1, key: 't-toolu_1', state: 'answering', by: 'web', via: 'keys', pid: process.pid });
    for (const r of all) if (!r.won) expect(r.claim).toEqual(winner);
    // No temporary file stays behind.
    expect((await readdir(join(dir, 's1'))).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('takes over a claim whose holder is gone or that stayed answering too long', async () => {
    const dead = await claim(dir, 's1', 't-a', { ...web, pid: 999_999 });
    expect(dead.won).toBe(true);
    expect(await claim(dir, 's1', 't-a', web, { alive: () => true })).toMatchObject({ won: false });
    expect(await claim(dir, 's1', 't-a', web, { alive: (pid) => pid !== 999_999 })).toMatchObject({ won: true });
    const now = Date.now();
    await claim(dir, 's1', 't-b', web);
    expect(await claim(dir, 's1', 't-b', web, { now: () => now + CLAIM_ANSWERING_MS - 1000 })).toMatchObject({ won: false });
    expect(await claim(dir, 's1', 't-b', web, { now: () => now + CLAIM_ANSWERING_MS + 1000 })).toMatchObject({ won: true });
  });

  it('keeps a done claim on a tool call, but one on another sheet only SHEET_CLAIM_MS', async () => {
    const now = Date.now();
    const t = await claim(dir, 's1', 't-c', web);
    if (!t.won) throw new Error('lost');
    await finishClaim(dir, 's1', 't-c', t.token, { state: 'done', doneAt: now });
    expect(await claim(dir, 's1', 't-c', web, { now: () => now + 3_600_000 })).toMatchObject({ won: false, claim: { state: 'done' } });
    const s = await claim(dir, 's1', 's-0badf00d', web);
    if (!s.won) throw new Error('lost');
    await finishClaim(dir, 's1', 's-0badf00d', s.token, { state: 'done', doneAt: now });
    expect(await claim(dir, 's1', 's-0badf00d', web, { now: () => now + SHEET_CLAIM_MS - 1000 })).toMatchObject({ won: false });
    expect(await claim(dir, 's1', 's-0badf00d', web, { now: () => now + SHEET_CLAIM_MS + 1000 })).toMatchObject({ won: true });
  });

  it('with replaceDone, takes over a done claim made by keys, never one made by the hook', async () => {
    const k = await claim(dir, 's1', 't-d', web);
    if (!k.won) throw new Error('lost');
    await finishClaim(dir, 's1', 't-d', k.token, { state: 'done', doneAt: Date.now() });
    expect(await claim(dir, 's1', 't-d', web, { replaceDone: true })).toMatchObject({ won: true });
    const h = await claim(dir, 's1', 't-e', { ...web, via: 'hook' });
    if (!h.won) throw new Error('lost');
    await finishClaim(dir, 's1', 't-e', h.token, { state: 'done', doneAt: Date.now() });
    expect(await claim(dir, 's1', 't-e', web, { replaceDone: true })).toMatchObject({ won: false, claim: { via: 'hook' } });
  });

  it('takes over a garbled claim, and refuses names that are no session id or claim key', async () => {
    await mkdir(join(dir, 's1'), { recursive: true });
    await writeFile(join(dir, 's1', 't-f.claim.json'), '{"v":');
    expect(await claim(dir, 's1', 't-f', web)).toMatchObject({ won: true });
    await expect(claim(dir, '../x', 't-f', web)).rejects.toThrow(/session id/);
    await expect(claim(dir, 's1', 't-../f', web)).rejects.toThrow(/claim key/);
  });

  it('finishes and releases only with its token: a wrong token changes nothing', async () => {
    const r = await claim(dir, 's1', 't-g', web);
    if (!r.won) throw new Error('lost');
    expect(await finishClaim(dir, 's1', 't-g', 'wrong', { state: 'done' })).toBe(false);
    expect(await releaseClaim(dir, 's1', 't-g', 'wrong')).toBe(false);
    expect(await readClaim(dir, 's1', 't-g')).toMatchObject({ state: 'answering', token: r.token });
    expect(await finishClaim(dir, 's1', 't-g', r.token, { state: 'done', doneAt: 5 })).toBe(true);
    expect(await readClaim(dir, 's1', 't-g')).toMatchObject({ state: 'done', doneAt: 5, token: r.token });
    expect(await releaseClaim(dir, 's1', 't-g', r.token)).toBe(true);
    expect(await readClaim(dir, 's1', 't-g')).toBeUndefined();
    expect(await claim(dir, 's1', 't-g', web)).toMatchObject({ won: true });
  });

  it('writes its files for this user only', async () => {
    await claim(dir, 's1', 't-h', web);
    const { statSync } = await import('node:fs');
    expect(statSync(join(dir, 's1')).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, 's1', 't-h.claim.json')).mode & 0o777).toBe(0o600);
  });
});

describe('ensureAnswersDir', () => {
  it('makes the folder private, and refuses a symlink or a folder others can read', async () => {
    const { statSync } = await import('node:fs');
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    const linked = await mkdtemp(join(tmpdir(), 'devdesk-answers-link-'));
    const real = await mkdtemp(join(tmpdir(), 'devdesk-answers-real-'));
    await chmod(real, 0o700);
    await symlink(real, join(linked, 'answers'));
    expect(await ensureAnswersDir(linked)).toBe(false);
    const open = await mkdtemp(join(tmpdir(), 'devdesk-answers-open-'));
    await mkdir(join(open, 'answers'), { mode: 0o755 });
    await chmod(join(open, 'answers'), 0o755);
    expect(await ensureAnswersDir(open)).toBe(false);
    for (const d of [linked, real, open]) await rm(d, { recursive: true, force: true });
  });
});

describe('withPaneLock', () => {
  it('runs two holders of one pane one after the other, and gives up at once with waitMs 0', async () => {
    const order: string[] = [];
    const step = (name: string) => async () => {
      order.push(`${name} in`);
      await new Promise((r) => setTimeout(r, 30));
      order.push(`${name} out`);
    };
    await Promise.all([withPaneLock(dir, 'devdesk', '%1', step('a'), 2000), withPaneLock(dir, 'devdesk', '%1', step('b'), 2000)]);
    // Either may go first, but never while the other holds the pane.
    const first = order[0].split(' ')[0];
    const second = first === 'a' ? 'b' : 'a';
    expect(order).toEqual([`${first} in`, `${first} out`, `${second} in`, `${second} out`]);
    let inner: unknown;
    await withPaneLock(dir, 'devdesk', '%1', async () => {
      inner = await withPaneLock(dir, 'devdesk', '%1', async () => 1, 0).catch((e: unknown) => e);
      // Another pane is not held.
      expect(await withPaneLock(dir, 'devdesk', '%2', async () => 2, 0)).toBe(2);
    }, 0);
    expect(inner).toBeInstanceOf(FileLockBusy);
  });

  it("the Board's typing: PaneBusy and nothing typed while web access holds the pane", async () => {
    await mkdir(join(dir, 'panes'), { recursive: true, mode: 0o700 });
    await writeFile(`${paneLockBase(dir, 'devdesk', '%3')}.lock`, 'daemon');
    let typed = 0;
    const err = await typeWithPaneLock(dir, 'devdesk', '%3', async () => void typed++, 50).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PaneBusy);
    expect((err as Error).message).toBe('DevDesk web access is answering Claude in this session; try again in a moment.');
    expect(typed).toBe(0);
    await rm(`${paneLockBase(dir, 'devdesk', '%3')}.lock`);
    await typeWithPaneLock(dir, 'devdesk', '%3', async () => void typed++, 50);
    expect(typed).toBe(1);
  });
});

describe('cleanupAnswers', () => {
  it('removes what no one needs any more, and keeps the rest', async () => {
    const now = Date.now();
    const old = new Date(now - ANSWER_FILES_KEEP_MS - 60_000);
    const live = join(dir, 'live');
    await mkdir(live, { recursive: true });
    const claimOf = (key: string, at: number, doneAt?: number) => JSON.stringify({ v: 1, key, state: 'done', by: 'web', via: 'keys', pid: 1, token: 'x', at, ...(doneAt ? { doneAt } : {}) });
    await writeFile(join(live, 't-old.claim.json'), claimOf('t-old', now - ANSWER_FILES_KEEP_MS - 1000));
    await writeFile(join(live, 't-new.claim.json'), claimOf('t-new', now - 1000));
    await writeFile(join(live, 's-00000001.claim.json'), claimOf('s-00000001', now - SHEET_CLAIM_MS - 1000));
    await writeFile(join(live, 's-00000002.claim.json'), claimOf('s-00000002', now - 1000));
    await writeFile(join(live, 'aa.settle'), 'taken');
    await utimes(join(live, 'aa.settle'), old, old);
    await writeFile(join(live, 'bb.settle'), 'taken');
    await writeFile(join(live, 'dead.req.json'), JSON.stringify({ pid: 999_999 }));
    await writeFile(join(live, 'alive.req.json'), JSON.stringify({ pid: process.pid }));
    // A session folder with no live record: gone once its newest file is old; one with a live record stays.
    const gone = join(dir, 'gone');
    await mkdir(gone, { recursive: true });
    await writeFile(join(gone, 'x.settle'), 'withdrawn');
    await utimes(join(gone, 'x.settle'), old, old);
    await utimes(gone, old, old);
    const recent = join(dir, 'recent');
    await mkdir(recent, { recursive: true });
    await writeFile(join(recent, 't-z.claim.json'), claimOf('t-z', now - 1000));

    await cleanupAnswers(dir, now, new Set(['live']), (pid) => pid === process.pid);
    expect((await readdir(live)).sort()).toEqual(['alive.req.json', 'bb.settle', 's-00000002.claim.json', 't-new.claim.json']);
    expect(existsSync(gone)).toBe(false);
    expect(existsSync(recent)).toBe(true);
    expect(JSON.parse(await readFile(join(recent, 't-z.claim.json'), 'utf8')).key).toBe('t-z');
  });
});

describe('hook requests and settle files', () => {
  const N = (c: string) => c.repeat(32);
  const request = (nonce: string, over: Record<string, unknown> = {}) => ({
    v: 1,
    sessionId: 's1',
    nonce,
    toolUseId: 'A',
    toolName: 'Bash',
    agentId: null,
    inputKey: null,
    detail: 'ls',
    suggestionCount: 0,
    suggestionRules: [],
    permissionMode: null,
    claudeVersion: '2.1.339',
    pid: 11,
    claudePid: 10,
    tmuxPane: '%3',
    createdAt: 5_000,
    deadline: 100_000,
    ...over,
  });
  const write = async (name: string, body: unknown) => {
    await mkdir(join(dir, 's1'), { recursive: true, mode: 0o700 });
    await writeFile(join(dir, 's1', name), typeof body === 'string' ? body : JSON.stringify(body), { mode: 0o600 });
  };

  it('lists the live requests, oldest first: running, before their deadline, not settled, from this turn', async () => {
    await write(`${N('a')}.req.json`, request(N('a'), { createdAt: 6_000 }));
    await write(`${N('b')}.req.json`, request(N('b')));
    await write(`${N('c')}.req.json`, request(N('c'), { pid: 99 }));
    await write(`${N('d')}.req.json`, request(N('d'), { deadline: 12_000 }));
    await write(`${N('e')}.req.json`, request(N('e')));
    await write(`${N('e')}.settle`, 'withdrawn');
    await write(`${N('f')}.req.json`, request(N('a')));
    await write(`${N('1')}.req.json`, 'garbled');
    await write(`${N('2')}.req.json`, request(N('2'), { createdAt: 1_000 }));
    const alive = (pid: number) => pid === 11;
    expect((await readHookRequests(dir, 's1', 10_000, alive)).map((r) => r.nonce)).toEqual([N('2'), N('b'), N('a')]);
    // A request made before the turn started is an earlier prompt's.
    expect((await readHookRequests(dir, 's1', 10_000, alive, 4_000)).map((r) => r.nonce)).toEqual([N('b'), N('a')]);
    expect(await readHookRequests(dir, 'other', 10_000, alive)).toEqual([]);
    expect(await readHookRequests(dir, '../x', 10_000, alive)).toEqual([]);
  });

  it('makes a settle file once: the second maker gets false and reads what the first wrote', async () => {
    await mkdir(join(dir, 's1'), { recursive: true, mode: 0o700 });
    expect(await readSettle(dir, 's1', N('a'))).toBeUndefined();
    expect(await createSettle(dir, 's1', N('a'), 'taken')).toBe(true);
    expect(await createSettle(dir, 's1', N('a'), 'withdrawn')).toBe(false);
    expect(await readSettle(dir, 's1', N('a'))).toBe('taken');
    await expect(createSettle(dir, 's1', '../x', 'taken')).rejects.toThrow(/nonce/);
  });
});
