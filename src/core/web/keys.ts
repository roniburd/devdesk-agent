import { isPaneId } from '../tmux';
import { WEB_KEYS, type WebKey } from './types';

/** The keys the page may press in a session's pane: a dialog's choices, Enter, Escape (also to interrupt), arrows, Tab, Shift+Tab, Ctrl+C, and `clear`. */
export const isWebKey = (k: unknown): k is WebKey => typeof k === 'string' && (WEB_KEYS as readonly string[]).includes(k);

const paneOk = (target: string) => isPaneId(target) || /^=[^:;]+:$/.test(target);

/**
 * ['send-keys', '-t', target, key]; throws on a target that is not a pane id / `=session:` (as sendKeysArgs) or a key
 * not in WEB_KEYS, and on `clear`, which is no tmux key (see `clearLineArgs`).
 */
export function keyArgs(target: string, key: WebKey): string[] {
  if (!paneOk(target)) throw new Error(`not a tmux pane target: ${target}`);
  if (!isWebKey(key) || key === 'clear') throw new Error(`not a key web access sends: ${String(key)}`);
  return ['send-keys', '-t', target, key];
}

/**
 * The keys that delete one line of what is typed at Claude's prompt, wherever the cursor is in it: Ctrl+E (end of the
 * line), Ctrl+K (the line break after it, joining the next line), Ctrl+U (back to the line's start). Claude Code takes
 * them as a shell's line editor does; pressed at an empty prompt they do nothing. `clear` presses them until the prompt
 * is empty. Escape twice would clear it in one go, but interrupts Claude while it works, and opens the rewind menu at an
 * empty prompt.
 */
export function clearLineArgs(target: string): string[] {
  if (!paneOk(target)) throw new Error(`not a tmux pane target: ${target}`);
  return ['send-keys', '-t', target, 'C-e', 'C-k', 'C-u'];
}
