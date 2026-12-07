// What the page's two prompt boxes (a session's reply box, the list's new-session box) share to behave like a chat
// composer on a phone: they grow with their text, keep a draft, keep the keyboard up when a button next to them is
// tapped, and wait for a tap to land before they shrink. And the visible area, which follows the on-screen keyboard.

/** Rows a box shows: `min`, more as its text grows (wrapped lines count), up to `max`, then it scrolls. */
export function growRows(box: HTMLTextAreaElement, min: number, max: number): void {
  const lines = box.value.split('\n').length;
  let wrapped = 0;
  // The rows its text takes when wrapped: measured at `min` rows (jsdom measures nothing: the line count then).
  box.rows = min;
  if (box.scrollHeight > 0) {
    const style = getComputedStyle(box);
    const line = parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.4 || 22;
    const pad = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
    wrapped = Math.round((box.scrollHeight - pad) / line);
  }
  box.rows = Math.max(min, Math.min(max, Math.max(lines, wrapped)));
}

/**
 * Keeps the keyboard up when `button` is tapped: the box it goes with keeps the focus (as the `/` button and the
 * terminal's key bar do). The click still comes.
 */
export function keepFocus(button: HTMLElement): void {
  const stop = (e: Event) => e.preventDefault();
  button.addEventListener('pointerdown', stop);
  button.addEventListener('mousedown', stop);
}

/**
 * Runs `fn` once the tap that took the focus away has landed: after the click it makes (a tap on a card, Start), or
 * `ms` later when no click comes (the keyboard's Done). A box that shrinks on blur would otherwise move what is under
 * the finger before the click lands, and the tap would hit nothing.
 */
export function afterTap(fn: () => void, ms = 500): void {
  let done = false;
  const run = () => {
    if (done) return;
    done = true;
    document.removeEventListener('click', onClick, true);
    window.clearTimeout(timer);
    fn();
  };
  // After the click's own handlers: the next frame, or a timeout where frames don't run (a background tab).
  const onClick = () => window.setTimeout(run, 0);
  document.addEventListener('click', onClick, true);
  const timer = window.setTimeout(run, ms);
}

// ---- Drafts: what is typed in a box, kept in this browser until it is sent ----

const DRAFTS_KEY = 'devdesk.web.drafts';
/** How many drafts the browser keeps (the most recent). */
const MAX_DRAFTS = 30;

export interface Draft {
  text: string;
  /** The box had the focus when last left: it takes it again when shown. */
  focused?: boolean;
  at: number;
}

function readDrafts(): Record<string, Draft> {
  try {
    const v = JSON.parse(localStorage.getItem(DRAFTS_KEY) ?? '{}') as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, Draft>) : {};
  } catch {
    return {};
  }
}

export function draft(key: string): Draft | undefined {
  const d = readDrafts()[key];
  return d && typeof d.text === 'string' ? d : undefined;
}

/** Keeps `key`'s draft (`text` '' and not focused: drops it). */
export function keepDraft(key: string, change: Partial<Draft>): void {
  try {
    const all = readDrafts();
    const next: Draft = { ...{ text: '' }, ...all[key], ...change, at: Date.now() };
    if (!next.text && !next.focused) delete all[key];
    else all[key] = next;
    const kept = Object.entries(all)
      .sort((a, b) => (b[1].at ?? 0) - (a[1].at ?? 0))
      .slice(0, MAX_DRAFTS);
    localStorage.setItem(DRAFTS_KEY, JSON.stringify(Object.fromEntries(kept)));
  } catch {
    // Private mode or storage full: the draft lasts as long as the page.
  }
}

/**
 * What is left in a box once `sent` went: the text typed after it when the box still starts with it, else the box as
 * it is (it was changed meanwhile, so nothing of it is taken away).
 */
export function unsent(now: string, sent: string): string {
  if (now === sent) return '';
  return now.startsWith(sent) ? now.slice(sent.length).replace(/^\s+/, '') : now;
}

// ---- The visible area ----

/** How much smaller than the tallest it has been the visible area must get, with a box focused, to count as the keyboard. */
const KEYBOARD_MIN_PX = 120;
/** Under this visible height (a phone's keyboard up, a phone on its side) the dock packs into one row (app.css `.tight`). */
export const TIGHT_PX = 460;

/**
 * Follows the visible area (window.visualViewport: iOS Safari, and Android Chrome without `interactive-widget`, shrink
 * only that when the keyboard opens): `--vvh` and `--vvt` on the root, its height and how far iOS panned it, for the
 * views sized to it (app.css); the root's `keyboard` class while the keyboard is up, and `tight` while little of the
 * page shows (`TIGHT_PX`); and `changed` after each change.
 */
export function trackViewport(changed: () => void): void {
  const root = document.documentElement;
  const vv = window.visualViewport;
  let tallest = 0;
  let width = 0;
  const update = () => {
    const height = vv?.height ?? window.innerHeight;
    const top = vv?.offsetTop ?? 0;
    // A rotation starts over: the tallest height is the new orientation's.
    if (window.innerWidth !== width) {
      width = window.innerWidth;
      tallest = 0;
    }
    tallest = Math.max(tallest, height, window.innerHeight);
    root.style.setProperty('--vvh', `${Math.round(height)}px`);
    root.style.setProperty('--vvt', `${Math.round(top)}px`);
    const typing = document.activeElement instanceof HTMLTextAreaElement || document.activeElement instanceof HTMLInputElement;
    root.classList.toggle('keyboard', typing && tallest - height > KEYBOARD_MIN_PX);
    root.classList.toggle('tight', height < TIGHT_PX);
    changed();
  };
  vv?.addEventListener('resize', update);
  vv?.addEventListener('scroll', update);
  window.addEventListener('resize', update);
  window.addEventListener('orientationchange', update);
  document.addEventListener('focusin', update);
  document.addEventListener('focusout', () => window.setTimeout(update, 0));
  update();
}
