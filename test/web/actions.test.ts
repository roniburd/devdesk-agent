import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type ActionDeps, answeredElsewhere, answerSession, CLEAR_ROUNDS, detailTurns, endSession, notTaken, PLAN_MAX_BYTES, readPlan, pressKey, type ResumeContext, resumeSession, sendText, sessionDetail, startSession } from '../../src/core/web/actions';
import { DETAIL_MAX_TAIL_BYTES } from '../../src/core/web/transcript';
import { answerSheet } from '../../src/core/web/answerSheet';
import { claim, claimKey, createSettle, paneLockBase, readClaim } from '../../src/core/answerFiles';
import { readFileSync } from 'node:fs';
import { planFeedbackMessage } from '../../src/core/web/hookAnswer';
import type { AnswerRequest } from '../../src/core/web/types';
import { parseDialog } from '../../src/core/web/dialogScreen';
import { mkdir, symlink } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import type { DaemonConfig } from '../../src/core/web/config';
import type { SessionCard } from '../../src/core/sessions';
import type { Feature } from '../../src/core/worktrees';
import { claudeScreen, DIALOG_SCREEN, EMPTY_SCREEN, fakeTmux, type FakeTmux, processTable, WORKING_SCREEN } from './fakes';

let tmp: string;
beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'web-actions-'));
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

const card = (over: Partial<SessionCard> = {}): SessionCard => ({
  id: 's1',
  sessionId: 's1',
  state: 'idle',
  detail: 'Ready',
  attached: false,
  tmuxSession: 'cc-main',
  tmuxPane: '%3',
  tmuxServer: 'devdesk',
  featureName: 'main',
  featureDir: '/w',
  cwd: '/w',
  name: 'Fix it',
  updatedAt: Date.now(),
  ...over,
});

/** Claude runs under pane pid 100. */
const claudeRuns = async () => processTable([[100, 1, 'sh'], [101, 100, 'claude']]);
const deps = (tmux: FakeTmux, over: Partial<ActionDeps> = {}): ActionDeps & { servers: string[] } => {
  const servers: string[] = [];
  return {
    tmux: (server) => {
      servers.push(server);
      return tmux.run;
    },
    listProcesses: claudeRuns,
    tmpDir: tmp,
    settleMs: 0,
    servers,
    ...over,
  };
};
const sendKeys = (t: FakeTmux) => t.calls.filter((c) => c[0] === 'send-keys');
/** The first tmux call from its `new-session` on (attachArgs clears Claude's child variables first). */
const newSession = (t: FakeTmux) => t.calls[0].slice(t.calls[0].indexOf('new-session'));

describe('sendText', () => {
  it('types the text at an empty prompt, then Enter', async () => {
    const t = fakeTmux({ capture: EMPTY_SCREEN });
    const d = deps(t);
    expect(await sendText(card(), 'hello', 'devdesk', d)).toEqual({ status: 200, body: { ok: true } });
    // Pasted through a tmux buffer of its own (as the Claude Board types), the pane read again (no dialog opened), then Enter.
    expect(t.calls.slice(1).map((c) => c[0])).toEqual(['load-buffer', 'paste-buffer', 'capture-pane', 'send-keys']);
    expect(sendKeys(t)).toEqual([['send-keys', '-t', '%3', 'Enter']]);
    expect(d.servers).toEqual(['devdesk']);
  });

  it('types a reply while Claude works, which Claude Code queues, and says so', async () => {
    const t = fakeTmux({ capture: WORKING_SCREEN });
    expect(await sendText(card(), 'hello', 'devdesk', deps(t))).toEqual({ status: 200, body: { ok: true, queued: true } });
    expect(sendKeys(t)).toEqual([['send-keys', '-t', '%3', 'Enter']]);
    const hooks = fakeTmux({ capture: EMPTY_SCREEN });
    expect(await sendText(card({ state: 'working' }), 'hello', 'devdesk', deps(hooks))).toEqual({ status: 200, body: { ok: true, queued: true } });
  });

  it('refuses a /command while Claude works, and sends nothing, except one harmless then', async () => {
    const t = fakeTmux({ capture: WORKING_SCREEN });
    const r = await sendText(card(), '/compact', 'devdesk', deps(t));
    expect(r).toMatchObject({ status: 409, body: { code: 'blocked', error: '"Fix it" is working: send /compact when it is done.' } });
    expect((await sendText(card({ state: 'working' }), '/clear', 'devdesk', deps(fakeTmux({ capture: EMPTY_SCREEN })))).status).toBe(409);
    expect(sendKeys(t)).toEqual([]);
    expect(await sendText(card({ state: 'working' }), '/btw is it green?', 'devdesk', deps(fakeTmux({ capture: WORKING_SCREEN })))).toMatchObject({ status: 200 });
  });

  it('keeps the line breaks of a reply: one bracketed paste, then Enter', async () => {
    const t = fakeTmux({ capture: EMPTY_SCREEN });
    const pasted: string[] = [];
    const run: typeof t.run = async (args) => {
      if (args[0] === 'load-buffer') pasted.push(await readFile(args[3], 'utf8'));
      return t.run(args);
    };
    expect(await sendText(card(), 'first line\nsecond line', 'devdesk', deps({ run, calls: t.calls }))).toMatchObject({ status: 200 });
    expect(pasted).toEqual(['first line\nsecond line']);
    expect(t.calls.slice(1).map((c) => c[0])).toEqual(['load-buffer', 'paste-buffer', 'capture-pane', 'send-keys']);
    expect(t.calls.find((c) => c[0] === 'paste-buffer')).toContain('-p');
  });

  it('keeps Enter back when a dialog opened while the paste settled, and says the reply is typed, not sent', async () => {
    const t = fakeTmux({ capture: WORKING_SCREEN });
    let pasted = false;
    const run: typeof t.run = async (args) => {
      if (args[0] === 'paste-buffer') pasted = true;
      if (args[0] === 'capture-pane' && pasted) return fakeTmux({ capture: DIALOG_SCREEN }).run(args);
      return t.run(args);
    };
    const r = await sendText(card(), 'and the docs', 'devdesk', deps({ run, calls: t.calls }));
    expect(r).toMatchObject({ status: 409, body: { code: 'blocked', error: expect.stringMatching(/^A question opened in "Fix it" before your reply was sent/) } });
    expect(t.calls.map((c) => c[0])).toContain('paste-buffer');
    expect(sendKeys(t)).toEqual([]);
  });

  it('names a session titled by a paste without its pasted_content tags', async () => {
    const t = fakeTmux({ capture: WORKING_SCREEN });
    const r = await sendText(card({ name: undefined, prompt: '<pasted_content id="e511">\nBuild the app\n</pasted_content>' }), '/compact', 'devdesk', deps(t));
    expect(r.body).toMatchObject({ error: '"Build the app" is working: send /compact when it is done.' });
  });

  it('refuses with a dialog open', async () => {
    const t = fakeTmux({ capture: DIALOG_SCREEN });
    const r = await sendText(card(), 'hello', 'devdesk', deps(t));
    expect(r).toMatchObject({ status: 409, body: { code: 'blocked' } });
    expect(r.body).toHaveProperty('error', expect.stringMatching(/not at an empty prompt/));
    expect(sendKeys(t)).toEqual([]);
  });

  it("refuses while Claude's own report says a dialog is open, and a command while it works, as the board does", async () => {
    for (const [state, text] of [['blocked', 'hello'], ['working', '/compact']] as const) {
      const t = fakeTmux({ capture: EMPTY_SCREEN });
      const d = deps(t, { programStatus: async () => ({ state, at: Date.now(), pid: 101 }) });
      expect(await sendText(card(), text, 'devdesk', d), state).toMatchObject({ status: 409, body: { code: 'blocked' } });
      expect(sendKeys(t)).toEqual([]);
    }
    // A reply while Claude's own report says it works: the screen shows the prompt empty, so it goes in (Claude queues it).
    const working = fakeTmux({ capture: EMPTY_SCREEN });
    const w = deps(working, { programStatus: async () => ({ state: 'working', at: Date.now(), pid: 101 }) });
    expect(await sendText(card(), 'hello', 'devdesk', w)).toMatchObject({ status: 200 });
    expect(sendKeys(working)).not.toEqual([]);
    const idle = deps(fakeTmux({ capture: EMPTY_SCREEN }), { programStatus: async () => ({ state: 'idle', at: Date.now(), pid: 101 }) });
    expect(await sendText(card(), 'hello', 'devdesk', idle)).toMatchObject({ status: 200 });
  });

  it('refuses in copy mode', async () => {
    const t = fakeTmux({ capture: EMPTY_SCREEN, inMode: true });
    expect(await sendText(card(), 'hello', 'devdesk', deps(t))).toMatchObject({ status: 409 });
  });

  it('gives 410 when the pane is gone', async () => {
    const t = fakeTmux({ fail: { 'capture-pane': "can't find pane: %3" } });
    expect(await sendText(card(), 'hello', 'devdesk', deps(t))).toMatchObject({ status: 410, body: { code: 'ended' } });
  });

  it('gives 410 when Claude exited', async () => {
    const t = fakeTmux({ capture: EMPTY_SCREEN });
    const d = deps(t, { listProcesses: async () => processTable([[100, 1, 'zsh']]) });
    expect(await sendText(card(), 'hello', 'devdesk', d)).toMatchObject({ status: 410 });
    expect(sendKeys(t)).toEqual([]);
  });

  it('gives 410 outside tmux or once stopped', async () => {
    const t = fakeTmux();
    expect(await sendText(card({ tmuxPane: undefined, tmuxSession: undefined }), 'x', 'devdesk', deps(t))).toMatchObject({ status: 410 });
    expect(await sendText(card({ state: 'stopped' }), 'x', 'devdesk', deps(t))).toMatchObject({ status: 410 });
    expect(t.calls).toEqual([]);
  });

  it('gives 502 for another tmux error', async () => {
    const t = fakeTmux({ fail: { 'capture-pane': 'protocol version mismatch' } });
    expect(await sendText(card(), 'hello', 'devdesk', deps(t))).toMatchObject({ status: 502, body: { code: 'tmux' } });
  });

  it('refuses text that types as nothing', async () => {
    const t = fakeTmux({ capture: EMPTY_SCREEN });
    expect(await sendText(card(), '\x01\x02', 'devdesk', deps(t))).toMatchObject({ status: 400 });
    expect(t.calls).toEqual([]);
  });

  it('pastes key names and separators as text, never as tmux arguments', async () => {
    const t = fakeTmux({ capture: EMPTY_SCREEN });
    await sendText(card(), 'C-c Enter ; kill-server;', 'devdesk', deps(t));
    expect(t.calls.flat()).not.toContain('C-c Enter ; kill-server;');
    expect(sendKeys(t)).toEqual([['send-keys', '-t', '%3', 'Enter']]);
  });
});

describe('pressKey', () => {
  it('sends Escape at once, without reading the pane', async () => {
    const t = fakeTmux();
    expect(await pressKey(card(), 'Escape', 'devdesk', deps(t))).toEqual({ status: 200, body: { ok: true } });
    expect(t.calls).toEqual([['send-keys', '-t', '%3', 'Escape']]);
  });

  it('presses a dialog key while a dialog is open', async () => {
    for (const key of ['1', 'Down', 'Enter'] as const) {
      const t = fakeTmux({ capture: DIALOG_SCREEN });
      expect(await pressKey(card(), key, 'devdesk', deps(t))).toEqual({ status: 200, body: { ok: true } });
      expect(sendKeys(t)).toEqual([['send-keys', '-t', '%3', key]]);
    }
  });

  it('refuses a dialog key once no dialog is open, so a late tap never types into the prompt', async () => {
    for (const key of ['1', 'Up', 'Enter'] as const) {
      const t = fakeTmux({ capture: EMPTY_SCREEN });
      const r = await pressKey(card(), key, 'devdesk', deps(t));
      expect(r).toMatchObject({ status: 409, body: { code: 'blocked', error: expect.stringMatching(/^No question or dialog is open in "Fix it" any more/) } });
      expect(sendKeys(t)).toEqual([]);
    }
  });

  it('clear deletes what is typed at the prompt, line by line, until it is empty', async () => {
    const typed = claudeScreen(['❯ line one', '  line two']);
    let reads = 0;
    const t = fakeTmux({ capture: typed });
    const run: typeof t.run = async (args) => {
      // Empty after the second round of keys.
      if (args[0] === 'capture-pane' && ++reads > 2) return fakeTmux({ capture: EMPTY_SCREEN }).run(args);
      return t.run(args);
    };
    expect(await pressKey(card(), 'clear', 'devdesk', deps({ run, calls: t.calls }))).toEqual({ status: 200, body: { ok: true } });
    expect(sendKeys(t)).toEqual([
      ['send-keys', '-t', '%3', 'C-e', 'C-k', 'C-u'],
      ['send-keys', '-t', '%3', 'C-e', 'C-k', 'C-u'],
    ]);
  });

  it('clear presses nothing at an empty prompt, refuses with a dialog open, and gives up when the text stays', async () => {
    const empty = fakeTmux({ capture: EMPTY_SCREEN });
    expect(await pressKey(card(), 'clear', 'devdesk', deps(empty))).toMatchObject({ status: 200 });
    expect(sendKeys(empty)).toEqual([]);
    const dialog = fakeTmux({ capture: DIALOG_SCREEN });
    expect(await pressKey(card(), 'clear', 'devdesk', deps(dialog))).toMatchObject({ status: 409 });
    expect(sendKeys(dialog)).toEqual([]);
    const stuck = fakeTmux({ capture: claudeScreen(['❯ stays']) });
    expect(await pressKey(card(), 'clear', 'devdesk', deps(stuck))).toMatchObject({ status: 409, body: { error: expect.stringMatching(/could not clear/) } });
    expect(sendKeys(stuck)).toHaveLength(CLEAR_ROUNDS);
  });

  it('presses keys while Claude works (to interrupt)', async () => {
    const t = fakeTmux({ capture: WORKING_SCREEN });
    expect(await pressKey(card({ state: 'working' }), 'Escape', 'devdesk', deps(t))).toMatchObject({ status: 200 });
  });

  it('gives 400 for a key outside the list', async () => {
    const t = fakeTmux();
    expect(await pressKey(card(), 'C-z' as 'Enter', 'devdesk', deps(t))).toMatchObject({ status: 400 });
    expect(t.calls).toEqual([]);
  });

  it("sends the Keys tray's arrows to Claude's prompt too, but never a digit or Enter without a dialog", async () => {
    for (const key of ['Up', 'Down', 'Left', 'Right'] as const) {
      const t = fakeTmux({ capture: EMPTY_SCREEN });
      expect(await pressKey(card(), key, 'devdesk', deps(t), { tray: true })).toEqual({ status: 200, body: { ok: true } });
      expect(sendKeys(t)).toEqual([['send-keys', '-t', '%3', key]]);
    }
    for (const key of ['1', 'Enter'] as const) {
      const t = fakeTmux({ capture: EMPTY_SCREEN });
      expect(await pressKey(card(), key, 'devdesk', deps(t), { tray: true })).toMatchObject({ status: 409 });
      expect(sendKeys(t)).toEqual([]);
    }
  });

  it('sends Tab and Shift+Tab at the prompt and in a dialog', async () => {
    for (const capture of [EMPTY_SCREEN, DIALOG_SCREEN]) {
      for (const key of ['Tab', 'BTab'] as const) {
        const t = fakeTmux({ capture });
        expect(await pressKey(card(), key, 'devdesk', deps(t), { tray: true })).toMatchObject({ status: 200 });
        expect(sendKeys(t)).toEqual([['send-keys', '-t', '%3', key]]);
      }
    }
  });

  it("sends Ctrl+C to interrupt, close a dialog or clear what is typed, but not at Claude's empty idle prompt (it would start to exit)", async () => {
    const ok = [
      { capture: WORKING_SCREEN, c: card({ state: 'working' }) },
      { capture: DIALOG_SCREEN, c: card() },
      { capture: claudeScreen(['❯ typed']), c: card() },
    ];
    for (const { capture, c } of ok) {
      const t = fakeTmux({ capture });
      expect(await pressKey(c, 'C-c', 'devdesk', deps(t), { tray: true })).toMatchObject({ status: 200 });
      expect(sendKeys(t)).toEqual([['send-keys', '-t', '%3', 'C-c']]);
    }
    const idle = fakeTmux({ capture: EMPTY_SCREEN });
    expect(await pressKey(card(), 'C-c', 'devdesk', deps(idle), { tray: true })).toMatchObject({ status: 409, body: { error: expect.stringMatching(/only starts to exit Claude/) } });
    expect(sendKeys(idle)).toEqual([]);
  });

  it('gives 410 when the pane is gone or Claude is gone', async () => {
    expect(await pressKey(card(), 'Escape', 'devdesk', deps(fakeTmux({ fail: { 'send-keys': 'no server running on /tmp/x' } })))).toMatchObject({ status: 410 });
    expect(await pressKey(card(), 'Enter', 'devdesk', deps(fakeTmux({ fail: { 'capture-pane': "can't find pane: %3" } })))).toMatchObject({ status: 410 });
    expect(await pressKey(card({ state: 'parked' }), 'Enter', 'devdesk', deps(fakeTmux()))).toMatchObject({ status: 410 });
  });
});

describe('startSession', () => {
  const features: Feature[] = [
    { name: 'main', dir: '/w', isMain: true, packages: [], realDir: '/real/w' },
    { name: 'feat', dir: '/w/worktrees/feat', isMain: false, packages: [] },
  ];
  const cfg: Pick<DaemonConfig, 'tmux' | 'claude'> = {
    tmux: { bin: 'tmux', server: 'devdesk', options: [['mouse', 'on']], env: { CLAUDE_CODE_DISABLE_AGENT_VIEW: '1' } },
    claude: { path: 'claude', modeArgs: '--permission-mode auto', env: {} },
  };

  it('refuses a folder that is not listed, and runs no tmux', async () => {
    const t = fakeTmux();
    for (const dir of ['/etc', '/w/../etc', '/w/', '/w/worktrees', '/w/worktrees/feat/src']) {
      expect(await startSession({ dir, prompt: '' }, features, [], cfg, deps(t))).toMatchObject({ status: 400 });
    }
    expect(t.calls).toEqual([]);
  });

  it('starts Claude with the prompt in a new session on the configured server', async () => {
    const t = fakeTmux();
    const d = deps(t);
    const r = await startSession({ dir: '/w', prompt: "fix it's tests" }, features, ['cc-main', 'cc-feat'], cfg, d);
    expect(r).toEqual({ status: 201, body: { tmuxSession: 'cc-main-2', server: 'devdesk' } });
    expect(d.servers).toEqual(['devdesk']);
    expect(t.calls).toHaveLength(1);
    expect(newSession(t)).toEqual([
      'new-session', '-d', '-s', 'cc-main-2', '-c', '/w',
      '-e', 'CLAUDE_CODE_DISABLE_AGENT_VIEW=1',
      '-e', 'DEVDESK_TMUX_SESSION=cc-main-2',
      '-e', 'DEVDESK_TMUX_SERVER=devdesk',
      `claude --permission-mode auto -- 'fix it'\\''s tests'; exec $SHELL -l`,
      ';', 'set-option', '-t', '=cc-main-2:', 'mouse', 'on',
    ]);
  });

  it('accepts the realpath of a folder, and no prompt', async () => {
    const t = fakeTmux();
    expect(await startSession({ dir: '/real/w', prompt: '' }, features, [], cfg, deps(t))).toMatchObject({ status: 201, body: { tmuxSession: 'cc-main' } });
    expect(newSession(t)[12]).toBe('claude --permission-mode auto; exec $SHELL -l');
  });

  it("starts Claude as the Claude view does: the Program Status relay, in the default account's environment", async () => {
    const t = fakeTmux();
    const claude = { path: 'claude', args: '--verbose', wrapper: "'python3' -I 'relay.py' '/s'", modeArgs: '', env: { CLAUDE_CONFIG_DIR: '/home/u/.claude-work' } };
    await startSession({ dir: '/w', prompt: 'hi' }, features, [], { ...cfg, claude }, deps(t));
    expect(newSession(t)[12]).toBe(`export CLAUDE_CONFIG_DIR='/home/u/.claude-work'; 'python3' -I 'relay.py' '/s' claude --verbose -- 'hi'; exec $SHELL -l`);
  });

  it('runs a long prompt from a script', async () => {
    const t = fakeTmux();
    await startSession({ dir: '/w/worktrees/feat', prompt: 'x'.repeat(10_000) }, features, [], cfg, deps(t));
    const command = t.calls[0][t.calls[0].indexOf('DEVDESK_TMUX_SERVER=devdesk') + 1];
    expect(command).toMatch(/^\. '.*devdesk-claude-start-.*\/start\.sh'$/);
    expect((await readdir(tmp)).length).toBe(1);
  });

  it('starts in the chosen mode with the chosen model and effort, and refuses what is not offered', async () => {
    const t = fakeTmux();
    const withModes = { ...cfg, claude: { ...cfg.claude, modes: [{ name: 'Auto', args: '--permission-mode auto' }, { name: 'Plan', args: '--permission-mode plan' }], defaultMode: 'Auto' } };
    expect(await startSession({ dir: '/w', prompt: 'go', mode: 'Plan', model: 'opus', effort: 'high' }, features, [], withModes, deps(t))).toMatchObject({ status: 201 });
    expect(newSession(t)[12]).toBe("claude --permission-mode plan --model 'opus' --effort 'high' -- 'go'; exec $SHELL -l");
    for (const bad of [{ mode: 'Bypass' }, { model: '--dangerously-skip-permissions' }, { effort: 'ludicrous' }]) {
      expect(await startSession({ dir: '/w', prompt: '', ...bad }, features, [], withModes, deps(t))).toMatchObject({ status: 400, body: { code: 'bad-request' } });
    }
    expect(t.calls).toHaveLength(1);
  });

  it('gives 502 when tmux fails', async () => {
    const t = fakeTmux({ fail: { 'new-session': 'no server running' } });
    expect(await startSession({ dir: '/w', prompt: '' }, features, [], cfg, deps(t))).toMatchObject({ status: 502, body: { code: 'tmux' } });
  });

  it('takes the next name when another start took this one meanwhile (duplicate session)', async () => {
    const t = fakeTmux();
    const run = t.run;
    let n = 0;
    t.run = async (args) => {
      if (args.includes('new-session') && n++ === 0) {
        t.calls.push(args);
        throw new Error('duplicate session: cc-main');
      }
      return run(args);
    };
    expect(await startSession({ dir: '/w', prompt: '' }, features, [], cfg, deps(t))).toMatchObject({ status: 201, body: { tmuxSession: 'cc-main-2' } });
  });
});

describe('answerSession', () => {
  const DIALOG_KEY = answerSheet([], parseDialog(DIALOG_SCREEN))!.key;
  /** A tmux whose pane shows `screens[i]` once `i` keys were sent. */
  const stepping = (screens: string[]): FakeTmux => {
    const t = fakeTmux();
    let sent = 0;
    const run = t.run;
    t.run = async (args) => {
      if (args[0] === 'send-keys') sent++;
      if (args[0] === 'capture-pane') {
        const one = fakeTmux({ capture: screens[Math.min(sent, screens.length - 1)] });
        t.calls.push(args);
        return one.run(args);
      }
      return run(args);
    };
    return t;
  };

  it("presses the row's digit, reads the pane again and answers once the dialog closed", async () => {
    const t = stepping([DIALOG_SCREEN, EMPTY_SCREEN]);
    const r = await answerSession(card(), { kind: 'dialog', choice: 1, label: 'No', sheet: DIALOG_KEY }, 'devdesk', deps(t), { timeoutMs: 200 });
    expect(r).toEqual({ status: 200, body: { ok: true } });
    expect(sendKeys(t)).toEqual([['send-keys', '-t', '%3', '2']]);
  });

  it('409 with what the screen shows when the dialog does not close, or is not the one answered; none with no dialog open', async () => {
    const stuck = fakeTmux({ capture: DIALOG_SCREEN });
    const r = await answerSession(card(), { kind: 'dialog', choice: 0, label: 'Yes', sheet: DIALOG_KEY }, 'devdesk', deps(stuck), { timeoutMs: 100 });
    expect(r).toMatchObject({ status: 409, body: { code: 'blocked', error: expect.stringMatching(/expected the dialog to close, but the screen shows "Do you want to run this command\?"/) } });
    const other = fakeTmux({ capture: DIALOG_SCREEN });
    expect(await answerSession(card(), { kind: 'dialog', choice: 0, label: 'Always', sheet: DIALOG_KEY }, 'devdesk', deps(other), { timeoutMs: 100 })).toMatchObject({ status: 409 });
    expect(sendKeys(other)).toEqual([]);
    const none = fakeTmux({ capture: EMPTY_SCREEN });
    expect(await answerSession(card(), { kind: 'dialog', choice: 0, label: 'Yes', sheet: DIALOG_KEY }, 'devdesk', deps(none))).toMatchObject({ status: 409, body: { error: expect.stringMatching(/No question or dialog is open/) } });
    expect(sendKeys(none)).toEqual([]);
  });

  it('refuses (409, no key) an answer meant for another prompt with the same choices, saying the terminal answered the first', async () => {
    const transcript = join(tmp, 's1.jsonl');
    const call = (id: string, command: string) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } });
    const screenOf = (command: string) => DIALOG_SCREEN.replace(' Do you want', ` Bash command\n ${command}\n Do you want`);
    await writeFile(transcript, call('A', 'date > a.txt'));
    const a = await sessionDetail(card({ transcriptPath: transcript }), { now: Date.now(), stuckMs: 1, idleMs: 1, unread: new Set(), mode: 'urgency', recentMs: 1, unreadFirst: true, server: 'devdesk' }, deps(fakeTmux({ capture: screenOf('date > a.txt') })));
    const keyA = a.status === 200 ? a.body.sheet!.key : '';
    // The desktop answered A; B opened with the same labels.
    await writeFile(transcript, `${call('A', 'date > a.txt')}\n${JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'A', content: 'ok' }] } })}\n${call('B', 'rm -rf build')}`);
    const t = fakeTmux({ capture: screenOf('rm -rf build') });
    const r = await answerSession(card({ transcriptPath: transcript }), { kind: 'dialog', choice: 0, label: 'Yes', sheet: keyA }, 'devdesk', deps(t));
    expect(r).toMatchObject({ status: 409, body: { code: 'answered', error: 'Already answered in the terminal.' } });
    expect(sendKeys(t)).toEqual([]);
  });

  it("answers a sheet whose call came from the hook record: the answer makes the sheet the same way", async () => {
    const transcript = join(tmp, 'h1.jsonl');
    const call = (id: string, command: string) => ({ type: 'tool_use', id, name: 'Bash', input: { command } });
    await writeFile(transcript, JSON.stringify({ type: 'assistant', message: { content: [call('t1', 'rm -rf build'), call('t2', 'ls')] } }));
    const screen = DIALOG_SCREEN.replace(' Do you want', ' Bash command\n rm -rf build\n Do you want');
    const hooked = card({ transcriptPath: transcript, state: 'waiting', waitToolUseId: 't1' });
    const detail = await sessionDetail(hooked, { now: Date.now(), stuckMs: 1, idleMs: 1, unread: new Set(), mode: 'urgency', recentMs: 1, unreadFirst: true, server: 'devdesk' }, deps(fakeTmux({ capture: screen })));
    const key = detail.status === 200 ? detail.body.sheet!.key : '';
    expect(key).toContain('d:t1:');
    const t = stepping([screen, EMPTY_SCREEN]);
    expect(await answerSession(hooked, { kind: 'dialog', choice: 1, label: 'No', sheet: key }, 'devdesk', deps(t), { timeoutMs: 200 })).toEqual({ status: 200, body: { ok: true } });
  });

  it('runs one action at a time in a pane: Esc sent while an answer runs waits for all of it, then is not pressed', async () => {
    const t = stepping([DIALOG_SCREEN, EMPTY_SCREEN]);
    const d = deps(t);
    const answering = answerSession(card(), { kind: 'dialog', choice: 1, label: 'No', sheet: DIALOG_KEY }, 'devdesk', d, { timeoutMs: 300 });
    const esc = pressKey(card(), 'Escape', 'devdesk', d);
    const [a, e] = await Promise.all([answering, esc]);
    expect(a).toMatchObject({ status: 200 });
    expect(e).toMatchObject({ status: 409, body: { error: expect.stringMatching(/answer .* went first, so the key was not pressed/) } });
    expect(sendKeys(t).map((c) => c.at(-1))).toEqual(['2']);
  });

  it("checks what Claude Code made of the answer: declined questions are not taken; a plan's feedback or a chat is", async () => {
    const transcript = join(tmp, 'r.jsonl');
    const result = (content: string, is_error: boolean, extra?: unknown) =>
      JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'q1', content, is_error }] }, ...(extra ? { toolUseResult: extra } : {}) });
    const q = { kind: 'question' as const, tool: 'q1', answers: [{ choices: [0] }], sheet: 'k' };
    await writeFile(transcript, result("The user doesn't want to proceed with this tool use.", true, 'User rejected tool use'));
    expect(await notTaken(transcript, 'q1', q, 0)).toBe('Skipped');
    await writeFile(transcript, result('The user answered: "A?"="x".', false, { answers: { 'A?': 'x' } }));
    expect(await notTaken(transcript, 'q1', q, 0)).toBeUndefined();
    await writeFile(transcript, result('… the user said:\nThe user wants to clarify these questions.', true));
    expect(await notTaken(transcript, 'q1', { kind: 'chat', tool: 'q1', sheet: 'k' }, 0)).toBeUndefined();
    await writeFile(transcript, result('… the user said:\nshorter', true));
    expect(await notTaken(transcript, 'q1', { kind: 'plan', tool: 'q1', choice: 2, label: 'Tell Claude what to change', text: 'shorter', sheet: 'k' }, 0)).toBeUndefined();
    expect(await notTaken(transcript, 'q1', { kind: 'plan', tool: 'q1', choice: 1, label: 'Yes', sheet: 'k' }, 0)).toMatch(/Plan not approved/);
    expect(await notTaken(transcript, 'other', q, 0)).toBeUndefined();
  });

  it('410 when the session ended', async () => {
    expect(await answerSession(card({ tmuxPane: undefined, tmuxSession: undefined }), { kind: 'dialog', choice: 0, label: 'Yes', sheet: DIALOG_KEY }, 'devdesk', deps(fakeTmux()))).toMatchObject({ status: 410 });
  });
});

describe('answerSession with an answers folder: the first answer wins', () => {
  const DIALOG_KEY = answerSheet([], parseDialog(DIALOG_SCREEN))!.key;
  const RISKY_SCREEN = [DIALOG_SCREEN.split('\n')[0], ' Do you want to run this command?', ' ❯ 1. Yes', "   2. Yes, and don't ask again for npm test", '   3. No'].join('\n');
  const RISKY_KEY = answerSheet([], parseDialog(RISKY_SCREEN))!.key;
  const TAB = 'tab_0123456789';
  let answers: string;
  beforeEach(async () => {
    answers = join(tmp, 'answers');
    await mkdir(answers, { mode: 0o700 });
  });
  /** A tmux whose pane shows `screens[i]` once `i` keys were sent. */
  const stepping = (screens: string[]): FakeTmux => {
    const t = fakeTmux();
    let sent = 0;
    const run = t.run;
    t.run = async (args) => {
      if (args[0] === 'send-keys') sent++;
      if (args[0] === 'capture-pane') {
        t.calls.push(args);
        return fakeTmux({ capture: screens[Math.min(sent, screens.length - 1)] }).run(args);
      }
      return run(args);
    };
    return t;
  };
  const dialog = (over: Partial<AnswerRequest> = {}): AnswerRequest => ({ kind: 'dialog', choice: 1, label: 'No', sheet: DIALOG_KEY, ...over }) as AnswerRequest;

  it('answers and marks the claim done, then says a second answer to the same sheet came too late', async () => {
    const t = stepping([DIALOG_SCREEN, EMPTY_SCREEN]);
    expect(await answerSession(card(), dialog({ clientId: TAB }), 'devdesk', deps(t, { answersDir: answers }), { timeoutMs: 200, user: 'ana' })).toEqual({ status: 200, body: { ok: true } });
    expect(await readClaim(answers, 's1', claimKey(DIALOG_KEY))).toMatchObject({ state: 'done', by: 'web', via: 'keys', user: 'ana', clientId: TAB });
    // The pane shows no dialog any more: the claim says who answered it.
    const late = await answerSession(card(), dialog({ clientId: 'other_tab_01' }), 'devdesk', deps(fakeTmux({ capture: EMPTY_SCREEN }), { answersDir: answers }));
    expect(late).toMatchObject({ status: 409, body: { code: 'answered', error: 'Already answered on another device.', answered: { by: 'web', via: 'keys' } } });
    const mine = await answerSession(card(), dialog({ clientId: TAB }), 'devdesk', deps(fakeTmux({ capture: EMPTY_SCREEN }), { answersDir: answers }));
    expect(mine).toMatchObject({ status: 409, body: { code: 'answered', error: 'Already answered.', answered: { self: true } } });
  });

  it('409 answered, no key, while another answerer holds the claim; self when this tab made it', async () => {
    await claim(answers, 's1', claimKey(DIALOG_KEY), { state: 'answering', by: 'web', via: 'keys', clientId: TAB });
    const t = fakeTmux({ capture: DIALOG_SCREEN });
    expect(await answerSession(card(), dialog({ clientId: 'other_tab_01' }), 'devdesk', deps(t, { answersDir: answers }))).toMatchObject({
      status: 409,
      body: { code: 'answered', error: 'Already answered on another device.', answered: { by: 'web' } },
    });
    expect(await answerSession(card(), dialog({ clientId: TAB }), 'devdesk', deps(t, { answersDir: answers }))).toMatchObject({ status: 409, body: { answered: { self: true } } });
    expect(sendKeys(t)).toEqual([]);
  });

  it('says the terminal answered when the call the sheet was about has its result', async () => {
    const transcript = join(tmp, 't.jsonl');
    const call = (id: string, command: string) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } });
    const screen = DIALOG_SCREEN.replace(' Do you want', ' Bash command\n date > a.txt\n Do you want');
    await writeFile(transcript, call('A', 'date > a.txt'));
    const view = { now: Date.now(), stuckMs: 1, idleMs: 1, unread: new Set<string>(), mode: 'urgency' as const, recentMs: 1, unreadFirst: true, server: 'devdesk' };
    const a = await sessionDetail(card({ transcriptPath: transcript }), view, deps(fakeTmux({ capture: screen })));
    const key = a.status === 200 ? a.body.sheet!.key : '';
    expect(claimKey(key)).toBe('t-A');
    await writeFile(transcript, `${call('A', 'date > a.txt')}\n${JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'A', content: 'ok' }] } })}`);
    const r = await answerSession(card({ transcriptPath: transcript }), dialog({ sheet: key, choice: 0, label: 'Yes' }), 'devdesk', deps(fakeTmux({ capture: EMPTY_SCREEN }), { answersDir: answers }));
    expect(r).toMatchObject({ status: 409, body: { code: 'answered', error: 'Already answered in the terminal.', answered: { by: 'terminal' } } });
  });

  it('releases the claim when the answer failed with the dialog still open, so another tap can answer', async () => {
    const stuck = fakeTmux({ capture: DIALOG_SCREEN });
    expect(await answerSession(card(), dialog({ choice: 0, label: 'Yes' }), 'devdesk', deps(stuck, { answersDir: answers }), { timeoutMs: 100 })).toMatchObject({ status: 409, body: { code: 'blocked' } });
    expect(await readClaim(answers, 's1', claimKey(DIALOG_KEY))).toBeUndefined();
    const t = stepping([DIALOG_SCREEN, EMPTY_SCREEN]);
    expect(await answerSession(card(), dialog(), 'devdesk', deps(t, { answersDir: answers }), { timeoutMs: 200 })).toEqual({ status: 200, body: { ok: true } });
  });

  it('answers a dialog with the same key again once the first answer by keys closed it', async () => {
    const first = stepping([DIALOG_SCREEN, EMPTY_SCREEN]);
    expect(await answerSession(card(), dialog(), 'devdesk', deps(first, { answersDir: answers }), { timeoutMs: 200 })).toMatchObject({ status: 200 });
    const again = stepping([DIALOG_SCREEN, EMPTY_SCREEN]);
    expect(await answerSession(card(), dialog(), 'devdesk', deps(again, { answersDir: answers }), { timeoutMs: 200 })).toMatchObject({ status: 200 });
    expect(sendKeys(again)).toEqual([['send-keys', '-t', '%3', '2']]);
  });

  it('asks for the second tap of a risky choice from a page that names its tab; takes it from one that does not', async () => {
    const t = fakeTmux({ capture: RISKY_SCREEN });
    const risky = dialog({ sheet: RISKY_KEY, choice: 1, label: "Yes, and don't ask again for npm test" });
    expect(await answerSession(card(), { ...risky, clientId: TAB }, 'devdesk', deps(t, { answersDir: answers }))).toMatchObject({ status: 400, body: { code: 'bad-request', error: 'Tap again to confirm.' } });
    expect(sendKeys(t)).toEqual([]);
    expect(await readClaim(answers, 's1', claimKey(RISKY_KEY))).toBeUndefined();
    const confirmed = stepping([RISKY_SCREEN, EMPTY_SCREEN]);
    expect(await answerSession(card(), { ...risky, clientId: TAB, confirmed: true }, 'devdesk', deps(confirmed, { answersDir: answers }), { timeoutMs: 200 })).toMatchObject({ status: 200 });
    const old = stepping([RISKY_SCREEN, EMPTY_SCREEN]);
    expect(await answerSession(card(), risky, 'devdesk', deps(old), { timeoutMs: 200 })).toMatchObject({ status: 200 });
    expect(sendKeys(old)).toEqual([['send-keys', '-t', '%3', '2']]);
  });

  it('409 when another process holds the pane (another daemon, the Claude Board), and nothing is pressed', async () => {
    await mkdir(join(answers, 'panes'), { recursive: true });
    await writeFile(`${paneLockBase(answers, 'devdesk', '%3')}.lock`, 'board');
    const t = fakeTmux({ capture: DIALOG_SCREEN });
    expect(await pressKey(card(), 'Escape', 'devdesk', deps(t, { answersDir: answers }))).toMatchObject({ status: 409, body: { code: 'blocked', error: expect.stringMatching(/still answering or typing/) } });
    expect(t.calls).toEqual([]);
  });

  it('says nothing about who answered when the sheet changed for another reason', async () => {
    const t = fakeTmux({ capture: DIALOG_SCREEN });
    expect(await answerSession(card(), dialog({ sheet: 'd::00000000::' }), 'devdesk', deps(t, { answersDir: answers }))).toMatchObject({
      status: 409,
      body: { code: 'blocked', error: expect.stringMatching(/^The question changed/) },
    });
  });
});

describe('answerSession through the answer hook', () => {
  const NONCE = 'feedfacefeedfacefeedfacefeedface';
  const fixture = (name: string) => readFileSync(join(__dirname, 'fixtures', 'screens', `${name}.txt`), 'utf8');
  const BASH = fixture('bash-permission');
  const PLAN = fixture('plan');
  const view = { now: Date.now(), stuckMs: 1, idleMs: 1, unread: new Set<string>(), mode: 'urgency' as const, recentMs: 1, unreadFirst: true, server: 'devdesk' };
  const fast = { timeoutMs: 300, hookPickupMs: 200, hookCloseMs: 400, resultWaitMs: 0 };
  let answers: string;
  let transcript: string;
  let screen: string;
  let lines: string[];
  let log: string[];
  beforeEach(async () => {
    answers = join(tmp, 'answers');
    await mkdir(join(answers, 's1'), { recursive: true, mode: 0o700 });
    transcript = join(tmp, 's1.jsonl');
    log = [];
  });
  const call = (id: string, name: string, input: unknown) => JSON.stringify({ type: 'assistant', version: '2.1.339', message: { content: [{ type: 'tool_use', id, name, input }] } });
  const result = (id: string, content: string, is_error: boolean) => JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error }] } });
  const setTranscript = async (...l: string[]) => {
    lines = l;
    await writeFile(transcript, l.join('\n'));
  };
  /** A pane that shows `screen` (changed by the test's hook), and goes empty after a key when `closesOnKey`. */
  const pane = (closesOnKey = true): FakeTmux => {
    const t = fakeTmux();
    const run = t.run;
    t.run = async (args) => {
      if (args[0] === 'send-keys' && closesOnKey) screen = EMPTY_SCREEN;
      if (args[0] === 'capture-pane') {
        t.calls.push(args);
        return fakeTmux({ capture: screen }).run(args);
      }
      return run(args);
    };
    return t;
  };
  const writeRequest = (over: Record<string, unknown> = {}) =>
    writeFile(
      join(answers, 's1', `${NONCE}.req.json`),
      JSON.stringify({
        v: 1, sessionId: 's1', nonce: NONCE, toolUseId: 'A', toolName: 'Bash', agentId: null, inputKey: null, detail: 'date > when.txt',
        suggestionCount: 0, suggestionRules: [], permissionMode: 'default', claudeVersion: '2.1.339', pid: process.pid, claudePid: process.pid,
        tmuxPane: '%3', createdAt: Date.now() - 1000, deadline: Date.now() + 600_000, ...over,
      }),
      { mode: 0o600 },
    );
  /**
   * Plays the answer hook: once the claim names the request, it settles it as `settles` says (`empty-then-taken`: makes
   * the file and writes it after the daemon's pickup window), then runs `then`. Resolves with the claim it saw.
   */
  const hook = (settles: 'taken' | 'withdrawn' | 'empty-then-taken' | 'never', then: () => Promise<void> | void = () => undefined) =>
    (async () => {
      const end = Date.now() + 3000;
      while (Date.now() < end) {
        const raw = await readFile(join(answers, 's1', 't-A.claim.json'), 'utf8').catch(() => '');
        const c = raw ? (JSON.parse(raw) as { via?: string; nonce?: string; decision?: unknown }) : undefined;
        if (c?.via === 'hook' && c.nonce === NONCE) {
          if (settles === 'taken' || settles === 'withdrawn') await createSettle(answers, 's1', NONCE, settles);
          else if (settles === 'empty-then-taken') {
            await writeFile(join(answers, 's1', `${NONCE}.settle`), '', { flag: 'wx' });
            await new Promise((r) => setTimeout(r, 350));
            await writeFile(join(answers, 's1', `${NONCE}.settle`), 'taken');
          }
          if (settles !== 'withdrawn' && settles !== 'never') await then();
          return c;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      return undefined;
    })();
  const bashKey = async () => {
    screen = BASH;
    await setTranscript(call('A', 'Bash', { command: 'date > when.txt' }));
    const detail = await sessionDetail(card({ transcriptPath: transcript }), view, deps(pane()));
    return detail.status === 200 ? detail.body.sheet!.key : '';
  };
  /** The card while its hook record waits on the main thread's prompt (tool and call not said). */
  const waiting = (over: Partial<SessionCard> = {}) => card({ transcriptPath: transcript, state: 'waiting', waitKind: 'permission', ...over });
  const hookDeps = (t: FakeTmux, over: Partial<ActionDeps> = {}) => deps(t, { answersDir: answers, hookAnswers: true, log: (l) => log.push(l), ...over });

  it('answers through the hook: the claim names the request and its decision, no key is pressed, the claim is done', async () => {
    const key = await bashKey();
    await writeRequest();
    const t = pane();
    const seen = hook('taken', () => {
      screen = EMPTY_SCREEN;
    });
    const r = await answerSession(waiting(), { kind: 'dialog', choice: 0, label: 'Yes', sheet: key }, 'devdesk', hookDeps(t), fast);
    expect(r).toEqual({ status: 200, body: { ok: true } });
    expect(await seen).toMatchObject({ via: 'hook', nonce: NONCE, decision: { behavior: 'allow', kind: 'permission.allow' } });
    expect(sendKeys(t)).toEqual([]);
    expect(await readClaim(answers, 's1', 't-A')).toMatchObject({ state: 'done', via: 'hook' });
    expect(log).toEqual(['answer s1 via hook']);
  });

  it('withdraws and presses the keys when the hook does not take it in time; the claim then says keys', async () => {
    const key = await bashKey();
    await writeRequest();
    const t = pane();
    const r = await answerSession(waiting(), { kind: 'dialog', choice: 3, label: 'No', sheet: key }, 'devdesk', hookDeps(t), fast);
    expect(r).toEqual({ status: 200, body: { ok: true } });
    expect(readFileSync(join(answers, 's1', `${NONCE}.settle`), 'utf8')).toBe('withdrawn');
    expect(sendKeys(t)).toEqual([['send-keys', '-t', '%3', '4']]);
    const c = await readClaim(answers, 's1', 't-A');
    expect(c).toMatchObject({ state: 'done', via: 'keys' });
    expect(c).not.toHaveProperty('decision');
    expect(log).toEqual(['answer s1 via hook->keys']);
  });

  it('goes down the taken branch when the hook made the settle file before the withdraw', async () => {
    const key = await bashKey();
    await writeRequest();
    const t = pane();
    const seen = hook('empty-then-taken', () => {
      screen = EMPTY_SCREEN;
    });
    const r = await answerSession(waiting(), { kind: 'dialog', choice: 0, label: 'Yes', sheet: key }, 'devdesk', hookDeps(t), fast);
    await seen;
    expect(r).toEqual({ status: 200, body: { ok: true } });
    expect(sendKeys(t)).toEqual([]);
    expect(readFileSync(join(answers, 's1', `${NONCE}.settle`), 'utf8')).toBe('taken');
  });

  it('presses the keys when the hook refused the decision (withdrawn)', async () => {
    const key = await bashKey();
    await writeRequest();
    const t = pane();
    const seen = hook('withdrawn');
    const r = await answerSession(waiting(), { kind: 'dialog', choice: 0, label: 'Yes', sheet: key }, 'devdesk', hookDeps(t), fast);
    await seen;
    expect(r).toEqual({ status: 200, body: { ok: true } });
    expect(sendKeys(t)).toEqual([['send-keys', '-t', '%3', '1']]);
  });

  it('409 and the claim released when the hook took it but the dialog stays open; no keys after that', async () => {
    const key = await bashKey();
    await writeRequest();
    const t = pane();
    const seen = hook('taken');
    const r = await answerSession(waiting(), { kind: 'dialog', choice: 0, label: 'Yes', sheet: key }, 'devdesk', hookDeps(t), fast);
    await seen;
    expect(r).toMatchObject({ status: 409, body: { code: 'blocked', error: 'Claude did not take the answer; finish on the Screen tab.' } });
    expect(sendKeys(t)).toEqual([]);
    expect(await readClaim(answers, 's1', 't-A')).toBeUndefined();
  });

  const planKey = async () => {
    screen = PLAN;
    await setTranscript(call('A', 'ExitPlanMode', { plan: '# Plan: add greet.txt' }));
    const detail = await sessionDetail(card({ transcriptPath: transcript }), view, deps(pane()));
    return detail.status === 200 ? detail.body.sheet!.key : '';
  };

  it("409 when the hook's answer closed the plan but the transcript says it was not taken", async () => {
    const key = await planKey();
    await writeRequest({ toolName: 'ExitPlanMode', detail: '# Plan: add greet.txt' });
    const t = pane();
    const seen = hook('taken', async () => {
      screen = EMPTY_SCREEN;
      await setTranscript(...lines, result('A', "The user doesn't want to proceed with this tool use. User rejected tool use", true));
    });
    const r = await answerSession(waiting(), { kind: 'plan', tool: 'A', choice: 1, label: 'Yes, manually approve edits', sheet: key }, 'devdesk', hookDeps(t), { ...fast, resultWaitMs: 500 });
    expect(await seen).toMatchObject({ decision: { behavior: 'allow', kind: 'plan.approve', setMode: 'default' } });
    expect(r).toMatchObject({ status: 409, body: { code: 'blocked', error: expect.stringMatching(/^Claude did not take the answer: Plan not approved/) } });
    expect(await readClaim(answers, 's1', 't-A')).toBeUndefined();
  });

  it("sends a plan's feedback through the hook as a deny that reads as the user's words", async () => {
    const key = await planKey();
    await writeRequest({ toolName: 'ExitPlanMode', detail: '# Plan: add greet.txt' });
    const t = pane();
    const seen = hook('taken', async () => {
      screen = EMPTY_SCREEN;
      await setTranscript(...lines, result('A', planFeedbackMessage('use beta'), true));
    });
    const req: AnswerRequest = { kind: 'plan', tool: 'A', choice: 2, label: 'Tell Claude what to change', text: 'use beta', sheet: key };
    expect(await answerSession(waiting(), req, 'devdesk', hookDeps(t), { ...fast, resultWaitMs: 500 })).toEqual({ status: 200, body: { ok: true } });
    expect(await seen).toMatchObject({ decision: { behavior: 'deny', kind: 'plan.feedback', message: planFeedbackMessage('use beta') } });
    expect(sendKeys(t)).toEqual([]);
  });

  /** The sheet's key for Claude Code 2.1.340's questions `questions` (call A) on screen `name` (test/web/fixtures/screens). */
  const askKey = async (name: string, questions: unknown[]) => {
    screen = fixture(name);
    await setTranscript(call('A', 'AskUserQuestion', { questions }));
    const detail = await sessionDetail(card({ transcriptPath: transcript }), view, deps(pane()));
    return detail.status === 200 ? detail.body.sheet : undefined;
  };
  const SIZE = [
    { question: 'What size would you like?', header: 'Size', multiSelect: false, options: [{ label: 'Small' }, { label: 'Large' }] },
    { question: 'Which toppings would you like?', header: 'Toppings', multiSelect: true, options: [{ label: 'Cheese' }, { label: 'Olives' }, { label: 'Basil' }] },
  ];
  const PET = [{ question: 'Which pet do you prefer?', header: 'Pet', multiSelect: false, options: [{ label: 'Cat' }, { label: 'Dog' }] }];
  const answered = (answers: Record<string, string>) =>
    JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'A', content: 'User has answered your questions.' }] }, toolUseResult: { answers } });

  it("answers 2.1.340's questions through the hook: every question's picks, a multi-select's joined, no key pressed", async () => {
    const sheet = await askKey('ask340-two-start', SIZE);
    expect(sheet).toMatchObject({ kind: 'question', tool: 'A', noChat: true });
    await writeRequest({ toolName: 'AskUserQuestion', detail: 'What size would you like?' });
    const t = pane();
    const want = { 'What size would you like?': 'Large', 'Which toppings would you like?': 'Cheese, Basil' };
    const seen = hook('taken', async () => {
      screen = EMPTY_SCREEN;
      await setTranscript(...lines, answered(want));
    });
    const req: AnswerRequest = { kind: 'question', tool: 'A', answers: [{ choices: [1] }, { choices: [2, 0] }], sheet: sheet!.key };
    expect(await answerSession(waiting(), req, 'devdesk', hookDeps(t), { ...fast, resultWaitMs: 500 })).toEqual({ status: 200, body: { ok: true } });
    expect(await seen).toMatchObject({ via: 'hook', decision: { behavior: 'allow', kind: 'question.choice', answers: want } });
    expect(sendKeys(t)).toEqual([]);
    expect(log).toEqual(['answer s1 via hook']);
  });

  it("answers a 2.1.340 question with your own text through the hook, also while the cursor is on Type something else", async () => {
    const sheet = await askKey('ask340-one-text-cursor', PET);
    expect(sheet).toMatchObject({ kind: 'question', tool: 'A' });
    await writeRequest({ toolName: 'AskUserQuestion', detail: 'Which pet do you prefer?' });
    const t = pane();
    const seen = hook('taken', async () => {
      screen = EMPTY_SCREEN;
      await setTranscript(...lines, answered({ 'Which pet do you prefer?': 'a parrot' }));
    });
    const req: AnswerRequest = { kind: 'question', tool: 'A', answers: [{ choices: [], text: 'a parrot' }], sheet: sheet!.key };
    expect(await answerSession(waiting(), req, 'devdesk', hookDeps(t), { ...fast, resultWaitMs: 500 })).toEqual({ status: 200, body: { ok: true } });
    expect(await seen).toMatchObject({ decision: { behavior: 'allow', kind: 'question.text', answers: { 'Which pet do you prefer?': 'a parrot' } } });
    expect(sendKeys(t)).toEqual([]);
  });

  it('answers a 2.1.340 question by keys when the hook does not take it', async () => {
    const sheet = await askKey('ask340-one-start', PET);
    await writeRequest({ toolName: 'AskUserQuestion', detail: 'Which pet do you prefer?' });
    const t = pane();
    const req: AnswerRequest = { kind: 'question', tool: 'A', answers: [{ choices: [1] }], sheet: sheet!.key };
    expect(await answerSession(waiting(), req, 'devdesk', hookDeps(t), fast)).toEqual({ status: 200, body: { ok: true } });
    expect(readFileSync(join(answers, 's1', `${NONCE}.settle`), 'utf8')).toBe('withdrawn');
    expect(sendKeys(t)).toEqual([['send-keys', '-t', '%3', '2']]);
    expect(log).toEqual(['answer s1 via hook->keys']);
  });

  it('presses keys, with a request waiting, for an answer the hook cannot give, and always with answer hooks off', async () => {
    const key = await bashKey();
    await writeRequest();
    // "Yes, and always allow access to …": no rule the hook received shows in it.
    const always = { kind: 'dialog' as const, choice: 1, label: parseDialog(BASH)!.options[1].label, sheet: key, confirmed: true as const };
    const t = pane();
    expect(await answerSession(waiting(), always, 'devdesk', hookDeps(t), fast)).toEqual({ status: 200, body: { ok: true } });
    expect(sendKeys(t)).toEqual([['send-keys', '-t', '%3', '2']]);
    expect(await readClaim(answers, 's1', 't-A')).toMatchObject({ via: 'keys' });
    expect(log).toEqual(['answer s1 via keys']);
    screen = BASH;
    const off = pane();
    expect(await answerSession(waiting(), { kind: 'dialog', choice: 0, label: 'Yes', sheet: key }, 'devdesk', hookDeps(off, { hookAnswers: false }), fast)).toEqual({
      status: 200,
      body: { ok: true },
    });
    expect(sendKeys(off)).toEqual([['send-keys', '-t', '%3', '1']]);
    expect(await readdir(join(answers, 's1'))).not.toContain(`${NONCE}.settle`);
  });

  it("presses keys when the record's newest wait is another prompt's: a request left from one answered in the terminal is not taken", async () => {
    const key = await bashKey();
    // The hook of a prompt answered in the terminal still waits while its command runs; a subagent asks the same.
    await writeRequest({ toolUseId: null });
    const t = pane();
    const r = await answerSession(waiting({ waitToolName: 'Bash', waitAgentId: 'agent1' }), { kind: 'dialog', choice: 0, label: 'Yes', sheet: key }, 'devdesk', hookDeps(t), fast);
    expect(r).toEqual({ status: 200, body: { ok: true } });
    expect(sendKeys(t)).toEqual([['send-keys', '-t', '%3', '1']]);
    expect(await readClaim(answers, 's1', 't-A')).toMatchObject({ via: 'keys' });
    expect(await readdir(join(answers, 's1'))).not.toContain(`${NONCE}.settle`);
    expect(log).toEqual(['answer s1 via keys']);
    // The same request with the record's newest wait its own goes through the hook.
    screen = BASH;
    const seen = hook('taken', () => {
      screen = EMPTY_SCREEN;
    });
    await rm(join(answers, 's1', 't-A.claim.json'), { force: true });
    expect(await answerSession(waiting({ waitToolName: 'Bash' }), { kind: 'dialog', choice: 0, label: 'Yes', sheet: key }, 'devdesk', hookDeps(pane()), fast)).toEqual({ status: 200, body: { ok: true } });
    expect(await seen).toMatchObject({ via: 'hook', nonce: NONCE });
  });
});

describe('answeredElsewhere', () => {
  const call = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'A', name: 'Bash', input: { command: 'ls' } }] } });
  const result = JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'A', content: 'ok' }] } });
  const req: AnswerRequest = { kind: 'dialog', choice: 0, label: 'Yes', sheet: 'd:A:1:A:' };
  it('reads the terminal from the transcript, without an answers folder too', async () => {
    expect(await answeredElsewhere(card(), req, undefined, [call, result], undefined, 7)).toEqual({ by: 'terminal', at: 7 });
    expect(await answeredElsewhere(card(), req, undefined, [call], undefined)).toBeUndefined();
    // The same call is still asked about.
    expect(await answeredElsewhere(card(), req, { kind: 'dialog', key: 'd:A:2:A:', title: 'x', body: [], options: [] }, [result], undefined)).toBeUndefined();
    expect(await answeredElsewhere(card(), req, undefined, [], undefined)).toBeUndefined();
  });
});

describe('endSession', () => {
  it("kills the session's tmux session on its server, as End in the Claude view does", async () => {
    const t = fakeTmux();
    const d = deps(t);
    expect(await endSession(card({ tmuxServer: 'uxlab' }), 'uxlab', d)).toEqual({ status: 200, body: { ok: true } });
    expect(t.calls).toEqual([['kill-session', '-t', '=cc-main']]);
    expect(d.servers).toEqual(['uxlab']);
  });

  it('refuses a parked session and one outside tmux, and says when it is gone already', async () => {
    const t = fakeTmux({ fail: { 'kill-session': "can't find session: cc-main" } });
    expect(await endSession(card({ state: 'parked' }), 'devdesk', deps(t))).toMatchObject({ status: 409 });
    expect(await endSession(card({ tmuxSession: undefined }), 'devdesk', deps(t))).toMatchObject({ status: 409 });
    expect(t.calls).toEqual([]);
    expect(await endSession(card(), 'devdesk', deps(t))).toMatchObject({ status: 410 });
    expect(await endSession(card(), 'devdesk', deps(fakeTmux({ fail: { 'kill-session': 'permission denied' } })))).toMatchObject({ status: 502 });
  });
});

describe('sessionDetail', () => {
  const o = { now: Date.now(), stuckMs: 600_000, idleMs: 30 * 60_000, unread: new Set<string>(), mode: 'urgency' as const, recentMs: 900_000, unreadFirst: true, server: 'devdesk' };

  it('gives the turns, the screen and the prompt state', async () => {
    const transcript = join(tmp, 's1.jsonl');
    await writeFile(
      transcript,
      [
        JSON.stringify({ type: 'user', message: { content: 'fix <b>it</b>' } }),
        JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Done.' }] } }),
      ].join('\n'),
    );
    const t = fakeTmux({ capture: `\x1b[31m<script>x</script>\x1b[0m\n${EMPTY_SCREEN}` });
    const r = await sessionDetail(card({ transcriptPath: transcript }), o, deps(t));
    expect(r.status).toBe(200);
    if (r.status !== 200) return;
    expect(r.body.card).toMatchObject({ id: 's1', title: 'Fix it' });
    expect(r.body.turns).toEqual([
      { kind: 'user', text: 'fix <b>it</b>' },
      { kind: 'assistant', text: 'Done.' },
    ]);
    expect(r.body.screen[0]).toEqual([{ text: '<script>x</script>', fg: 1 }]);
    expect(r.body.prompt).toEqual({ empty: true, dialog: false, working: false, inMode: false, exited: false });
    expect(r.body.ended).toBe(false);
    expect(r.body.sheet).toBeUndefined();
    expect(r.body.mode).toBe('auto');
    expect(r.body.meta).toBeUndefined();
  });

  it('gives the model, effort and context the transcript and the status line tell', async () => {
    const transcript = join(tmp, 's1.jsonl');
    await writeFile(
      transcript,
      [
        JSON.stringify({ type: 'api-request', querySource: 'repl_main_thread', params: { model: 'claude-opus-5-5', output_config: { effort: 'high' } } }),
        JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-5-5', usage: { input_tokens: 10, cache_read_input_tokens: 990 }, content: [{ type: 'text', text: 'Done.' }] } }),
      ].join('\n'),
    );
    const r = await sessionDetail(card({ transcriptPath: transcript }), o, deps(fakeTmux({ capture: `${EMPTY_SCREEN}\n  Opus | Context: 12%` })));
    expect(r).toMatchObject({ status: 200, body: { meta: { model: 'Opus 5.5', effort: 'high', contextTokens: 1000, contextPct: 12 } } });
  });

  it('gives the answer sheet of an open dialog, with the tool call it asks about from the transcript', async () => {
    const transcript = join(tmp, 's1.jsonl');
    await writeFile(transcript, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'rm -rf build' } }] } }));
    const screen = DIALOG_SCREEN.replace(' Do you want', ' Bash command\n rm -rf build\n Do you want');
    const r = await sessionDetail(card({ transcriptPath: transcript }), o, deps(fakeTmux({ capture: screen })));
    expect(r).toMatchObject({
      status: 200,
      body: { prompt: { dialog: true }, sheet: { kind: 'dialog', title: 'Bash command', prompt: 'Do you want to run this command?', options: [{ label: 'Yes' }, { label: 'No' }], call: { name: 'Bash', arg: 'rm -rf build' } } },
    });
  });

  it("takes the dialog's call from the hook record, and the mode from the hooks while the dialog covers the status line", async () => {
    const transcript = join(tmp, 's1.jsonl');
    const call = (id: string, command: string) => ({ type: 'tool_use', id, name: 'Bash', input: { command } });
    await writeFile(transcript, JSON.stringify({ type: 'assistant', message: { content: [call('t1', 'rm -rf build'), call('t2', 'ls')] } }));
    const screen = DIALOG_SCREEN.replace(' Do you want', ' Bash command\n rm -rf build\n Do you want');
    const hooked = card({ transcriptPath: transcript, state: 'waiting', waitToolUseId: 't1', permissionMode: 'acceptEdits' });
    const r = await sessionDetail(hooked, o, deps(fakeTmux({ capture: screen })));
    expect(r).toMatchObject({
      status: 200,
      body: {
        prompt: { dialog: true },
        sheet: { kind: 'dialog', call: { arg: 'rm -rf build' }, options: [{ label: 'Yes', kind: 'allow_once', optionId: 'o0' }, { label: 'No', kind: 'reject_once', optionId: 'o1' }] },
        mode: 'acceptEdits',
        modeFrom: 'hook',
      },
    });
    // With the status line showing, the screen's mode wins (Shift+Tab fires no hook).
    const shown = await sessionDetail(hooked, o, deps(fakeTmux({ capture: EMPTY_SCREEN })));
    expect(shown).toMatchObject({ status: 200, body: { mode: 'auto', modeFrom: 'screen' } });
    // Neither says: no mode.
    const none = await sessionDetail(card({ transcriptPath: transcript }), o, deps(fakeTmux({ capture: screen })));
    expect(none.status === 200 && [none.body.mode, none.body.modeFrom]).toEqual([undefined, undefined]);
    expect(none.status === 200 && none.body.sheet?.kind === 'dialog' && none.body.sheet.call).toMatchObject({ arg: 'rm -rf build' });
  });

  it('reads no dialog off a session starting up but a known one (its trust dialog), and says it starts', async () => {
    // Claude's welcome screen, before its prompt box shows: a numbered list of its own, no dialog.
    const welcome = [' ▐▛███▜▌   Claude Code v2.1.337', '─'.repeat(40), ' Tips for getting started', ' 1. Run /init to create a CLAUDE.md file', ' 2. Ask Claude questions about your code'].join('\n');
    const starting = card({ state: 'unknown', startedAt: o.now - 2000 });
    const r = await sessionDetail(starting, o, deps(fakeTmux({ capture: welcome })));
    expect(r).toMatchObject({ status: 200, body: { prompt: { dialog: false }, card: { starting: true, label: 'STARTING…' } } });
    expect(r.status === 200 && (r.body.sheet ?? r.body.choices)).toBeUndefined();
    // The same screen once it has run a while: the keys, as before.
    const later = await sessionDetail(card({ state: 'unknown', startedAt: o.now - 60_000 }), o, deps(fakeTmux({ capture: welcome })));
    expect(later).toMatchObject({ status: 200, body: { prompt: { dialog: true }, choices: 2 } });
    expect(later.status === 200 && later.body.card.starting).toBeUndefined();
    // The trust dialog is known for sure: it shows while starting up.
    const trust = ['─'.repeat(40), ' Accessing workspace:', ' /w', ' Do you trust the files in this folder?', ' ❯ 1. Yes, I trust this folder', '   2. No, exit'].join('\n');
    expect(await sessionDetail(starting, o, deps(fakeTmux({ capture: trust })))).toMatchObject({ status: 200, body: { prompt: { dialog: true }, sheet: { kind: 'dialog' } } });
  });

  it("gives Claude's spinner as the turn's progress, and no progress at an idle prompt", async () => {
    const spinner = `✻ Cogitating… (1m 12s · ↓ 3.4k tokens · esc to interrupt)\n\n${EMPTY_SCREEN}`;
    const r = await sessionDetail(card({ state: 'working' }), o, deps(fakeTmux({ capture: spinner })));
    expect(r).toMatchObject({ status: 200, body: { progress: { verb: 'Cogitating', seconds: 72, tokens: '↓ 3.4k tokens' } } });
    const idle = await sessionDetail(card(), o, deps(fakeTmux({ capture: EMPTY_SCREEN })));
    expect(idle.status === 200 && idle.body.progress).toBeUndefined();
  });

  it("shows the keys when Claude's own report says a dialog is open", async () => {
    const d = deps(fakeTmux({ capture: EMPTY_SCREEN }), { programStatus: async () => ({ state: 'blocked', kind: 'permission', at: Date.now(), pid: 101 }) });
    const r = await sessionDetail(card(), o, d);
    expect(r).toMatchObject({ status: 200, body: { prompt: { empty: false, dialog: true, working: false } } });
  });

  it('is ended when the pane is gone', async () => {
    const t = fakeTmux({ fail: { 'capture-pane': "can't find pane: %3" } });
    const r = await sessionDetail(card(), o, deps(t));
    expect(r).toMatchObject({ status: 200, body: { ended: true, screen: [] } });
  });

  it('is ended when Claude exited', async () => {
    const d = deps(fakeTmux(), { listProcesses: async () => processTable([[100, 1, 'zsh']]) });
    expect(await sessionDetail(card(), o, d)).toMatchObject({ status: 200, body: { ended: true } });
  });

  it('reads further back when tool output leaves too few messages at the end, up to a limit', async () => {
    const transcript = join(tmp, 'big.jsonl');
    const lines = [
      JSON.stringify({ type: 'user', message: { content: 'take a screenshot' } }),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Taking it.' }] } }),
      // A screenshot's result, longer than the first read: without reading further back, nothing is said.
      JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: 'x'.repeat(300_000) }] } }),
    ];
    await writeFile(transcript, lines.join('\n'));
    expect(await detailTurns(transcript)).toEqual([
      { kind: 'user', text: 'take a screenshot' },
      { kind: 'assistant', text: 'Taking it.' },
    ]);
    // Past DETAIL_MAX_TAIL_BYTES of tool output, it stops looking.
    const huge = join(tmp, 'huge.jsonl');
    const result = JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: 'y'.repeat(DETAIL_MAX_TAIL_BYTES) }] } });
    await writeFile(huge, [lines[0], result].join('\n'));
    expect(await detailTurns(huge)).toEqual([]);
  });

  it('has no turns without a transcript', async () => {
    const r = await sessionDetail(card({ transcriptPath: join(tmp, 'missing.jsonl') }), o, deps(fakeTmux()));
    expect(r).toMatchObject({ status: 200, body: { turns: [] } });
  });

  it('gives 502 for another tmux error', async () => {
    expect(await sessionDetail(card(), o, deps(fakeTmux({ fail: { 'capture-pane': 'boom' } })))).toMatchObject({ status: 502 });
  });
});

describe('resumeSession', () => {
  const ID = '5b64cc7e-8a2f-46ed-8802-5f2e4827ce72';
  const features: Feature[] = [{ name: 'main', dir: '/w', isMain: true, packages: [] }];
  const cfg: Pick<DaemonConfig, 'tmux' | 'claude'> = {
    tmux: { bin: 'tmux', server: 'devdesk', options: [], env: {} },
    claude: {
      path: 'claude',
      modeArgs: '--permission-mode auto',
      env: {},
      ambientConfigDir: '/home/me/.claude',
      accounts: [
        { name: 'default', configDir: '/home/me/.claude', ambient: true, env: {} },
        { name: 'work', configDir: '/home/me/.claude-work', ambient: false, env: {} },
      ],
    },
  };
  const parked = (over: Partial<SessionCard> = {}): SessionCard =>
    card({ id: ID, sessionId: ID, state: 'parked', tmuxSession: undefined, tmuxPane: undefined, tmuxServer: undefined, ...over });
  const ctx = (over: Partial<ResumeContext> = {}): ResumeContext => ({
    cards: [],
    registry: [],
    existing: [],
    features,
    exists: () => true,
    alive: () => false,
    ...over,
  });

  it('runs claude --resume again in the pane Claude exited to', async () => {
    const t = fakeTmux();
    const r = await resumeSession(parked({ tmuxSession: 'cc-main', tmuxPane: '%3', tmuxServer: 'devdesk' }), ctx(), cfg, deps(t));
    expect(r).toEqual({ status: 201, body: { id: ID } });
    expect(t.calls).toEqual([['respawn-pane', '-k', '-t', '%3', '-c', '/w', `claude --permission-mode auto --resume ${ID}; exec $SHELL -l`]]);
  });

  it('goes back to its former tmux session when free, else a new one named after its worktree', async () => {
    const back = fakeTmux();
    await resumeSession(parked({ formerTmuxSession: 'cc-main-3', formerTmuxServer: 'devdesk' }), ctx({ existing: ['cc-main'] }), cfg, deps(back));
    expect(newSession(back).slice(0, 6)).toEqual(['new-session', '-d', '-s', 'cc-main-3', '-c', '/w']);
    const taken = fakeTmux();
    await resumeSession(parked({ formerTmuxSession: 'cc-main-3', formerTmuxServer: 'devdesk' }), ctx({ existing: ['cc-main', 'cc-main-3'] }), cfg, deps(taken));
    expect(newSession(taken).slice(0, 6)).toEqual(['new-session', '-d', '-s', 'cc-main-2', '-c', '/w']);
  });

  it('resumes in the Claude account its transcript is in', async () => {
    const t = fakeTmux();
    await resumeSession(parked({ transcriptPath: `/home/me/.claude-work/projects/-w/${ID}.jsonl` }), ctx(), cfg, deps(t));
    expect(newSession(t).join(' ')).toContain(`export CLAUDE_CONFIG_DIR='/home/me/.claude-work'; claude --permission-mode auto --resume ${ID}`);
  });

  it("keeps the default account's environment when the config names no accounts", async () => {
    const t = fakeTmux();
    const bare = { ...cfg, claude: { path: 'claude', modeArgs: '--permission-mode auto', env: {} } };
    await resumeSession(parked({ transcriptPath: `/home/me/.claude/projects/-w/${ID}.jsonl` }), ctx(), bare, deps(t));
    expect(newSession(t).join(' ')).not.toContain('CLAUDE_CONFIG_DIR');
  });

  it('sets no CLAUDE_CONFIG_DIR for a session in Claude\'s own directory', async () => {
    const t = fakeTmux();
    await resumeSession(parked({ transcriptPath: `/home/me/.claude/projects/-w/${ID}.jsonl` }), ctx(), cfg, deps(t));
    expect(newSession(t).join(' ')).not.toContain('CLAUDE_CONFIG_DIR');
  });

  it('opens the running copy instead of resuming twice, and refuses one running outside tmux', async () => {
    const t = fakeTmux();
    const running = card({ id: ID, sessionId: ID, state: 'idle', pid: 42 });
    expect(await resumeSession(parked(), ctx({ cards: [running] }), cfg, deps(t))).toEqual({ status: 200, body: { id: ID } });
    const elsewhere = await resumeSession(parked(), ctx({ registry: [{ sessionId: ID, pid: 77 } as never], alive: (p) => p === 77 }), cfg, deps(t));
    expect(elsewhere).toMatchObject({ status: 409 });
    expect(t.calls).toEqual([]);
  });

  it('refuses an unknown conversation or a folder that is gone, and gives a running card its own id', async () => {
    const t = fakeTmux();
    expect(await resumeSession(parked({ sessionId: undefined }), ctx(), cfg, deps(t))).toMatchObject({ status: 400 });
    expect(await resumeSession(parked(), ctx({ exists: () => false }), cfg, deps(t))).toMatchObject({ status: 409 });
    expect(await resumeSession(card(), ctx(), cfg, deps(t))).toEqual({ status: 200, body: { id: 's1' } });
    expect(t.calls).toEqual([]);
  });
});

describe('readPlan', () => {
  const plan = (path: string) => [{ id: 'p', name: 'ExitPlanMode', input: { plan: 'old', planFilePath: path } }];

  it('reads a plan file in the plans folder of a Claude config directory', async () => {
    const dir = join(tmp, '.claude');
    await mkdir(join(dir, 'plans'), { recursive: true });
    await writeFile(join(dir, 'plans', 'tidy.md'), '# Plan');
    expect(await readPlan(plan(join(dir, 'plans', 'tidy.md')), [dir])).toBe('# Plan');
  });

  it('refuses relative paths, other folders, .. and not .md, links out of the folder, FIFOs, and files over the limit', async () => {
    const dir = join(tmp, '.claude');
    const plans = join(dir, 'plans');
    await mkdir(plans, { recursive: true });
    const elsewhere = join(tmp, 'etc', '.claude', 'plans');
    await mkdir(elsewhere, { recursive: true });
    await writeFile(join(elsewhere, 'x.md'), 'secret');
    await writeFile(join(tmp, 'secret.md'), 'secret');
    await symlink(join(tmp, 'secret.md'), join(plans, 'link.md'));
    execFileSync('mkfifo', [join(plans, 'fifo.md')]);
    await writeFile(join(plans, 'big.md'), 'x'.repeat(PLAN_MAX_BYTES + 1));
    await writeFile(join(plans, '..md'), 'dots');
    for (const p of ['.claude/plans/tidy.md', join(elsewhere, 'x.md'), join(plans, '..', '..', 'secret.md'), join(plans, 'link.md'), join(plans, 'fifo.md'), join(plans, 'big.md'), join(plans, 'nope.txt')]) {
      expect(await readPlan(plan(p), [dir]), p).toBeUndefined();
    }
  });
});
