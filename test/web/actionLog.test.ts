import { describe, expect, it } from 'vitest';
import { ACTION_LOG_MS, ActionLog, actionKey } from '../../src/core/web/actionLog';

describe('ActionLog', () => {
  it('runs a request once: a repeat while it runs waits for it, a repeat after gets the stored result', async () => {
    const log = new ActionLog<number>(() => 0);
    let runs = 0;
    let finish!: (n: number) => void;
    const first = log.run('k', () => {
      runs++;
      return new Promise<number>((r) => (finish = r));
    });
    const repeat = log.run('k', async () => (runs++, 2));
    finish(1);
    expect(await first).toBe(1);
    expect(await repeat).toBe(1);
    expect(await log.run('k', async () => (runs++, 3))).toBe(1);
    expect(runs).toBe(1);
  });

  it('forgets a result after its time, and an error at once', async () => {
    let now = 0;
    const log = new ActionLog<number>(() => now);
    await log.run('k', async () => 1);
    now = ACTION_LOG_MS + 1;
    expect(await log.run('k', async () => 2)).toBe(2);
    await expect(log.run('e', async () => Promise.reject(new Error('tmux')))).rejects.toThrow('tmux');
    expect(await log.run('e', async () => 5)).toBe(5);
  });

  it('keeps at most its cap, dropping the oldest first', async () => {
    const log = new ActionLog<number>(() => 0, ACTION_LOG_MS, 3);
    for (let i = 0; i < 4; i++) await log.run(`k${i}`, async () => i);
    expect(log.size).toBe(3);
    expect(await log.run('k0', async () => 10)).toBe(10);
    expect(await log.run('k3', async () => 13)).toBe(3);
  });

  it("keeps one user's requests apart from another's, and one session's from another's", async () => {
    const log = new ActionLog<string>(() => 0);
    await log.run(actionKey('ana', 's1', 'tab_00000001', 'msg_00000001'), async () => 'ana');
    expect(await log.run(actionKey('bo', 's1', 'tab_00000001', 'msg_00000001'), async () => 'bo')).toBe('bo');
    expect(await log.run(actionKey('ana', 's2', 'tab_00000001', 'msg_00000001'), async () => 's2')).toBe('s2');
    expect(await log.run(actionKey('ana', 's1', 'tab_00000001', 'msg_00000001'), async () => 'again')).toBe('ana');
  });
});
