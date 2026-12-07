// The live Screen tab: the session's pane, read-only, from `api/sessions/<id>/screen` (an event stream of ScreenFrame,
// core/web/types.ts) while the tab shows and the page is visible, else from the detail poll's capture. The rows change
// in place (ScreenView), the font fits the pane's width to the panel (fitFontPx) times this browser's zoom (A− / A+,
// kept in localStorage), and a reader scrolled up keeps their place as lines scroll off the top.
import { applyScreenFrame } from '../../core/web/screenDiff';
import type { ScreenEnd, ScreenFrame, ScreenLine } from '../../core/web/types';
import { keepFocus } from './composerKit';
import { h } from './dom';
import { fitFontPx, SCREEN_ZOOMS, ScreenView, widestLine } from './screen';

/** Stream errors in a row before the tab goes back to the poll's screen. */
const SCREEN_STREAM_ERRORS = 2;
/** After the stream failed or was refused, how long until the tab tries it again (while it shows). */
export const SCREEN_RETRY_MS = 30_000;
/** A stream the daemon closed after its idle time opens again at once if the reader touched the page this recently. */
export const SCREEN_ACTIVE_MS = 10 * 60_000;
const ZOOM_KEY = 'devdesk.web.screenZoom';
/** A character's width as a part of the font size, until the page measures it. */
const MONO_RATIO = 0.6;

export interface LiveScreenDeps {
  /** The scrolling panel the screen is in. */
  panel: HTMLElement;
  /** Whether the panel follows its end (the session view's pinning). */
  pinned(): boolean;
  /** The screen changed while pinned: back to the end (not under the reader's finger). */
  repin(): void;
  /** The stream connected or went away (the tab's live dot). */
  liveChanged(live: boolean): void;
}

export interface LiveScreen {
  /** The screen's rows, for the panel. */
  el: HTMLElement;
  /** A− and A+, in the tab bar while the tab shows (never over the rows). */
  zoom: HTMLElement;
  /** The way back to live after a pause, over the rows' top while paused. */
  paused: HTMLElement;
  /** Why the screen is not live (the stream was refused or failed), over the rows until it is live again. */
  note: HTMLElement;
  readonly live: boolean;
  /** The detail poll's capture: shown while the stream is not live. */
  showPoll(lines: ScreenLine[]): void;
  /** The tab shows, the page is visible and the session runs: connect (also after a pause); otherwise disconnect. */
  setActive(on: boolean): void;
  /** The panel's width changed: fit the font again. */
  refit(): void;
  dispose(): void;
}

function storedZoom(): number {
  try {
    const z = Number(localStorage.getItem(ZOOM_KEY));
    return (SCREEN_ZOOMS as readonly number[]).includes(z) ? z : 1;
  } catch {
    return 1;
  }
}

function storeZoom(z: number): void {
  try {
    if (z === 1) localStorage.removeItem(ZOOM_KEY);
    else localStorage.setItem(ZOOM_KEY, String(z));
  } catch {
    // Private mode without storage: the zoom lasts until the page reloads.
  }
}

export function liveScreen(id: string, deps: LiveScreenDeps): LiveScreen {
  const el = h('div', { class: 'term', attrs: { role: 'region', 'aria-label': 'Terminal screen' } });
  const view = new ScreenView(el);
  let lines: ScreenLine[] = [];
  let pollLines: ScreenLine[] | undefined;
  let cols = 0;
  let es: EventSource | undefined;
  let live = false;
  let active = false;
  let errors = 0;
  let retry: number | undefined;
  let lastTouch = Date.now();
  let ratio = 0;
  let zoom = storedZoom();
  let shownFont = '';

  const note = h('p', { class: 'screen-note', attrs: { role: 'status' } });
  note.hidden = true;
  const sayWhy = (text: string | undefined) => {
    note.textContent = text ?? '';
    note.hidden = !text;
  };
  const pausedNote = h('button', { class: 'button screen-paused', text: 'Paused · tap to show it live again', attrs: { type: 'button' }, on: { click: () => resume() } });
  pausedNote.hidden = true;
  const zoomOut = h('button', { class: 'button zoom-btn', text: 'A−', attrs: { type: 'button', 'aria-label': 'Smaller text' }, on: { click: () => setZoom(-1) } });
  const zoomIn = h('button', { class: 'button zoom-btn', text: 'A+', attrs: { type: 'button', 'aria-label': 'Larger text' }, on: { click: () => setZoom(1) } });
  keepFocus(zoomOut);
  keepFocus(zoomIn);
  const zoomBox = h('div', { class: 'screen-zoom', attrs: { role: 'group', 'aria-label': 'Text size' } }, zoomOut, zoomIn);

  const touched = () => (lastTouch = Date.now());
  for (const t of ['pointerdown', 'keydown', 'wheel', 'touchstart'] as const) document.addEventListener(t, touched, { passive: true, capture: true });

  function setZoom(step: number): void {
    const i = SCREEN_ZOOMS.indexOf(zoom as (typeof SCREEN_ZOOMS)[number]);
    const next = SCREEN_ZOOMS[Math.min(SCREEN_ZOOMS.length - 1, Math.max(0, i + step))];
    if (next === zoom) return;
    zoom = next;
    storeZoom(zoom);
    fit();
  }

  /** A character's width over the font size, measured once the page is laid out (MONO_RATIO until then). */
  function charRatio(): number {
    if (ratio) return ratio;
    const probe = h('span', { class: 'term-probe', text: 'M'.repeat(20) });
    el.append(probe);
    const px = parseFloat(getComputedStyle(el).fontSize) || 0;
    const w = probe.getBoundingClientRect().width;
    probe.remove();
    if (px > 0 && w > 0) ratio = w / 20 / px;
    return ratio || MONO_RATIO;
  }

  function fit(): void {
    zoomOut.toggleAttribute('disabled', zoom <= SCREEN_ZOOMS[0]);
    zoomIn.toggleAttribute('disabled', zoom >= SCREEN_ZOOMS[SCREEN_ZOOMS.length - 1]);
    const style = getComputedStyle(el);
    const pad = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
    const width = deps.panel.clientWidth - pad;
    if (width <= 0) return;
    const c = cols || widestLine(lines);
    const font = `${fitFontPx(width, c, charRatio(), zoom)}px`;
    if (font === shownFont) return;
    shownFont = font;
    el.style.fontSize = font;
    if (deps.pinned()) deps.repin();
  }

  /** Shows `next` (whole, or as `frame` says), keeping a reader who scrolled up where they are. */
  function show(change: (hold: boolean) => HTMLElement | undefined): void {
    const pinned = deps.pinned();
    const before = view.elements[0] ? anchorOf() : undefined;
    // A reader up the screen keeps the rows above them, so what they read stays put; at the end they go.
    const kept = change(!pinned);
    if (pinned) deps.repin();
    else if (before && kept) {
      // The row the reader saw at the top, as far from the panel's top as before (rows scrolled off above it).
      const row = view.elements.find((r) => r === before.row) ?? kept;
      const want = row.offsetTop - before.offset;
      if (Math.abs(deps.panel.scrollTop - want) >= 1) deps.panel.scrollTop = want;
    }
    fit();
  }

  /** The first row the reader sees and how far below the panel's top it is. */
  function anchorOf(): { row: HTMLElement; offset: number } | undefined {
    const top = deps.panel.scrollTop;
    const row = view.elements.find((r) => r.offsetTop + r.offsetHeight > top);
    return row ? { row, offset: row.offsetTop - top } : undefined;
  }

  function showLines(next: ScreenLine[]): void {
    lines = next;
    if (!next.length) {
      view.note('This session has no terminal screen.');
      return;
    }
    show((hold) => view.set(next, hold));
  }

  function setLive(on: boolean): void {
    if (live === on) return;
    live = on;
    deps.liveChanged(on);
  }

  function disconnect(): void {
    es?.close();
    es = undefined;
    setLive(false);
    cols = 0;
    if (pollLines) showLines(pollLines);
  }

  function later(): void {
    window.clearTimeout(retry);
    retry = window.setTimeout(() => {
      if (active && !es) connect();
    }, SCREEN_RETRY_MS);
  }

  function connect(): void {
    window.clearTimeout(retry);
    if (es || !active || typeof EventSource === 'undefined') return;
    pausedNote.hidden = true;
    const source = new EventSource(`api/sessions/${encodeURIComponent(id)}/screen`);
    es = source;
    source.addEventListener('screen', (e) => {
      if (es !== source) return;
      let f: ScreenFrame;
      try {
        f = JSON.parse((e as MessageEvent<string>).data) as ScreenFrame;
      } catch {
        return;
      }
      errors = 0;
      sayWhy(undefined);
      const whole = !live;
      setLive(true);
      cols = f.cols > 0 ? f.cols : 0;
      // The stream's first frame is whole; later ones say what changed since the one before.
      const next = whole ? f.lines : applyScreenFrame(lines, f);
      lines = next;
      if (!next.length) return view.note('This session has no terminal screen.');
      show((hold) => (whole ? view.set(next, hold) : view.apply(f.drop, f.keep, f.lines, hold)));
    });
    source.addEventListener('end', (e) => {
      if (es !== source) return;
      let end: Partial<ScreenEnd> = {};
      try {
        end = JSON.parse((e as MessageEvent<string>).data) as ScreenEnd;
      } catch {
        // Ended all the same.
      }
      disconnect();
      if (end.code === 'idle') {
        // Someone is still here: go on. Nobody touched the page for a while: wait for a tap.
        if (Date.now() - lastTouch < SCREEN_ACTIVE_MS) connect();
        else pausedNote.hidden = false;
      } else if (end.code !== 'ended') {
        sayWhy(end.code === 'busy' ? 'Live view is busy, updating every few seconds.' : `Live view stopped${end.reason ? ` (${end.reason})` : ''}: updating every few seconds.`);
        later();
      }
    });
    source.addEventListener('error', () => {
      if (es !== source) return;
      errors++;
      // The browser reconnects on its own unless the stream is closed (a 404 or 410, for one).
      if (errors < SCREEN_STREAM_ERRORS && source.readyState !== 2) return;
      errors = 0;
      disconnect();
      sayWhy("Live view can't connect: updating every few seconds.");
      later();
    });
  }

  function resume(): void {
    touched();
    connect();
  }

  return {
    el,
    zoom: zoomBox,
    paused: pausedNote,
    note,
    get live() {
      return live;
    },
    showPoll(next) {
      pollLines = next;
      if (!live) showLines(next);
    },
    setActive(on) {
      if (on === active) return;
      active = on;
      if (!on) {
        window.clearTimeout(retry);
        disconnect();
      } else connect();
      fit();
    },
    refit: () => fit(),
    dispose() {
      active = false;
      window.clearTimeout(retry);
      es?.close();
      es = undefined;
      for (const t of ['pointerdown', 'keydown', 'wheel', 'touchstart'] as const) document.removeEventListener(t, touched, { capture: true });
    },
  };
}
