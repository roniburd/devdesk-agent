import { describe, expect, it } from 'vitest';
import { modelLabel, screenContextPct, sessionMeta, transcriptClaudeVersion, transcriptMeta } from '../../src/core/web/sessionMeta';

const line = (o: object) => JSON.stringify(o);
const request = (model: string, effort?: string, querySource = 'repl_main_thread:outputStyle:Concise') =>
  line({ type: 'api-request', querySource, params: { model, ...(effort ? { output_config: { effort } } : {}) } });
const reply = (model: string, usage: object, extra: object = {}) => line({ type: 'assistant', message: { model, usage, content: [] }, ...extra });

describe('modelLabel', () => {
  it.each([
    ['claude-opus-5-5', 'Opus 5.5'],
    ['global.anthropic.claude-haiku-5-5', 'Haiku 5.5'],
    ['claude-sonnet-4-5-20250929', 'Sonnet 4.5'],
    ['claude-opus-4-6[1m]', 'Opus 4.6 (1M)'],
    ['claude-fable', 'Fable'],
    ['my-router', 'my-router'],
  ])('%s -> %s', (id, label) => expect(modelLabel(id)).toBe(label));
});

describe('transcriptMeta', () => {
  it("takes the model and effort from the main conversation's last request, and the context from the last reply's usage", () => {
    const lines = [
      request('claude-sonnet-5', 'high'),
      reply('claude-sonnet-5', { input_tokens: 1, cache_read_input_tokens: 100 }),
      request('claude-opus-5-5', 'medium'),
      request('claude-haiku-5-5', 'low', 'sdk'),
      reply('claude-haiku-5-5', { input_tokens: 9, cache_read_input_tokens: 9_000 }, { isSidechain: true }),
      reply('claude-opus-5-5', { input_tokens: 2, cache_creation_input_tokens: 579, cache_read_input_tokens: 42_861 }),
    ];
    expect(transcriptMeta(lines)).toEqual({ model: 'Opus 5.5', effort: 'medium', contextTokens: 43_442 });
  });

  it('falls back to the reply’s model without requests, and knows nothing without either', () => {
    expect(transcriptMeta([reply('claude-opus-5-5', {})])).toEqual({ model: 'Opus 5.5' });
    expect(transcriptMeta(['not json', line({ type: 'user', message: { content: 'hi' } })])).toEqual({});
  });
});

describe('screenContextPct', () => {
  const screen = (status: string) => ['⏺ Done.', '', '─'.repeat(20), '❯ ', '─'.repeat(20), status].join('\n');

  it('reads the context percentage the status line under the prompt shows', () => {
    expect(screenContextPct(screen('  Haiku 5.5 | Context: 5% | 17h left'))).toBe(5);
    expect(screenContextPct(screen('  Opus · context 43% · 5h 20%'))).toBe(43);
    expect(screenContextPct(screen('  \x1b[2mContext left until auto-compact: 8%\x1b[0m'))).toBe(92);
  });

  it('reads nothing above the prompt or without a status line', () => {
    expect(screenContextPct(['context 50%', '❯ ', '  ⏵⏵ auto mode on'].join('\n'))).toBeUndefined();
    expect(screenContextPct('no prompt here, context 50%')).toBeUndefined();
  });

  it('goes with the transcript in sessionMeta', () => {
    expect(sessionMeta([request('claude-opus-5-5', 'high')], screen('Context: 12%'))).toEqual({ model: 'Opus 5.5', effort: 'high', contextPct: 12 });
    expect(sessionMeta([], '')).toBeUndefined();
  });
});

describe('transcriptClaudeVersion', () => {
  it('is the version the newest line names, without a suffix', () => {
    const l = (v?: string) => JSON.stringify({ type: 'assistant', ...(v ? { version: v } : {}) });
    expect(transcriptClaudeVersion([l('2.1.300'), l('2.1.339-beta.1'), l()])).toBe('2.1.339');
    expect(transcriptClaudeVersion([l('2.1.300'), 'garbled "version"'])).toBe('2.1.300');
    expect(transcriptClaudeVersion([l('latest'), l()])).toBeUndefined();
  });
});
