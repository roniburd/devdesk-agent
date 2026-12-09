import { describe, expect, it } from 'vitest';
import { matchSends, type NotedSend, SEND_MATCHED_MS, SENDS_KEPT, SendLog, withSends } from '../../src/core/web/sends';
import type { SessionDetail, Turn } from '../../src/core/web/types';

const send = (msgId: string, text: string, at: number, over: Partial<NotedSend> = {}): NotedSend => ({ user: 'roni', clientId: 'tab-aaaaaaaa', msgId, text, at, queued: true, ...over });
const user = (id: string, text: string, at?: number): Turn => ({ kind: 'user', id, text, ...(at !== undefined ? { at } : {}) });

describe('matchSends', () => {
  it('gives each send, in time order, the first unmatched user turn with the same text', () => {
    const turns = [user('u1', 'first', 1000), { kind: 'assistant', id: 'a1', text: 'first' } as Turn, user('u2', 'second', 3000)];
    const r = matchSends([send('m2', 'second', 2500), send('m1', ' first\n', 900)], turns, 4000);
    expect([...r.turnMsgIds]).toEqual([
      ['u1', 'm1'],
      ['u2', 'm2'],
    ]);
    expect(r.pendingSends).toEqual([]);
  });

  it('skips a turn stamped more than 2 s before the send, and a turn without a time', () => {
    const turns = [user('old', 'again', 1000), user('notime', 'again'), user('new', 'again', 9000)];
    const r = matchSends([send('m1', 'again', 4000)], turns, 9500);
    expect([...r.turnMsgIds]).toEqual([['new', 'm1']]);
    // Within the clock skew allowed.
    expect([...matchSends([send('m1', 'again', 2900)], [user('u', 'again', 1000)], 3000).turnMsgIds]).toEqual([['u', 'm1']]);
  });

  it('tells duplicate texts apart: the second equal send stays pending until its own turn comes', () => {
    const sent = [send('m1', 'yes', 1000), send('m2', 'yes', 2000)];
    const one = matchSends(sent, [user('u1', 'yes', 1500)], 3000);
    expect([...one.turnMsgIds]).toEqual([['u1', 'm1']]);
    expect(one.pendingSends).toEqual([{ msgId: 'm2', clientId: 'tab-aaaaaaaa', text: 'yes', at: 2000 }]);
    const both = matchSends(sent, [user('u1', 'yes', 1500), user('u2', 'yes', 2500)], 3000);
    expect([...both.turnMsgIds]).toEqual([
      ['u1', 'm1'],
      ['u2', 'm2'],
    ]);
    expect(both.pendingSends).toEqual([]);
  });

  it('stops naming the turn of a send matched more than 60 s ago, which still keeps it from a later send', () => {
    const sent = [send('m1', 'go', 1000), send('m2', 'go', 1000 + SEND_MATCHED_MS + 5000)];
    const r = matchSends(sent, [user('u1', 'go', 1200)], 1000 + SEND_MATCHED_MS + 6000);
    expect(r.turnMsgIds.size).toBe(0);
    expect(r.pendingSends.map((s) => s.msgId)).toEqual(['m2']);
  });

  it('matches a paste wrapped in its tags in the transcript', () => {
    const r = matchSends([send('m1', 'a\n  b', 1000)], [user('u1', '<pasted_content>a b</pasted_content>', 1100)], 2000);
    expect([...r.turnMsgIds]).toEqual([['u1', 'm1']]);
  });
});

describe('SendLog and withSends', () => {
  it('keeps the last 20 sends per session, each user seeing only their own', () => {
    const log = new SendLog();
    for (let i = 0; i < SENDS_KEPT + 5; i++) log.noteSend('s1', send(`m${i}`, `t${i}`, i));
    log.noteSend('s1', send('other', 'x', 100, { user: 'ana' }));
    expect(log.sent('s1', 'roni').map((s) => s.msgId)).toEqual(Array.from({ length: SENDS_KEPT - 1 }, (_, i) => `m${i + 6}`));
    expect(log.sent('s1', 'ana').map((s) => s.msgId)).toEqual(['other']);
    expect(log.sent('s2', 'roni')).toEqual([]);
  });

  it('stamps matched turns with their msgId and lists the rest as pendingSends', () => {
    const d = { turns: [user('u1', 'hello', 1000)] } as SessionDetail;
    const out = withSends(d, [send('m1', 'hello', 900), send('m2', 'later', 1500)], 2000);
    expect(out.turns).toEqual([{ ...user('u1', 'hello', 1000), msgId: 'm1' }]);
    expect(out.pendingSends!.map((s) => s.msgId)).toEqual(['m2']);
    expect(d.turns[0].msgId).toBeUndefined();
    expect(withSends(d, [], 2000).pendingSends).toEqual([]);
  });
});
