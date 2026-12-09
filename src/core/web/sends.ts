import type { PendingSend, SessionDetail, Turn } from './types';

/**
 * The replies web access typed into a session with a tab id and a message id (`RequestIds`), and which transcript turn
 * each one became. A page then clears its queued reply when its own `msgId` shows on a turn, instead of counting turns
 * with the same text (which cannot tell two equal replies apart).
 */

/** How many sends are kept per session (the oldest go first). */
export const SENDS_KEPT = 20;
/** A send's turn may be stamped this long before the send itself (the transcript's clock against the daemon's). */
export const SEND_SKEW_MS = 2000;
/** How long a matched send still names its turn; the page has cleared its reply long before. */
export const SEND_MATCHED_MS = 60_000;

/** One send as the daemon took it. `user`: who sent it; each user sees only their own. */
export interface NotedSend {
  user: string;
  clientId: string;
  msgId: string;
  text: string;
  at: number;
  /** Claude Code queued it (it worked when the send went). */
  queued: boolean;
}

/** The sends of each session, at most SENDS_KEPT each, oldest first. */
export class SendLog {
  private readonly bySession = new Map<string, NotedSend[]>();

  noteSend(sessionId: string, send: NotedSend): void {
    const list = [...(this.bySession.get(sessionId) ?? []).filter((s) => s.msgId !== send.msgId || s.clientId !== send.clientId), send];
    this.bySession.set(sessionId, list.slice(-SENDS_KEPT));
  }

  /** `user`'s sends to the session, oldest first. */
  sent(sessionId: string, user: string): NotedSend[] {
    return (this.bySession.get(sessionId) ?? []).filter((s) => s.user === user);
  }
}

/** Whitespace-insensitive text, a paste's `<pasted_content>` tags dropped (the page's `norm` does the same). */
export const normalizeSent = (s: string): string => s.replace(/<\/?pasted_content\b[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();

/**
 * Each send, in time order, takes the first user turn not taken yet whose text is the same (normalizeSent) and whose
 * time is at most SEND_SKEW_MS before the send's. `turnMsgIds`: the turn id each send took, for sends at most
 * SEND_MATCHED_MS old (an older one still takes its turn, so a later equal send does not get it). `pendingSends`: the
 * sends no turn matched, oldest first.
 */
export function matchSends(
  sent: readonly NotedSend[],
  turns: readonly Turn[],
  now: number,
): { turnMsgIds: Map<string, string>; pendingSends: PendingSend[] } {
  const taken = new Set<number>();
  const turnMsgIds = new Map<string, string>();
  const pendingSends: PendingSend[] = [];
  const texts = turns.map((t) => (t.kind === 'user' ? normalizeSent(t.text) : undefined));
  for (const s of [...sent].sort((a, b) => a.at - b.at)) {
    const want = normalizeSent(s.text);
    const i = turns.findIndex((t, j) => !taken.has(j) && texts[j] === want && t.at !== undefined && t.at >= s.at - SEND_SKEW_MS);
    if (i < 0) {
      pendingSends.push({ msgId: s.msgId, clientId: s.clientId, text: s.text, at: s.at });
      continue;
    }
    taken.add(i);
    const id = turns[i].id;
    if (id && now - s.at <= SEND_MATCHED_MS) turnMsgIds.set(id, s.msgId);
  }
  return { turnMsgIds, pendingSends };
}

/** `d` with each matched turn's `msgId` and `pendingSends` (matchSends over `sent`, one user's sends). */
export function withSends(d: SessionDetail, sent: readonly NotedSend[], now: number): SessionDetail {
  const { turnMsgIds, pendingSends } = matchSends(sent, d.turns, now);
  const turns = turnMsgIds.size ? d.turns.map((t) => (t.id && turnMsgIds.has(t.id) ? { ...t, msgId: turnMsgIds.get(t.id) } : t)) : d.turns;
  return { ...d, turns, pendingSends };
}
