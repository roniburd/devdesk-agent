import { describe, expect, it } from 'vitest';
import type { Turn } from '../../src/core/web/types';
import { elapsed, hookTool, progressLine, relativePaths, turnSteps, workProgress, workStrip } from '../../src/core/web/progress';

describe('workProgress', () => {
  const now = 1_000_000;

  it("takes the spinner's verb, time and tokens", () => {
    expect(workProgress({ state: 'working', turnStartedAt: now - 5000 }, { verb: 'Cogitating', seconds: 72, tokens: '↓ 3.4k tokens' }, now)).toEqual({
      verb: 'Cogitating',
      seconds: 72,
      tokens: '↓ 3.4k tokens',
    });
  });

  it("counts from the hooks' turn start when the spinner shows no time, or none shows", () => {
    expect(workProgress({ state: 'working', turnStartedAt: now - 65_500 }, { verb: 'Pondering' }, now)).toEqual({ verb: 'Pondering', seconds: 65 });
    expect(workProgress({ state: 'working', turnStartedAt: now - 3000 }, undefined, now)).toEqual({ seconds: 3 });
  });

  it('is undefined with no spinner and no turn the hooks say still works', () => {
    expect(workProgress({ state: 'done', turnStartedAt: now - 3000 }, undefined, now)).toBeUndefined();
    expect(workProgress({ state: 'working' }, undefined, now)).toBeUndefined();
  });
});

describe('progressLine', () => {
  it("reads like Claude's spinner, its time counted on", () => {
    expect(progressLine({ verb: 'Cogitating', seconds: 72, tokens: '↓ 3.4k tokens' }, 2.6)).toBe('Cogitating… 1m 14s · ↓ 3.4k tokens');
    expect(progressLine({ seconds: 5 })).toBe('Working… 5s');
    expect(progressLine({ verb: 'Pondering' }, 10)).toBe('Pondering…');
    expect(progressLine(undefined)).toBe('Working…');
  });

  it('counts seconds, minutes and hours as the spinner does', () => {
    expect([elapsed(0), elapsed(60), elapsed(3723)]).toEqual(['0s', '1m 0s', '1h 2m 3s']);
  });
});

describe('the status strip', () => {
  const turns: Turn[] = [
    { kind: 'user', text: 'earlier' },
    { kind: 'tool', text: '- Bash old', state: 'done' },
    { kind: 'user', text: 'count the lines' },
    { kind: 'tool', text: '- Bash ls -R', state: 'done' },
    { kind: 'tool', text: '- Read /w/app/README.md', state: 'error' },
    { kind: 'assistant', text: 'Now counting.' },
    { kind: 'tool', text: '- Bash wc -l /w/app/src/*.js', state: 'running' },
  ];

  it("lists the tool calls since the user's latest prompt", () => {
    expect(turnSteps(turns).map((s) => [s.name, s.state])).toEqual([
      ['Bash', 'done'],
      ['Read', 'error'],
      ['Bash', 'running'],
    ]);
    // The command, not the description the transcript's line leads with.
    expect(turnSteps([{ kind: 'tool', text: '- Bash List files', arg: 'ls -R', state: 'running' }])).toEqual([{ name: 'Bash', arg: 'ls -R', state: 'running' }]);
    expect(turnSteps([{ kind: 'tool', text: '- mcp__pw__browser_click Send' }])).toEqual([{ name: 'browser_click', arg: 'Send', state: 'done' }]);
  });

  it('shows the call that has no result yet, paths inside the folder relative, its time and step', () => {
    expect(workStrip({ turns, progress: { seconds: 18 }, dir: '/w/app' })).toMatchObject({ what: 'Bash · wc -l src/*.js', meta: '18s · step 3', tool: true });
  });

  it("falls back on the card's hook line for a call the transcript has not got yet, not one it has finished", () => {
    const done = turns.slice(0, 6);
    expect(workStrip({ turns: done, line: 'Running Bash: sleep 8 && ls', progress: { seconds: 4 } })).toMatchObject({ what: 'Bash · sleep 8 && ls', meta: '4s · step 3' });
    expect(workStrip({ turns: done, line: 'Running Bash: ls -R', progress: { verb: 'Cogitating', seconds: 4, tokens: '↓ 9 tokens' } })).toMatchObject({
      what: 'Cogitating…',
      meta: '4s · ↓ 9 tokens · 2 steps',
      tool: false,
    });
    expect(workStrip({ turns: [], progress: undefined })).toMatchObject({ what: 'Working…', meta: '', tool: false, steps: [] });
  });

  it("reads the hook's lines", () => {
    expect(hookTool('Running Bash: npm test')).toEqual({ name: 'Bash', arg: 'npm test' });
    expect(hookTool('Editing src/a.ts')).toEqual({ name: 'Edit', arg: 'src/a.ts' });
    expect(hookTool('Running agent: look around')).toEqual({ name: 'Agent', arg: 'look around' });
    expect(hookTool('Running mcp__pw__browser_click')).toEqual({ name: 'browser_click', arg: '' });
    expect(hookTool('Thinking')).toBeUndefined();
  });

  it('makes paths inside the folder relative, and leaves others', () => {
    expect(relativePaths('Read /w/app/src/a.ts', '/w/app/')).toBe('Read src/a.ts');
    expect(relativePaths('Bash ls /w/app', '/w/app')).toBe('Bash ls .');
    expect(relativePaths('Read /w/app2/x and /etc/hosts', '/w/app')).toBe('Read /w/app2/x and /etc/hosts');
    expect(relativePaths('Read /w/app/a', undefined)).toBe('Read /w/app/a');
  });

  it('makes a path relative only where one starts, and knows /tmp is /private/tmp on macOS', () => {
    expect(relativePaths('Read /private/tmp/proj/a.ts', '/tmp/proj')).toBe('Read a.ts');
    expect(relativePaths('Read /tmp/proj/a.ts', '/private/tmp/proj')).toBe('Read a.ts');
    expect(relativePaths('cp /x/tmp/proj/a.ts', '/tmp/proj')).toBe('cp /x/tmp/proj/a.ts');
    expect(relativePaths('cat "/w/app/a b" --path=/w/app/c (/w/app/d)', '/w/app')).toBe('cat "a b" --path=c (d)');
  });

  it('starts no turn at a queued message, and counts no steps of the last turn once the hooks say a new one started', () => {
    const at = 1_000_000;
    const t: Turn[] = [
      { kind: 'user', text: 'go', at },
      { kind: 'tool', text: '- Bash a', state: 'done' },
      { kind: 'user', text: 'also this', queued: true },
      { kind: 'tool', text: '- Bash b', state: 'running' },
    ];
    expect(turnSteps(t).map((s) => s.arg)).toEqual(['a', 'b']);
    expect(turnSteps(t, at + 500).map((s) => s.arg)).toEqual(['a', 'b']);
    expect(turnSteps(t, at + 10_000)).toEqual([]);
    // The hooks count the turn from the queued message once Claude takes it in: still this turn, by its calls' times.
    const q = t.map((x) => (x.kind === 'tool' && x.arg === undefined && x.text.endsWith(' b') ? { ...x, at: at + 9000 } : x));
    expect(turnSteps(q, at + 10_000).map((s) => s.arg)).toEqual(['a', 'b']);
    expect(workStrip({ turns: t, turnStartedAt: at + 10_000, queued: true }).steps.map((s) => s.arg)).toEqual(['a', 'b']);
    expect(workStrip({ turns: t, turnStartedAt: at + 10_000, progress: { seconds: 1 } })).toMatchObject({ what: 'Working…', meta: '1s', tool: false });
  });
});
