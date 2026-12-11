// The Screen tab's terminal box: the phone keyboard's way into Claude's prompt. The box holds what was typed since
// the last special key, and each change goes to the pane as it is typed (core/web/terminal.ts `boxOps`), so Claude
// Code's own prompt, which the terminal above shows, is the only draft: its `/` menu, completions and dialogs answer
// as they do on the desktop, and autocorrect, swipe typing and dictation work as in any text box. After a special key
// (Enter, Tab, an arrow…) the box starts empty again, because Claude may have changed the prompt in ways the box can't
// know (a completion, a menu choice, a submitted prompt).
import { boxOps, type TermKey, type TermOp } from '../../core/web/terminal';
import { keepFocus } from './composerKit';
import { h } from './dom';

/** How long ^C waits for its second tap. */
export const CTRL_C_ARMED_MS = 3000;

export interface TermInputDeps {
  /** Types `ops` (after what was sent before); true once they were typed. */
  send(ops: TermOp[]): Promise<boolean>;
}

export interface TermInput {
  el: HTMLElement;
  text: HTMLTextAreaElement;
  focus(): void;
  /** Empties the box (what it typed stays typed in Claude's prompt). */
  reset(): void;
  setEnabled(on: boolean): void;
  /**
   * A dialog with `choices` numbered rows is open (undefined: none): its digits lead the key row. The box starts again
   * when a dialog opens or closes, as the dialog takes the keys without them landing in Claude's prompt.
   */
  setDialog(choices: number | undefined): void;
}

/** The keys the Keys button shows: the rest of what a phone keyboard lacks. Esc, ^C and Send are always in the row. */
const TRAY: ReadonlyArray<{ key: TermKey; text: string; label: string }> = [
  { key: 'Tab', text: 'Tab', label: 'Tab' },
  { key: 'BTab', text: '⇧Tab', label: 'Shift+Tab' },
  { key: 'Up', text: '↑', label: 'Up' },
  { key: 'Down', text: '↓', label: 'Down' },
  { key: 'Left', text: '←', label: 'Left' },
  { key: 'Right', text: '→', label: 'Right' },
];

/** What ^C says while it waits for its second tap. */
export const CTRL_C_AGAIN = 'Tap ^C again to send Ctrl+C.';

/** Hardware keys the box sends as keys (the arrows and Backspace only when the box is empty, where they would do nothing). */
const KEYDOWN: Record<string, TermKey> = { ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right', Backspace: 'BSpace' };

export function termInput(deps: TermInputDeps): TermInput {
  const text = h('textarea', {
    class: 'term-text',
    attrs: { rows: '1', 'aria-label': "Type into Claude's prompt", placeholder: 'Type to Claude…', enterkeyhint: 'send', autocomplete: 'off' },
  }) as HTMLTextAreaElement;
  /** What the box has typed into Claude's prompt (sent, and confirmed by the daemon), and what it sent so far. */
  let confirmed = '';
  let sent = '';
  /** Counts the box's buffers, so the answer to a send from before a reset does not touch the new one. */
  let gen = 0;
  let composing = false;
  let armed: number | undefined;

  const markUnsent = (on: boolean) => text.classList.toggle('unsent', on);

  /** Sends what changed in the box since the last send. */
  function sync(): void {
    if (composing) return;
    const now = text.value;
    const ops = boxOps(sent, now);
    if (!ops.length) return;
    sent = now;
    const mine = gen;
    void deps.send(ops).then((ok) => {
      if (mine !== gen) {
        if (!ok) markUnsent(true);
        return;
      }
      if (ok) {
        confirmed = now;
        if (sent === confirmed) markUnsent(false);
      } else {
        // Not typed: the next change sends again from what Claude has.
        sent = confirmed;
        markUnsent(true);
      }
    });
  }

  function reset(): void {
    gen++;
    text.value = '';
    confirmed = '';
    sent = '';
    markUnsent(false);
  }

  /** A special key: what the box has goes first, then the key, and the box starts again. */
  function press(key: TermKey): void {
    sync();
    void deps.send([{ key }]).then((ok) => {
      if (!ok) markUnsent(true);
    });
    reset();
  }

  // A key waiting for its second tap says so over the row, as the Transcript's tray does.
  const hint = h('p', { class: 'tray-hint', attrs: { role: 'status', 'aria-live': 'polite' } });
  hint.hidden = true;
  const disarm = (btn: HTMLElement) => {
    if (armed !== undefined) window.clearTimeout(armed);
    armed = undefined;
    btn.classList.remove('armed');
    btn.setAttribute('aria-label', 'Ctrl+C');
    hint.hidden = true;
    hint.textContent = '';
  };
  const ctrlC = (btn: HTMLElement) => {
    if (armed !== undefined) {
      disarm(btn);
      press('C-c');
      return;
    }
    btn.classList.add('armed');
    btn.setAttribute('aria-label', CTRL_C_AGAIN);
    hint.textContent = CTRL_C_AGAIN;
    hint.hidden = false;
    armed = window.setTimeout(() => disarm(btn), CTRL_C_ARMED_MS);
  };

  const button = (cls: string, label: string, text: string, key: string, click: () => void): HTMLElement => {
    const b = h('button', { class: cls, text, attrs: { type: 'button', 'data-key': key, 'aria-label': label }, on: { click } });
    keepFocus(b);
    return b;
  };
  const digits = h('div', { class: 'term-digits', attrs: { role: 'group', 'aria-label': "The dialog's choices" } });
  digits.hidden = true;
  let dialogChoices: number | undefined;
  const tray = h(
    'div',
    { class: 'term-tray', attrs: { id: 'term-tray', role: 'group', 'aria-label': 'More keys' } },
    ...TRAY.map((k) => button('button tray-key', k.label, k.text, k.key, () => press(k.key))),
  );
  tray.hidden = true;
  const keysToggle = button('button keys-toggle', 'Keys', 'Keys', 'keys', () => openTray(tray.hidden));
  keysToggle.removeAttribute('data-key');
  keysToggle.setAttribute('aria-expanded', 'false');
  keysToggle.setAttribute('aria-controls', 'term-tray');
  function openTray(open: boolean): void {
    tray.hidden = !open;
    keysToggle.setAttribute('aria-expanded', String(open));
    keysToggle.classList.toggle('on', open);
  }
  /** `/` types a slash where the cursor is: at the start of the box, Claude's own command menu opens in the terminal. */
  const slash = button('pill slash-button', 'Skills and commands', '/', '/', () => {
    const at = text.selectionStart ?? text.value.length;
    text.setRangeText('/', at, text.selectionEnd ?? at, 'end');
    text.focus();
    sync();
  });
  slash.removeAttribute('data-key');
  const ctrlCButton: HTMLElement = button('button term-ctrl-c', 'Ctrl+C', '^C', 'C-c', () => ctrlC(ctrlCButton));
  const actions = h(
    'div',
    { class: 'term-actions' },
    slash,
    keysToggle,
    button('button interrupt', 'Escape', 'Esc', 'Escape', () => press('Escape')),
    ctrlCButton,
    button('button primary send', 'Send (Enter)', 'Send', 'Enter', () => press('Enter')),
  );
  const all = () => [...digits.querySelectorAll('button'), ...tray.querySelectorAll('button'), ...actions.querySelectorAll('button')];

  text.addEventListener('compositionstart', () => (composing = true));
  text.addEventListener('compositionend', () => {
    composing = false;
    sync();
  });
  text.addEventListener('input', (e) => {
    if ((e as InputEvent).isComposing) return;
    sync();
  });
  text.addEventListener('keydown', (e) => {
    if (e.isComposing || composing) return;
    if (e.key === 'Enter' && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      press('Enter');
    } else if (e.key === 'Tab' && !e.altKey && !e.metaKey && !e.ctrlKey) {
      e.preventDefault();
      press(e.shiftKey ? 'BTab' : 'Tab');
    } else if (e.key === 'Escape') {
      e.preventDefault();
      press('Escape');
    } else if (e.key === 'c' && e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      press('C-c');
    } else if (KEYDOWN[e.key] && text.value === '' && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      void deps.send([{ key: KEYDOWN[e.key] }]);
    }
  });

  const el = h('div', { class: 'term-input' }, text, hint, digits, tray, actions);
  return {
    el,
    text,
    focus: () => text.focus(),
    reset,
    setEnabled(on) {
      text.disabled = !on;
      for (const b of all()) b.toggleAttribute('disabled', !on);
    },
    setDialog(choices) {
      const n = choices === undefined ? undefined : Math.min(9, Math.max(3, choices));
      if (n === dialogChoices) return;
      if ((n === undefined) !== (dialogChoices === undefined)) reset();
      dialogChoices = n;
      digits.hidden = n === undefined;
      digits.replaceChildren(
        ...Array.from({ length: n ?? 0 }, (_, i) => {
          const b = h('button', {
            class: 'button tray-key digit',
            text: String(i + 1),
            attrs: { type: 'button', 'data-key': String(i + 1), 'aria-label': `Option ${i + 1}` },
            on: {
              click: () => {
                sync();
                void deps.send([{ text: String(i + 1) }]);
                reset();
              },
            },
          });
          keepFocus(b);
          return b;
        }),
      );
    },
  };
}
