import { describe, expect, it } from 'vitest';
import type { SessionCard } from '../../src/core/sessions';
import { LAUNCH_KEEP_MS, LaunchMemo } from '../../src/core/web/launches';
import { webTitle } from '../../src/core/web/cards';

const card = (over: Partial<SessionCard> = {}): SessionCard => ({ id: 'tmux:uxlab:%43', state: 'unknown', detail: '', attached: false, tmuxSession: 'cc-main-18', tmuxPane: '%43', tmuxServer: 'uxlab', cwd: '/w/project', ...over });

describe('LaunchMemo', () => {
  it("names a session the daemon started by its prompt at once (not 'Claude in project'), and knows when it started", () => {
    const memo = new LaunchMemo();
    const c = card();
    expect(webTitle(c)).toBe('Claude in project');
    memo.note('uxlab', 'cc-main-18', '[final-7] Plan adding a file plan-final.txt', 1000);
    memo.apply([c], 2000);
    expect(c.firstPrompt).toBe('[final-7] Plan adding a file plan-final.txt');
    expect(c.startedAt).toBe(1000);
    expect(webTitle(c)).toBe('[final-7] Plan adding a file plan-final.txt');
  });

  it("keeps what Claude's files say once they say it, and forgets a start after a while", () => {
    const memo = new LaunchMemo();
    memo.note('uxlab', 'cc-main-18', 'from the page', 1000);
    const known = card({ firstPrompt: 'from the transcript', sessionStartedAt: 1500 });
    memo.apply([known], 2000);
    expect([known.firstPrompt, known.startedAt]).toEqual(['from the transcript', undefined]);
    // Another server's session of the same name, and a slash command, are not taken.
    const other = card({ tmuxServer: 'devdesk' });
    memo.apply([other], 2000);
    expect(other.firstPrompt).toBeUndefined();
    memo.note('uxlab', 'cc-main-19', '/plan do it', 1000);
    const slash = card({ tmuxSession: 'cc-main-19' });
    memo.apply([slash], 2000);
    expect([slash.firstPrompt, slash.startedAt]).toEqual([undefined, 1000]);
    const late = card();
    memo.apply([late], 1000 + LAUNCH_KEEP_MS + 1);
    expect(late.firstPrompt).toBeUndefined();
  });
});
