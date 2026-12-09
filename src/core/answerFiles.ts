import { randomBytes } from 'node:crypto';
import { link, lstat, mkdir, readdir, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { FileLockBusy, withFileLock } from './fileLock';
import { processAlive } from './sessions';
import { hash } from './web/answerSheet';
import { type HookDecision, type HookRequest, parseHookRequest } from './web/hookAnswer';

/**
 * The files through which everything that answers Claude's questions and dialogs agrees on who answers first: the web
 * access daemon, other daemons on this host, and the Claude Board typing into the same pane. They live in
 * `<stateDir>/answers/`, a folder only this user can read:
 *
 *   answers/<sid>/<key>.claim.json   who answers the sheet `key` of session `sid` (made with link(), so only one wins)
 *   answers/<sid>/<nonce>.req.json   an answer hook's request (a pid in it; written by the hook)
 *   answers/<sid>/<nonce>.settle     who settled that request (`taken` or `withdrawn`; made with O_EXCL)
 *   answers/panes/pane-<hash>.lock   one action at a time in a tmux pane (`withPaneLock`)
 *
 * The first answerer to make a sheet's claim answers it; the others say it was answered already. A claim names its
 * holder's pid and a random token: only the holder (by its token) finishes or releases it, and a claim whose holder
 * died, or that stayed `answering` too long, is taken over.
 */

/** A session id, as the hook recorder accepts one: it names a folder. */
const SID_RE = /^[A-Za-z0-9_-]{1,128}$/;
/** A tool use id, before it goes into a claim key and so into a file name. */
const TOOL_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
/** A claim key: `t-<tool use id>` or `s-<8 hex digits>`. */
const KEY_RE = /^(t-[A-Za-z0-9_-]{1,128}|s-[0-9a-f]{8})$/;

/** A claim still `answering` after this long is taken over: no answer by keys takes a minute. */
export const CLAIM_ANSWERING_MS = 60_000;
/**
 * A claim on a sheet without a tool use id (`s-` key) lasts this long after it was made or done. Such a sheet (a
 * menu, the trust dialog) can open again later with the same key, which must not stay answered.
 */
export const SHEET_CLAIM_MS = 120_000;
/** A claim on a tool call (`t-` key) and a settle file are removed this long after they were made or done. */
export const ANSWER_FILES_KEEP_MS = 24 * 3_600_000;
/** A temporary file is only ever needed for a moment; one left by a crash is removed after this long. */
const TMP_KEEP_MS = 3_600_000;
/** A pane lock is stale after 30 s (its holder keeps it fresh while it works). */
export const PANE_LOCK_STALE_MS = 30_000;
/** A pane lock file left over by a crash is removed after this long. */
const PANE_LOCK_KEEP_MS = 3_600_000;

/** `<stateDir>/answers`. */
export const answersDir = (stateDir: string): string => join(stateDir, 'answers');

const ownUid = (): number | undefined => (typeof process.getuid === 'function' ? process.getuid() : undefined);

/**
 * Makes `<stateDir>/answers` (mode 0700) when it is missing, then checks it: a real folder (not a symlink), owned by
 * this user, that no one else can read or write. False when any check fails: then answers are not coordinated through
 * it, and the keys go as before.
 */
export function ensureAnswersDir(stateDir: string): Promise<boolean> {
  return ensurePrivateDir(answersDir(stateDir));
}

/** `ensureAnswersDir` for the answers folder `dir` itself. */
export async function ensurePrivateDir(dir: string): Promise<boolean> {
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const st = await lstat(dir);
    const uid = ownUid();
    return st.isDirectory() && !st.isSymbolicLink() && (uid === undefined || st.uid === uid) && (st.mode & 0o077) === 0;
  } catch {
    return false;
  }
}

/**
 * The claim key of an answer sheet, from its key alone, so every answerer finds the same one: `t-<tool use id>` when
 * the sheet names the call it answers (a question's `q:<id>:…`, a plan's `p:<id>:…`, a permission prompt's `d:<id>:…`),
 * else `s-<FNV-1a of the sheet key>`.
 */
export function claimKey(sheet: string | { key: string }): string {
  const key = typeof sheet === 'string' ? sheet : sheet.key;
  const m = /^[qpd]:([^:]*):/.exec(key);
  return m && TOOL_ID_RE.test(m[1]) ? `t-${m[1]}` : `s-${hash(key)}`;
}

/** The tool use id a claim key names (`t-<id>`), if any. */
export const claimToolId = (key: string): string | undefined => (key.startsWith('t-') ? key.slice(2) : undefined);

export type { HookDecision } from './web/hookAnswer';

/** Who answers a sheet (or did), and how. */
export interface Claim {
  v: 1;
  key: string;
  state: 'answering' | 'done';
  /** `web`: a page of web access; `terminal`: the session's own terminal. */
  by: 'web' | 'terminal';
  /** `hook`: the answer hook prints the decision; `keys`: Claude Code's keys are pressed. */
  via: 'hook' | 'keys';
  user?: string;
  /** The page tab that sent the answer, and its request (`AnswerRequest.clientId`, `msgId`). */
  clientId?: string;
  msgId?: string;
  pid: number;
  token: string;
  at: number;
  doneAt?: number;
  /** Only with `via: 'hook'`: the hook request it answers, and what the hook prints. */
  nonce?: string;
  decision?: HookDecision;
}

/** What a new claim says; the rest (`v`, `key`, `token`, and by default `pid` and `at`) `claim` fills in. */
export type ClaimFields = Omit<Claim, 'v' | 'key' | 'token' | 'pid' | 'at'> & { pid?: number; at?: number };

export interface ClaimOptions {
  /** The clock (Date.now). */
  now?: () => number;
  /** Whether a pid runs (processAlive). */
  alive?: (pid: number) => boolean;
  /**
   * A `done` claim made by keys is taken over at once. For an answerer holding the pane's lock: an answer by keys is
   * done only once its dialog closed, so the sheet open again with the same key is a new one.
   */
  replaceDone?: boolean;
}

const claimPath = (dir: string, sid: string, key: string) => join(dir, sid, `${key}.claim.json`);
const token = () => randomBytes(16).toString('hex');

function checkNames(sid: string, key: string): void {
  if (!SID_RE.test(sid)) throw new Error(`not a session id: ${sid}`);
  if (!KEY_RE.test(key)) throw new Error(`not a claim key: ${key}`);
}

/** The claim as stored, or undefined when there is none or it is not one (a garbled file counts as none). */
function parseClaim(text: string): Claim | undefined {
  try {
    const c = JSON.parse(text) as Partial<Claim> | null;
    if (!c || typeof c !== 'object' || c.v !== 1 || typeof c.key !== 'string' || typeof c.token !== 'string' || typeof c.pid !== 'number' || typeof c.at !== 'number') return undefined;
    if (c.state !== 'answering' && c.state !== 'done') return undefined;
    return c as Claim;
  } catch {
    return undefined;
  }
}

/** The claim on sheet `key` of session `sid`, if there is one. */
export async function readClaim(dir: string, sid: string, key: string): Promise<Claim | undefined> {
  checkNames(sid, key);
  const text = await readFile(claimPath(dir, sid, key), 'utf8').catch(() => undefined);
  return text === undefined ? undefined : parseClaim(text);
}

/**
 * Whether claim `c` may be taken over: it is `answering` and its holder is gone or it is older than CLAIM_ANSWERING_MS,
 * or it is on an `s-` key and older than SHEET_CLAIM_MS since it was made or done.
 */
export function claimStale(c: Claim, now: number, alive: (pid: number) => boolean = processAlive): boolean {
  if (c.state === 'answering' && (!alive(c.pid) || now - c.at > CLAIM_ANSWERING_MS)) return true;
  return c.key.startsWith('s-') && now - (c.doneAt ?? c.at) > SHEET_CLAIM_MS;
}

/**
 * Runs `fn` while no one else changes the claim on `key`: a taker's check and unlink, and the holder's finish or
 * release, happen one at a time. Making a claim needs no lock (link() fails when one exists).
 */
const claimLocked = <T>(dir: string, sid: string, key: string, fn: () => Promise<T>) =>
  withFileLock(join(dir, sid, key), fn, { waitMs: 2000, staleMs: 5000, dirMode: 0o700 });

/** Removes the claim on `key` when it is still the one with `held` as its token (another may have replaced it). */
async function unlinkIf(dir: string, sid: string, key: string, held: string | undefined): Promise<boolean> {
  return claimLocked(dir, sid, key, async () => {
    const text = await readFile(claimPath(dir, sid, key), 'utf8').catch(() => undefined);
    if (text === undefined || parseClaim(text)?.token !== held) return false;
    await unlink(claimPath(dir, sid, key)).catch(() => undefined);
    return true;
  });
}

/**
 * Claims sheet `key` of session `sid`: writes the claim to a temporary file and links it to `<key>.claim.json`, which
 * fails when a claim is there already. That one is taken over (removed if it is still the same, then claimed again,
 * once) when it is stale (`claimStale`), or garbled. `{won: true, token}`: the caller answers, and later finishes or
 * releases the claim with the token. `{won: false, claim}`: someone else did or does (`claim` is theirs; absent when it
 * went in the meantime and the retry lost too).
 */
export async function claim(dir: string, sid: string, key: string, c: ClaimFields, o: ClaimOptions = {}): Promise<{ won: true; token: string } | { won: false; claim?: Claim }> {
  checkNames(sid, key);
  const now = o.now ?? Date.now;
  const alive = o.alive ?? processAlive;
  const folder = join(dir, sid);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const path = claimPath(dir, sid, key);
  let held: Claim | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    const t = token();
    const record: Claim = { v: 1, key, pid: process.pid, at: now(), ...c, token: t };
    const tmp = join(folder, `.${key}.${t}.tmp`);
    await writeFile(tmp, JSON.stringify(record), { mode: 0o600, flag: 'wx' });
    try {
      await link(tmp, path);
      return { won: true, token: t };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    } finally {
      await unlink(tmp).catch(() => undefined);
    }
    const text = await readFile(path, 'utf8').catch(() => undefined);
    // Released between the link and the read: claim again.
    if (text === undefined) continue;
    held = parseClaim(text);
    const replace = !held || claimStale(held, now(), alive) || (o.replaceDone === true && held.state === 'done' && held.via === 'keys');
    if (!replace || attempt > 0) break;
    await unlinkIf(dir, sid, key, held?.token);
  }
  return held ? { won: false, claim: held } : { won: false };
}

/** Rewrites the claim with `patch` (a temporary file renamed over it) when it is still the one with `token`. */
export async function finishClaim(dir: string, sid: string, key: string, tok: string, patch: Partial<Omit<Claim, 'v' | 'key' | 'token'>>): Promise<boolean> {
  checkNames(sid, key);
  return claimLocked(dir, sid, key, async () => {
    const path = claimPath(dir, sid, key);
    const now = parseClaim(await readFile(path, 'utf8').catch(() => ''));
    if (!now || now.token !== tok) return false;
    const tmp = join(dir, sid, `.${key}.${token()}.tmp`);
    await writeFile(tmp, JSON.stringify({ ...now, ...patch, v: 1, key, token: tok }), { mode: 0o600, flag: 'wx' });
    await rename(tmp, path);
    return true;
  });
}

/** Removes the claim when it is still the one with `token`, so the next answerer can answer. */
export async function releaseClaim(dir: string, sid: string, key: string, tok: string): Promise<boolean> {
  checkNames(sid, key);
  return unlinkIf(dir, sid, key, tok);
}

/** A hook request's nonce: 32 hex digits. */
const NONCE_RE = /^[0-9a-f]{32}$/;
/** A hook request counts as live while more than this is left before its deadline: an answer takes a moment to reach it. */
export const REQUEST_MARGIN_MS = 3000;

const settlePath = (dir: string, sid: string, nonce: string) => {
  if (!SID_RE.test(sid)) throw new Error(`not a session id: ${sid}`);
  if (!NONCE_RE.test(nonce)) throw new Error(`not a hook request nonce: ${nonce}`);
  return join(dir, sid, `${nonce}.settle`);
};

/**
 * The live hook requests of session `sid`, oldest first: parsed exactly (`parseHookRequest`), named by their nonce, with
 * their hook process running, more than REQUEST_MARGIN_MS before their deadline, not settled yet, and, with `since`
 * (the card's turnStartedAt), made in the current turn. Never throws.
 */
export async function readHookRequests(dir: string, sid: string, now: number, alive: (pid: number) => boolean = processAlive, since?: number): Promise<HookRequest[]> {
  if (!SID_RE.test(sid)) return [];
  const folder = join(dir, sid);
  const names = await readdir(folder).catch(() => [] as string[]);
  const out: HookRequest[] = [];
  for (const name of names) {
    const m = /^([0-9a-f]{32})\.req\.json$/.exec(name);
    if (!m) continue;
    const r = parseHookRequest(await readFile(join(folder, name), 'utf8').catch(() => ''));
    if (!r || r.nonce !== m[1] || r.sessionId !== sid || !alive(r.pid) || r.deadline - now <= REQUEST_MARGIN_MS) continue;
    if (since !== undefined && r.createdAt < since) continue;
    if (await stat(settlePath(dir, sid, r.nonce)).then(() => true, () => false)) continue;
    out.push(r);
  }
  return out.sort((a, b) => a.createdAt - b.createdAt);
}

/** Who settled hook request `nonce`: `taken` (the hook prints the claim's decision), `withdrawn`, or undefined (none yet, or the file is still empty). */
export async function readSettle(dir: string, sid: string, nonce: string): Promise<'taken' | 'withdrawn' | undefined> {
  const text = await readFile(settlePath(dir, sid, nonce), 'utf8').catch(() => '');
  const t = text.trim();
  return t === 'taken' || t === 'withdrawn' ? t : undefined;
}

/** Whether a settle file exists for `nonce`, whatever it says yet. */
export const settleExists = (dir: string, sid: string, nonce: string): Promise<boolean> => stat(settlePath(dir, sid, nonce)).then(() => true, () => false);

/** Makes hook request `nonce`'s settle file saying `text`, which only one of the hook and the daemon can make: false when it exists. */
export async function createSettle(dir: string, sid: string, nonce: string, text: 'taken' | 'withdrawn'): Promise<boolean> {
  try {
    await writeFile(settlePath(dir, sid, nonce), text, { mode: 0o600, flag: 'wx' });
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw err;
  }
}

/** The lock `withPaneLock` takes for pane `target` on tmux server `server`, without its `.lock` ending. */
export const paneLockBase = (dir: string, server: string, target: string): string => join(dir, 'panes', `pane-${hash(`${server}\n${target}`)}`);

/**
 * Runs `fn` while holding the pane's lock, which the daemon's actions and the Claude Board's typing take, so their keys
 * never interleave in one pane. Waits up to `waitMs` for another holder, then throws `FileLockBusy`.
 */
export function withPaneLock<T>(dir: string, server: string, target: string, fn: () => Promise<T>, waitMs: number): Promise<T> {
  return withFileLock(paneLockBase(dir, server, target), fn, { waitMs, staleMs: PANE_LOCK_STALE_MS, dirMode: 0o700 });
}

/** Thrown by `typeWithPaneLock` while web access answers or types in the pane. */
export class PaneBusy extends Error {
  constructor() {
    super('DevDesk web access is answering Claude in this session; try again in a moment.');
    this.name = 'PaneBusy';
  }
}

/** How long the Claude Board waits for web access to finish in a pane before it says so (`PaneBusy`). */
export const BOARD_PANE_WAIT_MS = 10_000;

/**
 * Runs `fn` (the Board typing into the pane) while holding the pane's lock in the answers folder `dir`, waiting up to
 * `waitMs`: `PaneBusy` when web access holds it longer. Without a safe answers folder (`ensurePrivateDir`), `fn` runs
 * without the lock, as web access then takes none either.
 */
export async function typeWithPaneLock<T>(dir: string, server: string, target: string, fn: () => Promise<T>, waitMs = BOARD_PANE_WAIT_MS): Promise<T> {
  if (!(await ensurePrivateDir(dir))) return fn();
  try {
    return await withPaneLock(dir, server, target, fn, waitMs);
  } catch (err) {
    if (err instanceof FileLockBusy) throw new PaneBusy();
    throw err;
  }
}

/**
 * Removes what answers no longer need from `dir`: claims on tool calls and settle files older than
 * ANSWER_FILES_KEEP_MS, claims on other sheets older than SHEET_CLAIM_MS, hook requests whose process is gone,
 * leftover temporary files and pane locks, and the folders of sessions not in `liveSids` whose newest file is older
 * than ANSWER_FILES_KEEP_MS. Never throws.
 */
export async function cleanupAnswers(dir: string, now: number, liveSids: ReadonlySet<string>, alive: (pid: number) => boolean = processAlive): Promise<void> {
  const names = await readdir(dir).catch(() => [] as string[]);
  for (const name of names) {
    if (name === 'panes') {
      await cleanupPaneLocks(join(dir, name), now);
      continue;
    }
    if (!SID_RE.test(name)) continue;
    const folder = join(dir, name);
    const info = await lstat(folder).catch(() => undefined);
    if (!info?.isDirectory()) continue;
    let newest = info.mtimeMs;
    for (const file of await readdir(folder).catch(() => [] as string[])) {
      const path = join(folder, file);
      const st = await stat(path).catch(() => undefined);
      if (!st) continue;
      const age = now - st.mtimeMs;
      let drop = false;
      if (file.endsWith('.claim.json')) {
        const c = parseClaim(await readFile(path, 'utf8').catch(() => ''));
        const since = c ? (c.doneAt ?? c.at) : st.mtimeMs;
        drop = file.startsWith('s-') ? now - since > SHEET_CLAIM_MS : now - since > ANSWER_FILES_KEEP_MS;
      } else if (file.endsWith('.settle')) drop = age > ANSWER_FILES_KEEP_MS;
      else if (file.endsWith('.req.json')) {
        const text = await readFile(path, 'utf8').catch(() => '');
        const pid = (() => {
          try {
            return (JSON.parse(text) as { pid?: unknown } | null)?.pid;
          } catch {
            return undefined;
          }
        })();
        drop = typeof pid === 'number' ? !alive(pid) : age > ANSWER_FILES_KEEP_MS;
      } else if (file.endsWith('.tmp')) drop = age > TMP_KEEP_MS;
      if (drop) await unlink(path).catch(() => undefined);
      else newest = Math.max(newest, st.mtimeMs);
    }
    if (!liveSids.has(name) && now - newest > ANSWER_FILES_KEEP_MS) await rm(folder, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function cleanupPaneLocks(folder: string, now: number): Promise<void> {
  for (const file of await readdir(folder).catch(() => [] as string[])) {
    if (!file.startsWith('pane-')) continue;
    const st = await stat(join(folder, file)).catch(() => undefined);
    if (st && now - st.mtimeMs > PANE_LOCK_KEEP_MS) await unlink(join(folder, file)).catch(() => undefined);
  }
}
