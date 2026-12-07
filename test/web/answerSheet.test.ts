// The screen's dialog parser (core/web/dialogScreen.ts) and the answer sheet built from it (core/web/answerSheet.ts),
// on captures of Claude Code 2.1.330 taken in a terminal (test/web/fixtures/screens, scrubbed).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { answerSheet, answerText, feedbackChoice, isPlanApproval, reflow, riskyChoice, type PendingTool, pendingTools, screenHash, toolCall } from '../../src/core/web/answerSheet';
import { cursorAt, describeDialog, parseDialog } from '../../src/core/web/dialogScreen';

const screen = (name: string) => readFileSync(join(__dirname, 'fixtures', 'screens', `${name}.txt`), 'utf8');
const labels = (name: string) => parseDialog(screen(name))!.options.map((o) => o.label);

const ASK: PendingTool = {
  id: 'toolu_1',
  name: 'AskUserQuestion',
  input: {
    questions: [
      {
        question: 'Which language should I greet you in?',
        header: 'Language',
        multiSelect: false,
        options: [
          { label: 'English', description: 'Greet in English' },
          { label: 'Spanish', description: 'Greet in Spanish' },
          { label: 'French', description: 'Greet in French' },
        ],
      },
      {
        question: 'Which toppings do you like?',
        header: 'Toppings',
        multiSelect: true,
        options: [{ label: 'Cheese' }, { label: 'Olives' }, { label: 'Basil' }, { label: 'Mushrooms' }],
      },
    ],
  },
};

describe('parseDialog', () => {
  it("reads an AskUserQuestion's tabs, question and rows, the cursor and the rows after the rule", () => {
    const d = parseDialog(screen('ask-single'))!;
    expect(d.tabs).toEqual([
      { header: 'Language', done: false },
      { header: 'Toppings', done: false },
      { header: 'Submit', done: true },
    ]);
    expect(d.question).toBe('Which language should I greet you in?');
    expect(d.options.map((o) => [o.n, o.label, o.more])).toEqual([
      [1, 'English', ['Greet in English']],
      [2, 'Spanish', ['Greet in Spanish']],
      [3, 'French', ['Greet in French']],
      [4, 'Type something.', []],
      [5, 'Chat about this', []],
    ]);
    expect(cursorAt(d)).toBe(0);
    expect(d.review).toBe(false);
  });

  it("reads a multi-select's checkboxes, its typed answer and its Submit row", () => {
    const d = parseDialog(screen('ask-multi'))!;
    expect(d.options.map((o) => [o.label, o.checked])).toEqual([
      ['Cheese', false],
      ['Olives', true],
      ['Basil', false],
      ['Mushrooms', true],
      ['pepperoni', true],
      ['Chat about this', undefined],
    ]);
    expect(cursorAt(d)).toBe(4);
    expect(d.submit).toEqual({ cursor: false, label: 'Submit' });
    expect(d.tabs!.map((t) => t.done)).toEqual([true, true, true]);
  });

  it('reads the review of the answers, not the numbered list of the plan above it in the transcript', () => {
    const d = parseDialog(screen('ask-review'))!;
    expect(d.review).toBe(true);
    expect(d.question).toBeUndefined();
    expect(d.options.map((o) => o.label)).toEqual(['Submit answers', 'Cancel']);
    expect(describeDialog(d)).toBe('the review of your answers, with the cursor on "Submit answers"');
  });

  it("reads a permission prompt's lines and rows, a label Claude wrapped at the screen's edge joined", () => {
    const d = parseDialog(screen('bash-permission'))!;
    expect(d.head[0]).toBe('Bash command');
    expect(d.head.at(-1)).toBe('Do you want to proceed?');
    expect(d.options.map((o) => o.label)).toEqual([
      'Yes',
      'Yes, and always allow access to /home/developer/workspace/devdesk-lab/demo-project1 from this project',
      'Yes, and switch to auto mode · auto mode handles these prompts for you',
      'No',
    ]);
    expect(labels('edit-permission')).toEqual(['Yes', 'Yes, and switch to accept edits (auto-approve file edits and common file commands) for this session (shift+tab)', 'No']);
    expect(parseDialog(screen('edit-permission'))!.head).toEqual(['Edit file', 'inc3.txt', '1  hello', '2 -world', '2 +there', 'Do you want to make this edit to inc3.txt?']);
  });

  it("reads a plan approval's choices with the hint under the last", () => {
    const d = parseDialog(screen('plan'))!;
    expect(d.options.map((o) => [o.label, o.more])).toEqual([
      ['Yes, and use auto mode', []],
      ['Yes, manually approve edits', []],
      ['Tell Claude what to change', ['shift+tab to approve with this feedback']],
    ]);
    expect(d.head).toEqual(['Claude has written up a plan and is ready to execute. Would you like to proceed?']);
  });

  it('reads rows without numbers (the folder-trust dialog) by the cursor', () => {
    const d = parseDialog(screen('trust'))!;
    expect(d.options.map((o) => [o.n, o.label, o.cursor])).toEqual([
      [undefined, 'No, exit', true],
      [undefined, 'Yes, I trust this folder', false],
    ]);
    expect(d.head[0]).toBe('Accessing workspace:');
  });

  it('reads colours away, and finds nothing on a screen without rows', () => {
    const d = parseDialog(`\u001b[38;5;244m${'─'.repeat(40)}\u001b[0m\n \u001b[1mDo you want to proceed?\u001b[0m\n \u001b[36m❯\u001b[0m 1. Yes\n   2. No`)!;
    expect(d.options.map((o) => [o.label, o.cursor])).toEqual([
      ['Yes', true],
      ['No', false],
    ]);
    expect(parseDialog('❯ fix the tests\n  please')).toBeUndefined();
  });
});

describe('answerSheet', () => {
  it("is the tool call's questions when the screen shows them, and nothing when it shows others", () => {
    const sheet = answerSheet([ASK], parseDialog(screen('ask-single')));
    expect(sheet).toMatchObject({ kind: 'question', tool: 'toolu_1', key: expect.stringMatching(/^q:toolu_1:[0-9a-f]{8}:toolu_1:$/) });
    expect(sheet?.kind === 'question' && sheet.questions.map((q) => [q.header, q.multiSelect, q.options.length])).toEqual([
      ['Language', false, 3],
      ['Toppings', true, 4],
    ]);
    expect(answerSheet([ASK], parseDialog(screen('ask-multi')))?.kind).toBe('question');
    const other = { ...ASK, input: { questions: [{ question: 'Which colors?', header: 'Colors', options: [{ label: 'Red' }] }] } };
    expect(answerSheet([other], parseDialog(screen('ask-single')))).toBeUndefined();
    expect(answerSheet([], parseDialog(screen('ask-single')))).toMatchObject({ kind: 'wait' });
  });

  it("is the plan with the screen's choices, the one that takes what to change marked", () => {
    const sheet = answerSheet([{ id: 'toolu_2', name: 'ExitPlanMode', input: { plan: '# Plan: add greet.txt' } }], parseDialog(screen('plan')));
    expect(sheet).toMatchObject({ kind: 'plan', tool: 'toolu_2', plan: '# Plan: add greet.txt', feedback: 2 });
    // Claude Code's own key hint (shift+tab) is left out: it does nothing on the page.
    expect(sheet?.kind === 'plan' && sheet.options[2]).toEqual({ label: 'Tell Claude what to change' });
    // Claude Code shows the plan file, which Claude may have changed since the call.
    expect(answerSheet([{ id: 't', name: 'ExitPlanMode', input: { plan: 'old' } }], parseDialog(screen('plan')), '# new')).toMatchObject({ plan: '# new' });
    // Shown before its tool call is in the transcript: wait for it (not a plain dialog that a plan sheet replaces).
    expect(answerSheet([], parseDialog(screen('plan')))).toMatchObject({ kind: 'wait' });
    expect(answerSheet([], parseDialog(screen('ask-single')))).toMatchObject({ kind: 'wait' });
  });

  it('is a permission prompt with the tool call it names, and a dialog of the screen alone otherwise', () => {
    const bash: PendingTool = { id: 'toolu_3', name: 'Bash', input: { command: 'date > when.txt', description: 'Write current date to when.txt' } };
    const sheet = answerSheet([bash], parseDialog(screen('bash-permission')));
    expect(sheet).toMatchObject({ kind: 'dialog', title: 'Bash command', prompt: 'Do you want to proceed?', body: [], call: { name: 'Bash', arg: 'date > when.txt', note: 'Write current date to when.txt' } });
    const trust = answerSheet([], parseDialog(screen('trust')));
    expect(trust).toMatchObject({ kind: 'dialog', title: 'Accessing workspace:', options: [{ label: 'No, exit' }, { label: 'Yes, I trust this folder' }] });
    expect(trust?.kind === 'dialog' && trust.call).toBeUndefined();
    expect(answerSheet([bash], undefined)).toBeUndefined();
  });

  it("shows an edit's change, and leaves out a call the screen does not name", () => {
    const edit: PendingTool = { id: 'toolu_4', name: 'Edit', input: { file_path: '/home/dev/project/inc3.txt', old_string: 'world', new_string: 'there' } };
    const write: PendingTool = { id: 'toolu_5', name: 'Write', input: { file_path: '/home/dev/project/other.txt', content: 'x' } };
    const sheet = answerSheet([write, edit], parseDialog(screen('edit-permission')));
    expect(sheet?.kind === 'dialog' && sheet.call).toEqual({ name: 'Edit', arg: '/home/dev/project/inc3.txt', diff: ['-world', '+there'] });
    expect(toolCall({ id: 'x', name: 'Write', input: { file_path: '/a', content: Array.from({ length: 20 }, (_, i) => `l${i}`).join('\n') } }).diff).toHaveLength(13);
  });
});

describe('fix pass: layouts and identity (captures of Claude Code 2.1.330)', () => {
  it("parses a multi-select that is not the last question with the cursor on its Next row", () => {
    const d = parseDialog(screen('ask-multi-next'))!;
    expect(d.submit).toEqual({ cursor: true, label: 'Next' });
    expect(cursorAt(d)).toBe('submit');
    expect(d.options.map((o) => o.label)).toEqual(['Cheese', 'Olives', 'Basil', 'Type something', 'Chat about this']);
    expect(describeDialog(d)).toMatch(/cursor on "Next"/);
  });

  it('keeps a wrapped description apart from its label', () => {
    const d = parseDialog(screen('ask-wrapped'))!;
    expect(d.options[1].label).toBe('Olives');
    expect(d.options[1].more.join(' ')).toMatch(/^Sliced black or green olives .* on the same pie\.$/);
  });

  it('reads a question alone: its tab without arrows, and makes a question sheet of it', () => {
    const d = parseDialog(screen('ask-one'))!;
    expect(d.tabs).toEqual([{ header: 'Pet', done: false }]);
    expect(d.question).toBe('Which pet would you like?');
    expect(d.options.map((o) => o.label)).toEqual(['Cat', 'Dog', 'Type something.', 'Chat about this']);
    const pet: PendingTool = {
      id: 'toolu_9',
      name: 'AskUserQuestion',
      input: { questions: [{ question: 'Which pet would you like?', header: 'Pet', multiSelect: false, options: [{ label: 'Cat' }, { label: 'Dog' }] }] },
    };
    expect(answerSheet([pet], d)).toMatchObject({ kind: 'question', tool: 'toolu_9' });
  });

  it("tells a plan's approval by its layout, not by a file named plan.md in a permission prompt", () => {
    expect(isPlanApproval(parseDialog(screen('plan'))!)).toBe(true);
    const edit = screen('edit-permission').replace(/inc3\.txt/g, 'rt3/plan.md');
    const d = parseDialog(edit)!;
    expect(isPlanApproval(d)).toBe(false);
    expect(answerSheet([], d)).toMatchObject({ kind: 'dialog', title: 'Edit file' });
    const plan: PendingTool = { id: 'p', name: 'ExitPlanMode', input: { plan: '# P' } };
    expect(answerSheet([plan], d)).toMatchObject({ kind: 'dialog' });
  });

  it("gives two prompts with the same choices different keys, by their call and their screen", () => {
    const a = parseDialog(screen('bash-permission'))!;
    const b = parseDialog(screen('bash-permission').replace(/date > when\.txt/g, 'rm -rf build'))!;
    expect(screenHash(a)).not.toBe(screenHash(b));
    const call = (id: string, command: string): PendingTool => ({ id, name: 'Bash', input: { command } });
    expect(answerSheet([call('t1', 'date > when.txt')], a)!.key).not.toBe(answerSheet([call('t2', 'rm -rf build')], b)!.key);
    // The same screen with another call waiting: another key.
    expect(answerSheet([call('t1', 'date > when.txt')], a)!.key).not.toBe(answerSheet([call('t3', 'date > when.txt')], a)!.key);
  });

  it("joins the trust dialog's hard-wrapped text into sentences", () => {
    const sheet = answerSheet([], parseDialog(screen('trust')));
    expect(sheet?.kind === 'dialog' && sheet.body.some((l) => /^Quick safety check: .* review what's in this folder first\.$/.test(l))).toBe(true);
  });
});

describe('second fix pass: plans at any width, keys that follow the calls', () => {
  it.each([47, 60, 80, 120])('recognises the plan approval at %i columns (captures), its question wrapped or not', (w) => {
    const d = parseDialog(screen(`plan-${w}`))!;
    expect(isPlanApproval(d)).toBe(true);
    const exit: PendingTool = { id: 'toolu_p', name: 'ExitPlanMode', input: { plan: '# Plan: add hola.txt' } };
    expect(answerSheet([exit], d)).toMatchObject({ kind: 'plan', tool: 'toolu_p' });
    // Before its call is in the transcript: the wait, never a plain dialog.
    expect(answerSheet([], d)?.kind).toBe('wait');
  });

  it('gives a revised plan, or any new call, a new key, also for a dialog the sheet cannot name', () => {
    const d = parseDialog(screen('plan-80'))!;
    const exit = (id: string, plan: string): PendingTool => ({ id, name: 'ExitPlanMode', input: { plan } });
    const first = answerSheet([exit('p1', '# v1')], d)!.key;
    expect(answerSheet([exit('p1', '# v1')], d, '# v2 from the file')!.key).not.toBe(first);
    expect(answerSheet([exit('p2', '# v1')], d)!.key).not.toBe(first);
    const trust = parseDialog(screen('trust'))!;
    const other: PendingTool = { id: 'b1', name: 'Bash', input: { command: 'ls' } };
    expect(answerSheet([other], trust)!.key).not.toBe(answerSheet([{ ...other, id: 'b2' }], trust)!.key);
    expect(answerSheet([other], trust)!.key).toContain('b1');
  });
});

describe('pendingTools', () => {
  it('lists the main chain tool calls with no result yet', () => {
    const line = (o: unknown) => JSON.stringify(o);
    const lines = [
      line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'a', name: 'Bash', input: { command: 'ls' } }, { type: 'tool_use', id: 'b', name: 'AskUserQuestion', input: {} }] } }),
      line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'a', content: 'ok' }] } }),
      line({ type: 'assistant', isSidechain: true, message: { content: [{ type: 'tool_use', id: 'c', name: 'Bash', input: {} }] } }),
      'not json',
    ];
    expect(pendingTools(lines)).toEqual([{ id: 'b', name: 'AskUserQuestion', input: {} }]);
  });
});

describe('answerText', () => {
  it("is each question with its answer, from the result's answers (line breaks as spaces)", () => {
    expect(answerText('AskUserQuestion', { content: 'The user answered: …' }, { answers: { 'Which language?': 'Klingon,\rplease', 'Which toppings?': 'Olives, Mushrooms' } })).toBe(
      'Which language? → Klingon, please\nWhich toppings? → Olives, Mushrooms',
    );
    expect(answerText('AskUserQuestion', { content: 'The user answered: "Which language?"="French". Read the answers carefully' })).toBe('Which language? → French');
  });

  it('says you chose to chat, or declined; and whether a plan was approved, with what to change', () => {
    const rejected = (said: string) => ({ is_error: true, content: `The user doesn't want to proceed with this tool use. To tell you how to proceed, the user said:\n${said}` });
    expect(answerText('AskUserQuestion', rejected('The user wants to clarify these questions.\n    This means…'))).toBe('You chose to chat about the questions');
    expect(answerText('AskUserQuestion', { is_error: true, content: 'User declined to answer questions' })).toBe('Skipped');
    expect(answerText('ExitPlanMode', { content: 'User has approved your plan. You can now start coding.' })).toBe('Plan approved');
    expect(answerText('ExitPlanMode', rejected('Say hello instead of hi'))).toBe('Plan not approved: Say hello instead of hi');
    expect(answerText('Bash', { content: 'ok' })).toBeUndefined();
    // Not the user's: a tool error (bad input) is no answer.
    expect(answerText('AskUserQuestion', { is_error: true, content: '<tool_use_error>InputValidationError: Invalid tool parameters</tool_use_error>' })).toBeUndefined();
    expect(answerText('AskUserQuestion', { is_error: true, content: "The user doesn't want to proceed with this tool use." }, 'User rejected tool use')).toBe('Skipped');
  });
});

describe('Claude Code 2.1.337: a plan approval that only asks "Would you like to proceed?"', () => {
  const exit: PendingTool = { id: 'toolu_337', name: 'ExitPlanMode', input: { plan: '# Plan: add polish1.txt' } };

  it('is the plan by its waiting ExitPlanMode call and its feedback row (capture), the hint hidden', () => {
    const d = parseDialog(screen('plan-337'))!;
    expect(d.head).toEqual(['Would you like to proceed?']);
    expect(isPlanApproval(d)).toBe(true);
    const sheet = answerSheet([exit], d);
    expect(sheet).toMatchObject({ kind: 'plan', tool: 'toolu_337', plan: '# Plan: add polish1.txt', feedback: 2 });
    expect(sheet?.kind === 'plan' && sheet.options.map((o) => o.description)).toEqual([undefined, undefined, undefined]);
    // The key names the call and the plan's text: a revised plan is a new sheet.
    expect(sheet!.key).toContain('toolu_337');
    expect(answerSheet([exit], d, '# Plan v2')!.key).not.toBe(sheet!.key);
    // Before the call reaches the transcript: the wait, never a plain dialog.
    expect(answerSheet([], d)?.kind).toBe('wait');
  });

  it('finds the feedback row by its hint once typed text replaced its label (capture)', () => {
    const d = parseDialog(screen('plan-337-typed'))!;
    expect(d.options[2].label).toBe('Make it 2 steps, skip the existence check');
    expect(feedbackChoice(d.options)).toBe(2);
    expect(answerSheet([exit], d)).toMatchObject({ kind: 'plan', feedback: 2 });
  });

  it('reads the revised plan the same way (capture)', () => {
    expect(answerSheet([{ ...exit, id: 'toolu_338' }], parseDialog(screen('plan-337-revised')))).toMatchObject({ kind: 'plan', tool: 'toolu_338' });
  });

  it("does not take a permission prompt's \"tell Claude what to do differently\" for a plan's feedback row", () => {
    const d = parseDialog(['─'.repeat(60), ' Bash command', ' ls', ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No, and tell Claude what to do differently (esc)'].join('\n'))!;
    expect(feedbackChoice(d.options)).toBeUndefined();
    expect(isPlanApproval(d)).toBe(false);
    expect(answerSheet([exit], d)).toMatchObject({ kind: 'dialog' });
  });
});

describe('reflow: lines Claude Code wrapped, joined without running two sentences into one', () => {
  const w = 60;
  const long = 'Run the database migration script against the staging copy of'; // 63 characters, at the edge
  it('joins a line that reached the edge with the next one', () => {
    expect(reflow([long, 'the data and report.'], w)).toEqual([`${long} the data and report.`]);
  });
  it('keeps a new paragraph (a blank line in the TUI) and the question under it as lines of their own', () => {
    expect(reflow([long, 'Write current date to when.txt'], w, [1])).toEqual([long, 'Write current date to when.txt']);
    expect(reflow([long, 'Do you want to proceed?'], w)).toEqual([long, 'Do you want to proceed?']);
    // A question that wrapped goes on in its own words.
    expect(reflow(['Do you want to make this edit to the file that sits in a folder with', 'a long name?'], w)).toEqual(['Do you want to make this edit to the file that sits in a folder with a long name?']);
  });
  it('reads a permission prompt whose description wrapped (from a 2.1.337 Bash prompt, narrowed)', () => {
    const d = parseDialog(['─'.repeat(w), ' Bash command', '', ` ${long}`, ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No'].join('\n'))!;
    expect(answerSheet([], d)).toMatchObject({ title: 'Bash command', body: [long], prompt: 'Do you want to proceed?' });
  });
});

describe('riskyChoice: the choices that grant more than this once take a second tap (2.1.337 captures)', () => {
  const marks = (name: string) => {
    const sheet = answerSheet([], parseDialog(screen(name)));
    return sheet?.kind === 'dialog' ? sheet.options.map((o) => [o.label, !!o.confirm]) : [];
  };
  it('marks auto mode, always allow, accept edits for the session and "don\'t ask again"; never Yes or No', () => {
    expect(marks('bash-permission-337')).toEqual([
      ['Yes', false],
      // Its path goes on in the next line (the row's description): the label alone says it.
      ['Yes, and always allow access to', true],
      ['Yes, and switch to auto mode · auto mode handles these prompts for you', true],
      ['No', false],
    ]);
    expect(marks('write-permission-337')).toEqual([
      ['Yes', false],
      ['Yes, and switch to accept edits (auto-approve file edits and common file commands) for this session (shift+tab)', true],
      ['No', false],
    ]);
    expect(marks('fetch-permission-337')).toEqual([
      ['Yes', false],
      ["Yes, and don't ask again for example.com", true],
      ['No, and tell Claude what to do differently (esc)', false],
    ]);
  });
  it('reads the other wordings of the same grants, and leaves ordinary options alone', () => {
    for (const l of ['Yes, allow all edits during this session', 'Yes, and bypass permissions', 'Yes, and do not ask again for this command']) expect(riskyChoice(l), l).toBe(true);
    for (const l of ['Yes', 'No', 'No, exit', 'Yes, I trust this folder', 'Spanish', 'No, and tell Claude what to do differently']) expect(riskyChoice(l), l).toBe(false);
  });
});
