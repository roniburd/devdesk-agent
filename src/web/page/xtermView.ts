// The Screen tab's terminal emulator: xterm.js, the emulator VS Code's terminal uses, behind the small TermLike
// interface liveScreen.ts drives (the page tests drive a fake). It only shows: what is typed goes through the terminal
// box (termInput.ts), never through xterm's own keyboard handling, so a phone keyboard's autocorrect and dictation work.
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';

export interface TermLike {
  readonly cols: number;
  readonly rows: number;
  open(el: HTMLElement): void;
  write(bytes: Uint8Array): void;
  resize(cols: number, rows: number): void;
  reset(): void;
  /** The size that fits the element the terminal is in, at its font; undefined before it is laid out. */
  fit(): { cols: number; rows: number } | undefined;
  setFont(px: number): void;
  scrollToBottom(): void;
  dispose(): void;
}

/**
 * xterm.js styles itself with `<style>` elements it writes (theme colours, cell size), which the page's CSP
 * (`default-src 'self'`) blocks. Their text goes into constructed stylesheets instead (document.adoptedStyleSheets):
 * the CSSOM is not subject to the CSP, so the page keeps its policy.
 */
export function mirrorStyles(root: HTMLElement): { stop(): void } {
  const sheets = new Map<HTMLStyleElement, { sheet: CSSStyleSheet; text: string }>();
  const canAdopt = typeof CSSStyleSheet !== 'undefined' && 'replaceSync' in CSSStyleSheet.prototype && 'adoptedStyleSheets' in document;
  const sync = () => {
    if (!canAdopt) return;
    const now = new Set(root.querySelectorAll('style'));
    for (const [el, s] of sheets) {
      if (now.has(el)) continue;
      sheets.delete(el);
      document.adoptedStyleSheets = document.adoptedStyleSheets.filter((x) => x !== s.sheet);
    }
    for (const el of now) {
      const text = el.textContent ?? '';
      let s = sheets.get(el);
      if (!s) {
        s = { sheet: new CSSStyleSheet(), text: '' };
        sheets.set(el, s);
        document.adoptedStyleSheets = [...document.adoptedStyleSheets, s.sheet];
      }
      if (s.text !== text) {
        s.sheet.replaceSync(text);
        s.text = text;
      }
    }
  };
  const observer = new MutationObserver(sync);
  observer.observe(root, { childList: true, subtree: true, characterData: true });
  sync();
  return {
    stop: () => {
      observer.disconnect();
      const mine = new Set([...sheets.values()].map((s) => s.sheet));
      document.adoptedStyleSheets = document.adoptedStyleSheets.filter((x) => !mine.has(x));
      sheets.clear();
    },
  };
}

/** The page's terminal colours (`--screen-bg`, `--screen-fg`, `--ansi-0` to `--ansi-15`, which follow light and dark). */
function theme(): Record<string, string | undefined> {
  const css = getComputedStyle(document.documentElement);
  const v = (n: string) => css.getPropertyValue(n).trim() || undefined;
  const names = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'];
  const t: Record<string, string | undefined> = { background: v('--screen-bg'), foreground: v('--screen-fg'), cursor: v('--screen-fg') };
  names.forEach((n, i) => {
    t[n] = v(`--ansi-${i}`);
    t[`bright${n[0].toUpperCase()}${n.slice(1)}`] = v(`--ansi-${i + 8}`);
  });
  return t;
}

declare global {
  interface Window {
    /** The page tests' stand-in for xterm.js (jsdom has no layout for it to measure); the page itself never sets it. */
    DevdeskXterm?: { Terminal: typeof Terminal; FitAddon: typeof FitAddon };
  }
}

export function xtermView(fontPx: number): TermLike {
  const x = window.DevdeskXterm ?? { Terminal, FitAddon };
  const css = getComputedStyle(document.documentElement);
  const term = new x.Terminal({
    disableStdin: true,
    fontFamily: css.getPropertyValue('--mono').trim() || 'monospace',
    fontSize: fontPx,
    scrollback: 2000,
    cursorBlink: false,
    theme: theme(),
  });
  const fit = new x.FitAddon();
  term.loadAddon(fit);
  let styles: { stop(): void } | undefined;
  const dark = window.matchMedia?.('(prefers-color-scheme: dark)');
  const retheme = () => (term.options.theme = theme());
  dark?.addEventListener?.('change', retheme);
  return {
    get cols() {
      return term.cols;
    },
    get rows() {
      return term.rows;
    },
    open(el) {
      styles = mirrorStyles(el);
      term.open(el);
    },
    write: (b) => term.write(b),
    resize: (c, r) => term.resize(c, r),
    reset: () => term.reset(),
    fit() {
      const d = fit.proposeDimensions();
      // One column less than the fit addon proposes: it leaves no room for the scrollbar it draws over the right edge,
      // so its last column was cut off (checked in Chrome at 390 px).
      return d && Number.isFinite(d.cols) && Number.isFinite(d.rows) && d.cols > 1 && d.rows > 0 ? { cols: d.cols - 1, rows: d.rows } : undefined;
    },
    setFont(px) {
      term.options.fontSize = px;
    },
    scrollToBottom: () => term.scrollToBottom(),
    dispose() {
      dark?.removeEventListener?.('change', retheme);
      styles?.stop();
      term.dispose();
    },
  };
}
