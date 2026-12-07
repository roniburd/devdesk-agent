import { describe, expect, it } from 'vitest';
import { DETAIL_TAIL_BYTES, DETAIL_TURNS, localOutput, slashCommand, transcriptTurns } from '../../src/core/web/transcript';

const user = (content: unknown, extra: Record<string, unknown> = {}) => JSON.stringify({ type: 'user', message: { role: 'user', content }, ...extra });
const assistant = (content: unknown[], extra: Record<string, unknown> = {}) => JSON.stringify({ type: 'assistant', message: { role: 'assistant', content }, ...extra });

describe('transcriptTurns', () => {
  it("records what you answered after an AskUserQuestion or ExitPlanMode call, from its result", () => {
    const ask = { type: 'tool_use', id: 'q1', name: 'AskUserQuestion', input: { questions: [{ question: 'Which language?', header: 'Language', options: [{ label: 'French' }] }] } };
    const plan = { type: 'tool_use', id: 'p1', name: 'ExitPlanMode', input: { plan: '# Plan' } };
    const lines = [
      assistant([ask], { uuid: 'a1' }),
      user([{ type: 'tool_result', tool_use_id: 'q1', content: 'The user answered: "Which language?"="French".' }], { toolUseResult: { answers: { 'Which language?': 'French' } } }),
      assistant([plan], { uuid: 'a2' }),
      user([{ type: 'tool_result', tool_use_id: 'p1', is_error: true, content: 'The user doesn\'t want to proceed with this tool use. To tell you how to proceed, the user said:\nKeep it short' }]),
      assistant([{ ...plan, id: 'p2' }], { uuid: 'a3' }),
    ];
    expect(transcriptTurns(lines).map(({ kind, text, id }) => ({ kind, text, id }))).toEqual([
      { kind: 'tool', text: '- AskUserQuestion Which language?', id: 'a1:0' },
      { kind: 'answer', text: 'Which language? → French', id: 'a1:0:answer' },
      { kind: 'tool', text: '- ExitPlanMode', id: 'a2:0' },
      { kind: 'answer', text: 'Plan not approved: Keep it short', id: 'a2:0:answer' },
      // Still waiting: nothing answered yet.
      { kind: 'tool', text: '- ExitPlanMode', id: 'a3:0' },
    ]);
  });

  it('lists prompts, replies and one line per tool call', () => {
    const lines = [
      user('fix the build'),
      assistant([{ type: 'text', text: 'Looking.' }, { type: 'tool_use', name: 'Bash', input: { command: 'npm test' } }]),
      user([{ type: 'tool_result', content: 'ok' }]),
      assistant([{ type: 'tool_use', name: 'Read', input: { file_path: '/w/a.ts' } }]),
      assistant([{ type: 'text', text: 'Fixed.' }]),
      user([{ type: 'text', text: 'thanks' }]),
    ];
    expect(transcriptTurns(lines)).toEqual([
      { kind: 'user', text: 'fix the build' },
      { kind: 'assistant', text: 'Looking.' },
      { kind: 'tool', text: '- Bash npm test', state: 'running', arg: 'npm test', tool: 'Bash' },
      { kind: 'tool', text: '- Read /w/a.ts', state: 'running', arg: '/w/a.ts', tool: 'Read' },
      { kind: 'assistant', text: 'Fixed.' },
      { kind: 'user', text: 'thanks' },
    ]);
  });

  it('skips sidechains, meta lines, tool results, injected prompts and command wrappers', () => {
    const lines = [
      user('subagent task', { isSidechain: true }),
      assistant([{ type: 'text', text: 'subagent reply' }], { isSidechain: true }),
      user('caveat', { isMeta: true }),
      user([{ type: 'tool_result', content: 'output' }]),
      user('<task-notification>done</task-notification>'),
      user([{ type: 'text', text: '<system-reminder>x</system-reminder>' }]),
      assistant([{ type: 'text', text: '   ' }, { type: 'thinking', thinking: 'hmm' }]),
      JSON.stringify({ type: 'system', content: 'x' }),
      user('real'),
    ];
    expect(transcriptTurns(lines)).toEqual([{ kind: 'user', text: 'real' }]);
  });

  it('ignores a line cut by the tail read, and blank lines', () => {
    const lines = ['ontent":"half a line"}}', '', user('after')];
    expect(transcriptTurns(lines)).toEqual([{ kind: 'user', text: 'after' }]);
  });

  it('keeps the last entries', () => {
    const lines = Array.from({ length: 10 }, (_, i) => user(`p${i}`));
    expect(transcriptTurns(lines, 3).map((t) => t.text)).toEqual(['p7', 'p8', 'p9']);
    expect(DETAIL_TURNS).toBe(40);
    expect(DETAIL_TAIL_BYTES).toBe(262144);
    expect(transcriptTurns(Array.from({ length: 50 }, (_, i) => user(`p${i}`)))).toHaveLength(40);
  });

  it('counts only prompts and replies toward the limit, keeping the tool calls among them', () => {
    const call = (cmd: string) => assistant([{ type: 'tool_use', name: 'Bash', input: { command: cmd } }]);
    const lines = [user('p0'), call('a'), user('p1'), call('b'), call('c'), assistant([{ type: 'text', text: 'r1' }]), call('d')];
    expect(transcriptTurns(lines, 2)).toEqual([
      { kind: 'user', text: 'p1' },
      { kind: 'tool', text: '- Bash b', state: 'running', arg: 'b', tool: 'Bash' },
      { kind: 'tool', text: '- Bash c', state: 'running', arg: 'c', tool: 'Bash' },
      { kind: 'assistant', text: 'r1' },
      { kind: 'tool', text: '- Bash d', state: 'running', arg: 'd', tool: 'Bash' },
    ]);
  });

  it('caps long text', () => {
    const [turn] = transcriptTurns([assistant([{ type: 'text', text: 'x'.repeat(9000) }])]);
    expect(turn.text.length).toBe(8000);
    expect(turn.text.endsWith('…')).toBe(true);
  });

  it('keeps text exactly, markup included (the page renders it as text)', () => {
    expect(transcriptTurns([user('<b>hi</b> & "you"')])).toEqual([]);
    expect(transcriptTurns([user('say <b>hi</b> & "you"')])).toEqual([{ kind: 'user', text: 'say <b>hi</b> & "you"' }]);
  });

  it('shows a message queued during a turn (a queued_command attachment) as the user said it', () => {
    const queued = JSON.stringify({ type: 'attachment', attachment: { type: 'queued_command', prompt: 'and then say banana\nsecond line', commandMode: 'prompt' } });
    const other = JSON.stringify({ type: 'attachment', attachment: { type: 'hook_success', prompt: 'not said' } });
    expect(transcriptTurns([user('run it'), queued, other, assistant([{ type: 'text', text: 'Banana.' }])])).toEqual([
      { kind: 'user', text: 'run it' },
      { kind: 'user', text: 'and then say banana\nsecond line', queued: true },
      { kind: 'assistant', text: 'Banana.' },
    ]);
  });

  it('shows a pasted prompt (several lines, wrapped in pasted_content tags) without its tags', () => {
    const pasted = '<pasted_content id="e511">\nfirst line\nsecond line\n</pasted_content>';
    expect(transcriptTurns([user(pasted), user([{ type: 'text', text: pasted }])])).toEqual([
      { kind: 'user', text: 'first line\nsecond line' },
      { kind: 'user', text: 'first line\nsecond line' },
    ]);
    // Other markup at the start is still a wrapper, not the user's words.
    expect(transcriptTurns([user('<task-notification>x</task-notification>')])).toEqual([]);
  });

  it("gives each turn its line's uuid (and the block's index in an assistant line), and each tool call its outcome", () => {
    const lines = [
      user('go', { uuid: 'u1' }),
      assistant(
        [
          { type: 'text', text: 'On it.' },
          { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls -R\nmore', description: 'List files' } },
          { type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'false' } },
          { type: 'tool_use', id: 't3', name: 'Read', input: { file_path: '/w/a' } },
        ],
        { uuid: 'a1' },
      ),
      user([{ type: 'tool_result', tool_use_id: 't1', content: 'x' }], { uuid: 'r1' }),
      user([{ type: 'tool_result', tool_use_id: 't2', content: 'exit 1', is_error: true }], { uuid: 'r2' }),
    ];
    expect(transcriptTurns(lines)).toEqual([
      { kind: 'user', text: 'go', id: 'u1' },
      { kind: 'assistant', text: 'On it.', id: 'a1:0' },
      { kind: 'tool', text: '- Bash List files', id: 'a1:1', state: 'done', arg: 'ls -R', tool: 'Bash', note: 'List files', result: 'x' },
      { kind: 'tool', text: '- Bash false', id: 'a1:2', state: 'error', arg: 'false', tool: 'Bash', result: 'exit 1' },
      { kind: 'tool', text: '- Read /w/a', id: 'a1:3', state: 'running', arg: '/w/a', tool: 'Read' },
    ]);
  });

  it('shows an interrupt as a note, slash commands as the user typed them, and what a local command printed', () => {
    const system = (content: string) => JSON.stringify({ type: 'system', subtype: 'local_command', content });
    const lines = [
      user('<command-message>greet</command-message>\n<command-name>/greet</command-name>\n<command-args>Ana</command-args>'),
      user('<command-message>hello</command-message>\n<command-name>/hello</command-name>'),
      user([{ type: 'text', text: '[Request interrupted by user for tool use]' }]),
      user('[Request interrupted by user]'),
      user('<local-command-caveat>The command below was run directly</local-command-caveat>', { isMeta: true }),
      user('<command-name>/clear</command-name>\n            <command-message>clear</command-message>\n            <command-args></command-args>'),
      system('<local-command-stdout></local-command-stdout>'),
      system('<command-name>/context</command-name>\n <command-message>context</command-message>\n <command-args></command-args>'),
      system('<local-command-stdout> \u001b[1mContext usage\u001b[22m\n\u001b[38;5;244m⛀ ⛁\u001b[39m  Haiku</local-command-stdout>'),
      user('<local-command-stdout>Kept model as `Haiku`</local-command-stdout>'),
    ];
    expect(transcriptTurns(lines)).toEqual([
      { kind: 'user', text: '/greet Ana' },
      { kind: 'user', text: '/hello' },
      { kind: 'system', text: 'Interrupted' },
      { kind: 'system', text: 'Interrupted' },
      { kind: 'user', text: '/clear' },
      { kind: 'user', text: '/context' },
      { kind: 'output', text: ' Context usage\n⛀ ⛁  Haiku' },
      { kind: 'output', text: 'Kept model as `Haiku`' },
    ]);
    expect(slashCommand('plain words')).toBeUndefined();
    expect(localOutput('<local-command-stderr>oops</local-command-stderr>')).toBe('oops');
  });

  it('shows the summary a compacted conversation starts with as a note, the summary under it', () => {
    const summary = 'This session is being continued from a previous conversation that ran out of context. Summary: …';
    const lines = [user(summary, { isCompactSummary: true, isVisibleInTranscriptOnly: true }), user([{ type: 'text', text: summary }]), user('go on')];
    expect(transcriptTurns(lines)).toEqual([
      { kind: 'system', text: 'Conversation compacted', detail: summary },
      { kind: 'system', text: 'Conversation compacted', detail: summary },
      { kind: 'user', text: 'go on' },
    ]);
  });

  it("keeps a prompt's time, for telling its turn from a newer one", () => {
    expect(transcriptTurns([user('go', { timestamp: '2026-12-02T20:02:14.105Z' })])).toEqual([{ kind: 'user', text: 'go', at: Date.parse('2026-12-02T20:02:14.105Z') }]);
  });

  it("details each tool call for its row: Bash's description, what it returned (cut), an Edit's or a Write's change", () => {
    const long = Array.from({ length: 70 }, (_, i) => `line ${i + 1}`).join('\n');
    const lines = [
      assistant(
        [
          { type: 'tool_use', id: 'r', name: 'Read', input: { file_path: '/w/src/math.js' } },
          { type: 'tool_use', id: 'e', name: 'Edit', input: { file_path: '/w/src/math.js', old_string: 'a\nb\nc', new_string: 'a\nB\nB2\nB3\nc' } },
          { type: 'tool_use', id: 'w', name: 'Write', input: { file_path: '/w/NOTES.md', content: 'one\ntwo\n' } },
          { type: 'tool_use', id: 'b', name: 'Bash', input: { command: 'ls -la', description: 'List the folder' } },
        ],
        { uuid: 'a' },
      ),
      user(
        [
          { type: 'tool_result', tool_use_id: 'r', content: [{ type: 'text', text: long }] },
          { type: 'tool_result', tool_use_id: 'e', content: 'The file was updated.' },
          { type: 'tool_result', tool_use_id: 'w', content: 'File created.' },
          { type: 'tool_result', tool_use_id: 'b', content: 'total 0\n' },
        ],
        { uuid: 'u' },
      ),
    ];
    const [read, edit, write, bash] = transcriptTurns(lines);
    expect(read).toMatchObject({ tool: 'Read', arg: '/w/src/math.js', resultLines: 70 });
    expect(read.result!.split('\n')).toHaveLength(60);
    // The change, its unchanged lines as context; its result only says it was made.
    expect(edit).toMatchObject({ tool: 'Edit', diff: [' a', '-b', '+B', '+B2', '+B3', ' c'], added: 3, removed: 1 });
    expect(edit.result).toBeUndefined();
    expect(write).toMatchObject({ tool: 'Write', diff: ['+one', '+two'], added: 2, removed: 0 });
    expect(bash).toMatchObject({ tool: 'Bash', arg: 'ls -la', note: 'List the folder', result: 'total 0' });
  });
});
