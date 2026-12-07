import { describe, expect, it } from 'vitest';
import { clearLineArgs, isWebKey, keyArgs } from '../../src/core/web/keys';
import { TRAY_KEYS, WEB_KEYS } from '../../src/core/web/types';

describe('keys', () => {
  it.each(WEB_KEYS.filter((k) => k !== 'clear').map((k) => [k]))('sends %s as one key', (key) => {
    expect(keyArgs('%3', key)).toEqual(['send-keys', '-t', '%3', key]);
    expect(keyArgs('=cc-main:', key)).toEqual(['send-keys', '-t', '=cc-main:', key]);
  });

  it('knows the keys', () => {
    expect(isWebKey('Escape')).toBe(true);
    expect(isWebKey('C-c')).toBe(true);
    expect(isWebKey('BTab')).toBe(true);
    expect(isWebKey('C-z')).toBe(false);
    expect(isWebKey(undefined)).toBe(false);
    expect(isWebKey(1)).toBe(false);
  });

  it('throws on a bad target', () => {
    expect(() => keyArgs('cc-main', 'Enter')).toThrow();
    expect(() => keyArgs('%3;kill-server', 'Enter')).toThrow();
    expect(() => keyArgs('', 'Enter')).toThrow();
  });

  it('throws on a key outside the list, and on clear, which is no tmux key', () => {
    expect(() => keyArgs('%3', 'C-z' as 'Enter')).toThrow();
    expect(() => keyArgs('%3', 'clear')).toThrow();
    expect(isWebKey('clear')).toBe(true);
  });

  it("the Keys tray's keys are web keys: Esc, the arrows, Tab, Shift+Tab, Ctrl+C and clear", () => {
    expect(TRAY_KEYS).toEqual(['Escape', 'Up', 'Down', 'Left', 'Right', 'Tab', 'BTab', 'C-c', 'clear']);
    for (const k of TRAY_KEYS) expect(isWebKey(k)).toBe(true);
  });

  it("clears a line of Claude's prompt with the line editor's keys, wherever the cursor is", () => {
    expect(clearLineArgs('%3')).toEqual(['send-keys', '-t', '%3', 'C-e', 'C-k', 'C-u']);
    expect(() => clearLineArgs('%3;kill-server')).toThrow();
  });
});
