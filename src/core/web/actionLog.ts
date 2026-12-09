/**
 * The answers to requests that named their tab and themselves (`clientId`, `msgId`), so a request sent again (a retry
 * after a dropped connection) gets the first one's answer and is never done twice: while the first still runs, the
 * repeat waits for it; after, it gets what the first got. Kept ACTION_LOG_MS, at most ACTION_LOG_MAX (oldest first out).
 */

/** How long an answer is kept for a repeat of its request. */
export const ACTION_LOG_MS = 10 * 60_000;
/** How many answers are kept at most. */
export const ACTION_LOG_MAX = 500;

/** The log key of a request: who sent it, to which session, from which tab, and its id. */
export const actionKey = (user: string, sessionId: string, clientId: string, msgId: string): string => `${user}\n${sessionId}\n${clientId}\n${msgId}`;

export class ActionLog<R> {
  private readonly entries = new Map<string, { at: number; result: Promise<R> }>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly ttlMs = ACTION_LOG_MS,
    private readonly max = ACTION_LOG_MAX,
  ) {}

  /** `fn`'s result, or for a key seen within the TTL the first run's (awaited while it runs). A run that throws is not kept. */
  run(key: string, fn: () => Promise<R>): Promise<R> {
    const now = this.now();
    this.prune(now);
    const seen = this.entries.get(key);
    if (seen) return seen.result;
    const result = fn();
    this.entries.set(key, { at: now, result });
    result.catch(() => {
      if (this.entries.get(key)?.result === result) this.entries.delete(key);
    });
    while (this.entries.size > this.max) this.entries.delete(this.entries.keys().next().value as string);
    return result;
  }

  get size(): number {
    return this.entries.size;
  }

  private prune(now: number): void {
    // Insertion order is age order: stop at the first one still fresh.
    for (const [key, e] of this.entries) {
      if (now - e.at <= this.ttlMs) break;
      this.entries.delete(key);
    }
  }
}
