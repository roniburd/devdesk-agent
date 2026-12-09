import { describe, expect, it } from 'vitest';
import { claudeModeOf, planEntriesOf, sessionModeOf, toolCallOf, toolKind, type ToolKind } from '../src/core/acp';

describe('toolKind', () => {
  it("maps each of Claude Code's tools to its ACP kind, and any other tool to other", () => {
    const table: [string, ToolKind][] = [
      ['Read', 'read'],
      ['NotebookRead', 'read'],
      ['Edit', 'edit'],
      ['MultiEdit', 'edit'],
      ['Write', 'edit'],
      ['NotebookEdit', 'edit'],
      ['Grep', 'search'],
      ['Glob', 'search'],
      ['Bash', 'execute'],
      ['BashOutput', 'execute'],
      ['KillShell', 'execute'],
      ['WebFetch', 'fetch'],
      ['WebSearch', 'fetch'],
      ['ExitPlanMode', 'switch_mode'],
      ['Task', 'think'],
      ['Agent', 'think'],
      ['AskUserQuestion', 'other'],
      ['mcp__github__create_issue', 'other'],
      ['toString', 'other'],
      ['', 'other'],
    ];
    for (const [name, kind] of table) expect(toolKind(name), name).toBe(kind);
  });
});

describe('sessionModeOf', () => {
  it('keeps the modes Claude Code names and maps manual to default', () => {
    for (const m of ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions']) expect(sessionModeOf(m)).toBe(m);
    expect(sessionModeOf('manual')).toBe('default');
  });
  it('gives undefined for anything else', () => {
    for (const junk of [undefined, null, '', 'bypass', 'Plan', 3, {}, ['plan'], 'constructor']) expect(sessionModeOf(junk)).toBeUndefined();
  });
});

describe('claudeModeOf', () => {
  it('maps each mode to the one the status line would show', () => {
    expect(claudeModeOf('default')).toBe('default');
    expect(claudeModeOf('acceptEdits')).toBe('acceptEdits');
    expect(claudeModeOf('plan')).toBe('plan');
    expect(claudeModeOf('auto')).toBe('auto');
    expect(claudeModeOf('bypassPermissions')).toBe('bypass');
  });
  it('gives undefined for dontAsk and no mode', () => {
    expect(claudeModeOf('dontAsk')).toBeUndefined();
    expect(claudeModeOf(undefined)).toBeUndefined();
  });
});

describe('planEntriesOf', () => {
  it('turns TodoWrite items into medium priority entries, from the list or the tool input', () => {
    const todos = [
      { content: 'Read the code', status: 'completed', activeForm: 'Reading the code' },
      { content: 'Fix the bug', status: 'in_progress' },
      { content: 'Run the tests', status: 'pending' },
    ];
    const entries = [
      { content: 'Read the code', priority: 'medium', status: 'completed' },
      { content: 'Fix the bug', priority: 'medium', status: 'in_progress' },
      { content: 'Run the tests', priority: 'medium', status: 'pending' },
    ];
    expect(planEntriesOf(todos)).toEqual(entries);
    expect(planEntriesOf({ todos })).toEqual(entries);
  });
  it('leaves out items without text or with an unknown status, and gives none for junk', () => {
    expect(planEntriesOf([{ content: '', status: 'pending' }, { content: 'x', status: 'done' }, { status: 'pending' }, null, 'x', { content: 'ok', status: 'pending' }])).toEqual([
      { content: 'ok', priority: 'medium', status: 'pending' },
    ]);
    for (const junk of [undefined, null, 'x', 3, {}, { todos: 'x' }]) expect(planEntriesOf(junk)).toEqual([]);
  });
});

describe('toolCallOf', () => {
  it('gives an Edit its change as a diff and its file as the location', () => {
    const input = { file_path: '/w/a.ts', old_string: 'a', new_string: 'b' };
    expect(toolCallOf({ id: 'toolu_1', name: 'Edit', input }, 'pending')).toEqual({
      toolCallId: 'toolu_1',
      title: 'Edit /w/a.ts',
      kind: 'edit',
      status: 'pending',
      content: [{ type: 'diff', path: '/w/a.ts', oldText: 'a', newText: 'b' }],
      locations: [{ path: '/w/a.ts' }],
      rawInput: input,
    });
  });
  it('gives a Write oldText null, as for a new file', () => {
    const call = toolCallOf({ id: 'toolu_2', name: 'Write', input: { file_path: '/w/new.ts', content: 'x = 1\n' } }, 'completed');
    expect(call.content).toEqual([{ type: 'diff', path: '/w/new.ts', oldText: null, newText: 'x = 1\n' }]);
    expect(call.status).toBe('completed');
  });
  it('gives a MultiEdit one diff per edit', () => {
    const input = { file_path: '/w/a.ts', edits: [{ old_string: 'a', new_string: 'b' }, { old_string: 'c', new_string: 'd' }, 'junk'] };
    expect(toolCallOf({ id: 't', name: 'MultiEdit', input }, 'pending').content).toEqual([
      { type: 'diff', path: '/w/a.ts', oldText: 'a', newText: 'b' },
      { type: 'diff', path: '/w/a.ts', oldText: 'c', newText: 'd' },
    ]);
  });
  it('titles other tools by what they work on, and keeps a title the caller gives', () => {
    const bash = toolCallOf({ id: 't', name: 'Bash', input: { command: 'npm test' } }, 'in_progress');
    expect(bash).toEqual({ toolCallId: 't', title: 'Bash npm test', kind: 'execute', status: 'in_progress', content: [], rawInput: { command: 'npm test' } });
    expect(toolCallOf({ id: 't', name: 'Bash', input: { command: 'npm test', description: 'Run the tests' } }, 'pending').title).toBe('Bash Run the tests');
    expect(toolCallOf({ id: 't', name: 'Grep', input: { pattern: 'TODO' } }, 'pending').title).toBe('Grep TODO');
    expect(toolCallOf({ id: 't', name: 'WebFetch', input: { url: 'https://example.com' } }, 'pending').title).toBe('WebFetch https://example.com');
    expect(toolCallOf({ id: 't', name: 'Read', input: { file_path: '/w/a.ts' }, title: 'Read a.ts' }, 'pending').title).toBe('Read a.ts');
  });
  it('copes with a missing or malformed input', () => {
    expect(toolCallOf({ id: 't', name: 'Edit' }, 'failed')).toEqual({ toolCallId: 't', title: 'Edit', kind: 'edit', status: 'failed', content: [] });
    expect(toolCallOf({ id: 't', name: 'Edit', input: { file_path: '/w/a.ts', new_string: 'b' } }, 'pending').content).toEqual([]);
    expect(toolCallOf({ id: 't', name: 'Write', input: 'x' }, 'pending')).toMatchObject({ title: 'Write', content: [], rawInput: 'x' });
  });
});
