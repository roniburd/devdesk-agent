// The daemon's side of the answer hook (core/web/hookAnswer.ts): parsing its requests, matching one to the open sheet,
// and the decision each tap on a sheet makes.
import { describe, expect, it } from 'vitest';
import { HOOK_ANSWER_SINCE } from '../../src/core/answerHook';
import { parseDialog } from '../../src/core/web/dialogScreen';
import { DECLINE_MESSAGE, hookDecision, type HookRequest, matchRequest, parseHookRequest, type RecordWait, planFeedbackMessage, planRowMode } from '../../src/core/web/hookAnswer';
import { answerText } from '../../src/core/web/answerSheet';
import type { AnswerRequest, AnswerSheet, SheetQuestion } from '../../src/core/web/types';
import { DIALOG_SCREEN } from './fakes';

const NONCE = '0123456789abcdef0123456789abcdef';

const raw = (over: Record<string, unknown> = {}) => ({
  v: 1,
  sessionId: 's1',
  nonce: NONCE,
  toolUseId: 'A',
  toolName: 'Bash',
  agentId: null,
  inputKey: '0123456789abcdef',
  detail: 'rm -rf build',
  suggestionCount: 0,
  suggestionRules: [],
  permissionMode: 'default',
  claudeVersion: '2.1.339',
  pid: 4242,
  claudePid: 4240,
  tmuxPane: '%3',
  createdAt: 1_000,
  deadline: 1_771_000,
  ...over,
});
const request = (over: Record<string, unknown> = {}): HookRequest => parseHookRequest(JSON.stringify(raw(over)))!;

const bashScreen = (command: string, rows = ['Yes', 'No']) =>
  [DIALOG_SCREEN.split('\n')[0], ' Bash command', ` ${command}`, ' Do you want to proceed?', ...rows.map((r, i) => `${i ? '  ' : ' ❯'} ${i + 1}. ${r}`)].join('\n');
const bashDialog = (command = 'rm -rf build', rows?: string[]) => parseDialog(bashScreen(command, rows))!;

const dialogSheet = (labels: string[], over: Partial<Extract<AnswerSheet, { kind: 'dialog' }>> = {}): Extract<AnswerSheet, { kind: 'dialog' }> => ({
  kind: 'dialog',
  key: 'd:A:00000000:A:',
  title: 'Bash command',
  body: [],
  options: labels.map((label) => ({ label })),
  call: { name: 'Bash', arg: 'rm -rf build' },
  ...over,
});
const dialogReq = (sheet: AnswerSheet, choice: number): AnswerRequest => ({ kind: 'dialog', choice, label: (sheet as { options: { label: string }[] }).options[choice].label, sheet: sheet.key });

const QUESTIONS: SheetQuestion[] = [
  { question: 'Which language?', header: 'Language', multiSelect: false, options: [{ label: 'English' }, { label: 'Spanish' }] },
  { question: 'Which toppings?', header: 'Toppings', multiSelect: true, options: [{ label: 'Cheese' }, { label: 'Ham' }, { label: 'Olives' }] },
];
const questionSheet: AnswerSheet = { kind: 'question', key: 'q:Q:1:Q:', tool: 'Q', questions: QUESTIONS };
const PLAN_ROWS = ['Yes, and use auto mode', 'Yes, accept edits', 'Yes, manually approve edits', 'Yes, clear context and use auto mode', 'Yes, and bypass permissions', 'Tell Claude what to change'];
const planSheet: Extract<AnswerSheet, { kind: 'plan' }> = { kind: 'plan', key: 'p:P:1:2:P:', tool: 'P', plan: '# Add a file\nThen more.', options: PLAN_ROWS.map((label) => ({ label })), feedback: 5 };
const planReq = (choice: number, text?: string): AnswerRequest => ({ kind: 'plan', tool: 'P', choice, label: PLAN_ROWS[choice], sheet: planSheet.key, ...(text !== undefined ? { text } : {}) });

describe('parseHookRequest', () => {
  it('reads a request as the hook writes it, with its tool call', () => {
    const r = request();
    expect(r).toMatchObject({ nonce: NONCE, toolUseId: 'A', toolName: 'Bash', detail: 'rm -rf build', claudeVersion: '2.1.339' });
    expect(r.toolCall).toMatchObject({ toolCallId: 'A', kind: 'execute', status: 'pending' });
    expect(request({ toolUseId: null }).toolCall.toolCallId).toBe(`request-${NONCE}`);
  });

  it('refuses anything else: a field missing or of another type, ids unfit for a file name, sizes past the hook limits', () => {
    expect(parseHookRequest('not json')).toBeUndefined();
    expect(parseHookRequest('[]')).toBeUndefined();
    for (const over of [
      { v: 2 },
      { sessionId: '../x' },
      { nonce: 'abc' },
      { toolUseId: 'a/b' },
      { toolUseId: undefined },
      { toolName: 7 },
      { detail: 'x'.repeat(401) },
      { suggestionCount: -1 },
      { suggestionRules: Array(9).fill('') },
      { suggestionRules: [3] },
      { claudeVersion: 'latest' },
      { pid: 0 },
      { claudePid: 'x' },
      { createdAt: 1.5 },
      { deadline: undefined },
    ]) {
      expect(parseHookRequest(JSON.stringify(raw(over))), JSON.stringify(over)).toBeUndefined();
    }
  });
});

describe('matchRequest', () => {
  const sheet = dialogSheet(['Yes', 'No']);
  /** The record's newest wait: the main thread's, by default with no tool or call known. */
  const match = (s: AnswerSheet, d: ReturnType<typeof bashDialog>, rs: HookRequest[], w: RecordWait | undefined = {}) => matchRequest(s, d, rs, w);
  it('takes the request linked to the sheet tool call', () => {
    const linked = request({ detail: 'something else' });
    expect(match(sheet, bashDialog(), [request({ toolUseId: 'B', nonce: 'b'.repeat(32) }), linked])).toBe(linked);
    // Linked, but from another tool: not this prompt.
    expect(match(sheet, bashDialog(), [request({ toolName: 'Write' })])).toBeUndefined();
  });

  it('takes the single unlinked request from the same tool that the screen names (dialogIsAbout)', () => {
    const about = request({ toolUseId: null });
    expect(match(sheet, bashDialog(), [about])).toBe(about);
    expect(match(sheet, bashDialog(), [request({ toolUseId: null, detail: 'ls -la' })])).toBeUndefined();
    expect(match(sheet, bashDialog(), [request({ toolUseId: null, toolName: 'WebFetch' })])).toBeUndefined();
  });

  it('takes none when two unlinked requests fit, or one is linked to another call', () => {
    expect(match(sheet, bashDialog(), [request({ toolUseId: null }), request({ toolUseId: null, nonce: 'c'.repeat(32) })])).toBeUndefined();
    expect(match(sheet, bashDialog(), [request({ toolUseId: 'B' })])).toBeUndefined();
  });

  it('matches questions and plans by their first line; a dialog about no call matches nothing', () => {
    const q = request({ toolUseId: null, toolName: 'AskUserQuestion', detail: 'Which language?' });
    expect(match(questionSheet, bashDialog(), [q])).toBe(q);
    expect(match(questionSheet, bashDialog(), [request({ toolUseId: null, toolName: 'AskUserQuestion', detail: 'Which day?' })])).toBeUndefined();
    const p = request({ toolUseId: null, toolName: 'ExitPlanMode', detail: '# Add a file' });
    expect(match(planSheet, bashDialog(), [p])).toBe(p);
    const { call: _call, ...noCall } = sheet;
    expect(match({ ...noCall, key: 'd::00000000::' }, bashDialog(), [request()])).toBeUndefined();
  });

  it("takes only a request about the record's newest wait, and none when the record waits on nothing", () => {
    const about = request({ toolUseId: null });
    expect(matchRequest(sheet, bashDialog(), [about], undefined)).toBeUndefined();
    expect(match(sheet, bashDialog(), [about], { toolName: 'Bash' })).toBe(about);
    expect(match(sheet, bashDialog(), [request()], { toolName: 'Bash', toolUseId: 'A' })).toMatchObject({ toolUseId: 'A' });
    expect(match(sheet, bashDialog(), [request()], { toolName: 'Bash', toolUseId: 'B' })).toBeUndefined();
    expect(match(sheet, bashDialog(), [about], { toolName: 'Write' })).toBeUndefined();
    // A prompt approved in the terminal leaves its hook waiting while the command runs. A subagent then asks for the
    // same command: the record's newest wait is the subagent's, so the old request is not taken for the new prompt,
    // linked or not, while the subagent's own hook has not published its request yet.
    const sub = { toolName: 'Bash', agentId: 'agent1' };
    expect(match(sheet, bashDialog(), [about], sub)).toBeUndefined();
    expect(match(sheet, bashDialog(), [request()], sub)).toBeUndefined();
    const subs = request({ toolUseId: null, agentId: 'agent1', nonce: 'd'.repeat(32) });
    expect(match(sheet, bashDialog(), [about, subs], sub)).toBe(subs);
  });
});

describe('hookDecision', () => {
  const r = request();
  it('permission prompt: Yes allows, No declines and stops Claude, switch to auto mode sets the mode', () => {
    const s = dialogSheet(['Yes', 'Yes, and switch to auto mode', 'No, and tell Claude what to do differently']);
    expect(hookDecision(s, r, dialogReq(s, 0))).toEqual({ decision: { behavior: 'allow', kind: 'permission.allow' } });
    expect(hookDecision(s, r, dialogReq(s, 1))).toEqual({ decision: { behavior: 'allow', kind: 'permission.mode', setMode: 'auto' } });
    expect(hookDecision(s, r, dialogReq(s, 2))).toEqual({ decision: { behavior: 'deny', kind: 'permission.deny', message: DECLINE_MESSAGE, interrupt: true } });
  });

  it("permission prompt: a row that grants for good only by the one received rule it shows word for word", () => {
    const s = dialogSheet(['Yes', "Yes, and don't ask again for: npm test", 'No']);
    const pick = dialogReq(s, 1);
    expect(hookDecision(s, request({ suggestionCount: 0, suggestionRules: [] }), pick)).toMatchObject({ fallback: expect.any(String) });
    expect(hookDecision(s, request({ suggestionCount: 2, suggestionRules: ['', 'npm test'] }), pick)).toEqual({ decision: { behavior: 'allow', kind: 'permission.rule', suggestionIndex: 1 } });
    expect(hookDecision(s, request({ suggestionCount: 2, suggestionRules: ['npm', 'npm test'] }), pick)).toMatchObject({ fallback: 'more than one rule fits the row' });
    expect(hookDecision(s, request({ suggestionCount: 1, suggestionRules: ['curl *'] }), pick)).toMatchObject({ fallback: expect.any(String) });
  });

  it('uses the kinds the sheet gives its rows, and falls back on a dialog about no call or a label that is not the row', () => {
    const s = dialogSheet(['Yes', 'No']);
    s.options[0] = { label: 'Yes', kind: 'allow_always' };
    expect(hookDecision(s, r, dialogReq(s, 0))).toMatchObject({ fallback: expect.any(String) });
    const { call: _call, ...noCall } = dialogSheet(['Yes', 'No']);
    expect(hookDecision(noCall, r, dialogReq(noCall, 0))).toMatchObject({ fallback: 'a dialog about no tool call' });
    const plain = dialogSheet(['Yes', 'No']);
    expect(hookDecision(plain, r, { kind: 'dialog', choice: 0, label: 'Always', sheet: plain.key })).toMatchObject({ fallback: expect.any(String) });
  });

  it('question: single picks by label, multi-select picks joined with ", " in their order, typed text alone', () => {
    const q = request({ toolName: 'AskUserQuestion' });
    const ask = (answers: { choices: number[]; text?: string }[]): AnswerRequest => ({ kind: 'question', tool: 'Q', answers, sheet: questionSheet.key });
    expect(hookDecision(questionSheet, q, ask([{ choices: [1] }, { choices: [2, 0] }]))).toEqual({
      decision: { behavior: 'allow', kind: 'question.choice', answers: { 'Which language?': 'Spanish', 'Which toppings?': 'Cheese, Olives' } },
    });
    expect(hookDecision(questionSheet, q, ask([{ choices: [], text: ' Basque ' }, { choices: [1] }]))).toEqual({
      decision: { behavior: 'allow', kind: 'question.text', answers: { 'Which language?': 'Basque', 'Which toppings?': 'Ham' } },
    });
  });

  it('question: chat, typed text with picks or on a multi-select, too few answers, an answer past 4 KiB go by keys', () => {
    const q = request({ toolName: 'AskUserQuestion' });
    const ask = (answers: { choices: number[]; text?: string }[]): AnswerRequest => ({ kind: 'question', tool: 'Q', answers, sheet: questionSheet.key });
    expect(hookDecision(questionSheet, q, { kind: 'chat', tool: 'Q', sheet: questionSheet.key })).toHaveProperty('fallback');
    expect(hookDecision(questionSheet, q, ask([{ choices: [0], text: 'and more' }, { choices: [1] }]))).toHaveProperty('fallback');
    expect(hookDecision(questionSheet, q, ask([{ choices: [0] }, { choices: [], text: 'Pineapple' }]))).toHaveProperty('fallback');
    expect(hookDecision(questionSheet, q, ask([{ choices: [0] }]))).toHaveProperty('fallback');
    expect(hookDecision(questionSheet, q, ask([{ choices: [0, 1] }, { choices: [1] }]))).toHaveProperty('fallback');
    expect(hookDecision(questionSheet, q, ask([{ choices: [], text: 'é'.repeat(2049) }, { choices: [1] }]))).toHaveProperty('fallback');
  });

  it('plan: auto mode, accept edits and manual approval set the mode; clear context and bypass go by keys', () => {
    const p = request({ toolName: 'ExitPlanMode' });
    expect(hookDecision(planSheet, p, planReq(0))).toEqual({ decision: { behavior: 'allow', kind: 'plan.approve', setMode: 'auto' } });
    expect(hookDecision(planSheet, p, planReq(1))).toEqual({ decision: { behavior: 'allow', kind: 'plan.approve', setMode: 'acceptEdits' } });
    expect(hookDecision(planSheet, p, planReq(2))).toEqual({ decision: { behavior: 'allow', kind: 'plan.approve', setMode: 'default' } });
    expect(hookDecision(planSheet, p, planReq(3))).toHaveProperty('fallback');
    expect(hookDecision(planSheet, p, planReq(4))).toHaveProperty('fallback');
    expect(planRowMode('No, keep planning')).toBeUndefined();
  });

  it("plan: what to change is a deny whose message ends as the terminal's, so the transcript reads it as feedback", () => {
    const p = request({ toolName: 'ExitPlanMode' });
    const message = planFeedbackMessage('use beta');
    expect(hookDecision(planSheet, p, planReq(5, 'use beta'))).toEqual({ decision: { behavior: 'deny', kind: 'plan.feedback', message } });
    expect(answerText('ExitPlanMode', { content: message, is_error: true })).toBe('Plan not approved: use beta');
    expect(hookDecision(planSheet, p, planReq(5, '  '))).toHaveProperty('fallback');
  });

  it('every kind needs its floor: a version below it, from the request or the transcript, goes by keys', () => {
    const s = dialogSheet(['Yes', 'No']);
    expect(hookDecision(s, request({ claudeVersion: '2.1.338' }), dialogReq(s, 0))).toHaveProperty('fallback');
    expect(hookDecision(s, request({ claudeVersion: '2.1.400' }), dialogReq(s, 0), '2.1.300')).toHaveProperty('fallback');
    expect(hookDecision(s, request({ claudeVersion: '2.1.400' }), dialogReq(s, 0), '2.1.339')).toHaveProperty('decision');
    expect(hookDecision(s, request({ claudeVersion: '2.1.400' }), dialogReq(s, 0))).toHaveProperty('decision');
  });

  it('a kind whose floor is null always goes by keys', () => {
    const since = HOOK_ANSWER_SINCE as Record<string, string | null>;
    const saved = since['permission.allow'];
    since['permission.allow'] = null;
    try {
      const s = dialogSheet(['Yes', 'No']);
      expect(hookDecision(s, r, dialogReq(s, 0))).toHaveProperty('fallback');
      expect(hookDecision(s, r, dialogReq(s, 1))).toHaveProperty('decision');
    } finally {
      since['permission.allow'] = saved;
    }
  });
});
