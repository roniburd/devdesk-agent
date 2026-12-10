// The Screen tab: the session's pane as a real terminal. `api/sessions/<id>/screen?cols=&rows=` is opened at the size
// that fits the panel while the tab shows and the page is visible, so the pane takes this page's size; its events
// (core/web/types.ts) give the stream's id, the pane's size and its output bytes, which go into xterm.js as they are.
// What the terminal box types goes to …/screen/input in batches, one at a time and numbered, so a retried batch is
// never typed twice. Leaving the tab, locking the phone or switching apps closes the stream, and the pane goes back to
// the desktop's size.
import type { TermOp } from '../../core/web/terminal';
import type { OkResponse, ScreenEnd, ScreenHello, ScreenInputRequest, ScreenSizeRequest, TermSize } from '../../core/web/types';
import { api } from './api';
import { keepFocus } from './composerKit';
import { h } from './dom';
import { type TermLike, xtermView } from './xtermView';

/** Stream errors in a row before the tab says it can't connect and waits. */
const SCREEN_STREAM_ERRORS = 2;
/** After the stream failed or was refused, how long until the tab tries it again (while it shows). */
export const SCREEN_RETRY_MS = 30_000;
/** A stream the daemon closed after its idle time opens again at once if the reader touched the page this recently. */
export const SCREEN_ACTIVE_MS = 10 * 60_000;
/** What is typed within this long goes in one request. */
export const INPUT_BATCH_MS = 30;
/** A batch that got no answer (the network) is sent again once, after this long, with the same number. */
const INPUT_RETRY_MS = 400;
/** The panel's size settles this long before the pane is resized to it. */
export const RESIZE_DEBOUNCE_MS = 150;
export const FONT_SIZES = [9, 10, 11, 12, 13, 14, 16] as const;
const DEFAULT_FONT = 12;
const FONT_KEY = 'devdesk.web.screenFont';
const NOT_CONNECTED = "The terminal isn't connected, so that was not typed.";

export interface LiveScreenDeps {
  /** The stream connected or went away (the tab's live dot). */
  liveChanged(live: boolean): void;
  /** What was typed was refused or did not arrive: the message to show. */
  failed(message: string): void;
  /** The terminal emulator (xterm.js by default; the tests give a fake). */
  term?: (fontPx: number) => TermLike;
}

export interface LiveScreen {
  /** The terminal's element, for the panel. */
  el: HTMLElement;
  /** A− and A+, in the tab bar while the tab shows. */
  zoom: HTMLElement;
  /** The way back to live after a pause, over the terminal while paused. */
  paused: HTMLElement;
  /** Why the terminal is not live, over it until it is again. */
  note: HTMLElement;
  /** The stream is open and has said its id: what is typed can go. */
  readonly live: boolean;
  /** The tab shows, the page is visible and the session runs: connect (also after a pause); otherwise disconnect. */
  setActive(on: boolean): void;
  /** The panel's size changed: resize the pane to what fits now. */
  refit(): void;
  /** Types `ops` into the pane, after what was sent before; true once the daemon typed them. */
  send(ops: TermOp[]): Promise<boolean>;
  dispose(): void;
}

function storedFont(): number {
  try {
    const z = Number(localStorage.getItem(FONT_KEY));
    return (FONT_SIZES as readonly number[]).includes(z) ? z : DEFAULT_FONT;
  } catch {
    return DEFAULT_FONT;
  }
}

function storeFont(px: number): void {
  try {
    if (px === DEFAULT_FONT) localStorage.removeItem(FONT_KEY);
    else localStorage.setItem(FONT_KEY, String(px));
  } catch {
    // Private mode without storage: the size lasts until the page reloads.
  }
}

function base64Bytes(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const parse = <T>(e: Event): T | undefined => {
  try {
    return JSON.parse((e as MessageEvent<string>).data) as T;
  } catch {
    return undefined;
  }
};

export function liveScreen(id: string, deps: LiveScreenDeps): LiveScreen {
  const path = (p: string) => `api/sessions/${encodeURIComponent(id)}/${p}`;
  const el = h('div', { class: 'xterm-host', attrs: { role: 'region', 'aria-label': 'Terminal screen' } });
  let term: TermLike | undefined;
  let es: EventSource | undefined;
  let stream: string | undefined;
  let active = false;
  let disposed = false;
  let errors = 0;
  let retry: number | undefined;
  let lastTouch = Date.now();
  let font = storedFont();
  let sentSize: TermSize | undefined;
  let resizeTimer: number | undefined;
  /** Input: the ops waiting for the next batch, with the promises of the sends they came from. */
  let queued: TermOp[] = [];
  let waiters: Array<(ok: boolean) => void> = [];
  let batchTimer: number | undefined;
  let sending = false;
  let seq = 0;

  const note = h('p', { class: 'screen-note', attrs: { role: 'status' } });
  note.hidden = true;
  const sayWhy = (text: string | undefined) => {
    note.textContent = text ?? '';
    note.hidden = !text;
  };
  const pausedNote = h('button', { class: 'button screen-paused', text: 'Paused · tap to show it live again', attrs: { type: 'button' }, on: { click: () => resume() } });
  pausedNote.hidden = true;
  const zoomOut = h('button', { class: 'button zoom-btn', text: 'A−', attrs: { type: 'button', 'aria-label': 'Smaller text' }, on: { click: () => setFont(-1) } });
  const zoomIn = h('button', { class: 'button zoom-btn', text: 'A+', attrs: { type: 'button', 'aria-label': 'Larger text' }, on: { click: () => setFont(1) } });
  keepFocus(zoomOut);
  keepFocus(zoomIn);
  const zoomBox = h('div', { class: 'screen-zoom', attrs: { role: 'group', 'aria-label': 'Text size' } }, zoomOut, zoomIn);
  const showZoom = () => {
    zoomOut.toggleAttribute('disabled', font <= FONT_SIZES[0]);
    zoomIn.toggleAttribute('disabled', font >= FONT_SIZES[FONT_SIZES.length - 1]);
  };
  showZoom();

  const touched = () => (lastTouch = Date.now());
  for (const t of ['pointerdown', 'keydown', 'wheel', 'touchstart'] as const) document.addEventListener(t, touched, { passive: true, capture: true });

  function setFont(step: number): void {
    const i = FONT_SIZES.indexOf(font as (typeof FONT_SIZES)[number]);
    const next = FONT_SIZES[Math.min(FONT_SIZES.length - 1, Math.max(0, i + step))];
    if (next === font) return;
    font = next;
    storeFont(font);
    showZoom();
    term?.setFont(font);
    sendSize();
  }

  function ensureTerm(): TermLike {
    if (!term) {
      term = (deps.term ?? xtermView)(font);
      term.open(el);
    }
    return term;
  }

  function setStream(next: string | undefined): void {
    const was = !!stream;
    stream = next;
    if (was !== !!stream) deps.liveChanged(!!stream);
  }

  function disconnect(): void {
    es?.close();
    es = undefined;
    setStream(undefined);
    sentSize = undefined;
    window.clearTimeout(resizeTimer);
    // Nothing waiting can be typed now.
    failQueued(NOT_CONNECTED);
  }

  function later(): void {
    window.clearTimeout(retry);
    retry = window.setTimeout(() => {
      if (active && !es) connect();
    }, SCREEN_RETRY_MS);
  }

  function connect(): void {
    window.clearTimeout(retry);
    if (es || !active || disposed || typeof EventSource === 'undefined') return;
    pausedNote.hidden = true;
    const t = ensureTerm();
    const size = t.fit() ?? { cols: t.cols || 80, rows: t.rows || 24 };
    const source = new EventSource(`${path('screen')}?cols=${size.cols}&rows=${size.rows}`);
    es = source;
    sentSize = size;
    let first = true;
    source.addEventListener('size', (e) => {
      if (es !== source) return;
      const s = parse<TermSize>(e);
      if (s && s.cols > 0 && s.rows > 0 && (s.cols !== t.cols || s.rows !== t.rows)) t.resize(s.cols, s.rows);
    });
    source.addEventListener('data', (e) => {
      if (es !== source) return;
      const d = parse<{ data: string }>(e);
      if (!d) return;
      errors = 0;
      sayWhy(undefined);
      // A stream's first bytes are the pane's whole picture: start from a clean terminal.
      if (first) t.reset();
      first = false;
      t.write(base64Bytes(d.data));
    });
    source.addEventListener('hello', (e) => {
      if (es !== source) return;
      const hello = parse<ScreenHello>(e);
      if (!hello) return;
      seq = 0;
      setStream(hello.stream);
      t.scrollToBottom();
      // The panel may have changed size while connecting.
      sendSize();
    });
    source.addEventListener('end', (e) => {
      if (es !== source) return;
      const end = parse<Partial<ScreenEnd>>(e) ?? {};
      disconnect();
      if (end.code === 'idle') {
        // Someone is still here: go on. Nobody touched the page for a while: wait for a tap.
        if (Date.now() - lastTouch < SCREEN_ACTIVE_MS) connect();
        else pausedNote.hidden = false;
      } else if (end.code !== 'ended') {
        sayWhy(end.code === 'busy' ? 'Too many screens are open: trying again in a moment.' : `The terminal stopped${end.reason ? ` (${end.reason})` : ''}: trying again in a moment.`);
        later();
      }
    });
    source.addEventListener('error', () => {
      if (es !== source) return;
      errors++;
      // The browser reconnects on its own unless the stream is closed (a 404, for one); the new stream says hello again.
      setStream(undefined);
      if (errors < SCREEN_STREAM_ERRORS && source.readyState !== 2) return;
      errors = 0;
      disconnect();
      sayWhy("Can't connect to the terminal: trying again in a moment.");
      later();
    });
  }

  function resume(): void {
    touched();
    connect();
  }

  /** The panel's fit, sent as the pane's size when it changed (debounced). */
  function sendSize(): void {
    window.clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(() => {
      const size = term?.fit();
      if (!size || !stream || (sentSize && size.cols === sentSize.cols && size.rows === sentSize.rows)) return;
      sentSize = size;
      const body: ScreenSizeRequest = { stream, ...size };
      void api<OkResponse>('POST', path('screen/size'), body);
    }, RESIZE_DEBOUNCE_MS);
  }

  function failQueued(message: string): void {
    window.clearTimeout(batchTimer);
    batchTimer = undefined;
    const had = waiters.length > 0;
    queued = [];
    for (const w of waiters.splice(0)) w(false);
    if (had) deps.failed(message);
  }

  /** One batch at a time: what is typed meanwhile goes in the next one. */
  async function flush(): Promise<void> {
    batchTimer = undefined;
    if (sending || !queued.length) return;
    if (!stream) return failQueued(NOT_CONNECTED);
    sending = true;
    const ops = queued;
    const done = waiters;
    queued = [];
    waiters = [];
    const body: ScreenInputRequest = { stream, seq: ++seq, ops };
    let r = await api<OkResponse>('POST', path('screen/input'), body);
    if (r.status === 0 && !disposed) {
      await new Promise((ok) => window.setTimeout(ok, INPUT_RETRY_MS));
      r = await api<OkResponse>('POST', path('screen/input'), body);
    }
    sending = false;
    const ok = r.status === 200;
    for (const w of done) w(ok);
    if (!ok && !disposed) {
      deps.failed(r.error ?? 'That was not typed.');
      // The stream is gone (closed while typing): open a new one.
      if (r.status === 404 && active) {
        disconnect();
        connect();
      }
    }
    if (queued.length) void flush();
  }

  return {
    el,
    zoom: zoomBox,
    paused: pausedNote,
    note,
    get live() {
      return !!stream;
    },
    setActive(on) {
      if (on === active) return;
      active = on;
      if (!on) {
        window.clearTimeout(retry);
        disconnect();
      } else connect();
    },
    refit: () => {
      if (active) sendSize();
    },
    send(ops) {
      if (!ops.length) return Promise.resolve(true);
      if (!stream) {
        deps.failed(NOT_CONNECTED);
        return Promise.resolve(false);
      }
      touched();
      queued.push(...ops);
      const p = new Promise<boolean>((ok) => waiters.push(ok));
      batchTimer ??= window.setTimeout(() => void flush(), INPUT_BATCH_MS);
      return p;
    },
    dispose() {
      disposed = true;
      active = false;
      window.clearTimeout(retry);
      window.clearTimeout(resizeTimer);
      window.clearTimeout(batchTimer);
      es?.close();
      es = undefined;
      term?.dispose();
      for (const t of ['pointerdown', 'keydown', 'wheel', 'touchstart'] as const) document.removeEventListener(t, touched, { capture: true });
    },
  };
}
