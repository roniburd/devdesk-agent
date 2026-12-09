import { createHash } from 'node:crypto';
import type { ActionResult } from '../core/web/actions';
import { pollLoop, type PollLoop } from '../core/web/pollLoop';
import type { DetailEnd, SessionDetail } from '../core/web/types';

/**
 * The session detail as a stream (GET api/sessions/<id>/events), so an open session's page does not ask every 2 s.
 * One watcher per user and session reads the detail every pollMs, through the same code as GET api/sessions/<id>, and
 * sends it to that watcher's subscribers as `event: detail` when it changed. Each event is the whole detail, so the
 * last one is all a reconnecting page needs: its `Last-Event-ID` (or `?last=`) names what it has, and a page that has
 * the current one gets nothing until the next change. An action on the session (`kick`) reads it at once.
 */

/** At most this many watchers at once, across every user: one more gets `end busy` and polls instead. */
export const MAX_DETAIL_STREAMS = 12;
/** A watcher that no subscriber opened, and no action kicked, for this long ends with `end idle`. */
export const DETAIL_IDLE_MS = 10 * 60_000;
/** A comment line on each stream this often keeps proxies from closing it. */
export const DETAIL_PING_MS = 15_000;
/** How many watchers' last details are remembered after they stopped, so a page that reconnects gets no repeat. */
const REMEMBERED = 2 * MAX_DETAIL_STREAMS;

/** What a detail event id looks like: `<boot>.<watcher>.<n>`. */
export const DETAIL_EVENT_ID = /^[a-z0-9]{1,16}\.\d{1,12}\.\d{1,12}$/;

/** One open response, as the hub writes to it. */
export interface DetailSink {
  write(text: string): void;
  end(): void;
}

export interface DetailSetup {
  /** The detail of session `id` for `user` (the GET route's result: 200, 404, 410, or an error). */
  detail(user: string, id: string): Promise<ActionResult<SessionDetail>>;
  /** Names this daemon's run in the event ids, so a page from before a restart gets the whole detail. */
  boot: string;
  pollMs: number;
  log: (line: string) => void;
  max?: number;
  idleMs?: number;
  pingMs?: number;
  now?: () => number;
}

interface Subscriber {
  sink: DetailSink;
  /** The event id this subscriber has the detail of. */
  has: string;
}

interface Watcher {
  key: string;
  user: string;
  id: string;
  /** The id the detail came back with (a `tmux:…` id resolves to the session id). */
  cardId?: string;
  w: number;
  n: number;
  /** The current event id, the hash of its detail and its text; '' before the first read. */
  lastId: string;
  hash: string;
  text: string;
  subs: Set<Subscriber>;
  activeAt: number;
  loop: PollLoop;
}

const endEvent = (code: DetailEnd['code']) => `event: end\ndata: ${JSON.stringify({ code } satisfies DetailEnd)}\n\n`;

export class DetailHub {
  private readonly watchers = new Map<string, Watcher>();
  private readonly remembered = new Map<string, { w: number; n: number; lastId: string; hash: string }>();
  private nextW = 1;
  private ping: ReturnType<typeof setInterval> | undefined;
  private readonly now: () => number;

  constructor(private readonly setup: DetailSetup) {
    this.now = setup.now ?? Date.now;
  }

  /** Open watchers. */
  get size(): number {
    return this.watchers.size;
  }

  /**
   * Subscribes `sink` to session `id` as `user` (the caller checked that the user may see it). `lastEventId`: the
   * event id the page has, if any. Returns what to call when the response closes.
   */
  open(sink: DetailSink, user: string, id: string, lastEventId?: string): () => void {
    const key = `${user}\n${id}`;
    let watcher = this.watchers.get(key);
    if (!watcher) {
      if (this.watchers.size >= (this.setup.max ?? MAX_DETAIL_STREAMS)) {
        sink.write(endEvent('busy'));
        sink.end();
        return () => undefined;
      }
      watcher = this.start(key, user, id);
    }
    const sub: Subscriber = { sink, has: lastEventId && DETAIL_EVENT_ID.test(lastEventId) ? lastEventId : '' };
    watcher.subs.add(sub);
    watcher.activeAt = this.now();
    if (watcher.lastId && sub.has !== watcher.lastId) this.deliver(watcher, sub);
    this.ping ??= setInterval(() => this.pingAll(), this.setup.pingMs ?? DETAIL_PING_MS);
    const w = watcher;
    return () => {
      w.subs.delete(sub);
      if (!w.subs.size) this.stop(w);
    };
  }

  /** An action on session `id` (send, key, answer, end): its watchers read it now. */
  kick(id: string): void {
    const now = this.now();
    for (const w of this.watchers.values()) {
      if (w.id !== id && w.cardId !== id) continue;
      w.activeAt = now;
      w.loop.now();
    }
  }

  /** Ends every stream (the daemon stops). */
  closeAll(): void {
    for (const w of [...this.watchers.values()]) {
      for (const s of w.subs) s.sink.end();
      this.stop(w);
    }
  }

  private start(key: string, user: string, id: string): Watcher {
    const was = this.remembered.get(key);
    this.remembered.delete(key);
    const watcher: Watcher = {
      key,
      user,
      id,
      w: was?.w ?? this.nextW++,
      n: was?.n ?? 0,
      lastId: '',
      // A page that has the detail this watcher sent last before it stopped is not sent it again (see tick()).
      hash: was?.hash ?? '',
      text: '',
      subs: new Set(),
      activeAt: this.now(),
      loop: pollLoop(() => this.tick(watcher, was?.lastId), this.setup.pollMs),
    };
    this.watchers.set(key, watcher);
    watcher.loop.start();
    watcher.loop.now();
    return watcher;
  }

  private stop(w: Watcher): void {
    w.loop.stop();
    if (this.watchers.get(w.key) !== w) return;
    this.watchers.delete(w.key);
    if (w.lastId) {
      this.remembered.delete(w.key);
      this.remembered.set(w.key, { w: w.w, n: w.n, lastId: w.lastId, hash: w.hash });
      while (this.remembered.size > REMEMBERED) this.remembered.delete(this.remembered.keys().next().value as string);
    }
    if (!this.watchers.size) {
      clearInterval(this.ping);
      this.ping = undefined;
    }
  }

  private finish(w: Watcher, code: DetailEnd['code']): void {
    for (const s of w.subs) {
      s.sink.write(endEvent(code));
      s.sink.end();
    }
    w.subs.clear();
    this.stop(w);
  }

  private async tick(w: Watcher, rememberedId: string | undefined): Promise<void> {
    if (this.watchers.get(w.key) !== w) return;
    if (this.now() - w.activeAt >= (this.setup.idleMs ?? DETAIL_IDLE_MS)) return this.finish(w, 'idle');
    let r: ActionResult<SessionDetail>;
    try {
      r = await this.setup.detail(w.user, w.id);
    } catch (err) {
      this.setup.log(`detail stream ${w.w} failed: ${(err as Error).message}`);
      return;
    }
    if (this.watchers.get(w.key) !== w) return;
    if (r.status === 404) return this.finish(w, 'not-found');
    if (r.status === 410 || (r.status === 200 && r.body.ended)) return this.finish(w, 'ended');
    // tmux failed this once: the next read may work, and the page keeps what it has meanwhile.
    if (r.status !== 200) return;
    w.cardId = r.body.card.id;
    const text = JSON.stringify(r.body);
    const hash = createHash('sha1').update(text).digest('hex');
    if (!w.lastId && hash === w.hash && rememberedId) {
      // The same detail the watcher before this one sent: it keeps its id, so a page that has it gets nothing.
      w.lastId = rememberedId;
    } else if (hash !== w.hash || !w.lastId) {
      w.n++;
      w.lastId = `${this.setup.boot}.${w.w}.${w.n}`;
      w.hash = hash;
    }
    w.text = text;
    for (const s of w.subs) if (s.has !== w.lastId) this.deliver(w, s);
  }

  private deliver(w: Watcher, s: Subscriber): void {
    s.sink.write(`id: ${w.lastId}\nevent: detail\ndata: ${w.text}\n\n`);
    s.has = w.lastId;
  }

  private pingAll(): void {
    for (const w of this.watchers.values()) for (const s of w.subs) s.sink.write(': ping\n\n');
  }
}
