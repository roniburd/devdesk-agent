import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActionResult } from '../../src/core/web/actions';
import type { SessionDetail } from '../../src/core/web/types';
import { DetailHub, type DetailSetup } from '../../src/web/detailStream';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const detail = (id: string, text: string, over: Partial<SessionDetail> = {}): SessionDetail =>
  ({ card: { id }, turns: [{ kind: 'assistant', text }], screen: [], prompt: {}, ended: false, ...over }) as unknown as SessionDetail;

/** A response as the hub sees it: what was written, and whether it ended. */
function sink() {
  const s = {
    text: '',
    ended: false,
    write: (t: string) => void (s.text += t),
    end: () => void (s.ended = true),
    /** The events written, as [event, id, data]. */
    get events() {
      return s.text
        .split('\n\n')
        .filter((b) => b && !b.startsWith(':'))
        .map((b) => {
          const f = Object.fromEntries(b.split('\n').map((l) => [l.slice(0, l.indexOf(':')), l.slice(l.indexOf(':') + 2)]));
          return [f.event, f.id, f.data] as const;
        });
    },
  };
  return s;
}

function hub(over: Partial<DetailSetup> = {}) {
  const now = { t: 1_000_000 };
  const state = { text: 'one', status: 200 as number, ended: false, calls: 0 };
  const setup: DetailSetup = {
    detail: async (_user, id): Promise<ActionResult<SessionDetail>> => {
      state.calls++;
      if (state.status === 404) return { status: 404, body: { error: 'There is no such session.', code: 'not-found' } };
      if (state.status === 410) return { status: 410, body: { error: 'The session has ended.', code: 'ended' } };
      if (state.status === 502) return { status: 502, body: { error: 'tmux failed', code: 'tmux' } };
      return { status: 200, body: detail(id, state.text, { ended: state.ended }) };
    },
    boot: 'b0',
    pollMs: 1000,
    log: () => undefined,
    now: () => now.t,
    ...over,
  };
  return { h: new DetailHub(setup), state, now };
}

describe('DetailHub', () => {
  it('sends the detail at once, then only when it changed, with <boot>.<watcher>.<n> ids', async () => {
    const { h, state } = hub();
    const s = sink();
    h.open(s, 'roni', 's1');
    await vi.advanceTimersByTimeAsync(0);
    expect(s.events).toEqual([['detail', 'b0.1.1', JSON.stringify(detail('s1', 'one'))]]);
    await vi.advanceTimersByTimeAsync(3000);
    expect(s.events).toHaveLength(1);
    expect(state.calls).toBe(4);
    state.text = 'two';
    await vi.advanceTimersByTimeAsync(1000);
    expect(s.events.map((e) => e[1])).toEqual(['b0.1.1', 'b0.1.2']);
  });

  it('shares one watcher per user and session; a subscriber naming the current id gets nothing until a change', async () => {
    const { h, state } = hub();
    const a = sink();
    const b = sink();
    const c = sink();
    const ana = sink();
    h.open(a, 'roni', 's1');
    await vi.advanceTimersByTimeAsync(0);
    h.open(b, 'roni', 's1', 'b0.1.1');
    h.open(c, 'roni', 's1', 'b0.1.0');
    h.open(ana, 'ana', 's1');
    await vi.advanceTimersByTimeAsync(0);
    expect(h.size).toBe(2);
    expect(b.events).toEqual([]);
    expect(c.events.map((e) => e[1])).toEqual(['b0.1.1']);
    expect(ana.events.map((e) => e[1])).toEqual(['b0.2.1']);
    state.text = 'two';
    await vi.advanceTimersByTimeAsync(1000);
    expect(b.events.map((e) => e[1])).toEqual(['b0.1.2']);
  });

  it('kick() reads at once; a page that reconnects with the last id after the watcher stopped gets no repeat', async () => {
    const { h, state } = hub({ pollMs: 60_000 });
    const a = sink();
    const leave = h.open(a, 'roni', 's1');
    await vi.advanceTimersByTimeAsync(0);
    state.text = 'two';
    h.kick('s1');
    await vi.advanceTimersByTimeAsync(0);
    expect(a.events.map((e) => e[1])).toEqual(['b0.1.1', 'b0.1.2']);
    // Kicked with nothing new: no event.
    h.kick('s1');
    await vi.advanceTimersByTimeAsync(0);
    expect(a.events).toHaveLength(2);
    leave();
    expect(h.size).toBe(0);
    const again = sink();
    h.open(again, 'roni', 's1', 'b0.1.2');
    await vi.advanceTimersByTimeAsync(0);
    expect(again.events).toEqual([]);
    const other = sink();
    h.open(other, 'roni', 's1', 'zz.1.2');
    expect(other.events.map((e) => e[1])).toEqual(['b0.1.2']);
  });

  it('ends with busy past the limit, not-found on a 404, ended on a 410 or an ended detail, and goes on after a tmux error', async () => {
    const { h, state } = hub({ max: 2 });
    const [a, b, c] = [sink(), sink(), sink()];
    h.open(a, 'roni', 's1');
    h.open(b, 'roni', 's2');
    h.open(c, 'roni', 's3');
    expect(c.events).toEqual([['end', undefined, '{"code":"busy"}']]);
    expect(c.ended).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    state.status = 502;
    await vi.advanceTimersByTimeAsync(1000);
    expect(a.ended).toBe(false);
    state.status = 404;
    await vi.advanceTimersByTimeAsync(1000);
    expect(a.events.at(-1)).toEqual(['end', undefined, '{"code":"not-found"}']);
    expect(a.ended && b.ended).toBe(true);
    expect(h.size).toBe(0);
    for (const [status, ended] of [
      [410, false],
      [200, true],
    ] as const) {
      state.status = status;
      state.ended = ended;
      const d = sink();
      h.open(d, 'roni', 's1');
      await vi.advanceTimersByTimeAsync(0);
      expect(d.events.at(-1)).toEqual(['end', undefined, '{"code":"ended"}']);
      expect(d.ended).toBe(true);
    }
  });

  it('ends idle after 10 minutes with no subscriber opening it and no action', async () => {
    const { h, now } = hub();
    const a = sink();
    h.open(a, 'roni', 's1');
    await vi.advanceTimersByTimeAsync(0);
    now.t += 9 * 60_000;
    h.kick('s1');
    now.t += 9 * 60_000;
    await vi.advanceTimersByTimeAsync(1000);
    expect(a.ended).toBe(false);
    now.t += 60_000;
    await vi.advanceTimersByTimeAsync(1000);
    expect(a.events.at(-1)).toEqual(['end', undefined, '{"code":"idle"}']);
    expect(h.size).toBe(0);
  });

  it('pings every 15 s and stops its watcher when the last subscriber leaves', async () => {
    const { h, state } = hub();
    const a = sink();
    const leave = h.open(a, 'roni', 's1');
    await vi.advanceTimersByTimeAsync(15_000);
    expect(a.text).toContain(': ping\n\n');
    leave();
    const calls = state.calls;
    await vi.advanceTimersByTimeAsync(5000);
    expect(state.calls).toBe(calls);
  });
});
