import { join } from 'node:path';
import type { SessionCard } from '../sessions';
import { cardSignature, SEEN_LIMIT } from '../sessionsView';
import { webUnread } from './webState';

/**
 * What each user has read on the page: `<webDir>/read.json`, kept by the daemon. The Claude view's own read marks live in
 * VS Code's state, which the daemon cannot write: the extension shares them one way, in `seen.json` (`webSeenPath`).
 * So a session counts as read on the page when the Claude view has seen it as it shows now, or when this user opened it
 * on the page as it shows now (`cardSignature`, the same mark the Claude view keeps). Opening a session on the page does
 * not mark it read in the Claude view.
 *
 * `{ "version": 1, "users": { "<user>": [[session id, cardSignature], …] } }`, at most SEEN_LIMIT sessions per user
 * (the ones read longest ago go first). The user is the proxy's identity (`authorize`'s `user`), '' without one.
 */

export type ReadMarks = Map<string, Map<string, string>>;

export const webReadPath = (webDir: string) => join(webDir, 'read.json');

export function parseWebRead(text: string): ReadMarks | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  const users = (raw as { version?: unknown; users?: unknown } | null)?.users;
  if ((raw as { version?: unknown }).version !== 1 || !users || typeof users !== 'object' || Array.isArray(users)) return undefined;
  const marks: ReadMarks = new Map();
  for (const [user, list] of Object.entries(users as Record<string, unknown>)) {
    if (!Array.isArray(list)) continue;
    const pairs = list.filter((e): e is [string, string] => Array.isArray(e) && e.length === 2 && typeof e[0] === 'string' && typeof e[1] === 'string');
    marks.set(user, new Map(pairs.slice(-SEEN_LIMIT)));
  }
  return marks;
}

export function webReadJson(marks: ReadMarks): string {
  return `${JSON.stringify({ version: 1, users: Object.fromEntries([...marks].map(([u, m]) => [u, [...m]])) })}\n`;
}

/**
 * The sessions `user` has not read: changed since the Claude view saw them (`seen`, from seen.json) and since this user
 * opened them on the page (`own`). With neither (a daemon run without the extension, the user's first visit), none.
 */
export function pageUnread(seen: ReadonlyMap<string, string> | undefined, own: ReadonlyMap<string, string> | undefined, cards: readonly SessionCard[]): Set<string> {
  if (!seen && !own) return new Set();
  const vscode = seen ? webUnread(seen, cards) : new Set(cards.map((c) => c.id));
  return new Set(cards.filter((c) => vscode.has(c.id) && own?.get(c.id) !== cardSignature(c)).map((c) => c.id));
}

/** `own` with `cards` read as they show now, most recently read last, at most SEEN_LIMIT. */
export function withRead(own: ReadonlyMap<string, string> | undefined, cards: readonly SessionCard[]): Map<string, string> {
  const next = new Map(own);
  for (const c of cards) {
    next.delete(c.id);
    next.set(c.id, cardSignature(c));
  }
  while (next.size > SEEN_LIMIT) next.delete(next.keys().next().value as string);
  return next;
}

/** The file read.json is in, read and written through these (the daemon: `readFile` and `writeFileAtomic`). */
export interface ReadFile {
  read(): Promise<string | undefined>;
  write(text: string): Promise<void>;
}

/**
 * The page's read marks, per user, in read.json. A user's first visit, with no seen.json to go by, counts every
 * session listed then as read (as the Claude view's first load does), so the inbox starts with what happens next.
 */
export class WebReadStore {
  private marks: ReadMarks | undefined;
  private writing: Promise<void> = Promise.resolve();

  constructor(private readonly file: ReadFile) {}

  private async load(): Promise<ReadMarks> {
    this.marks ??= parseWebRead((await this.file.read().catch(() => undefined)) ?? '') ?? new Map();
    return this.marks;
  }

  private save(marks: ReadMarks): Promise<void> {
    const text = webReadJson(marks);
    this.writing = this.writing.then(() => this.file.write(text)).catch(() => undefined);
    return this.writing;
  }

  /** The sessions `user` has not read, given the Claude view's marks (`seen`); seeds a first visit (see the class). */
  async unread(user: string, seen: ReadonlyMap<string, string> | undefined, cards: readonly SessionCard[]): Promise<Set<string>> {
    const marks = await this.load();
    if (!seen && !marks.has(user) && cards.length) {
      marks.set(user, withRead(undefined, cards));
      await this.save(marks);
    }
    return pageUnread(seen, marks.get(user), cards);
  }

  /** Marks `card` read for `user` as it shows now. */
  async markRead(user: string, card: SessionCard): Promise<void> {
    const marks = await this.load();
    const own = marks.get(user);
    if (own?.get(card.id) === cardSignature(card)) return;
    marks.set(user, withRead(own, [card]));
    await this.save(marks);
  }
}

/**
 * The listed sessions a user opened on the page as they show now, by any user in read.json (web access serves only the
 * host's own user: every identity it lets in is that user's), for the Claude view, which counts them read too.
 */
export function readOnPage(marks: ReadMarks | undefined, cards: readonly SessionCard[]): Set<string> {
  const out = new Set<string>();
  if (!marks?.size) return out;
  for (const c of cards) {
    const sig = cardSignature(c);
    for (const own of marks.values()) {
      if (own.get(c.id) === sig) {
        out.add(c.id);
        break;
      }
    }
  }
  return out;
}

/**
 * read.json as last read, read again only when its size or time changed; a missing or corrupt file has no marks.
 * `changed` says whether the marks differ from the last read.
 */
export class ReadMarksFile {
  private stamp = '';
  marks: ReadMarks | undefined;

  constructor(
    private readonly path: () => string,
    private readonly io: { stat(path: string): Promise<{ size: number; mtimeMs: number }>; read(path: string): Promise<string> },
  ) {}

  async reload(): Promise<boolean> {
    const path = this.path();
    let stamp = 'missing';
    try {
      const st = await this.io.stat(path);
      stamp = `${path}\n${st.size}\n${st.mtimeMs}`;
    } catch {
      // Missing: no marks.
    }
    if (stamp === this.stamp) return false;
    this.stamp = stamp;
    const before = this.marks ? webReadJson(this.marks) : '';
    this.marks = stamp === 'missing' ? undefined : parseWebRead(await this.io.read(path).catch(() => ''));
    return (this.marks ? webReadJson(this.marks) : '') !== before;
  }
}
