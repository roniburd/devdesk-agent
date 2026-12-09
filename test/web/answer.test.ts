import { describe, expect, it } from 'vitest';
import { driveAnswer } from '../../src/core/web/answer';
import { answerSheet, type PendingTool } from '../../src/core/web/answerSheet';
import { parseDialog } from '../../src/core/web/dialogScreen';
import type { SheetQuestion } from '../../src/core/web/types';
import { fakeList, fakeQuestions } from './fakeTui';

const QS: SheetQuestion[] = [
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
];
const ASK: PendingTool = { id: 'toolu_1', name: 'AskUserQuestion', input: { questions: QS } };
const PLAN: PendingTool = { id: 'toolu_2', name: 'ExitPlanMode', input: { plan: '# Plan' } };
const fast = { timeoutMs: 50, pollMs: 1 };

describe('driveAnswer: questions', () => {
  it('picks a single choice with its digit, toggles checkboxes with theirs, goes to Submit and submits', async () => {
    const tui = fakeQuestions(QS);
    const r = await driveAnswer({ kind: 'question', tool: 'toolu_1', answers: [{ choices: [1] }, { choices: [1, 3] }], sheet: 'k' }, [ASK], tui, fast);
    expect(r).toEqual({ ok: true });
    expect(tui.result).toEqual({ answers: ['Spanish', 'Olives, Mushrooms'] });
    // 2 picks Spanish (and goes on); 2 and 4 toggle; ↓ to Submit (past four rows and Type something); Enter; 1 submits.
    expect(tui.keys).toEqual(['2', '2', '4', 'Down', 'Down', 'Down', 'Down', 'Down', 'Enter', '1']);
  });

  it('types your own answer: its digit (single choice) or ↓ to it (multi-select), a paste, and checks the row shows it', async () => {
    const tui = fakeQuestions(QS);
    const r = await driveAnswer({ kind: 'question', tool: 'toolu_1', answers: [{ choices: [], text: 'Klingon,\nplease' }, { choices: [0], text: 'anchovies' }], sheet: 'k' }, [ASK], tui, fast);
    expect(r).toEqual({ ok: true });
    // Claude Code's text rows take one line: line breaks become spaces.
    expect(tui.result).toEqual({ answers: ['Klingon, please', 'Cheese, anchovies'] });
    expect(tui.keys).toEqual(['4', 'paste:Klingon, please', 'Enter', '1', 'Down', 'Down', 'Down', 'Down', 'paste:anchovies', 'Down', 'Enter', '1']);
  });

  it('starts from the first question when the user went on in the terminal, and never presses a digit on the text row', async () => {
    const tui = fakeQuestions(QS);
    await tui.key('1'); // English, on to Toppings
    await tui.key('Down');
    await tui.key('Down');
    await tui.key('Down');
    await tui.key('Down'); // the cursor on Toppings' text row
    tui.keys.length = 0;
    const r = await driveAnswer({ kind: 'question', tool: 'toolu_1', answers: [{ choices: [2] }, { choices: [2] }], sheet: 'k' }, [ASK], tui, fast);
    expect(r).toEqual({ ok: true });
    expect(tui.keys.slice(0, 2)).toEqual(['Up', 'Left']);
    expect(tui.result).toEqual({ answers: ['French', 'Basil'] });
  });

  it('clears a checkbox the user had ticked in the terminal that the answer leaves out', async () => {
    const tui = fakeQuestions(QS);
    await tui.key('1');
    await tui.key('1'); // Cheese ticked
    await tui.key('Left');
    tui.keys.length = 0;
    expect(await driveAnswer({ kind: 'question', tool: 'toolu_1', answers: [{ choices: [0] }, { choices: [2] }], sheet: 'k' }, [ASK], tui, fast)).toEqual({ ok: true });
    expect(tui.result).toEqual({ answers: ['English', 'Basil'] });
  });

  it('chooses "Chat about this" with its digit', async () => {
    const tui = fakeQuestions(QS);
    expect(await driveAnswer({ kind: 'chat', tool: 'toolu_1', sheet: 'k' }, [ASK], tui, fast)).toEqual({ ok: true });
    expect(tui.keys).toEqual(['5']);
    expect(tui.result).toEqual({ chat: true });
  });

  it('takes only the row under the text row for "Chat about this", not an option of the question that starts with "Chat about"', async () => {
    const qs: SheetQuestion[] = [{ question: 'How should we go on?', header: 'Next', multiSelect: false, options: [{ label: 'Chat about the design' }, { label: 'Start coding' }] }];
    const tool = { ...ASK, input: { questions: qs } };
    const d = parseDialog(fakeQuestions(qs).screen())!;
    expect(d.options.map((o) => o.label)).toEqual(['Chat about the design', 'Start coding', 'Type something.', 'Chat about this']);
    expect(answerSheet([tool], d)).toMatchObject({ kind: 'question', tool: 'toolu_1' });
    expect(answerSheet([tool], d)).not.toHaveProperty('noChat');
    const chat = fakeQuestions(qs);
    expect(await driveAnswer({ kind: 'chat', tool: 'toolu_1', sheet: 'k' }, [tool], chat, fast)).toEqual({ ok: true });
    expect(chat.keys).toEqual(['4']);
    expect(chat.result).toEqual({ chat: true });
    const pick = fakeQuestions(qs);
    expect(await driveAnswer({ kind: 'question', tool: 'toolu_1', answers: [{ choices: [0] }], sheet: 'k' }, [tool], pick, fast)).toEqual({ ok: true });
    expect(pick.result).toEqual({ answers: ['Chat about the design'] });
  });

  it('stops with 409 text saying what the screen shows when a key does not do what it should', async () => {
    const tui = fakeQuestions(QS);
    tui.freeze();
    const r = await driveAnswer({ kind: 'question', tool: 'toolu_1', answers: [{ choices: [1] }, { choices: [0] }], sheet: 'k' }, [ASK], tui, fast);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toMatch(/expected the question "Which toppings do you like\?", but the screen shows "Which language should I greet you in\?", with the cursor on "English"\. Finish on the Screen tab\./);
    expect(tui.keys).toEqual(['2']);
  });

  it('refuses questions the screen does not show, answers that are not choices, and a tool call no longer waiting', async () => {
    const other = fakeQuestions([{ ...QS[0], options: [{ label: 'Dutch' }, { label: 'German' }, { label: 'Italian' }] }, QS[1]]);
    const r1 = await driveAnswer({ kind: 'question', tool: 'toolu_1', answers: [{ choices: [1] }, { choices: [0] }], sheet: 'k' }, [ASK], other, fast);
    expect(!r1.ok && r1.error).toMatch(/expected Claude's questions/);
    expect(other.keys).toEqual([]);
    const tui = fakeQuestions(QS);
    expect((await driveAnswer({ kind: 'question', tool: 'toolu_1', answers: [{ choices: [0, 1] }, { choices: [0] }], sheet: 'k' }, [ASK], tui, fast)).ok).toBe(false);
    expect((await driveAnswer({ kind: 'question', tool: 'toolu_1', answers: [{ choices: [7] }, { choices: [0] }], sheet: 'k' }, [ASK], tui, fast)).ok).toBe(false);
    expect((await driveAnswer({ kind: 'question', tool: 'toolu_1', answers: [{ choices: [0] }, { choices: [] }], sheet: 'k' }, [ASK], tui, fast)).ok).toBe(false);
    expect(await driveAnswer({ kind: 'question', tool: 'toolu_9', answers: [{ choices: [0] }, { choices: [0] }], sheet: 'k' }, [ASK], tui, fast)).toEqual({ ok: false, error: expect.stringMatching(/no longer waiting/) });
    expect(tui.keys).toEqual([]);
  });

  it('says so when the dialog closed before it started', async () => {
    const tui = fakeQuestions(QS);
    tui.result = { chat: true };
    expect(await driveAnswer({ kind: 'chat', tool: 'toolu_1', sheet: 'k' }, [ASK], tui, fast)).toEqual({ ok: false, error: expect.stringMatching(/No question or dialog is open/) });
  });
});

describe('driveAnswer: other layouts', () => {
  it("answers a multi-select question that is not the last: its row under Type something is Next, the cursor may be on it", async () => {
    const qs = [QS[1], QS[0]];
    const tui = fakeQuestions(qs);
    for (let i = 0; i < 5; i++) await tui.key('Down'); // the cursor on Next
    expect(tui.screen()).toContain('❯    Next');
    tui.keys.length = 0;
    const r = await driveAnswer({ kind: 'question', tool: 'toolu_1', answers: [{ choices: [0] }, { choices: [2] }], sheet: 'k' }, [{ ...ASK, input: { questions: qs } }], tui, fast);
    expect(r).toEqual({ ok: true });
    expect(tui.result).toEqual({ answers: ['Cheese', 'French'] });
  });

  it('brings the cursor up from "Chat about this" into the options before it toggles one', async () => {
    const qs = [QS[1], QS[0]];
    const tui = fakeQuestions(qs);
    for (let i = 0; i < 6; i++) await tui.key('Down');
    expect(tui.screen()).toMatch(/❯ 6\. Chat about this/);
    tui.keys.length = 0;
    expect(await driveAnswer({ kind: 'question', tool: 'toolu_1', answers: [{ choices: [1] }, { choices: [0] }], sheet: 'k' }, [{ ...ASK, input: { questions: qs } }], tui, fast)).toEqual({ ok: true });
    expect(tui.keys.slice(0, 3)).toEqual(['Up', 'Up', 'Up']);
    expect(tui.result).toEqual({ answers: ['Olives', 'English'] });
  });

  it('answers a question alone (its tab without arrows, no review), with your own text too', async () => {
    const one = [{ ...QS[0], header: 'Pet' }];
    const tool = { ...ASK, input: { questions: one } };
    const tui = fakeQuestions(one);
    expect(await driveAnswer({ kind: 'question', tool: 'toolu_1', answers: [{ choices: [], text: 'a hamster' }], sheet: 'k' }, [tool], tui, fast)).toEqual({ ok: true });
    expect(tui.keys).toEqual(['4', 'paste:a hamster', 'Enter']);
    expect(tui.result).toEqual({ answers: ['a hamster'] });
    const pick = fakeQuestions(one);
    expect(await driveAnswer({ kind: 'question', tool: 'toolu_1', answers: [{ choices: [1] }], sheet: 'k' }, [tool], pick, fast)).toEqual({ ok: true });
    expect(pick.result).toEqual({ answers: ['Spanish'] });
  });

  it('says it could not read the screen, never that the prompt shows, when the dialog stops parsing', async () => {
    const tui = fakeQuestions(QS);
    const read = tui.read;
    let n = 0;
    tui.read = async () => (n++ < 2 ? read() : { closed: false });
    const r = await driveAnswer({ kind: 'question', tool: 'toolu_1', answers: [{ choices: [1] }, { choices: [0] }], sheet: 'k' }, [ASK], tui, fast);
    expect(!r.ok && r.error).toMatch(/could not read the screen/);
  });

  it('refuses a dialog whose screen is not the one the sheet was made from (another prompt with the same choices)', async () => {
    const tui = fakeList(['Bash command', 'rm -rf b', 'Do you want to proceed?'], ['Yes', 'No']);
    const r = await driveAnswer({ kind: 'dialog', choice: 0, label: 'Yes', sheet: 'k' }, [], tui, { ...fast, screen: 'deadbeef' });
    expect(r).toEqual({ ok: false, error: expect.stringMatching(/The question changed before your answer was sent/) });
    expect(tui.keys).toEqual([]);
  });
});

describe('driveAnswer: plans and dialogs', () => {
  const planRows = ['Yes, and use auto mode', 'Yes, manually approve edits', 'Tell Claude what to change'];
  const planHead = ['Claude has written up a plan and is ready to execute. Would you like to proceed?'];

  it("approves a plan with its row's digit, checked by its label", async () => {
    const tui = fakeList(planHead, planRows, { textRow: 2 });
    expect(await driveAnswer({ kind: 'plan', tool: 'toolu_2', choice: 1, label: 'Yes, manually approve edits', sheet: 'k' }, [PLAN], tui, fast)).toEqual({ ok: true });
    expect(tui.keys).toEqual(['2']);
    expect(tui.result).toEqual({ picked: 1 });
  });

  it('tells Claude what to change: the digit to its text row, a paste, then Enter', async () => {
    const tui = fakeList(planHead, planRows, { textRow: 2 });
    expect(await driveAnswer({ kind: 'plan', tool: 'toolu_2', choice: 2, label: 'Tell Claude what to change', text: 'Say hello', sheet: 'k' }, [PLAN], tui, fast)).toEqual({ ok: true });
    expect(tui.keys).toEqual(['3', 'paste:Say hello', 'Enter']);
    expect(tui.result).toEqual({ picked: 2, text: 'Say hello' });
  });

  it('refuses the feedback choice without text, and a label the screen does not show (409, no key pressed)', async () => {
    const tui = fakeList(planHead, planRows, { textRow: 2 });
    expect((await driveAnswer({ kind: 'plan', tool: 'toolu_2', choice: 2, label: 'Tell Claude what to change', sheet: 'k' }, [PLAN], tui, fast)).ok).toBe(false);
    const r = await driveAnswer({ kind: 'plan', tool: 'toolu_2', choice: 1, label: 'No, keep planning', sheet: 'k' }, [PLAN], tui, fast);
    expect(!r.ok && r.error).toMatch(/expected "No, keep planning" as choice 2/);
    expect(tui.keys).toEqual([]);
  });

  it("answers a permission prompt with its row's digit, and checks that the dialog closed", async () => {
    const tui = fakeList(['Bash command', 'date > when.txt', 'Do you want to proceed?'], ['Yes', 'Yes, and always allow', 'No']);
    expect(await driveAnswer({ kind: 'dialog', choice: 2, label: 'No', sheet: 'k' }, [], tui, fast)).toEqual({ ok: true });
    expect(tui.keys).toEqual(['3']);
    const stuck = fakeList(['Bash command', 'Do you want to proceed?'], ['Yes', 'No']);
    stuck.freeze();
    const r = await driveAnswer({ kind: 'dialog', choice: 0, label: 'Yes', sheet: 'k' }, [], stuck, fast);
    expect(!r.ok && r.error).toMatch(/expected the dialog to close, but the screen shows "Bash command", with the cursor on "Yes"/);
  });

  it('moves to a row without a number with ↓, then Enter', async () => {
    const tui = fakeList(['Accessing workspace:', '/home/dev/project'], ['No, exit', 'Yes, I trust this folder'], { numbered: false });
    expect(await driveAnswer({ kind: 'dialog', choice: 1, label: 'Yes, I trust this folder', sheet: 'k' }, [], tui, fast)).toEqual({ ok: true });
    expect(tui.keys).toEqual(['Down', 'Enter']);
    expect(tui.result).toEqual({ picked: 1 });
  });
});

describe('driveAnswer: a 2.1.337 plan approval ("Would you like to proceed?")', () => {
  const rows = ['Yes, and use auto mode', 'Yes, manually approve edits', 'Tell Claude what to change'];
  it('sends what to change: the digit to its text row, a paste, then Enter', async () => {
    const tui = fakeList(['Would you like to proceed?'], rows, { textRow: 2 });
    expect(await driveAnswer({ kind: 'plan', tool: 'toolu_2', choice: 2, label: 'Tell Claude what to change', text: 'Use 2 steps', sheet: 'k' }, [PLAN], tui, fast)).toEqual({ ok: true });
    expect(tui.keys).toEqual(['3', 'paste:Use 2 steps', 'Enter']);
    expect(tui.result).toEqual({ picked: 2, text: 'Use 2 steps' });
  });
  it('approves with the digit', async () => {
    const tui = fakeList(['Would you like to proceed?'], rows, { textRow: 2 });
    expect(await driveAnswer({ kind: 'plan', tool: 'toolu_2', choice: 1, label: 'Yes, manually approve edits', sheet: 'k' }, [PLAN], tui, fast)).toEqual({ ok: true });
    expect(tui.result).toEqual({ picked: 1 });
  });
});

describe("driveAnswer: AskUserQuestion's 2.1.339 layout (keys checked in Claude Code 2.1.340)", () => {
  const v340 = { layout: '2.1.340' as const };
  it('picks with digits, toggles checkboxes, goes ↓ past Type something else to Next, and submits on the review', async () => {
    const tui = fakeQuestions(QS, v340);
    expect(tui.screen()).toMatch(/Ask .*Language.*Toppings.*Submit/);
    const r = await driveAnswer({ kind: 'question', tool: 'toolu_1', answers: [{ choices: [1] }, { choices: [1, 3] }], sheet: 'k' }, [ASK], tui, fast);
    expect(r).toEqual({ ok: true });
    expect(tui.result).toEqual({ answers: ['Spanish', 'Olives, Mushrooms'] });
    expect(tui.keys).toEqual(['2', '2', '4', 'Down', 'Down', 'Down', 'Down', 'Down', 'Enter', '1']);
  });

  it('types your own answer into "Type something else": its digit (single choice) or ↓ to it (multi-select)', async () => {
    const tui = fakeQuestions(QS, v340);
    const r = await driveAnswer({ kind: 'question', tool: 'toolu_1', answers: [{ choices: [], text: 'Klingon' }, { choices: [0], text: 'anchovies' }], sheet: 'k' }, [ASK], tui, fast);
    expect(r).toEqual({ ok: true });
    expect(tui.result).toEqual({ answers: ['Klingon', 'Cheese, anchovies'] });
    expect(tui.keys).toEqual(['4', 'paste:Klingon', 'Enter', '1', 'Down', 'Down', 'Down', 'Down', 'paste:anchovies', 'Down', 'Enter', '1']);
  });

  it('starts from the first question when the user went on in the terminal, from the review too', async () => {
    const tui = fakeQuestions(QS, v340);
    await tui.key('1');
    await tui.key('1');
    for (let i = 0; i < 5; i++) await tui.key('Down');
    await tui.key('Enter'); // the review
    expect(tui.screen()).toMatch(/1\. Submit answers/);
    tui.keys.length = 0;
    const r = await driveAnswer({ kind: 'question', tool: 'toolu_1', answers: [{ choices: [2] }, { choices: [2] }], sheet: 'k' }, [ASK], tui, fast);
    expect(r).toEqual({ ok: true });
    // ← to Toppings, the cursor off its Next row, ← to Language.
    expect(tui.keys.slice(0, 4)).toEqual(['Left', 'Up', 'Up', 'Left']);
    // Cheese stays ticked from the terminal unless the answer leaves it out: it does, so 1 clears it.
    expect(tui.result).toEqual({ answers: ['French', 'Basil'] });
  });

  it('answers a question alone, a multi-select one too, which its Submit row sends at once (no review)', async () => {
    const one = [{ ...QS[1], header: 'Colors' }];
    const tool = { ...ASK, input: { questions: one } };
    const tui = fakeQuestions(one, v340);
    expect(tui.screen()).toContain('Ask · Colors');
    expect(await driveAnswer({ kind: 'question', tool: 'toolu_1', answers: [{ choices: [2] }], sheet: 'k' }, [tool], tui, fast)).toEqual({ ok: true });
    expect(tui.keys).toEqual(['3', 'Down', 'Down', 'Down', 'Down', 'Down', 'Enter']);
    expect(tui.result).toEqual({ answers: ['Basil'] });
    const pet = [{ ...QS[0], header: 'Pet' }];
    const typed = fakeQuestions(pet, v340);
    expect(await driveAnswer({ kind: 'question', tool: 'toolu_1', answers: [{ choices: [], text: 'a parrot' }], sheet: 'k' }, [{ ...ASK, input: { questions: pet } }], typed, fast)).toEqual({ ok: true });
    expect(typed.keys).toEqual(['4', 'paste:a parrot', 'Enter']);
  });

  it('leaves typed text on a single-choice question among several tabs before pressing ← to the first one', async () => {
    const three: SheetQuestion[] = [
      { question: 'What crust would you like?', header: 'Crust', multiSelect: false, options: [{ label: 'Thin' }, { label: 'Thick' }] },
      { question: 'Which sauce would you like?', header: 'Sauce', multiSelect: false, options: [{ label: 'Tomato' }, { label: 'Pesto' }] },
      { question: 'Any extras?', header: 'Extras', multiSelect: true, options: [{ label: 'Garlic' }, { label: 'Chili' }] },
    ];
    const tool = { ...ASK, input: { questions: three } };
    const tui = fakeQuestions(three, v340);
    await tui.key('1'); // Thin, on to Sauce
    await tui.key('3'); // the cursor on Sauce's text row
    await tui.paste('stuffed');
    expect(tui.screen()).toMatch(/❯ 3\. stuffed/);
    tui.keys.length = 0;
    const r = await driveAnswer({ kind: 'question', tool: 'toolu_1', answers: [{ choices: [1] }, { choices: [0] }, { choices: [1] }], sheet: 'k' }, [tool], tui, fast);
    expect(r).toEqual({ ok: true });
    // ← on the text row would move the text cursor, not the tab: ↑ off it first.
    expect(tui.keys.slice(0, 2)).toEqual(['Up', 'Left']);
    expect(tui.result).toEqual({ answers: ['Thick', 'Tomato', 'Chili'] });
  });

  it('refuses "Chat about this" on the review at once, without waiting for a question', async () => {
    const tui = fakeQuestions(QS, v340);
    await tui.key('1');
    await tui.key('1');
    for (let i = 0; i < 5; i++) await tui.key('Down');
    await tui.key('Enter'); // the review
    expect(parseDialog(tui.screen())!.review).toBe(true);
    tui.keys.length = 0;
    const started = Date.now();
    expect(await driveAnswer({ kind: 'chat', tool: 'toolu_1', sheet: 'k' }, [ASK], tui, { timeoutMs: 2000, pollMs: 1 })).toEqual({
      ok: false,
      error: 'This Claude Code offers no "Chat about this", so nothing was sent.',
    });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(tui.keys).toEqual([]);
  });

  it('refuses "Chat about this", which this layout does not offer, and presses nothing', async () => {
    const tui = fakeQuestions(QS, v340);
    expect(await driveAnswer({ kind: 'chat', tool: 'toolu_1', sheet: 'k' }, [ASK], tui, fast)).toEqual({ ok: false, error: 'This Claude Code offers no "Chat about this", so nothing was sent.' });
    expect(tui.keys).toEqual([]);
  });
});
