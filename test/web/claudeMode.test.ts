import { describe, expect, it } from 'vitest';
import { claudeMode, MODE_NAMES, nextModeRisky } from '../../src/core/web/claudeMode';

/** The bottom of a Claude Code 2.1.330 screen (from the lab), with `status` as the line under the box. */
const screen = (status: string | undefined) =>
  ['⏺ Hi there.', '', '────────────────────────────────', '❯ ', '────────────────────────────────', '  Haiku 5.5 | Context: 0%', ...(status === undefined ? [] : [status])].join('\n');

describe('claudeMode', () => {
  it("reads each mode from the status line under Claude's prompt, as Shift+Tab cycles them", () => {
    expect(claudeMode(screen('  ⏸ manual mode on'))).toBe('manual');
    expect(claudeMode(screen('  ⏵⏵ accept edits on (shift+tab to cycle)'))).toBe('acceptEdits');
    expect(claudeMode(screen('  ⏸ plan mode on (shift+tab to cycle)'))).toBe('plan');
    expect(claudeMode(screen('  ⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt'))).toBe('auto');
    expect(claudeMode(screen('  ⏵⏵ bypass permissions on (shift+tab to cycle)'))).toBe('bypass');
    expect(claudeMode(screen(undefined))).toBe('default');
    expect(claudeMode(`\x1b[38;5;220m${screen('  \x1b[38;5;220m⏵⏵\x1b[39m \x1b[38;5;220mauto mode on')}`)).toBe('auto');
  });

  it('never reads text Claude printed above the prompt, and knows nothing without a prompt box', () => {
    expect(claudeMode(`  ⏵⏵ auto mode on\n${screen(undefined)}`)).toBe('default');
    expect(claudeMode(' Do you want to proceed?\n ❯ 1. Yes\n   2. No')).toBeUndefined();
    expect(claudeMode('Do you want to proceed?\n  1. Yes')).toBeUndefined();
  });

  it('asks first when Shift+Tab would turn on auto mode or bypass permissions', () => {
    expect(['default', 'manual', 'acceptEdits', 'auto'].map((m) => nextModeRisky(m as never))).toEqual([false, false, false, false]);
    expect(nextModeRisky('plan')).toBe(true);
    expect(nextModeRisky('bypass')).toBe(true);
    expect(nextModeRisky(undefined)).toBe(true);
    expect(MODE_NAMES.acceptEdits).toBe('Accept edits');
  });

  it('knows no mode while the status line under the box does not show (a frame drawn half way, mid-turn)', () => {
    const top = ['⏺ Working on it.', '────────────────', '❯ ', '────────────────'];
    expect(claudeMode(top.join('\n'))).toBeUndefined();
    expect(claudeMode([...top, '', ''].join('\n'))).toBeUndefined();
    // The box without its bottom rule yet.
    expect(claudeMode(['────────────────', '❯ hello'].join('\n'))).toBeUndefined();
    // 2.1.337 (lab): the custom status line, then the mode, with the effort at the right.
    expect(claudeMode([...top, '  Haiku 5.5 | Context: 0%                                    ◐ medium · /effort', '  ⏸ manual mode on · esc to interrupt'].join('\n'))).toBe('manual');
  });
});
