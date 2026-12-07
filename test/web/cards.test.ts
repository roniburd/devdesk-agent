import { describe, expect, it } from 'vitest';
import { cardById, STARTUP_MS, startingUp, toWebCard, webCards, webFolders, webGroup, webProjects, webTitle } from '../../src/core/web/cards';
import type { SessionCard } from '../../src/core/sessions';
import type { Feature } from '../../src/core/worktrees';

const NOW = 1_000_000_000;
const SORT = { mode: 'attention' as const, recentMs: 15 * 60_000, unreadFirst: false };
const o = { now: NOW, stuckMs: 600_000, idleMs: 30 * 60_000, unread: new Set<string>(), ...SORT };
const IDLE = 30 * 60_000;
const view = (unread: string[] = []) => ({ now: NOW, stuckMs: 600_000, idleMs: IDLE, unread: new Set(unread), ...SORT });
const card = (id: string, over: Partial<SessionCard> = {}): SessionCard => ({
  id,
  sessionId: id,
  state: 'idle',
  detail: 'Ready',
  attached: false,
  tmuxSession: `cc-${id}`,
  tmuxPane: '%1',
  tmuxServer: 'devdesk',
  featureName: 'main',
  featureDir: '/w',
  cwd: '/w',
  updatedAt: NOW - 1000,
  ...over,
});

describe('webGroup', () => {
  it('waits on you only while Claude waits for an answer: a question, plan or permission is open, or the turn failed', () => {
    const v = view(['a']);
    expect(webGroup(card('a', { state: 'waiting', waitKind: 'question' }), v)).toBe('waiting');
    expect(webGroup(card('a', { state: 'waiting', waitKind: 'permission' }), v)).toBe('waiting');
    expect(webGroup(card('a', { state: 'blocked' }), v)).toBe('waiting');
    expect(webGroup(card('a', { state: 'done' }), v)).toBe('unread');
    expect(webGroup(card('a', { state: 'working' }), v)).toBe('working');
    expect(webGroup(card('a', { state: 'idle' }), v)).toBe('earlier');
    expect(webGroup(card('a', { state: 'unknown' }), v)).toBe('earlier');
    expect(webGroup(card('a', { state: 'parked' }), v)).toBe('parked');
  });

  it('puts a done session you have read under earlier, even when it asked a question', () => {
    expect(webGroup(card('a', { state: 'done', asksQuestion: true }), view())).toBe('earlier');
  });

  it('keeps an unread done session unread however long ago it finished, unless you interrupted it', () => {
    expect(webGroup(card('a', { state: 'done', updatedAt: NOW - IDLE - 1 }), view(['a']))).toBe('unread');
    expect(webGroup(card('a', { state: 'done', endKind: 'interrupted' }), view(['a']))).toBe('earlier');
  });

  it('counts a done session waiting on background work as working', () => {
    expect(webGroup(card('a', { state: 'done', runsInBackground: true }), view(['a']))).toBe('working');
  });
});

describe('webTitle', () => {
  it("names a session as the Claude view does: a /rename or DevDesk's title, else its first prompt, then Claude Code's own", () => {
    expect(webTitle(card('a', { name: 'Fix the build', nameByUser: true, prompt: '/greet Bob', firstPrompt: '/greet Ana' }))).toBe('Fix the build');
    // Claude Code retitles a conversation as it goes (its ai-title): the name shown stays the first prompt.
    expect(webTitle(card('a', { name: 'Fix the build', prompt: '/greet Bob', firstPrompt: '/greet Ana' }))).toBe('/greet Ana');
    expect(webTitle(card('a', { name: 'add-plan-final2-file', prompt: '/greet Bob', firstPrompt: '/greet Ana' }))).toBe('/greet Ana');
    expect(webTitle(card('a', { name: 'Fix the build' }))).toBe('Fix the build');
    expect(webTitle(card('a', { insightTitle: 'Greeting test', prompt: '/greet Bob', firstPrompt: '/greet Ana' }))).toBe('Greeting test');
  });

  it('else by its first prompt, which stays while the prompts go on', () => {
    const first = card('a', { prompt: '/greet Ana', firstPrompt: '/greet Ana' });
    expect(webTitle(first)).toBe('/greet Ana');
    expect(webTitle({ ...first, prompt: '/greet Bob' })).toBe('/greet Ana');
  });

  it('else by the latest prompt, else where it runs; on one line, at most 60 characters', () => {
    expect(webTitle(card('a', { prompt: 'run the tests' }))).toBe('run the tests');
    expect(webTitle(card('a', { cwd: '/w/app' }))).toBe('Claude in app');
    const long = webTitle(card('a', { firstPrompt: `Summarize\n\nthe ${'very '.repeat(30)}long project` }));
    expect(long.length).toBe(60);
    expect(long.startsWith('Summarize the very')).toBe(true);
    expect(long.endsWith('…')).toBe(true);
  });

  it('gives the latest prompt as the subtitle when it is not the title', () => {
    expect(toWebCard(card('a', { prompt: '/greet Bob', firstPrompt: '/greet Ana' }), o)).toMatchObject({ title: '/greet Ana', prompt: '/greet Bob' });
    expect(toWebCard(card('a', { prompt: '/greet Ana', firstPrompt: '/greet Ana' }), o)).not.toHaveProperty('prompt');
  });
});

describe('toWebCard', () => {
  it('maps a working card', () => {
    const c = toWebCard(card('s1', { state: 'working', detail: 'Running Bash', name: 'Fix the build', prompt: 'fix it', updatedAt: NOW - 120_000 }), o);
    expect(c).toEqual({
      id: 's1',
      title: 'Fix the build',
      state: 'working',
      look: 'working',
      label: 'WORKING',
      glyph: '⟳',
      tone: 'blue',
      spin: true,
      feature: 'main',
      line: 'Running Bash',
      prompt: 'fix it',
      group: 'working',
      updatedAt: NOW - 120_000,
      ago: '2m ago',
      pane: '%1',
      tmuxSession: 'cc-s1',
      canSend: true,
      canEnd: true,
    });
  });

  it('shows a stuck session in orange', () => {
    const c = toWebCard(card('s', { state: 'working', updatedAt: NOW - 3_600_000 }), o);
    expect(c).toMatchObject({ look: 'stuck', tone: 'orange', spin: false, group: 'working' });
  });

  it('takes the line from the ask, else the live status, else the detail', () => {
    const base = card('s', { state: 'waiting', detail: 'Needs permission', liveStatus: 'Editing files', askSummary: 'May I run rm?' });
    expect(toWebCard(base, o).line).toBe('May I run rm?');
    expect(toWebCard({ ...base, askSummary: undefined }, o).line).toBe('Editing files');
    expect(toWebCard({ ...base, askSummary: undefined, liveStatus: undefined }, o).line).toBe('Needs permission');
  });

  it('puts the line on one line, at most 200 characters', () => {
    const c = toWebCard(card('s', { detail: `a\n\n  b ${'x'.repeat(300)}` }), o);
    expect(c.line.startsWith('a b x')).toBe(true);
    expect(c.line.length).toBe(200);
  });

  it('cannot send without a pane or once Claude is gone', () => {
    expect(toWebCard(card('s', { tmuxPane: undefined, tmuxSession: undefined }), o).canSend).toBe(false);
    expect(toWebCard(card('s', { state: 'stopped' }), o).canSend).toBe(false);
    expect(toWebCard(card('s', { tmuxPane: undefined }), o).canSend).toBe(true);
  });

  it('uses the dim tone without a colour', () => {
    expect(toWebCard(card('s', { state: 'unknown' }), o)).toMatchObject({ tone: 'dim', spin: false, look: 'unknown' });
    expect(toWebCard(card('s', { state: 'idle' }), o)).toMatchObject({ tone: 'dim', label: 'READY' });
  });

  it('leaves out what the card does not have', () => {
    const c = toWebCard(card('s', { featureName: undefined, tmuxPane: undefined, tmuxSession: undefined, updatedAt: undefined }), o);
    expect(c).not.toHaveProperty('feature');
    expect(c).not.toHaveProperty('pane');
    expect(c).not.toHaveProperty('tmuxSession');
    expect(c).not.toHaveProperty('updatedAt');
    expect(c.ago).toBe('');
  });

  it('keeps markup in titles as text (the page renders it with textContent)', () => {
    expect(toWebCard(card('s', { name: '<img src=x onerror=alert(1)>' }), o).title).toBe('<img src=x onerror=alert(1)>');
  });
});

describe('webCards', () => {
  const cards = [
    card('idle-new', { state: 'idle', updatedAt: NOW - 1 }),
    card('working-old', { state: 'working', updatedAt: NOW - 50_000 }),
    card('done-read', { state: 'done', updatedAt: NOW - 10 }),
    card('done-unread', { state: 'done', updatedAt: NOW - 20 }),
    card('asked-read', { state: 'done', asksQuestion: true, updatedAt: NOW - 90_000 }),
    card('done-stale', { state: 'done', updatedAt: NOW - IDLE - 5 }),
    card('working-new', { state: 'working', updatedAt: NOW - 5_000 }),
    card('blocked', { state: 'blocked', updatedAt: NOW - 70_000 }),
    card('unknown', { state: 'unknown', updatedAt: undefined }),
    card('waiting', { state: 'waiting', updatedAt: NOW - 80_000 }),
  ];
  const v = view(['done-unread', 'done-stale', 'waiting']);

  it('lists the inbox: waiting on you, working, done unread, earlier, then not running; newest first in each', () => {
    const all = [...cards, card('parked-old', { state: 'parked', endedAt: NOW - 9e6 }), card('parked-new', { state: 'parked', endedAt: NOW - 1e6 })];
    expect(webCards(all, v).map((c) => [c.id, c.group])).toEqual([
      ['blocked', 'waiting'],
      ['waiting', 'waiting'],
      ['working-new', 'working'],
      ['working-old', 'working'],
      ['done-unread', 'unread'],
      ['done-stale', 'unread'],
      ['idle-new', 'earlier'],
      ['done-read', 'earlier'],
      ['asked-read', 'earlier'],
      ['unknown', 'earlier'],
      ['parked-new', 'parked'],
      ['parked-old', 'parked'],
    ]);
  });

  it("orders working sessions by when their turn started, so a hook event doesn't move them", () => {
    const a = card('a', { state: 'working', turnStartedAt: NOW - 100, updatedAt: NOW - 90_000 });
    const b = card('b', { state: 'working', turnStartedAt: NOW - 50_000, updatedAt: NOW - 1 });
    expect(webCards([a, b], v).map((c) => c.id)).toEqual(['a', 'b']);
    expect(webCards([a, { ...b, updatedAt: NOW }], v).map((c) => c.id)).toEqual(['a', 'b']);
  });

  it('orders unread turns by when they finished, ties by id', () => {
    const x = card('x', { state: 'done', turnEndedAt: NOW - 10 });
    const y = card('y', { state: 'done', turnEndedAt: NOW - 5 });
    const z = card('z', { state: 'done', turnEndedAt: NOW - 5 });
    expect(webCards([x, z, y], view(['x', 'y', 'z'])).map((c) => c.id)).toEqual(['y', 'z', 'x']);
  });

  it('can end a session that runs in tmux, not a parked one or one outside tmux', () => {
    expect(toWebCard(card('a'), o).canEnd).toBe(true);
    expect(toWebCard(card('a', { state: 'parked' }), o)).not.toHaveProperty('canEnd');
    expect(toWebCard(card('a', { tmuxSession: undefined }), o)).not.toHaveProperty('canEnd');
  });
});

describe('webFolders', () => {
  const f = (name: string, isMain = false, root = '/w'): Feature => ({ name, dir: `${root}/${name}`, isMain, packages: [] });

  it('lists each project in turn: main first, then the others by name', () => {
    const projects = [
      { root: '/w', features: [f('zeta'), f('alpha'), f('main', true)] },
      { root: '/v', features: [f('main', true, '/v'), f('beta', false, '/v')] },
    ];
    expect(webFolders(projects)).toEqual([
      { dir: '/w/main', name: 'main', isMain: true, project: '/w' },
      { dir: '/w/alpha', name: 'alpha', isMain: false, project: '/w' },
      { dir: '/w/zeta', name: 'zeta', isMain: false, project: '/w' },
      { dir: '/v/main', name: 'main', isMain: true, project: '/v' },
      { dir: '/v/beta', name: 'beta', isMain: false, project: '/v' },
    ]);
    expect(webFolders([])).toEqual([]);
  });

  it('lists a folder two projects share once, under the first', () => {
    expect(webFolders([{ root: '/w', features: [f('main', true)] }, { root: '/w/main', features: [f('main', true)] }])).toHaveLength(1);
  });
});

describe('webProjects', () => {
  it("names the projects and marks the daemon's own", () => {
    expect(webProjects([{ root: '/w/app', features: [] }, { root: '/v/lib', features: [] }], '/w/app')).toEqual([
      { root: '/w/app', name: 'app', isDefault: true },
      { root: '/v/lib', name: 'lib', isDefault: false },
    ]);
  });
});

describe('toWebCard project', () => {
  it('names the project the session works in', () => {
    const projects = [{ root: '/w/app', features: [] }];
    expect(toWebCard(card('s', { cwd: '/w/app/src', featureDir: undefined }), o, projects).project).toBe('/w/app');
    expect(toWebCard(card('s', { cwd: '/tmp', featureDir: undefined }), o, projects)).not.toHaveProperty('project');
  });
});

describe('cardById', () => {
  const cards = [card('s1', { tmuxPane: '%43', tmuxSession: 'cc-main-18', tmuxServer: 'uxlab' }), card('s2', { tmuxPane: '%44', tmuxSession: 'cc-main-19', tmuxServer: 'uxlab' })];
  it('finds a card by its id, or a tmux:… id by the pane or tmux session it named (its id changed since)', () => {
    expect(cardById(cards, 's2')?.id).toBe('s2');
    expect(cardById(cards, 'tmux:uxlab:%43')?.id).toBe('s1');
    expect(cardById(cards, 'tmux:uxlab:cc-main-19')?.id).toBe('s2');
    // Another server's pane of the same number is another session.
    expect(cardById(cards, 'tmux:devdesk:%43')).toBeUndefined();
    expect(cardById(cards, 'tmux:uxlab:%99')).toBeUndefined();
    expect(cardById(cards, 'nope')).toBeUndefined();
  });
});

describe('startingUp', () => {
  it('is a session started moments ago that no hook has said works or waits', () => {
    expect(startingUp({ state: 'unknown', startedAt: NOW - 1000 }, NOW)).toBe(true);
    expect(startingUp({ state: 'idle', sessionStartedAt: NOW - 1000 }, NOW)).toBe(true);
    expect(startingUp({ state: 'working', startedAt: NOW - 1000 }, NOW)).toBe(false);
    expect(startingUp({ state: 'waiting', startedAt: NOW - 1000 }, NOW)).toBe(false);
    expect(startingUp({ state: 'unknown', startedAt: NOW - STARTUP_MS }, NOW)).toBe(false);
    expect(startingUp({ state: 'unknown' }, NOW)).toBe(false);
  });
  it('says STARTING… on its card meanwhile', () => {
    expect(toWebCard(card('a', { state: 'unknown', startedAt: NOW - 1000 }), o)).toMatchObject({ starting: true, label: 'STARTING…', spin: true });
    expect(toWebCard(card('a', { state: 'idle', startedAt: NOW - 60_000 }), o)).toMatchObject({ label: 'READY' });
    expect(toWebCard(card('a', { state: 'idle', startedAt: NOW - 60_000 }), o).starting).toBeUndefined();
  });
});
