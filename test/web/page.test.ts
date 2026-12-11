// The web access page (src/web/page) in jsdom: index.html with app.ts bundled the way scripts/webBuild.mjs bundles it,
// the daemon played by a fake `fetch` and a fake `EventSource`.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildSync } from 'esbuild';
import { JSDOM } from 'jsdom';
import { afterEach, describe, expect, it } from 'vitest';
import type { AnswerSheet, CardsResponse, ComposerResponse, FoldersResponse, ProjectsResponse, SessionDetail, Turn, WebCard } from '../../src/core/web/types';

const PAGE = join(__dirname, '..', '..', 'src', 'web', 'page');
let bundle: string | undefined;
const appJs = () =>
  (bundle ??= buildSync({
    entryPoints: [join(PAGE, 'app.ts')],
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: 'es2020',
    write: false,
    logLevel: 'error',
  }).outputFiles[0].text);

const card = (over: Partial<WebCard> = {}): WebCard => ({
  id: 's1',
  title: 'Fix tests',
  state: 'idle',
  look: 'idle',
  label: 'READY',
  glyph: '○',
  tone: 'dim',
  spin: false,
  line: '',
  group: 'earlier',
  ago: '1m',
  pane: '%1',
  tmuxSession: 'cc-main-1',
  canSend: true,
  ...over,
});

const detail = (c: WebCard, over: Partial<SessionDetail> = {}): SessionDetail => ({
  card: c,
  turns: [
    { kind: 'user', text: 'run the tests' },
    { kind: 'tool', text: '- Bash npm test' },
    { kind: 'assistant', text: 'All green.' },
  ],
  screen: [[{ text: '> ' }], [{ text: 'Do you want to proceed?', fg: 3, bold: true }]],
  prompt: { empty: true, dialog: false, working: false, inMode: false, exited: false },
  ended: false,
  ...over,
});

interface Answer {
  status: number;
  body?: unknown;
}
type Handler = (method: string, url: string, body: unknown) => Answer | undefined;
interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  credentials?: string;
  /** The body without the ids every answer, key and reply carries (`ids`). */
  body: unknown;
  ids?: { clientId?: unknown; msgId?: unknown };
}

let dom: JSDOM | undefined;
afterEach(() => dom?.window.close());

const settle = async (win: Window, n = 8) => {
  for (let i = 0; i < n; i++) await new Promise((r) => win.setTimeout(r, 0));
};

/**
 * The page's timers of a second or more, held until fire() runs them (shorter ones, settle()'s included, stay real), so
 * a test can count the polls the page has scheduled.
 */
function holdTimers(win: Window & typeof globalThis) {
  const realSet = win.setTimeout.bind(win);
  const realClear = win.clearTimeout.bind(win);
  const held = new Map<number, () => void>();
  let next = 1_000_000;
  win.setTimeout = ((fn: () => void, ms?: number, ...args: unknown[]) => {
    if ((ms ?? 0) < 1000) return realSet(fn, ms, ...args);
    const id = next++;
    held.set(id, fn);
    return id;
  }) as typeof setTimeout;
  win.clearTimeout = ((id?: number) => {
    if (id !== undefined && held.has(id)) held.delete(id);
    else realClear(id);
  }) as typeof clearTimeout;
  return {
    get pending() {
      return held.size;
    },
    /** Runs every held timer once (the ones they schedule are held for the next fire()). */
    fire() {
      const due = [...held.values()];
      held.clear();
      for (const fn of due) fn();
    },
  };
}

interface FakeTerm {
  cols: number;
  rows: number;
  written: string;
  resets: number;
  el: HTMLElement | undefined;
  disposed: boolean;
  options: Record<string, unknown>;
}

/** The page at `hash`, with `handler` answering its requests (404 for the rest). */
async function page(
  handler: Handler,
  hash = '#/',
  o: { holdTimers?: boolean; delay?: (method: string, url: string) => number; storage?: Record<string, string> } = {},
) {
  dom = new JSDOM(readFileSync(join(PAGE, 'index.html'), 'utf8'), {
    url: `http://127.0.0.1:7690/${hash}`,
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const win = dom.window as unknown as Window & typeof globalThis & { eval(code: string): unknown };
  const calls: Call[] = [];
  const streams: FakeEventSource[] = [];
  class FakeEventSource {
    readyState = 0;
    listeners = new Map<string, Array<(e: { data?: string }) => void>>();
    constructor(readonly url: string) {
      streams.push(this);
    }
    addEventListener(type: string, fn: (e: { data?: string }) => void) {
      this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
    }
    close() {
      this.readyState = 2;
    }
    emit(type: string, data?: unknown) {
      if (type === 'open') this.readyState = 1;
      for (const fn of this.listeners.get(type) ?? []) fn({ data: data === undefined ? undefined : JSON.stringify(data) });
    }
  }
  win.EventSource = FakeEventSource as unknown as typeof EventSource;
  // xterm.js needs a real layout to measure its cells, which jsdom lacks: a fake that records what it is given.
  const terms: FakeTerm[] = [];
  const fit = { cols: 50, rows: 30 };
  class FakeTerminal {
    cols = 80;
    rows = 24;
    written = '';
    resets = 0;
    el: HTMLElement | undefined;
    disposed = false;
    options: Record<string, unknown>;
    constructor(o: Record<string, unknown>) {
      this.options = { ...o };
      terms.push(this);
    }
    loadAddon(a: { term?: FakeTerminal }) {
      a.term = this;
    }
    open(el: HTMLElement) {
      this.el = el;
    }
    write(b: Uint8Array) {
      this.written += new TextDecoder().decode(b);
    }
    resize(c: number, r: number) {
      this.cols = c;
      this.rows = r;
    }
    reset() {
      this.resets++;
      this.written = '';
    }
    scrollToBottom() {}
    dispose() {
      this.disposed = true;
    }
  }
  class FakeFitAddon {
    term?: FakeTerminal;
    proposeDimensions() {
      return { ...fit };
    }
  }
  (win as unknown as { DevdeskXterm: unknown }).DevdeskXterm = { Terminal: FakeTerminal, FitAddon: FakeFitAddon };
  win.fetch = (async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? 'GET';
    const sent = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    const { clientId, msgId, ...rest } = sent && typeof sent === 'object' && !Array.isArray(sent) ? sent : ({} as Record<string, unknown>);
    const named = clientId !== undefined || msgId !== undefined;
    const body = named ? rest : sent;
    calls.push({ method, url, headers: { ...(init.headers as Record<string, string>) }, credentials: init.credentials, body, ...(named ? { ids: { clientId, msgId } } : {}) });
    const delay = o.delay?.(method, url) ?? 0;
    if (delay) await new Promise((r) => setTimeout(r, delay));
    const a = handler(method, url, body) ?? { status: 404, body: { error: 'Not found.', code: 'not-found' } };
    return new Response(a.body === undefined ? null : JSON.stringify(a.body), {
      status: a.status,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
    });
  }) as typeof fetch;
  win.HTMLElement.prototype.scrollIntoView = () => {};
  // xterm.js looks for a 2D canvas as it loads: jsdom has none (the fake terminal above draws nothing).
  win.HTMLCanvasElement.prototype.getContext = (() => null) as typeof win.HTMLCanvasElement.prototype.getContext;
  win.scrollTo = () => {};
  for (const [k, v] of Object.entries(o.storage ?? {})) win.localStorage.setItem(k, v);
  const timers = o.holdTimers ? holdTimers(win) : undefined;
  win.eval(appJs());
  await settle(win);
  const doc = win.document;
  const $ = (sel: string) => doc.querySelector(sel) as HTMLElement | null;
  const $$ = (sel: string) => [...doc.querySelectorAll(sel)] as HTMLElement[];
  const visible = (el: HTMLElement | null) => !!el && !el.closest('[hidden]');
  return { win, doc, calls, streams, timers, terms, fit, $, $$, visible, settle: () => settle(win) };
}

const cardsAnswer = (cards: WebCard[]): CardsResponse => ({ cards, at: 1 });

/** Waits out the dock's swap grace (taps on the controls it just showed are ignored for 400 ms). */
const swapGrace = () => new Promise((r) => setTimeout(r, 450));

describe('list', () => {
  it('shows waiting on you first, then working, then earlier, from the event stream', async () => {
    const p = await page(() => undefined);
    expect(p.streams[0].url).toBe('api/events');
    p.streams[0].emit('open');
    p.streams[0].emit(
      'cards',
      cardsAnswer([
        card({ id: 'a', title: 'Idle one', group: 'earlier' }),
        card({ id: 'b', title: 'Busy', group: 'working', state: 'working', look: 'working', label: 'WORKING', glyph: '⟳', tone: 'blue', spin: true }),
        card({ id: 'c', title: 'Asks', group: 'waiting', state: 'waiting', look: 'permission', label: 'NEEDS PERMISSION', tone: 'yellow', line: 'Bash rm -rf build' }),
        card({ id: 'd', title: 'Other idle', group: 'earlier' }),
      ]),
    );
    await p.settle();
    const sections = p.$$('section.group');
    expect(sections.map((s) => s.dataset.group)).toEqual(['waiting', 'working', 'earlier']);
    expect(sections.map((s) => s.querySelector('.group-title')!.firstChild!.textContent)).toEqual(['Waiting on you', 'Working', 'Earlier']);
    expect(sections.map((s) => [...s.querySelectorAll('.title')].map((t) => t.textContent))).toEqual([['Asks'], ['Busy'], ['Idle one', 'Other idle']]);
    const asks = p.$('a.card[href="#/s/c"]')!;
    expect(asks.classList.contains('tone-yellow')).toBe(true);
    expect(asks.querySelector('.label')!.textContent).toBe('Needs permission');
    expect(asks.querySelector('.line')!.textContent).toBe('Bash rm -rf build');
    expect(p.$('a.card[href="#/s/b"] .glyph')!.classList.contains('spin')).toBe(true);
    expect(p.$('a.card[href="#/s/b"] .glyph')!.textContent).toBe('');
    // The composer is in the sheet the bottom bar opens, not on top of the list.
    expect(p.$('.view-list .list-foot button.newtask-bar')).not.toBeNull();
    expect(p.visible(p.$('.view-list form.composer textarea.prompt'))).toBe(false);
  });

  it('renders card text as text, never as markup', async () => {
    const p = await page(() => undefined);
    p.streams[0].emit('cards', cardsAnswer([card({ title: '<img src=x onerror=alert(1)>', line: '<b>bold</b>' })]));
    await p.settle();
    expect(p.$('img')).toBeNull();
    expect(p.$('b')).toBeNull();
    expect(p.$('.card .title')!.textContent).toBe('<img src=x onerror=alert(1)>');
  });

  it('polls api/sessions after three stream errors in a row', async () => {
    const p = await page((m, url) => (m === 'GET' && url === 'api/sessions' ? { status: 200, body: cardsAnswer([card({ title: 'Polled' })]) } : undefined));
    for (let i = 0; i < 3; i++) p.streams[0].emit('error');
    await p.settle();
    expect(p.calls.some((c) => c.url === 'api/sessions')).toBe(true);
    expect(p.$('.card .title')!.textContent).toBe('Polled');
  });

  it('says when there are no sessions', async () => {
    const p = await page(() => undefined);
    p.streams[0].emit('cards', cardsAnswer([]));
    await p.settle();
    expect(p.$('.empty')!.textContent).toContain('No Claude sessions');
  });
});

describe('session', () => {
  const answering = (d: SessionDetail, also: Handler = () => undefined): Handler => (m, url, body) =>
    also(m, url, body) ?? (m === 'GET' && url === `api/sessions/${encodeURIComponent(d.card.id)}` ? { status: 200, body: d } : undefined);

  it('shows the transcript and the reply box at an empty prompt', async () => {
    const c = card({ id: 'tmux:devdesk:%3' });
    const p = await page(answering(detail(c)), `#/s/${encodeURIComponent(c.id)}`);
    expect(p.$$('.turn').map((t) => [t.dataset.kind, t.querySelector('.turn-mark')?.textContent, t.querySelector('.turn-body, summary')!.textContent])).toEqual([
      ['user', '>', 'run the tests'],
      ['tool', undefined, 'Bash · npm test'],
      ['assistant', '⏺', 'All green.'],
    ]);
    expect(p.visible(p.$('textarea.reply-text'))).toBe(true);
    expect(p.visible(p.$('.keys'))).toBe(false);
    expect(p.visible(p.$('.reply .interrupt'))).toBe(false);
  });

  it("renders Claude's Markdown, keeps the prompt as typed, and folds each run of tool calls into one line", async () => {
    const turns: SessionDetail['turns'] = [
      { kind: 'user', text: 'what **passed**?' },
      { kind: 'tool', text: '- Bash npm test' },
      { kind: 'tool', text: '- mcp__playwright__browser_click Send' },
      { kind: 'tool', text: '- Bash npm run e2e' },
      { kind: 'assistant', text: '| Check | Result |\n|---|---|\n| unit | **ok** |' },
    ];
    const p = await page(answering(detail(card(), { turns })), '#/s/s1');
    const [you, tools, claude] = p.$$('.turns > li');
    expect(you.querySelector('.turn-body')!.textContent).toBe('what **passed**?');
    expect(tools.querySelector('summary')!.textContent).toBe('3 steps: Bash · npm test, browser_click Send, Bash · npm run e2e');
    expect([...tools.querySelectorAll('.tool-calls .tool-what')].map((l) => l.textContent)).toEqual(['Bash · npm test', 'browser_click Send', 'Bash · npm run e2e']);
    expect([...claude.querySelectorAll('th')].map((c) => c.textContent)).toEqual(['Check', 'Result']);
    expect(claude.querySelector('td strong')!.textContent).toBe('ok');
  });

  it('replaces the reply box with key buttons and opens the Screen tab when a dialog is open', async () => {
    const c = card({ state: 'waiting' });
    const p = await page(answering(detail(c, { prompt: { empty: false, dialog: true, working: false, inMode: false, exited: false } })), '#/s/s1');
    expect(p.visible(p.$('textarea.reply-text'))).toBe(false);
    // The Screen tab: its terminal box, with the dialog's digits and the keys.
    expect(p.visible(p.$('.sheet'))).toBe(false);
    expect(p.visible(p.$('.panel.screen'))).toBe(true);
    expect(p.visible(p.$('.panel.transcript'))).toBe(false);
    expect(p.visible(p.$('.keys'))).toBe(false);
    expect(p.visible(p.$('.term-input'))).toBe(true);
    expect(p.$$('.term-digits button').map((b) => b.dataset.key)).toEqual(['1', '2', '3']);
    expect(p.$$('.term-actions button').map((b) => b.textContent)).toEqual(['/', 'Keys', 'Esc', '^C', 'Send']);
    // The Transcript tab keeps the dialog keys.
    p.$$('.tabs .tab')[0].click();
    expect(p.visible(p.$('.keys'))).toBe(true);
    expect(p.$$('.keys button[data-key]').map((b) => b.dataset.key)).toEqual(['1', '2', '3', 'Left', 'Up', 'Down', 'Right', 'Escape', 'Enter']);
    expect(p.visible(p.$('.term-input'))).toBe(false);
  });

  it('keeps the reply box, and says why, when text is typed at the prompt (not a dialog) on two polls in a row', async () => {
    const c = card({ state: 'done' });
    const p = await page(answering(detail(c, { prompt: { empty: false, dialog: false, working: false, inMode: false, exited: false } })), '#/s/s1', { holdTimers: true });
    expect(p.visible(p.$('textarea.reply-text'))).toBe(true);
    expect(p.visible(p.$('.keys'))).toBe(false);
    expect(p.visible(p.$('.dock-notice'))).toBe(false);
    p.timers!.fire();
    await p.settle();
    expect(p.$('.dock-notice .notice-text')?.textContent).toMatch(/already typed/);
    expect(p.visible(p.$('.dock-notice button.notice-action'))).toBe(true);
  });

  it('sends a key and refreshes', async () => {
    const c = card();
    const p = await page(
      answering(detail(c, { prompt: { empty: false, dialog: true, working: false, inMode: false, exited: false } }), (m, url) =>
        m === 'POST' && url === 'api/sessions/s1/key' ? { status: 200, body: { ok: true } } : undefined,
      ),
      '#/s/s1',
    );
    const before = p.calls.filter((x) => x.url === 'api/sessions/s1').length;
    await swapGrace();
    (p.$('.keys button[data-key="1"]') as HTMLButtonElement).click();
    await p.settle();
    const post = p.calls.find((x) => x.method === 'POST')!;
    expect(post.body).toEqual({ key: '1' });
    expect(post.headers['Content-Type']).toBe('application/json');
    expect(p.calls.filter((x) => x.url === 'api/sessions/s1').length).toBeGreaterThan(before);
  });

  it('shows Esc (interrupt) while working', async () => {
    const c = card({ state: 'working', look: 'working', label: 'WORKING', tone: 'blue', spin: true, group: 'working' });
    const p = await page(answering(detail(c, { prompt: { empty: true, dialog: false, working: true, inMode: false, exited: false } })), '#/s/s1');
    expect(p.visible(p.$('.reply .interrupt'))).toBe(true);
    expect(p.visible(p.$('textarea.reply-text'))).toBe(true);
  });

  it('shows the status strip over the reply box while working, with Claude\'s spinner when no tool runs', async () => {
    const c = card({ state: 'working', look: 'working', label: 'WORKING', tone: 'blue', spin: true, group: 'working' });
    const p = await page(answering(detail(c, { prompt: { empty: true, dialog: false, working: true, inMode: false, exited: false } })), '#/s/s1');
    const strip = p.$('.dock .strip')!;
    expect(p.visible(strip)).toBe(true);
    expect(strip.querySelector('.glyph.spin')).not.toBeNull();
    expect(strip.querySelector('.strip-what')!.textContent).toBe('Working…');
    expect(strip.nextElementSibling?.matches('.dock-talk')).toBe(true);
  });

  it('hides the transcript spinner when the session is not working', async () => {
    const p = await page(answering(detail(card({ state: 'done' }))), '#/s/s1');
    expect(p.visible(p.$('.dock .strip'))).toBe(false);
  });

  it('hides Esc (interrupt) when the hooks say the session is done, even if the screen still shows a spinner', async () => {
    const c = card({ state: 'done' });
    const p = await page(answering(detail(c, { prompt: { empty: true, dialog: false, working: true, inMode: false, exited: false } })), '#/s/s1');
    expect(p.visible(p.$('.reply .interrupt'))).toBe(false);
    expect(p.visible(p.$('.dock .strip'))).toBe(false);
  });

  it('uses the screen for Esc (interrupt) when the session has no hooks', async () => {
    const c = card({ state: 'unknown' });
    const p = await page(answering(detail(c, { prompt: { empty: true, dialog: false, working: true, inMode: false, exited: false } })), '#/s/s1');
    expect(p.visible(p.$('.reply .interrupt'))).toBe(true);
    expect(p.visible(p.$('.dock .strip'))).toBe(true);
  });

  it('keeps the typed text and shows the message on a 409', async () => {
    const blocked = '"Fix tests" is working: send it when it is done.';
    const p = await page(
      answering(detail(card()), (m, url) =>
        m === 'POST' && url === 'api/sessions/s1/send' ? { status: 409, body: { error: blocked, code: 'blocked' } } : undefined,
      ),
      '#/s/s1',
    );
    const text = p.$('textarea.reply-text') as HTMLTextAreaElement;
    text.value = 'and now the docs';
    (p.$('.reply button.send') as HTMLButtonElement).click();
    await p.settle();
    const post = p.calls.find((x) => x.method === 'POST')!;
    expect(post.body).toEqual({ text: 'and now the docs' });
    expect(post.credentials).toBe('same-origin');
    expect(text.value).toBe('and now the docs');
    expect(p.$('.view-session .notice-text')!.textContent).toBe(blocked);
  });

  it('clears the box after a send', async () => {
    const p = await page(
      answering(detail(card()), (m, url) => (m === 'POST' && url === 'api/sessions/s1/send' ? { status: 200, body: { ok: true } } : undefined)),
      '#/s/s1',
    );
    const text = p.$('textarea.reply-text') as HTMLTextAreaElement;
    text.value = 'go on';
    (p.$('.reply button.send') as HTMLButtonElement).click();
    await p.settle();
    expect(text.value).toBe('');
  });

  it('says "Session ended" on a 410 and goes back to the list', async () => {
    const p = await page(
      answering(detail(card()), (m, url) => (m === 'POST' && url === 'api/sessions/s1/send' ? { status: 410, body: { error: 'gone', code: 'ended' } } : undefined)),
      '#/s/s1',
    );
    (p.$('textarea.reply-text') as HTMLTextAreaElement).value = 'hi';
    (p.$('.reply button.send') as HTMLButtonElement).click();
    await p.settle();
    expect(p.$('.ended')!.textContent).toContain('Session ended');
    await new Promise((r) => setTimeout(r, 2200));
    await p.settle();
    expect(p.win.location.hash).toBe('#/');
  });

  it('keeps one poll going when a reply goes while a refresh is under way', async () => {
    let slow = false;
    const p = await page(
      answering(detail(card()), (m, url) => (m === 'POST' && url === 'api/sessions/s1/send' ? { status: 200, body: { ok: true } } : undefined)),
      '#/s/s1',
      { holdTimers: true, delay: (m, url) => (slow && m === 'GET' && url === 'api/sessions/s1' ? 30 : 0) },
    );
    const timers = p.timers!;
    expect(timers.pending).toBe(1);
    slow = true;
    timers.fire();
    (p.$('textarea.reply-text') as HTMLTextAreaElement).value = 'go on';
    (p.$('.reply button.send') as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 100));
    await p.settle();
    expect(p.calls.filter((x) => x.method === 'POST')).toHaveLength(1);
    expect(timers.pending).toBe(1);
  });

  it('says "Session ended" when the detail says so', async () => {
    const p = await page(answering(detail(card(), { ended: true })), '#/s/s1');
    expect(p.$('.ended')!.textContent).toContain('Session ended');
  });

  it('follows the card with the same pane when its id changed', async () => {
    const renamed = card({ id: 'abc-session' });
    const p = await page(answering(detail(renamed)));
    p.streams[0].emit('cards', cardsAnswer([card({ id: 'tmux:devdesk:%1' })]));
    await p.settle();
    p.win.location.hash = '#/s/' + encodeURIComponent('tmux:devdesk:%1');
    await p.settle();
    expect(p.$('.view-session .notice-text')!.textContent).toContain('Looking for this session');
    p.streams[0].emit('cards', cardsAnswer([renamed]));
    await p.settle();
    expect(p.win.location.hash).toBe('#/s/abc-session');
  });
});

describe('parked sessions', () => {
  const parked = card({ id: 'p1', title: 'Old task', state: 'parked', look: 'parked' as WebCard['look'], label: 'PARKED', group: 'parked', canSend: false, resumable: true, pane: undefined });

  it('lists them last, under Not running', async () => {
    const p = await page(() => undefined);
    p.streams[0].emit('cards', cardsAnswer([parked, card({ id: 'a', group: 'earlier' })]));
    await p.settle();
    expect(p.$$('section.group').map((s) => [s.dataset.group, s.querySelector('.group-title')!.firstChild!.textContent])).toEqual([
      ['earlier', 'Earlier'],
      ['parked', 'Not running'],
    ]);
  });

  it('opening one resumes it, then shows it running', async () => {
    let resumed = 0;
    const running = card({ id: 'p1', title: 'Old task' });
    const p = await page((m, url) => {
      if (m === 'POST' && url === 'api/sessions/p1/resume') {
        resumed++;
        return { status: 201, body: { id: 'p1' } };
      }
      if (m === 'GET' && url === 'api/sessions/p1') return { status: 200, body: detail(running) };
      return undefined;
    });
    p.streams[0].emit('cards', cardsAnswer([parked]));
    await p.settle();
    p.win.location.hash = '#/s/p1';
    await p.settle();
    expect(resumed).toBe(1);
    expect(p.calls.find((c) => c.url === 'api/sessions/p1/resume')).toMatchObject({ method: 'POST', body: {} });
    expect(p.$$('.turn')).toHaveLength(3);
    expect(p.visible(p.$('form.reply'))).toBe(true);
  });

  it('says why when the resume fails, and offers the way back', async () => {
    const p = await page((m, url) =>
      m === 'POST' && url === 'api/sessions/p1/resume' ? { status: 409, body: { error: 'Its folder is gone.', code: 'blocked' } } : undefined,
    );
    p.streams[0].emit('cards', cardsAnswer([parked]));
    await p.settle();
    p.win.location.hash = '#/s/p1';
    await p.settle();
    expect(p.$('.view-resuming .notice.error')!.textContent).toBe('Its folder is gone.');
    expect(p.$('.view-resuming a.back')).not.toBeNull();
  });
});

describe('projects', () => {
  const projects: ProjectsResponse = {
    projects: [
      { root: '/ws', name: 'ws', isDefault: true },
      { root: '/other', name: 'other', isDefault: false },
    ],
  };
  const folders: FoldersResponse = {
    folders: [
      { dir: '/ws', name: 'main', isMain: true, project: '/ws' },
      { dir: '/ws/worktrees/feat', name: 'feat', isMain: false, project: '/ws' },
      { dir: '/other', name: 'main', isMain: true, project: '/other' },
    ],
  };
  const daemon = (served: ProjectsResponse) => (m: string, url: string) => {
    if (m === 'GET' && url === 'api/projects') return { status: 200, body: served };
    if (m === 'GET' && url === 'api/folders') return { status: 200, body: folders };
    return undefined;
  };
  const cards = [
    card({ id: 'a', title: 'In ws', project: '/ws', group: 'waiting' }),
    card({ id: 'b', title: 'In other', project: '/other' }),
    card({ id: 'c', title: 'Nowhere' }),
  ];
  type Page = Awaited<ReturnType<typeof page>>;
  const titles = (p: Page) => p.$$('.card .title').map((t) => t.textContent);
  const pick = async (p: Page, root: string) => {
    const select = p.$('select.project-pick') as HTMLSelectElement;
    select.value = root;
    select.dispatchEvent(new p.win.Event('change'));
    await p.settle();
  };

  it('hides the picker with one project', async () => {
    const p = await page(daemon({ projects: [projects.projects[0]] }));
    expect(p.visible(p.$('select.project-pick'))).toBe(false);
  });

  it('shows all projects at first, then the picked one, counting the sessions that need you', async () => {
    const p = await page(daemon(projects));
    p.streams[0].emit('cards', cardsAnswer(cards));
    await p.settle();
    expect(p.visible(p.$('select.project-pick'))).toBe(true);
    expect(p.$$('select.project-pick option').map((o) => o.textContent)).toEqual(['All projects · 1', 'ws · 1', 'other']);
    expect(titles(p)).toEqual(['In ws', 'In other', 'Nowhere']);
    await pick(p, '/other');
    expect(titles(p)).toEqual(['In other']);
    expect(p.win.localStorage.getItem('devdesk.web.project')).toBe('/other');
    await pick(p, '/ws');
    expect(titles(p)).toEqual(['In ws']);
  });

  it('says so when the picked project has no sessions', async () => {
    const p = await page(daemon(projects));
    p.streams[0].emit('cards', cardsAnswer([cards[0]]));
    await p.settle();
    await pick(p, '/other');
    expect(p.$('.empty p')!.textContent).toBe('No Claude sessions in other yet.');
  });

  it("offers the picked project's folders, and every project's by name under all", async () => {
    const p = await page(daemon(projects));
    const folder = () => p.$('select.folder-pick') as HTMLSelectElement;
    expect(p.$$('select.folder-pick optgroup').map((g) => g.getAttribute('label'))).toEqual(['ws', 'other']);
    expect(folder().value).toBe('/ws');
    await pick(p, '/other');
    expect(p.$$('select.folder-pick option').map((o) => o.getAttribute('value'))).toEqual(['/other']);
    expect(folder().value).toBe('/other');
    await pick(p, '/ws');
    expect(p.$$('select.folder-pick option').map((o) => o.textContent)).toEqual(['main (main repo)', 'feat']);
  });

  it('keeps the pick, and forgets one the daemon no longer serves', async () => {
    const p = await page(daemon(projects));
    p.win.localStorage.setItem('devdesk.web.project', '/other');
    p.streams[0].emit('cards', cardsAnswer(cards));
    await p.settle();
    expect(titles(p)).toEqual(['In other']);
    p.win.localStorage.setItem('devdesk.web.project', '/gone');
    p.streams[0].emit('cards', cardsAnswer([...cards, card({ id: 'd', title: 'New' })]));
    await p.settle();
    expect(titles(p)).toEqual(['In ws', 'In other', 'Nowhere', 'New']);
  });
});

describe('new session', () => {
  const folders: FoldersResponse = {
    folders: [
      { dir: '/ws/feat-a', name: 'feat-a', isMain: false, project: '/ws' },
      { dir: '/ws/main', name: 'main', isMain: true, project: '/ws' },
    ],
  };
  const starts = (m: string, url: string) => {
    if (m === 'GET' && url === 'api/folders') return { status: 200, body: folders };
    if (m === 'POST' && url === 'api/sessions') return { status: 201, body: { tmuxSession: 'cc-feat-a-1', server: 'devdesk' } };
    return undefined;
  };

  it('starts from the prompt box on top of the list: posts {dir, prompt} with JSON headers and opens the session', async () => {
    const p = await page(starts);
    const pick = p.$('.composer select.folder-pick') as HTMLSelectElement;
    expect([...pick.options].map((o) => [o.value, o.textContent])).toEqual([
      ['/ws/main', 'main (main repo)'],
      ['/ws/feat-a', 'feat-a'],
    ]);
    expect(pick.value).toBe('/ws/main');
    pick.value = '/ws/feat-a';
    (p.$('textarea.prompt') as HTMLTextAreaElement).value = '<script>x</script> add docs';
    (p.$('button.start') as HTMLButtonElement).click();
    await p.settle();
    const post = p.calls.find((x) => x.method === 'POST')!;
    expect(post.url).toBe('api/sessions');
    expect(post.body).toEqual({ dir: '/ws/feat-a', prompt: '<script>x</script> add docs' });
    expect(post.headers['Content-Type']).toBe('application/json');
    expect(post.credentials).toBe('same-origin');
    expect((p.$('textarea.prompt') as HTMLTextAreaElement).value).toBe('');
    p.streams[0].emit('cards', cardsAnswer([card({ id: 'new-1', tmuxSession: 'cc-feat-a-1' })]));
    await p.settle();
    expect(p.win.location.hash).toBe('#/s/new-1');
  });

  it('starts with Cmd/Ctrl+Enter', async () => {
    const p = await page(starts);
    const prompt = p.$('textarea.prompt') as HTMLTextAreaElement;
    prompt.value = 'go';
    prompt.dispatchEvent(new p.win.KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true }));
    await p.settle();
    expect(p.calls.find((x) => x.method === 'POST')?.body).toEqual({ dir: '/ws/main', prompt: 'go' });
  });

  it("doesn't open the new session if another one was opened while it started", async () => {
    const p = await page(starts);
    (p.$('button.start') as HTMLButtonElement).click();
    await p.settle();
    p.win.location.hash = '#/s/s1';
    await p.settle();
    p.streams[0].emit('cards', cardsAnswer([card(), card({ id: 'new-1', pane: '%9', tmuxSession: 'cc-feat-a-1' })]));
    await p.settle();
    expect(p.win.location.hash).toBe('#/s/s1');
  });

  it('asks for the folders once, however often the list is shown', async () => {
    const p = await page(starts);
    p.win.location.hash = '#/s/s1';
    await p.settle();
    p.win.location.hash = '#/';
    await p.settle();
    expect(p.calls.filter((x) => x.url === 'api/folders')).toHaveLength(1);
  });

  it('#/new shows the list with the prompt box focused', async () => {
    const p = await page(starts, '#/new');
    expect(p.doc.activeElement).toBe(p.$('textarea.prompt'));
    expect(p.win.location.hash).toBe('#/');
    expect(p.visible(p.$('.view-list'))).toBe(true);
  });

  it('polls once every 2 s while the new session has not shown up', async () => {
    const p = await page(
      (m, url) => {
        if (m === 'GET' && url === 'api/sessions') return { status: 200, body: cardsAnswer([card()]) };
        return starts(m, url);
      },
      '#/',
      { holdTimers: true },
    );
    (p.$('button.start') as HTMLButtonElement).click();
    await p.settle();
    const timers = p.timers!;
    expect(timers.pending).toBe(1);
    for (let i = 0; i < 4; i++) {
      timers.fire();
      await p.settle();
      expect(timers.pending).toBe(1);
      p.streams[0].emit('cards', cardsAnswer([card()]));
      expect(timers.pending).toBe(1);
    }
    expect(p.calls.filter((x) => x.method === 'GET' && x.url === 'api/sessions')).toHaveLength(4);
  });

  it('shows the error and keeps the prompt when Start fails', async () => {
    const p = await page((m, url) => {
      if (m === 'GET' && url === 'api/folders') return { status: 200, body: folders };
      if (m === 'POST') return { status: 400, body: { error: 'Not an allowed folder.', code: 'bad-request' } };
      return undefined;
    });
    (p.$('textarea.prompt') as HTMLTextAreaElement).value = 'keep me';
    (p.$('button.start') as HTMLButtonElement).click();
    await p.settle();
    expect(p.$('.composer .notice')!.textContent).toBe('Not an allowed folder.');
    expect((p.$('textarea.prompt') as HTMLTextAreaElement).value).toBe('keep me');
  });
});

describe('prompt box tools', () => {
  const folders: FoldersResponse = { folders: [{ dir: '/ws/main', name: 'main', isMain: true, project: '/ws' }] };
  const info: ComposerResponse = {
    commands: [
      { name: 'model', description: 'Set the model', origin: 'built-in', category: 'A', argumentHint: '[model]' },
      { name: 'clear', description: 'Clear the prompt box', origin: 'built-in', category: 'A' },
      { name: 'compact', description: 'Summarize', origin: 'built-in', category: 'C' },
      { name: 'plan', description: 'Plan mode', origin: 'built-in', category: 'B', argumentHint: '<task>' },
      { name: 'superpowers:brainstorming', description: 'Design first', origin: 'superpowers', aliases: ['brainstorming'] },
    ],
    models: [
      { value: 'Default', label: 'Default', description: '', efforts: ['low', 'high'] },
      { value: 'global.opus', label: 'Opus', description: 'Opus 5.5', efforts: ['low', 'high', 'max'] },
      { value: 'router', label: 'Router', description: '', efforts: [] },
    ],
    modes: [
      { name: 'Auto', description: 'auto', model: 'haiku' },
      { name: 'Plan', description: 'plan' },
    ],
    defaultMode: 'Auto',
    planMode: 'Plan',
    listing: false,
  };
  const answers = (m: string, url: string) => {
    if (m === 'GET' && url === 'api/folders') return { status: 200, body: folders };
    if (m === 'GET' && url === 'api/composer?dir=%2Fws%2Fmain') return { status: 200, body: info };
    if (m === 'POST' && url === 'api/sessions') return { status: 201, body: { tmuxSession: 'cc-main-1', server: 'devdesk' } };
    return undefined;
  };
  type Page = Awaited<ReturnType<typeof page>>;
  const box = (p: Page) => p.$('textarea.prompt') as HTMLTextAreaElement;
  const type = (p: Page, text: string) => {
    if (!p.visible(box(p))) (p.$('button.newtask-bar') as HTMLButtonElement).click();
    const prompt = box(p);
    prompt.focus();
    prompt.value = text;
    prompt.setSelectionRange(text.length, text.length);
    prompt.dispatchEvent(new p.win.Event('input', { bubbles: true }));
  };
  const press = (p: Page, key: string) => box(p).dispatchEvent(new p.win.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  const pick = (p: Page, label: string, value: string) => {
    const select = p.$(`select[aria-label="${label}"]`) as HTMLSelectElement;
    select.value = value;
    select.dispatchEvent(new p.win.Event('change', { bubbles: true }));
  };
  const startClick = async (p: Page) => {
    (p.$('button.start') as HTMLButtonElement).click();
    await p.settle();
  };
  const posted = (p: Page) => p.calls.find((x) => x.method === 'POST')?.body;

  it('opens the / menu as you type, filters it, and Tab or Enter puts the command in the box', async () => {
    const p = await page(answers);
    type(p, '/');
    expect(p.visible(p.$('.slash-menu'))).toBe(true);
    expect(p.$$('.slash-row .slash-name').map((e) => e.textContent)).toContain('/superpowers:brainstorming');
    type(p, '/brain');
    expect(p.$$('.slash-row .slash-name').map((e) => e.textContent)).toEqual(['/superpowers:brainstorming']);
    press(p, 'Tab');
    expect(box(p).value).toBe('/superpowers:brainstorming ');
    expect(p.visible(p.$('.slash-menu'))).toBe(false);
    type(p, '/mo');
    expect(p.$('.slash-row.active .slash-hint')!.textContent).toBe('[model]');
    press(p, 'Enter');
    expect(box(p).value).toBe('/model ');
    expect(posted(p)).toBeUndefined();
  });

  it('asks for the commands again each time the / menu opens, so a plugin installed since is offered', async () => {
    let current = info;
    const p = await page((m, url) => (m === 'GET' && url === 'api/composer?dir=%2Fws%2Fmain' ? { status: 200, body: current } : answers(m, url)));
    const asked = () => p.calls.filter((c) => c.url === 'api/composer?dir=%2Fws%2Fmain').length;
    const before = asked();
    // Just loaded: opening the menu does not ask again.
    type(p, '/');
    press(p, 'Escape');
    expect(asked()).toBe(before);
    current = { ...info, commands: [...info.commands, { name: 'acme:deploy', description: 'Deploy', origin: 'acme' }] };
    const realNow = p.win.Date.now.bind(p.win.Date);
    let later = 6000;
    p.win.Date.now = () => realNow() + later;
    type(p, '');
    type(p, '/');
    type(p, '/m');
    expect(asked()).toBe(before + 1);
    await p.settle();
    type(p, '/acme');
    expect(p.$$('.slash-row .slash-name').map((e) => e.textContent)).toEqual(['/acme:deploy']);
    press(p, 'Escape');
    later = 13_000;
    type(p, '');
    type(p, '/');
    expect(asked()).toBe(before + 2);
    await p.settle();
  });

  it('moves with the arrows and closes with Escape', async () => {
    const p = await page(answers);
    type(p, '/');
    const first = p.$('.slash-row.active')!.textContent;
    press(p, 'ArrowDown');
    expect(p.$('.slash-row.active')!.textContent).not.toBe(first);
    press(p, 'Escape');
    expect(p.visible(p.$('.slash-menu'))).toBe(false);
  });

  describe("a session's reply box", () => {
    const inSession = (m: string, url: string) => {
      if (m === 'GET' && url === 'api/sessions/s1') return { status: 200, body: detail(card(), { dir: '/ws/main' }) };
      if (m === 'POST' && url === 'api/sessions/s1/send') return { status: 200, body: { ok: true } };
      return answers(m, url);
    };
    const reply = (p: Page) => p.$('textarea.reply-text') as HTMLTextAreaElement;
    const typeReply = (p: Page, text: string) => {
      const r = reply(p);
      r.focus();
      r.value = text;
      r.setSelectionRange(text.length, text.length);
      r.dispatchEvent(new p.win.Event('input', { bubbles: true }));
    };
    const sent = (p: Page) => p.calls.filter((c) => c.url === 'api/sessions/s1/send').map((c) => (c.body as { text: string }).text);

    it('offers what runs in a session, from its folder, with no pills', async () => {
      const p = await page(inSession, '#/s/s1');
      await p.settle();
      expect(p.calls.some((c) => c.url === 'api/composer?dir=%2Fws%2Fmain')).toBe(true);
      typeReply(p, '/');
      expect(p.visible(p.$('#reply-slash-menu'))).toBe(true);
      const names = p.$$('#reply-slash-menu .slash-name').map((e) => e.textContent);
      expect(names).toEqual(expect.arrayContaining(['/compact', '/model', '/clear', '/superpowers:brainstorming']));
      expect(names).not.toContain('/plan');
      expect(p.$$('#reply-slash-menu .slash-badge')).toHaveLength(0);
      expect(p.$('.reply .pill-pick')).toBeNull();
      expect(p.$('.reply button.slash-button')).not.toBeNull();
    });

    it('fills the box with a picked command and waits for Send; Enter sends it only once it is typed out', async () => {
      const p = await page(inSession, '#/s/s1');
      await p.settle();
      typeReply(p, '/comp');
      reply(p).dispatchEvent(new p.win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      await p.settle();
      expect(reply(p).value).toBe('/compact');
      expect(sent(p)).toEqual([]);
      reply(p).dispatchEvent(new p.win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      await p.settle();
      expect(sent(p).map((t) => t.trim())).toEqual(['/compact']);
      typeReply(p, '/brain');
      reply(p).dispatchEvent(new p.win.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
      expect(reply(p).value).toBe('/superpowers:brainstorming ');
      expect(sent(p)).toHaveLength(1);
    });

    it('says why a blocked command is not sent', async () => {
      const p = await page(inSession, '#/s/s1');
      await p.settle();
      typeReply(p, '/exit');
      (p.$('button.send') as HTMLButtonElement).click();
      await p.settle();
      expect(sent(p)).toEqual([]);
      expect(p.$('.dock .notice')!.textContent).toContain('/exit does not run from Web Access');
    });
  });

  it('the / button opens the menu (for a phone keyboard)', async () => {
    const p = await page(answers);
    (p.$('button.newtask-bar') as HTMLButtonElement).click();
    (p.$('.bsheet button.slash-button') as HTMLButtonElement).click();
    expect(box(p).value).toBe('/');
    expect(p.visible(p.$('.slash-menu'))).toBe(true);
  });

  it('posts the mode, model and effort picked in the pills, and keeps them for the next visit', async () => {
    const p = await page(answers);
    // The pills name their defaults: the mode's model (`--model haiku`), else Claude's own.
    expect([...(p.$('select[aria-label="Model"]') as HTMLSelectElement).options].map((o) => o.textContent)).toEqual(['Model: Haiku (default)', 'Model: Opus', 'Model: Router']);
    expect((p.$('select[aria-label="Effort"]') as HTMLSelectElement).options[0].textContent).toBe('Effort: default');
    pick(p, 'Mode', 'Plan');
    expect((p.$('select[aria-label="Model"]') as HTMLSelectElement).options[0].textContent).toBe('Model: default');
    pick(p, 'Model', 'global.opus');
    expect([...(p.$('select[aria-label="Effort"]') as HTMLSelectElement).options].map((o) => o.value)).toEqual(['Default', 'low', 'high', 'max']);
    pick(p, 'Effort', 'max');
    type(p, 'go');
    await startClick(p);
    expect(posted(p)).toEqual({ dir: '/ws/main', prompt: 'go', mode: 'Plan', model: 'global.opus', effort: 'max' });
    expect(JSON.parse(p.win.localStorage.getItem('devdesk.web.choice')!)).toEqual({ mode: 'Plan', model: 'global.opus', effort: 'max' });
  });

  it('lists the default model first, then the models picked lately, then the others', async () => {
    const p = await page(answers);
    pick(p, 'Model', 'router');
    pick(p, 'Model', 'Default');
    const select = p.$('select[aria-label="Model"]') as HTMLSelectElement;
    expect([...select.children].map((c) => (c.tagName === 'OPTGROUP' ? `${(c as HTMLOptGroupElement).label}: ${[...c.children].map((o) => o.textContent).join(', ')}` : c.textContent))).toEqual([
      'Model: Haiku (default)',
      'Recent: Model: Router',
      'Other models: Model: Opus',
    ]);
  });

  it('hides the effort pill for a model without effort, and resets the effort', async () => {
    const p = await page(answers);
    pick(p, 'Effort', 'high');
    pick(p, 'Model', 'router');
    expect(p.visible(p.$('select[aria-label="Effort"]'))).toBe(false);
    type(p, 'go');
    await startClick(p);
    expect(posted(p)).toEqual({ dir: '/ws/main', prompt: 'go', model: 'router' });
  });

  it('/model sets the pill instead of starting, /compact says where it works, /plan starts in plan mode', async () => {
    const p = await page(answers);
    type(p, '/model opus');
    await startClick(p);
    expect((p.$('select[aria-label="Model"]') as HTMLSelectElement).value).toBe('global.opus');
    expect(box(p).value).toBe('');
    expect(p.$('.composer .notice')!.textContent).toBe('Model: Opus.');
    type(p, '/compact');
    press(p, 'Escape');
    await startClick(p);
    expect(p.$('.composer .notice')!.textContent).toContain('works in a running session');
    expect(posted(p)).toBeUndefined();
    type(p, '/plan add a cache');
    await startClick(p);
    expect(posted(p)).toEqual({ dir: '/ws/main', prompt: 'add a cache', mode: 'Plan', model: 'global.opus' });
  });
});

describe('list beside a session', () => {
  it('keeps the list, its prompt box text and the open card marked while a session is open', async () => {
    const p = await page((m, url) => (m === 'GET' && url === 'api/sessions/s2' ? { status: 200, body: detail(card({ id: 's2' })) } : undefined));
    p.streams[0].emit('cards', cardsAnswer([card(), card({ id: 's2', title: 'Second' })]));
    await p.settle();
    const listEl = p.$('.view-list')!;
    (p.$('textarea.prompt') as HTMLTextAreaElement).value = 'half typed';
    p.win.location.hash = '#/s/s2';
    await p.settle();
    expect(p.$('.shell')!.classList.contains('has-session')).toBe(true);
    expect(p.$('.view-list')).toBe(listEl);
    expect(p.$('.view-session')).not.toBeNull();
    expect(p.$('a.card[aria-current="page"]')!.getAttribute('href')).toBe('#/s/s2');
    p.win.location.hash = '#/';
    await p.settle();
    expect(p.$('.shell')!.classList.contains('has-session')).toBe(false);
    expect(p.$('.view-session')).toBeNull();
    expect(p.$('a.card[aria-current]')).toBeNull();
    expect((p.$('textarea.prompt') as HTMLTextAreaElement).value).toBe('half typed');
  });
});

describe('the Screen tab: a real terminal, and its box', () => {
  const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
  const sessionPage = async (over: Partial<SessionDetail> = {}, post: (url: string, body: unknown) => Answer | undefined = () => ({ status: 200, body: { ok: true } }), o: Parameters<typeof page>[2] = {}) => {
    const d = detail(card(), over);
    const p = await page((m, url, body) => (m === 'POST' ? post(url, body) : m === 'GET' && url === 'api/sessions/s1' ? { status: 200, body: d } : undefined), '#/s/s1', o);
    const screens = () => p.streams.filter((x) => x.url.startsWith('api/sessions/s1/screen?'));
    const tab = (name: 'Transcript' | 'Screen') => p.$$('.tabs .tab').find((t) => t.textContent === name)!.click();
    const inputs = () => p.calls.filter((c) => c.method === 'POST' && c.url === 'api/sessions/s1/screen/input').map((c) => c.body as { stream: string; seq: number; ops: unknown[] });
    /** The Screen tab, connected: its stream said hello and sent the pane's picture. */
    const live = async () => {
      tab('Screen');
      const es = screens().at(-1)!;
      es.emit('size', { cols: 50, rows: 30 });
      es.emit('data', { data: b64('❯ hi') });
      es.emit('hello', { stream: 'stream-0001' });
      await p.settle();
      return es;
    };
    const box = () => p.$('.term-input textarea') as HTMLTextAreaElement;
    const type = (value: string) => {
      box().value = value;
      box().dispatchEvent(new p.win.Event('input', { bubbles: true }));
    };
    const batch = async () => {
      await new Promise((r) => setTimeout(r, 60));
      await p.settle();
    };
    return { ...p, screens, tab, inputs, live, box, type, batch };
  };

  it('has a Transcript and a Screen tab, and no settings or gear', async () => {
    const p = await sessionPage({}, undefined, { storage: { 'devdesk.web.sessionView': 'terminal-experimental' } });
    expect(p.$$('.tabs .tab').map((t) => t.textContent)).toEqual(['Transcript', 'Screen']);
    expect(p.$('.gear')).toBeNull();
    expect(p.calls.some((c) => c.url === 'api/settings')).toBe(false);
    // What an earlier version kept in this browser goes.
    expect(p.win.localStorage.getItem('devdesk.web.sessionView')).toBeNull();
    p.win.location.hash = '#/settings';
    await p.settle();
    expect(p.$('.view-settings')).toBeNull();
    expect(p.$('.view-list')).not.toBeNull();
  });

  it('opens the stream at the size that fits, while its tab shows: the pane size, its bytes and the live dot', async () => {
    const p = await sessionPage();
    expect(p.screens()).toHaveLength(0);
    p.fit.cols = 48;
    p.fit.rows = 33;
    p.tab('Screen');
    // One column less than the fit addon proposes, which leaves room for xterm's scrollbar.
    expect(p.screens().map((s) => s.url)).toEqual(['api/sessions/s1/screen?cols=47&rows=33']);
    const es = p.screens()[0];
    const term = p.terms[0];
    expect(term.el).toBe(p.$('.panel.screen .xterm-host'));
    expect(term.options.disableStdin).toBe(true);
    es.emit('size', { cols: 47, rows: 33 });
    expect([term.cols, term.rows]).toEqual([47, 33]);
    es.emit('data', { data: b64('\x1b[H\x1b[2J❯ hello') });
    expect(term.written).toBe('\x1b[H\x1b[2J❯ hello');
    expect(term.resets).toBe(1);
    es.emit('data', { data: b64(' there') });
    expect(term.written).toBe('\x1b[H\x1b[2J❯ hello there');
    expect(p.visible(p.$('.tab .live-dot'))).toBe(false);
    es.emit('hello', { stream: 'stream-0001' });
    expect(p.visible(p.$('.tab .live-dot'))).toBe(true);
    expect(p.$$('.tabs .tab')[1].getAttribute('aria-label')).toBe('Screen, live');
    p.tab('Transcript');
    expect(es.readyState).toBe(2);
    expect(p.visible(p.$('.tab .live-dot'))).toBe(false);
    p.tab('Screen');
    expect(p.screens()).toHaveLength(2);
    // One terminal for the session view, a new stream's picture drawn into it from clean.
    p.screens()[1].emit('data', { data: b64('again') });
    expect(p.terms).toHaveLength(1);
    expect(term.written).toBe('again');
  });

  it('shows the terminal box on the Screen tab in place of the reply box, and the reply box back on Transcript', async () => {
    const p = await sessionPage();
    expect(p.visible(p.$('textarea.reply-text'))).toBe(true);
    expect(p.visible(p.$('.term-input'))).toBe(false);
    await p.live();
    expect(p.visible(p.$('.term-input'))).toBe(true);
    expect(p.visible(p.$('textarea.reply-text'))).toBe(false);
    // As under the reply box: `/`, Keys, Esc, ^C and Send; Keys opens the other keys.
    expect(p.$$('.term-actions button').map((b) => b.textContent)).toEqual(['/', 'Keys', 'Esc', '^C', 'Send']);
    expect(p.visible(p.$('.term-tray'))).toBe(false);
    (p.$('.term-actions .keys-toggle') as HTMLButtonElement).click();
    expect(p.visible(p.$('.term-tray'))).toBe(true);
    expect(p.$('.term-actions .keys-toggle')!.getAttribute('aria-expanded')).toBe('true');
    expect(p.$$('.term-tray button').map((b) => b.textContent)).toEqual(['Tab', '⇧Tab', '↑', '↓', '←', '→']);
    (p.$('.term-actions .keys-toggle') as HTMLButtonElement).click();
    expect(p.visible(p.$('.term-tray'))).toBe(false);
    p.tab('Transcript');
    expect(p.visible(p.$('textarea.reply-text'))).toBe(true);
    expect(p.visible(p.$('.term-input'))).toBe(false);
  });

  it('types each change as it is typed, numbered, and only what changed', async () => {
    const p = await sessionPage();
    await p.live();
    p.type('/he');
    await p.batch();
    expect(p.inputs()).toEqual([{ stream: 'stream-0001', seq: 1, ops: [{ text: '/he' }] }]);
    p.type('/hel');
    await p.batch();
    p.type('/help me');
    p.type('/help ne');
    await p.batch();
    expect(p.inputs().slice(1)).toEqual([
      { stream: 'stream-0001', seq: 2, ops: [{ text: 'l' }] },
      // Typed within one batch: one request, the edit in the middle by moving the cursor there and back.
      { stream: 'stream-0001', seq: 3, ops: [{ text: 'p me' }, { key: 'Left', count: 1 }, { key: 'BSpace', count: 1 }, { text: 'n' }, { key: 'Right', count: 1 }] },
    ]);
  });

  it('sends a special key after what is typed, and starts the box again', async () => {
    const p = await sessionPage();
    await p.live();
    p.type('hello');
    p.box().dispatchEvent(new p.win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await p.batch();
    expect(p.inputs().map((b) => b.ops)).toEqual([[{ text: 'hello' }, { key: 'Enter' }]]);
    expect(p.box().value).toBe('');
    (p.$('.term-tray button[data-key="Tab"]') as HTMLButtonElement).click();
    await p.batch();
    // Send is Enter, also with nothing typed (Claude's prompt may hold what the box no longer shows).
    (p.$('.term-actions .send') as HTMLButtonElement).click();
    await p.batch();
    // Backspace in an empty box deletes what Claude's prompt had.
    p.box().dispatchEvent(new p.win.KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true }));
    await p.batch();
    expect(p.inputs().slice(1).map((b) => b.ops)).toEqual([[{ key: 'Tab' }], [{ key: 'Enter' }], [{ key: 'BSpace' }]]);
    for (const b of p.$$('.term-input button')) {
      const e = new p.win.Event('pointerdown', { cancelable: true });
      b.dispatchEvent(e);
      expect(e.defaultPrevented).toBe(true);
    }
  });

  it('types a slash with the / button, where the cursor is', async () => {
    const p = await sessionPage();
    await p.live();
    (p.$('.term-actions .slash-button') as HTMLButtonElement).click();
    await p.batch();
    expect(p.box().value).toBe('/');
    expect(p.inputs().map((b) => b.ops)).toEqual([[{ text: '/' }]]);
  });

  it('asks for a second tap before Ctrl+C', async () => {
    const p = await sessionPage();
    await p.live();
    const ctrlC = p.$('.term-actions button[data-key="C-c"]') as HTMLButtonElement;
    ctrlC.click();
    await p.batch();
    expect(p.inputs()).toEqual([]);
    expect(ctrlC.classList.contains('armed')).toBe(true);
    expect(p.$('.term-input .tray-hint')!.textContent).toBe('Tap ^C again to send Ctrl+C.');
    ctrlC.click();
    await p.batch();
    expect(p.inputs().map((b) => b.ops)).toEqual([[{ key: 'C-c' }]]);
    expect(ctrlC.classList.contains('armed')).toBe(false);
  });

  it('waits for an IME to finish composing', async () => {
    const p = await sessionPage();
    await p.live();
    p.box().dispatchEvent(new p.win.Event('compositionstart'));
    p.type('にほ');
    await p.batch();
    expect(p.inputs()).toEqual([]);
    p.box().value = '日本';
    p.box().dispatchEvent(new p.win.Event('compositionend'));
    await p.batch();
    expect(p.inputs().map((b) => b.ops)).toEqual([[{ text: '日本' }]]);
  });

  it('says why when typing was refused, marks the box, and sends the lost text again with the next change', async () => {
    let refuse = true;
    const p = await sessionPage({}, (url) =>
      url.endsWith('/screen/input') && refuse ? { status: 409, body: { error: "Claude isn't running in this pane, so nothing was typed.", code: 'blocked' } } : { status: 200, body: { ok: true } },
    );
    await p.live();
    p.type('abc');
    await p.batch();
    expect(p.$('.dock-notice .notice-text')!.textContent).toBe("Claude isn't running in this pane, so nothing was typed.");
    expect(p.box().classList.contains('unsent')).toBe(true);
    refuse = false;
    p.type('abcd');
    await p.batch();
    expect(p.inputs().at(-1)!.ops).toEqual([{ text: 'abcd' }]);
    expect(p.box().classList.contains('unsent')).toBe(false);
  });

  it('never shows the "already typed" note on the Screen tab', async () => {
    const p = await sessionPage({ prompt: { empty: false, dialog: false, working: false, inMode: false, exited: false } }, undefined, { holdTimers: true });
    p.tab('Screen');
    p.timers!.fire();
    await p.settle();
    p.timers!.fire();
    await p.settle();
    expect(p.$('.dock-notice .notice-text')?.textContent ?? '').not.toMatch(/already typed/);
  });

  it('resizes the pane when the panel fits another size, and not when it fits the same', async () => {
    const p = await sessionPage();
    await p.live();
    const sizes = () => p.calls.filter((c) => c.url === 'api/sessions/s1/screen/size').map((c) => c.body);
    await new Promise((r) => setTimeout(r, 200));
    expect(sizes()).toEqual([]);
    p.fit.cols = 71;
    p.fit.rows = 20;
    // The A+ button changes the font, which changes what fits.
    (p.$$('.screen-zoom .zoom-btn')[1] as HTMLButtonElement).click();
    expect(p.terms[0].options.fontSize).toBe(13);
    expect(p.win.localStorage.getItem('devdesk.web.screenFont')).toBe('13');
    await new Promise((r) => setTimeout(r, 200));
    expect(sizes()).toEqual([{ stream: 'stream-0001', cols: 70, rows: 20 }]);
  });

  it('opens again at once after its idle time while someone is here, and says why when it was refused', async () => {
    const p = await sessionPage();
    const es = await p.live();
    es.emit('end', { code: 'idle', reason: 'Paused after 10 minutes without typing.' });
    expect(p.screens()).toHaveLength(2);
    expect(p.visible(p.$('.screen-paused'))).toBe(false);
    p.screens()[1].emit('end', { code: 'busy', reason: 'Too many screens are open.' });
    const note = p.$('.panel.screen .screen-note')!;
    expect(p.visible(note)).toBe(true);
    expect(note.textContent).toBe('Too many screens are open: trying again in a moment.');
    p.tab('Transcript');
    p.tab('Screen');
    p.screens()[2].emit('data', { data: b64('live') });
    expect(p.visible(note)).toBe(false);
  });

  it('closes while the page is hidden, and opens again when it shows', async () => {
    const p = await sessionPage();
    const es = await p.live();
    Object.defineProperty(p.doc, 'visibilityState', { configurable: true, get: () => 'hidden' });
    p.doc.dispatchEvent(new p.win.Event('visibilitychange'));
    expect(es.readyState).toBe(2);
    Object.defineProperty(p.doc, 'visibilityState', { configurable: true, get: () => 'visible' });
    p.doc.dispatchEvent(new p.win.Event('visibilitychange'));
    expect(p.screens()).toHaveLength(2);
  });

  it('puts A− and A+ beside the tabs, only while the Screen tab shows', async () => {
    const p = await sessionPage();
    expect(p.$('.tab-bar .screen-zoom')).not.toBeNull();
    expect(p.$('.panels .screen-zoom')).toBeNull();
    expect(p.visible(p.$('.tab-bar .screen-zoom'))).toBe(false);
    p.tab('Screen');
    expect(p.visible(p.$('.tab-bar .screen-zoom'))).toBe(true);
  });
});

describe('the Keys tray', () => {
  const sessionPage = async (over: Partial<SessionDetail> = {}, post: (url: string, body: unknown) => Answer | undefined = () => ({ status: 200, body: { ok: true } }), o: Parameters<typeof page>[2] = {}) => {
    const d = detail(card(), over);
    const p = await page((m, url, body) => (m === 'POST' ? post(url, body) : m === 'GET' && url === 'api/sessions/s1' ? { status: 200, body: d } : undefined), '#/s/s1', o);
    return { ...p, posts: () => p.calls.filter((c) => c.method === 'POST') };
  };

  it('opens the Keys tray next to /, keeps the keyboard, and sends its keys in the order tapped', async () => {
    const p = await sessionPage({}, () => ({ status: 200, body: { ok: true } }), { delay: (m) => (m === 'POST' ? 30 : 0) });
    const toggle = p.$('.reply-actions .keys-toggle') as HTMLButtonElement;
    expect(toggle.previousElementSibling?.querySelector('.slash-button')).not.toBeNull();
    expect(p.visible(p.$('.key-tray'))).toBe(false);
    toggle.click();
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    // The most used first; each a full tap wide, the row scrolling sideways when narrow (app.css).
    expect(p.$$('.key-tray button').map((b) => b.textContent)).toEqual(['Esc', '↑', '↓', 'Tab', '⇧Tab', '^C', '←', '→', 'Clear']);
    for (const b of [toggle, ...p.$$('.key-tray button')]) {
      const e = new p.win.Event('pointerdown', { cancelable: true });
      b.dispatchEvent(e);
      expect(e.defaultPrevented).toBe(true);
    }
    await swapGrace();
    const key = (k: string) => (p.$(`.key-tray button[data-key="${k}"]`) as HTMLButtonElement).click();
    key('Up');
    key('Tab');
    key('clear');
    await new Promise((r) => setTimeout(r, 200));
    await p.settle();
    expect(p.posts().map((c) => c.body)).toEqual([{ key: 'Up', tray: true }, { key: 'Tab', tray: true }, { key: 'clear', tray: true }]);
  });

  it('shows the permission mode in the header, says the mode a Shift+Tab gave, and asks again before auto mode', async () => {
    let d = detail(card(), { mode: 'acceptEdits' });
    const p = await page((m, url) => (m === 'POST' ? { status: 200, body: { ok: true } } : m === 'GET' && url === 'api/sessions/s1' ? { status: 200, body: d } : undefined), '#/s/s1');
    const chip = p.$('.bar .title-sub .mode-chip')!;
    expect(p.visible(chip)).toBe(true);
    expect(chip.textContent).toBe('Accept edits');
    (p.$('.keys-toggle') as HTMLButtonElement).click();
    await swapGrace();
    const shiftTab = p.$('.key-tray button[data-key="BTab"]') as HTMLButtonElement;
    const posts = () => p.calls.filter((c) => c.method === 'POST').map((c) => c.body);
    // accept edits -> plan: no question asked.
    d = detail(card(), { mode: 'plan' });
    shiftTab.click();
    await p.settle();
    expect(posts()).toEqual([{ key: 'BTab', tray: true }]);
    expect(p.$('.dock-notice .notice-text')!.textContent).toBe('Mode: Plan');
    expect(chip.textContent).toBe('Plan');
    expect(chip.classList.contains('mode-plan')).toBe(true);
    // plan -> auto: a second tap first.
    d = detail(card(), { mode: 'auto' });
    shiftTab.click();
    await p.settle();
    expect(posts()).toHaveLength(1);
    // Said in the tray, not over the screen's end, where Claude's prompt line is.
    expect(p.$('.key-tray .tray-hint')!.textContent).toBe('Tap ⇧Tab again to turn on auto mode.');
    expect(shiftTab.classList.contains('armed')).toBe(true);
    shiftTab.click();
    await p.settle();
    expect(posts()).toEqual([{ key: 'BTab', tray: true }, { key: 'BTab', tray: true }]);
    expect(p.$('.dock-notice .notice-text')!.textContent).toBe('Mode: Auto');
    expect(chip.classList.contains('mode-auto')).toBe(true);
  });

  it('asks for a second tap before Ctrl+C', async () => {
    const p = await sessionPage();
    (p.$('.keys-toggle') as HTMLButtonElement).click();
    await swapGrace();
    const ctrlC = p.$('.key-tray button[data-key="C-c"]') as HTMLButtonElement;
    ctrlC.click();
    await p.settle();
    expect(p.posts()).toEqual([]);
    expect(p.$('.key-tray .tray-hint')!.textContent).toBe('Press ^C again to send Ctrl+C.');
    expect(p.visible(p.$('.key-tray .tray-hint'))).toBe(true);
    // Nothing covers the end of the screen (Claude's prompt line) meanwhile.
    expect(p.visible(p.$('.dock-notice'))).toBe(false);
    expect(ctrlC.getAttribute('aria-label')).toBe('Press ^C again to send Ctrl+C.');
    expect(ctrlC.classList.contains('armed')).toBe(true);
    ctrlC.click();
    await p.settle();
    expect(p.posts().map((c) => c.body)).toEqual([{ key: 'C-c', tray: true }]);
    expect(ctrlC.classList.contains('armed')).toBe(false);
  });
});

describe('a stable transcript and the status strip', () => {
  type Page = Awaited<ReturnType<typeof page>>;
  const WORKING = { state: 'working' as const, look: 'working' as const, label: 'WORKING', tone: 'blue' as const, spin: true, group: 'working' as const };
  /** Answers GET api/sessions/s1 with `now.d` (changed by the test between polls). */
  const live = (d: SessionDetail) => {
    const now = { d };
    const handler: Handler = (m, url) => (m === 'GET' && url === 'api/sessions/s1' ? { status: 200, body: now.d } : undefined);
    return { now, handler };
  };
  const turn = (id: string, kind: Turn['kind'] = 'assistant', text = `text ${id}`, state?: Turn['state']): Turn => ({ id, kind, text, ...(state ? { state } : {}) });
  /** The next poll, now (the page's timers are held). */
  const poll = async (p: Page) => {
    p.timers!.fire();
    await p.settle();
  };
  const panel = (p: Page) => p.$('.panel.transcript')!;
  /** Gives the panel a layout (jsdom has none): each turn 100 px tall, in order; the panel 500 px tall over `height`. */
  const layout = (p: Page, height = () => 5000) => {
    const proto = p.win.HTMLElement.prototype;
    Object.defineProperty(proto, 'offsetHeight', { configurable: true, get: () => 100 });
    Object.defineProperty(proto, 'offsetTop', {
      configurable: true,
      get(this: HTMLElement) {
        return this.parentElement ? [...this.parentElement.children].indexOf(this) * 100 : 0;
      },
    });
    Object.defineProperty(panel(p), 'scrollHeight', { configurable: true, get: height });
    Object.defineProperty(panel(p), 'clientHeight', { configurable: true, get: () => 500 });
    // At the end, as the first load left it.
    panel(p).scrollTop = height();
    panel(p).dispatchEvent(new p.win.Event('scroll'));
  };
  const scrollBy = (p: Page, top: number) => {
    const box = panel(p);
    box.dispatchEvent(new p.win.Event('pointerdown', { bubbles: true }));
    box.scrollTop = top;
    box.dispatchEvent(new p.win.Event('scroll'));
    p.win.dispatchEvent(new p.win.Event('pointerup'));
  };
  const quiet = () => new Promise((r) => setTimeout(r, 1050));

  it('keeps the elements of turns it has, an opened run of tool calls open, code scrolled sideways, and selected text', async () => {
    const reply = turn('a1', 'assistant', 'Here:\n\n```\nconst a = 1;\n```');
    const { now, handler } = live(detail(card(WORKING), { turns: [turn('u1', 'user', 'go'), turn('t1', 'tool', '- Bash ls', 'done'), reply] }));
    const p = await page(handler, '#/s/s1', { holdTimers: true });
    const [user, tools, claude] = p.$$('.turns > li');
    (tools.querySelector('details') as HTMLDetailsElement).open = true;
    (claude.querySelector('.md-code') as HTMLElement).scrollLeft = 40;
    // The run of tool calls grows, a turn comes in.
    now.d = { ...now.d, turns: [turn('u1', 'user', 'go'), turn('t1', 'tool', '- Bash ls', 'done'), reply, turn('t2', 'tool', '- Bash wc', 'running')] };
    await poll(p);
    let items = p.$$('.turns > li');
    expect(items[0]).toBe(user);
    expect(items[2]).toBe(claude);
    expect((claude.querySelector('.md-code') as HTMLElement).scrollLeft).toBe(40);
    expect(items[3].querySelector('summary .tool-what')!.textContent).toBe('Bash · wc');
    // A call's state changing is marked in place; a run redrawn (its calls changed) stays open, as the reader left it.
    expect(items[3].querySelector('.tool-running .tool-mark.glyph.spin')).not.toBeNull();
    now.d = { ...now.d, turns: [turn('u1', 'user', 'go'), turn('t1', 'tool', '- Bash ls', 'error'), reply, turn('t2', 'tool', '- Bash wc', 'running')] };
    await poll(p);
    items = p.$$('.turns > li');
    expect(items[1] === tools).toBe(true);
    expect(items[1].querySelector('.tool-error .tool-what')!.textContent).toBe('Bash · ls');
    expect(items[1].querySelector('.tool-error summary .tool-mark')!.textContent).toBe('✗');
    now.d = { ...now.d, turns: [turn('u1', 'user', 'go'), turn('t1', 'tool', '- Bash ls -la', 'error'), reply, turn('t2', 'tool', '- Bash wc', 'running')] };
    await poll(p);
    items = p.$$('.turns > li');
    expect(items[1] === tools).toBe(false);
    expect((items[1].querySelector('details') as HTMLDetailsElement).open).toBe(true);
    // Text selected in a turn: it is not redrawn under the selection, then is once the selection goes.
    const body = items[0].querySelector('.turn-body')!;
    const range = p.doc.createRange();
    range.selectNodeContents(body);
    p.win.getSelection()!.addRange(range);
    now.d = { ...now.d, turns: [turn('u1', 'user', 'go on'), ...now.d.turns.slice(1)] };
    await poll(p);
    expect(p.$$('.turns > li')[0]).toBe(user);
    expect(p.win.getSelection()!.toString()).toBe('go');
    p.win.getSelection()!.removeAllRanges();
    await poll(p);
    expect(p.$$('.turns > li')[0].textContent).toContain('go on');
  });

  it('keeps the turns that slid out of the 40-turn window above the rest, so the text under the reader stays', async () => {
    const turnsFrom = (from: number) => Array.from({ length: 40 }, (_, i) => turn(`m${from + i}`, (from + i) % 2 ? 'assistant' : 'user', `message ${from + i}`));
    const { now, handler } = live(detail(card(WORKING), { turns: turnsFrom(0) }));
    const p = await page(handler, '#/s/s1', { holdTimers: true });
    layout(p);
    scrollBy(p, 250);
    const under = p.$$('.turns > li')[2];
    now.d = { ...now.d, turns: turnsFrom(1) };
    await poll(p);
    now.d = { ...now.d, turns: turnsFrom(2) };
    await poll(p);
    const items = p.$$('.turns > li');
    expect(items.length).toBe(42);
    expect(items[0].textContent).toContain('message 0');
    expect(items[2] === under).toBe(true);
    expect(panel(p).scrollTop).toBe(250);
  });

  it("keeps the reader's place on the first turn they see when the turns above it change", async () => {
    const ids = Array.from({ length: 10 }, (_, i) => `a${i}`);
    const { now, handler } = live(detail(card(WORKING), { turns: ids.map((id) => turn(id)) }));
    const p = await page(handler, '#/s/s1', { holdTimers: true });
    layout(p);
    scrollBy(p, 750); // a7 from 700 to 800: 50 px of it above the top
    await quiet();
    // A window that starts with a turn the page has not got: it goes before a5, so a7 moves down by one.
    now.d = { ...now.d, turns: [turn('c0'), ...ids.slice(5).map((id) => turn(id))] };
    await poll(p);
    const items = p.$$('.turns > li');
    expect(items.map((li) => li.textContent)).toEqual([...ids.slice(0, 5), 'c0', ...ids.slice(5)].map((id) => `⏺text ${id}`));
    expect(panel(p).scrollTop).toBe(850);
  });

  it('keeps what it has when more came at once than the window holds, marking the gap, and the reader in place', async () => {
    const ids = Array.from({ length: 10 }, (_, i) => `a${i}`);
    const { now, handler } = live(detail(card(WORKING), { turns: ids.map((id) => turn(id)) }));
    const p = await page(handler, '#/s/s1', { holdTimers: true });
    layout(p);
    scrollBy(p, 350); // on a3
    await quiet();
    now.d = { ...now.d, turns: ['b0', 'b1', 'b2'].map((id) => turn(id)) };
    await poll(p);
    const items = p.$$('.turns > li');
    expect(items.map((li) => li.dataset.kind)).toEqual([...ids.map(() => 'assistant'), 'gap', 'assistant', 'assistant', 'assistant']);
    expect(items[10].textContent).toBe('Some messages are not shown');
    expect(items[3].textContent).toBe('⏺text a3');
    expect(panel(p).scrollTop).toBe(350);
    expect(p.visible(p.$('.new-pill'))).toBe(true);
  });

  it('never scrolls while a finger is down on the transcript, and follows the end once it lifts', async () => {
    let height = 5000;
    const { now, handler } = live(detail(card(WORKING), { turns: [turn('a0')] }));
    const p = await page(handler, '#/s/s1', { holdTimers: true });
    layout(p, () => height);
    await poll(p);
    panel(p).scrollTop = 5000;
    panel(p).dispatchEvent(new p.win.Event('pointerdown', { bubbles: true }));
    height = 6000;
    now.d = { ...now.d, turns: [turn('a0'), turn('a1')] };
    await poll(p);
    expect(panel(p).scrollTop).toBe(5000);
    p.win.dispatchEvent(new p.win.Event('pointerup'));
    await poll(p);
    expect(panel(p).scrollTop).toBe(5000); // within a second of the touch
    await quiet();
    await poll(p);
    expect(panel(p).scrollTop).toBe(6000);
  });

  it('shows "New messages" for turns that came in while the reader is up the transcript; a tap goes to the end', async () => {
    const { now, handler } = live(detail(card(WORKING), { turns: [turn('a0'), turn('a1')] }));
    const p = await page(handler, '#/s/s1', { holdTimers: true });
    layout(p);
    await poll(p);
    expect(p.visible(p.$('.new-pill'))).toBe(false);
    scrollBy(p, 100);
    now.d = { ...now.d, turns: [turn('a0'), turn('a1'), turn('a2')] };
    await poll(p);
    expect(panel(p).scrollTop).toBe(100);
    const pill = p.$('.new-pill') as HTMLButtonElement;
    expect(p.visible(pill)).toBe(true);
    expect(pill.textContent).toBe('↓ New messages');
    pill.click();
    expect(panel(p).scrollTop).toBe(5000);
    expect(p.visible(pill)).toBe(false);
  });

  it('the strip shows the tool under way and the step, opens to the steps, and goes when the turn ends', async () => {
    const turns = [turn('u', 'user', 'count'), turn('t1', 'tool', '- Bash ls -R', 'done'), turn('t2', 'tool', '- Read /w/app/README.md', 'error'), turn('t3', 'tool', '- Bash wc -l /w/app/src/*.js', 'running')];
    const c = card({ ...WORKING, updatedAt: 100 });
    const { handler } = live(detail(c, { turns, dir: '/w/app', progress: { verb: 'Cogitating', seconds: 18 } }));
    const p = await page(handler, '#/s/s1', { holdTimers: true });
    const strip = p.$('.dock .strip')!;
    expect(p.visible(strip)).toBe(true);
    expect(strip.querySelector('.strip-what')!.textContent).toBe('Bash · wc -l src/*.js');
    expect(strip.querySelector('.strip-meta')!.textContent).toBe('18s · step 3');
    const line = strip.querySelector('.strip-line') as HTMLButtonElement;
    expect(line.getAttribute('aria-expanded')).toBe('false');
    expect(p.visible(strip.querySelector('.strip-steps'))).toBe(false);
    line.click();
    expect(line.getAttribute('aria-expanded')).toBe('true');
    expect([...strip.querySelectorAll('.strip-step')].map((li) => li.textContent)).toEqual(['✓Bashls -R', '✗ReadREADME.md', 'Bashwc -l src/*.js']);
    expect(strip.querySelector('.step-running .glyph.spin')).not.toBeNull();
    // The tool rows in the transcript have the folder's paths relative too.
    expect([...p.doc.querySelectorAll('.tool-calls .tool-what')].map((li) => li.textContent)).toEqual(['Bash · ls -R', 'Read README.md', 'Bash · wc -l src/*.js']);
    expect(p.doc.querySelector('.tool-calls .tool-error .tool-what')!.textContent).toBe('Read README.md');
    // The feed says the turn ended (a newer card than the detail's): the badge, the strip and Esc agree at once.
    p.streams[0].emit('cards', cardsAnswer([card({ state: 'done', look: 'done', label: 'DONE', glyph: '✓', tone: 'green', updatedAt: 200 })]));
    await p.settle();
    expect(p.$('.view-session .state')!.textContent).toContain('Done');
    expect(p.visible(strip)).toBe(false);
    expect(p.visible(p.$('.reply .interrupt'))).toBe(false);
    // The detail's poll, a step behind (its card older), does not bring the Working line back.
    await poll(p);
    expect(p.$('.view-session .state')!.textContent).toContain('Done');
    expect(p.visible(strip)).toBe(false);
    // The next turn starts with its step list folded.
    p.streams[0].emit('cards', cardsAnswer([card({ ...WORKING, updatedAt: 300 })]));
    await p.settle();
    expect(p.visible(strip)).toBe(true);
    expect(p.visible(strip.querySelector('.strip-steps'))).toBe(false);
  });

  it('says Working in the header too for a session without hooks that the screen shows working', async () => {
    const c = card({ state: 'unknown', look: 'unknown' as WebCard['look'], label: 'NO STATUS', glyph: '●' });
    const p = await page(live(detail(c, { prompt: { empty: true, dialog: false, working: true, inMode: false, exited: false } })).handler, '#/s/s1');
    expect(p.visible(p.$('.dock .strip'))).toBe(true);
    expect(p.$('.view-session .state')!.textContent).toBe('Working');
    expect(p.$('.view-session .state .glyph.spin')).not.toBeNull();
  });

  it('tells a screen reader the tool when it changes, not every second, from a button that keeps its name', async () => {
    const run = (state: Turn['state'], more: Turn[] = []) => [turn('u', 'user', 'go'), turn('t1', 'tool', '- Bash sleep 5', state), ...more];
    const { now, handler } = live(detail(card(WORKING), { turns: run('running'), progress: { seconds: 2 } }));
    const p = await page(handler, '#/s/s1', { holdTimers: true });
    const line = p.$('.strip-line')!;
    const said = p.$('.strip [aria-live="polite"]')!;
    expect(line.getAttribute('aria-label')).toBe('Claude is working: show steps');
    expect(p.$('.strip-text')!.getAttribute('aria-hidden')).toBe('true');
    expect(p.$('.strip [role="status"]')).toBeNull();
    expect(said.textContent).toBe('Bash · sleep 5, step 1');
    let changes = 0;
    new p.win.MutationObserver(() => changes++).observe(said, { childList: true, characterData: true, subtree: true });
    now.d = { ...now.d, progress: { seconds: 4 } };
    await poll(p);
    expect(changes).toBe(0);
    now.d = { ...now.d, turns: run('done', [turn('t2', 'tool', '- Bash date', 'running')]) };
    await poll(p);
    expect(said.textContent).toBe('Bash · date, step 2');
    (line as HTMLButtonElement).click();
    expect(line.getAttribute('aria-expanded')).toBe('true');
    expect(line.getAttribute('aria-label')).toBe('Claude is working: show steps');
  });

  it("the strip takes the tool from the card's line when the transcript has not got it yet", async () => {
    const c = card({ ...WORKING, line: 'Running Bash: sleep 8 && ls' });
    const p = await page(live(detail(c, { turns: [turn('u', 'user', 'go')], progress: { seconds: 3 } })).handler, '#/s/s1', { holdTimers: true });
    expect(p.$('.strip-what')!.textContent).toBe('Bash · sleep 8 && ls');
    expect(p.$('.strip-meta')!.textContent).toBe('3s · step 1');
  });

  it("shows an interrupt as a note, a slash command as the user's, and a command's output as a quiet block", async () => {
    const turns = [turn('c', 'user', '/greet Ana'), turn('r', 'assistant', 'Hola, Ana!'), turn('i', 'system', 'Interrupted'), turn('o', 'output', 'Kept model as Haiku')];
    const p = await page(live(detail(card(), { turns })).handler, '#/s/s1');
    expect(p.$$('.turns > li').map((li) => [li.dataset.kind, li.textContent])).toEqual([
      ['user', '>/greet Ana'],
      ['assistant', '⏺Hola, Ana!'],
      ['system', 'Interrupted'],
      ['output', 'Kept model as Haiku'],
    ]);
    expect(p.$('.turn-output pre')).not.toBeNull();
  });

  it('gives the tool runs a 44 px target on a touch screen', () => {
    const css = readFileSync(join(PAGE, 'app.css'), 'utf8');
    expect(css).toMatch(/@media \(pointer: coarse\) \{\s*\.turn-tool summary \{ min-height: 44px;/);
  });
});

describe('the reply box as a chat composer', () => {
  const ok = { status: 200, body: { ok: true } };
  type Page = Awaited<ReturnType<typeof page>>;
  /** Answers GET api/sessions/<id> with `d()` (asked afresh each time) and the POSTs with `post`. */
  const serve = (d: () => SessionDetail, post: (url: string, body: unknown) => Answer | undefined = () => ok): Handler => (m, url, body) => {
    if (m === 'GET' && url === `api/sessions/${encodeURIComponent(d().card.id)}`) return { status: 200, body: d() };
    if (m === 'POST') return post(url, body);
    return undefined;
  };
  const reply = (p: Page) => p.$('textarea.reply-text') as HTMLTextAreaElement;
  const typeReply = (p: Page, text: string) => {
    const r = reply(p);
    r.focus();
    r.value = text;
    r.setSelectionRange(text.length, text.length);
    r.dispatchEvent(new p.win.Event('input', { bubbles: true }));
  };
  const posts = (p: Page, path: string) => p.calls.filter((c) => c.method === 'POST' && c.url.endsWith(`/${path}`)).map((c) => c.body);
  const DIALOG = { empty: false, dialog: true, working: false, inMode: false, exited: false };
  const TYPED = { empty: false, dialog: false, working: false, inMode: false, exited: false };

  it('a tap on a / menu row fills the box and never runs it, /clear included', async () => {
    const info: ComposerResponse = {
      commands: [
        { name: 'clear', description: 'Clear', origin: 'built-in', category: 'A' },
        { name: 'hello', description: 'Say hello', origin: 'project' },
        { name: 'superpowers:brainstorming', description: 'Design first', origin: 'superpowers' },
      ],
      models: [],
      modes: [],
      defaultMode: '',
      listing: false,
    };
    const d = detail(card(), { dir: '/ws/main' });
    const p = await page((m, url, body) => (url.startsWith('api/composer') ? { status: 200, body: info } : serve(() => d)(m, url, body)), '#/s/s1');
    await p.settle();
    typeReply(p, '/');
    // The project's own commands first, then the built-ins, then plugins.
    expect(p.$$('#reply-slash-menu .slash-name').map((e) => e.textContent)).toEqual(['/hello', '/clear', '/superpowers:brainstorming']);
    const clear = p.$$('#reply-slash-menu .slash-row').find((r) => r.textContent!.includes('/clear'))!;
    clear.dispatchEvent(new p.win.MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    clear.click();
    await p.settle();
    expect(reply(p).value).toBe('/clear');
    expect(posts(p, 'send')).toEqual([]);
    typeReply(p, '/he');
    p.$$('#reply-slash-menu .slash-row')[0].click();
    expect(reply(p).value).toBe('/hello ');
    expect(posts(p, 'send')).toEqual([]);
  });

  it('keeps the keyboard up: Send and Interrupt take no focus', async () => {
    const p = await page(serve(() => detail(card())), '#/s/s1');
    for (const sel of ['.reply button.send', '.reply button.interrupt']) {
      const down = new p.win.MouseEvent('mousedown', { bubbles: true, cancelable: true });
      p.$(sel)!.dispatchEvent(down);
      expect(down.defaultPrevented).toBe(true);
    }
  });

  it('grows from one line to six with the text, then scrolls', async () => {
    const p = await page(serve(() => detail(card())), '#/s/s1');
    expect(reply(p).rows).toBe(1);
    typeReply(p, 'one\ntwo\nthree');
    expect(reply(p).rows).toBe(3);
    typeReply(p, Array.from({ length: 10 }, (_, i) => `line ${i}`).join('\n'));
    expect(reply(p).rows).toBe(6);
  });

  it('keeps the draft by pane: across another page, an id change and a reload, without taking the focus back', async () => {
    let c = card({ id: 'tmux:devdesk:%1' });
    const p = await page(serve(() => detail(c)), '#/s/' + encodeURIComponent(c.id));
    p.streams[0].emit('cards', cardsAnswer([c]));
    await p.settle();
    typeReply(p, 'half a thought');
    // The id changes (its hooks report): the view is made again, with the text; the focus is not taken (it would raise the keyboard).
    c = card({ id: 'abc-session' });
    p.streams[0].emit('cards', cardsAnswer([c]));
    p.win.location.hash = '#/s/abc-session';
    await p.settle();
    expect(reply(p).value).toBe('half a thought');
    expect(p.doc.activeElement === reply(p)).toBe(false);
    // Away and back.
    p.win.location.hash = '#/';
    await p.settle();
    p.win.location.hash = '#/s/abc-session';
    await p.settle();
    expect(reply(p).value).toBe('half a thought');
    // A reload: the browser kept it.
    const kept = p.win.localStorage.getItem('devdesk.web.drafts')!;
    expect(JSON.parse(kept)).toMatchObject({ 'pane:cc-main-1:%1': { text: 'half a thought' } });
    p.win.close();
    const again = await page(serve(() => detail(c)), '#/s/abc-session', { storage: { 'devdesk.web.drafts': kept } });
    again.streams[0].emit('cards', cardsAnswer([c]));
    await again.settle();
    expect(reply(again).value).toBe('half a thought');
  });

  it('a send clears only what it sent, says Sending… meanwhile, and drops the draft', async () => {
    const p = await page(serve(() => detail(card())), '#/s/s1', { delay: (m) => (m === 'POST' ? 30 : 0) });
    await p.settle();
    typeReply(p, 'first part');
    (p.$('.reply button.send') as HTMLButtonElement).click();
    await p.settle();
    expect(p.$('.reply button.send')!.textContent).toBe('Sending…');
    typeReply(p, 'first part and more');
    await new Promise((r) => setTimeout(r, 60));
    await p.settle();
    expect(posts(p, 'send')).toEqual([{ text: 'first part' }]);
    expect(reply(p).value).toBe('and more');
    expect(p.$('.reply button.send')!.textContent).toBe('Send');
    typeReply(p, 'and more');
    (p.$('.reply button.send') as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 60));
    await p.settle();
    expect(reply(p).value).toBe('');
    expect(JSON.parse(p.win.localStorage.getItem('devdesk.web.drafts') ?? '{}')['pane:cc-main-1:%1']?.text ?? '').toBe('');
  });

  it('shows a reply Claude Code queued as pending until the transcript has it', async () => {
    const working = card({ state: 'working', look: 'working', label: 'WORKING', tone: 'blue', spin: true, group: 'working' });
    let d = detail(working, { prompt: { empty: true, dialog: false, working: true, inMode: false, exited: false } });
    const p = await page(serve(() => d, () => ({ status: 200, body: { ok: true, queued: true } })), '#/s/s1', { holdTimers: true });
    typeReply(p, 'also check the docs');
    (p.$('.reply button.send') as HTMLButtonElement).click();
    await p.settle();
    const bubble = p.$('.turn-pending');
    expect(p.visible(bubble)).toBe(true);
    expect(bubble!.textContent).toContain('also check the docs');
    expect(bubble!.textContent).toContain('Queued · sends when Claude is done');
    p.timers!.fire();
    await p.settle();
    expect(p.visible(p.$('.turn-pending'))).toBe(true);
    d = { ...d, turns: [...d.turns, { kind: 'user', text: 'also check the docs' }] };
    p.timers!.fire();
    await p.settle();
    expect(p.$('.turn-pending')).toBeNull();
  });

  it('keeps a queued reply that never showed up, offering Retry and Dismiss once Claude is done', async () => {
    const working = card({ state: 'working', look: 'working', label: 'WORKING', tone: 'blue', spin: true, group: 'working' });
    let d = detail(working, { prompt: { empty: true, dialog: false, working: true, inMode: false, exited: false } });
    const p = await page(serve(() => d, () => ({ status: 200, body: { ok: true, queued: true } })), '#/s/s1', { holdTimers: true });
    typeReply(p, 'also check the docs');
    (p.$('.reply button.send') as HTMLButtonElement).click();
    await p.settle();
    // Claude is done, and the reply never showed: long after, it is still there, with Retry and Dismiss.
    d = detail(card(), { prompt: { empty: true, dialog: false, working: false, inMode: false, exited: false } });
    p.timers!.fire();
    await p.settle();
    const win = p.win as unknown as { Date: DateConstructor };
    const now = win.Date.now;
    try {
      win.Date.now = () => now() + 60_000;
      p.timers!.fire();
      await p.settle();
    } finally {
      win.Date.now = now;
    }
    expect(p.visible(p.$('.turn-pending'))).toBe(true);
    const retry = p.$('.turn-pending .pending-retry') as HTMLButtonElement;
    expect(retry).not.toBeNull();
    retry.click();
    await p.settle();
    expect(posts(p, 'send')).toEqual([{ text: 'also check the docs' }, { text: 'also check the docs' }]);
  });

  it('clears a queued reply when its msgId shows on a turn, keeping it while the daemon lists it, whatever the text count says', async () => {
    const working = card({ state: 'working', look: 'working', label: 'WORKING', tone: 'blue', spin: true, group: 'working' });
    const prompt = { empty: true, dialog: false, working: true, inMode: false, exited: false };
    let d = detail(working, { prompt, pendingSends: [] });
    const p = await page(serve(() => d, () => ({ status: 200, body: { ok: true, queued: true } })), '#/s/s1', { holdTimers: true });
    typeReply(p, 'again');
    (p.$('.reply button.send') as HTMLButtonElement).click();
    await p.settle();
    const sent = p.calls.find((c) => c.method === 'POST' && c.url.endsWith('/send'))!;
    const msgId = sent.ids!.msgId as string;
    expect(msgId).toMatch(/^[a-z0-9]{8,64}$/);
    // The same text typed in the terminal shows first: by count it would go, but the daemon still lists this one.
    d = { ...d, turns: [...d.turns, { kind: 'user', text: 'again', at: 5 }], pendingSends: [{ msgId, clientId: sent.ids!.clientId as string, text: 'again', at: 4 }] };
    p.timers!.fire();
    await p.settle();
    expect(p.visible(p.$('.turn-pending'))).toBe(true);
    expect(p.$('.turn-pending')!.dataset.confirmed).toBe('true');
    d = { ...d, turns: [...d.turns, { kind: 'user', text: 'again', at: 9, msgId }], pendingSends: [] };
    p.timers!.fire();
    await p.settle();
    expect(p.$('.turn-pending')).toBeNull();
  });

  it('matches a queued reply by its text when the detail has no pendingSends (an older daemon)', async () => {
    const working = card({ state: 'working', look: 'working', label: 'WORKING', tone: 'blue', spin: true, group: 'working' });
    let d = detail(working, { prompt: { empty: true, dialog: false, working: true, inMode: false, exited: false } });
    const p = await page(serve(() => d, () => ({ status: 200, body: { ok: true, queued: true } })), '#/s/s1', { holdTimers: true });
    typeReply(p, 'again');
    (p.$('.reply button.send') as HTMLButtonElement).click();
    await p.settle();
    expect(p.visible(p.$('.turn-pending'))).toBe(true);
    expect(p.$('.turn-pending')!.dataset.confirmed).toBeUndefined();
    d = { ...d, turns: [...d.turns, { kind: 'user', text: 'again' }] };
    p.timers!.fire();
    await p.settle();
    expect(p.$('.turn-pending')).toBeNull();
  });

  it('queues dialog keys in the order tapped instead of dropping them while one is under way', async () => {
    const p = await page(serve(() => detail(card({ state: 'waiting' }), { prompt: DIALOG })), '#/s/s1', { delay: (m) => (m === 'POST' ? 25 : 0) });
    await swapGrace();
    for (const k of ['Down', 'Down', 'Down', 'Enter']) (p.$(`.keys button[data-key="${k}"]`) as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 200));
    await p.settle();
    expect(posts(p, 'key')).toEqual([{ key: 'Down' }, { key: 'Down' }, { key: 'Down' }, { key: 'Enter' }]);
  });

  it('drops the keys queued after one the daemon refused', async () => {
    let n = 0;
    const p = await page(
      serve(
        () => detail(card({ state: 'waiting' }), { prompt: DIALOG }),
        () => (++n === 1 ? { status: 409, body: { error: 'No question or dialog is open in "Fix tests" any more, so ↓ was not pressed.', code: 'blocked' } } : ok),
      ),
      '#/s/s1',
      { delay: (m) => (m === 'POST' ? 20 : 0) },
    );
    await swapGrace();
    for (const k of ['Down', '1', 'Enter']) (p.$(`.keys button[data-key="${k}"]`) as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 150));
    await p.settle();
    expect(posts(p, 'key')).toEqual([{ key: 'Down' }]);
    expect(p.$('.dock-notice .notice-text')!.textContent).toContain('was not pressed');
  });

  it('ignores taps on the keys just after they replaced the reply box', async () => {
    const p = await page(serve(() => detail(card({ state: 'waiting' }), { prompt: DIALOG })), '#/s/s1');
    (p.$('.keys button[data-key="Enter"]') as HTMLButtonElement).click();
    await p.settle();
    expect(posts(p, 'key')).toEqual([]);
    await swapGrace();
    (p.$('.keys button[data-key="Enter"]') as HTMLButtonElement).click();
    await p.settle();
    expect(posts(p, 'key')).toEqual([{ key: 'Enter' }]);
  });

  it('keeps the "already typed" notice quiet right after its own send, and offers to clear the prompt', async () => {
    let prompt = { empty: true, dialog: false, working: false, inMode: false, exited: false };
    const p = await page(serve(() => detail(card({ state: 'done' }), { prompt })), '#/s/s1', { holdTimers: true });
    typeReply(p, 'hi');
    (p.$('.reply button.send') as HTMLButtonElement).click();
    await p.settle();
    // The poll catches the paste before its Enter: no notice.
    prompt = TYPED;
    p.timers!.fire();
    await p.settle();
    p.timers!.fire();
    await p.settle();
    expect(p.visible(p.$('.dock-notice'))).toBe(false);
  });

  it("'Clear Claude's prompt' presses the clear key, and the notice goes", async () => {
    let prompt = TYPED;
    const p = await page(serve(() => detail(card({ state: 'done' }), { prompt })), '#/s/s1', { holdTimers: true });
    p.timers!.fire();
    await p.settle();
    const action = p.$('.dock-notice button.notice-action') as HTMLButtonElement;
    expect(p.visible(action)).toBe(true);
    prompt = { ...TYPED, empty: true };
    action.click();
    await p.settle();
    expect(posts(p, 'key')).toEqual([{ key: 'clear' }]);
    expect(p.visible(p.$('.dock-notice'))).toBe(false);
  });

  it("an action's error goes once the session is no longer as it was", async () => {
    let c = card({ state: 'working', look: 'working', label: 'WORKING', tone: 'blue', spin: true, group: 'working' });
    const p = await page(serve(() => detail(c), () => ({ status: 409, body: { error: '"Fix tests" is working: send /compact when it is done.', code: 'blocked' } })), '#/s/s1', {
      holdTimers: true,
    });
    typeReply(p, '/compact');
    (p.$('.reply button.send') as HTMLButtonElement).click();
    await p.settle();
    expect(p.$('.dock-notice .notice-text')!.textContent).toContain('is working');
    p.timers!.fire();
    await p.settle();
    expect(p.visible(p.$('.dock-notice'))).toBe(true);
    c = card({ state: 'done' });
    p.timers!.fire();
    await p.settle();
    expect(p.visible(p.$('.dock-notice'))).toBe(false);
  });

  describe('fix pass', () => {
    const info: ComposerResponse = {
      commands: [
        { name: 'greet', description: 'Greet someone', origin: 'project', argumentHint: '<name>' },
        { name: 'clear', description: 'Clear', origin: 'built-in', category: 'A' },
        { name: 'acme:cleanup', description: 'Clean up', origin: 'acme' },
      ],
      models: [],
      modes: [],
      defaultMode: '',
      listing: false,
    };
    const withInfo = (d: () => SessionDetail, post?: (url: string, body: unknown) => Answer | undefined): Handler => (m, url, body) =>
      url.startsWith('api/composer') ? { status: 200, body: info } : serve(d, post)(m, url, body);
    const enter = (p: Page) => reply(p).dispatchEvent(new p.win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));

    it('fills a command that needs an argument and says what it takes, instead of sending it bare', async () => {
      const p = await page(withInfo(() => detail(card(), { dir: '/ws/main' })), '#/s/s1');
      await p.settle();
      typeReply(p, '/greet');
      enter(p);
      await p.settle();
      expect(reply(p).value).toBe('/greet ');
      expect(posts(p, 'send')).toEqual([]);
      expect(p.$('.dock-notice .notice-text')!.textContent).toBe('/greet takes <name>: type it after the command, then Send.');
      // Send with it still bare says so too.
      (p.$('.reply button.send') as HTMLButtonElement).click();
      await p.settle();
      expect(posts(p, 'send')).toEqual([]);
    });

    it('opens the / menu only at the start of the box: a / later in a sentence is text', async () => {
      const p = await page(withInfo(() => detail(card(), { dir: '/ws/main' })), '#/s/s1');
      await p.settle();
      typeReply(p, 'please run /cle');
      expect(p.visible(p.$('#reply-slash-menu'))).toBe(false);
      enter(p);
      expect(reply(p).value).toBe('please run /cle');
    });

    it('keeps the stored draft to what was not sent when the page moved on during the send', async () => {
      const p = await page(serve(() => detail(card())), '#/s/s1', { delay: (m) => (m === 'POST' ? 40 : 0) });
      p.streams[0].emit('cards', cardsAnswer([card()]));
      await p.settle();
      typeReply(p, 'sent while leaving');
      (p.$('.reply button.send') as HTMLButtonElement).click();
      p.win.location.hash = '#/';
      await new Promise((r) => setTimeout(r, 80));
      await p.settle();
      expect(posts(p, 'send')).toEqual([{ text: 'sent while leaving' }]);
      expect(JSON.parse(p.win.localStorage.getItem('devdesk.web.drafts') ?? '{}')['pane:cc-main-1:%1']?.text ?? '').toBe('');
    });

    it("keeps the keyboard up for 'Clear Claude's prompt', and dims the keys while they ignore taps", async () => {
      const p = await page(serve(() => detail(card({ state: 'waiting' }), { prompt: DIALOG })), '#/s/s1');
      expect(p.$('.dock-talk')!.classList.contains('settling')).toBe(true);
      await swapGrace();
      expect(p.$('.dock-talk')!.classList.contains('settling')).toBe(false);
      const down = new p.win.MouseEvent('mousedown', { bubbles: true, cancelable: true });
      p.$('.dock-notice button.notice-action')!.dispatchEvent(down);
      expect(down.defaultPrevented).toBe(true);
    });

    it('packs the dock into one row when little of the page shows (170 px: a phone on its side with the keyboard up)', async () => {
      const p = await page(serve(() => detail(card())), '#/s/s1');
      const root = p.doc.documentElement;
      expect(root.classList.contains('tight')).toBe(false);
      Object.defineProperty(p.win, 'innerHeight', { value: 170, configurable: true });
      p.win.dispatchEvent(new p.win.Event('resize'));
      expect(root.classList.contains('tight')).toBe(true);
      expect(root.style.getPropertyValue('--vvh')).toBe('170px');
      // The CSS packs it (app.css `.tight`): the dock is capped at 60% of what shows and Send stays in the reply's row.
      const css = readFileSync(join(PAGE, 'app.css'), 'utf8');
      expect(css).toMatch(/\.tight \.view-session \.dock \{[^}]*max-height: calc\(var\(--vvh, 100dvh\) \* 0\.6\)/);
      expect(css).toMatch(/\.tight \.view-session \.reply-actions \.send \{ grid-row: 3;/);
    });
  });
});

describe("the list's prompt box on a phone", () => {
  const folders: FoldersResponse = { folders: [{ dir: '/ws/main', name: 'main', isMain: true, project: '/ws' }] };
  const answers: Handler = (m, url) => (m === 'GET' && url === 'api/folders' ? { status: 200, body: folders } : undefined);

  it('opens from the bar at the bottom as a sheet with the pills showing, which stay when the box loses the focus', async () => {
    const p = await page(answers);
    const bar = p.$('button.newtask-bar') as HTMLButtonElement;
    expect(p.visible(p.$('form.composer'))).toBe(false);
    bar.click();
    await p.settle();
    const box = p.$('form.composer')!;
    expect(p.visible(box)).toBe(true);
    expect(p.doc.activeElement).toBe(p.$('textarea.prompt'));
    expect(box.classList.contains('open')).toBe(true);
    (p.$('textarea.prompt') as HTMLTextAreaElement).blur();
    p.doc.body.click();
    await p.settle();
    // Nothing in the sheet moves when the box loses the focus.
    expect(box.classList.contains('open')).toBe(true);
    expect(p.visible(box)).toBe(true);
  });

  it('keeps a draft of the new-session prompt in this browser', async () => {
    const p = await page(answers);
    const prompt = p.$('textarea.prompt') as HTMLTextAreaElement;
    prompt.focus();
    prompt.value = 'write the docs';
    prompt.dispatchEvent(new p.win.Event('input', { bubbles: true }));
    const kept = p.win.localStorage.getItem('devdesk.web.drafts')!;
    const again = await page(answers, '#/', { storage: { 'devdesk.web.drafts': kept } });
    expect((again.$('textarea.prompt') as HTMLTextAreaElement).value).toBe('write the docs');
  });
});

describe('index.html', () => {
  it('has no inline script or style (CSP default-src self)', () => {
    const html = readFileSync(join(PAGE, 'index.html'), 'utf8');
    const d = new JSDOM(html).window.document;
    expect([...d.querySelectorAll('script')].map((s) => [s.getAttribute('src'), s.textContent])).toEqual([['app.js', '']]);
    expect(d.querySelectorAll('style, [style]').length).toBe(0);
    expect(d.querySelector('link[rel="stylesheet"]')!.getAttribute('href')).toBe('app.css');
    expect(d.querySelector('#app')).not.toBeNull();
    expect(html).not.toMatch(/https?:\/\//);
  });
});

describe('answer sheet', () => {
  const DIALOG = { empty: false, dialog: true, working: false, inMode: false, exited: false };
  const QUESTION: AnswerSheet = {
    kind: 'question',
    key: 'q:toolu_1',
    tool: 'toolu_1',
    questions: [
      {
        question: 'Which language should I greet you in?',
        header: 'Language',
        multiSelect: false,
        options: [
          { label: 'English', description: 'Greet in English' },
          { label: 'Spanish', description: 'Greet in Spanish' },
          { label: 'French' },
        ],
      },
      { question: 'Which toppings do you like?', header: 'Toppings', multiSelect: true, options: [{ label: 'Cheese' }, { label: 'Olives' }, { label: 'Basil' }] },
    ],
  };
  const PLAN: AnswerSheet = {
    kind: 'plan',
    key: 'p:toolu_2',
    tool: 'toolu_2',
    plan: '# Plan: add greet.txt\n\n1. Create `greet.txt`.\n2. Check it.',
    options: [{ label: 'Yes, and use auto mode' }, { label: 'Yes, manually approve edits' }, { label: 'Tell Claude what to change', description: 'shift+tab to approve with this feedback' }],
    feedback: 2,
  };
  const BASH: AnswerSheet = {
    kind: 'dialog',
    key: 'd:toolu_3',
    title: 'Bash command',
    prompt: 'Do you want to proceed?',
    body: [],
    options: [{ label: 'Yes' }, { label: 'Yes, and always allow access to /w' }, { label: 'No' }],
    call: { name: 'Bash', arg: 'rm -rf build', note: 'Clean the build' },
  };
  /** A session waiting on `sheet`; POSTs answered by `post` (ok by default). */
  const sheetPage = async (sheet: AnswerSheet | undefined, post: (url: string, body: unknown) => Answer | undefined = () => ({ status: 200, body: { ok: true } })) => {
    let d = detail(card({ state: 'waiting' }), { prompt: DIALOG, ...(sheet ? { sheet } : {}) });
    const p = await page((m, url, body) => (m === 'POST' ? post(url, body) : m === 'GET' && url === 'api/sessions/s1' ? { status: 200, body: d } : undefined), '#/s/s1');
    await swapGrace();
    return { ...p, set: (next: SessionDetail) => (d = next), posts: () => p.calls.filter((c) => c.method === 'POST') };
  };
  const rowOf = (p: Awaited<ReturnType<typeof sheetPage>>, label: string) => p.$$('.sheet-row').find((r) => r.querySelector('.sheet-label')!.textContent === label)!;
  const tap = (el: HTMLElement) => el.click();
  const primary = (p: Awaited<ReturnType<typeof sheetPage>>) => p.$('.sheet-primary') as HTMLButtonElement;

  it("shows a question as its tool call's options in tabs, instead of the keys, and keeps the Transcript tab", async () => {
    const p = await sheetPage(QUESTION);
    expect(p.visible(p.$('.sheet'))).toBe(true);
    expect(p.visible(p.$('.keys'))).toBe(false);
    expect(p.visible(p.$('textarea.reply-text'))).toBe(false);
    expect(p.visible(p.$('.panel.transcript'))).toBe(true);
    expect(p.$$('.sheet-tab').map((t) => [t.textContent, t.getAttribute('aria-pressed')])).toEqual([
      ['1 Language', 'true'],
      ['2 Toppings', 'false'],
    ]);
    expect(p.$('.sheet-question')!.textContent).toBe('Which language should I greet you in?');
    expect(p.$$('.sheet-row').map((r) => [r.querySelector('.sheet-label')!.textContent, r.querySelector('.sheet-desc')?.textContent, (r.querySelector('input') as HTMLInputElement).type])).toEqual([
      ['English', 'Greet in English', 'radio'],
      ['Spanish', 'Greet in Spanish', 'radio'],
      ['French', undefined, 'radio'],
      ['Your own answer', undefined, 'radio'],
    ]);
    expect(p.$$('.sheet-actions button').map((b) => b.textContent)).toEqual(['Chat about it', 'Skip', 'Next: Toppings']);
    expect(primary(p).disabled).toBe(true);
  });

  it('only selects on a tap: Next goes to the next question, and Submit sends one answer for all of them', async () => {
    const p = await sheetPage(QUESTION);
    tap(rowOf(p, 'Spanish'));
    await p.settle();
    expect(rowOf(p, 'Spanish').classList.contains('sel')).toBe(true);
    expect(p.$('.sheet-tab')!.textContent).toBe('1 Language ✓');
    tap(primary(p));
    await p.settle();
    expect(p.posts()).toEqual([]);
    expect(p.$('.sheet-question')!.textContent).toBe('Which toppings do you like?');
    expect((rowOf(p, 'Cheese').querySelector('input') as HTMLInputElement).type).toBe('checkbox');
    tap(rowOf(p, 'Cheese'));
    tap(rowOf(p, 'Basil'));
    tap(rowOf(p, 'Cheese'));
    await p.settle();
    expect(p.posts()).toEqual([]);
    expect(primary(p).textContent).toBe('Submit');
    tap(primary(p));
    await p.settle();
    expect(p.posts().map((c) => [c.url, c.body])).toEqual([['api/sessions/s1/answer', { kind: 'question', tool: 'toolu_1', sheet: 'q:toolu_1', answers: [{ choices: [1] }, { choices: [2] }] }]]);
  });

  it('takes your own answer from its field, which picks its row as you type', async () => {
    const p = await sheetPage(QUESTION);
    tap(rowOf(p, 'English'));
    const own = p.$('.sheet-own') as HTMLTextAreaElement;
    own.value = 'Klingon,\nplease';
    own.dispatchEvent(new p.win.Event('input'));
    await p.settle();
    expect((p.$$('.sheet-input').at(-1) as HTMLInputElement).checked).toBe(true);
    expect((p.$$('.sheet-input')[0] as HTMLInputElement).checked).toBe(false);
    tap(primary(p));
    tap(rowOf(p, 'Olives'));
    const own2 = p.$('.sheet-own') as HTMLTextAreaElement;
    own2.value = 'anchovies';
    own2.dispatchEvent(new p.win.Event('input'));
    await p.settle();
    tap(primary(p));
    await p.settle();
    expect(p.posts()[0].body).toEqual({ kind: 'question', tool: 'toolu_1', sheet: 'q:toolu_1', answers: [{ choices: [], text: 'Klingon,\nplease' }, { choices: [1], text: 'anchovies' }] });
  });

  it('chats about the questions, or skips them with Esc', async () => {
    const p = await sheetPage(QUESTION, (url) => ({ status: 200, body: { ok: true } }));
    tap(p.$('.sheet-chat')!);
    await p.settle();
    tap(p.$('.sheet-skip')!);
    await p.settle();
    expect(p.posts().map((c) => [c.url, c.body])).toEqual([
      ['api/sessions/s1/answer', { kind: 'chat', tool: 'toolu_1', sheet: 'q:toolu_1' }],
      ['api/sessions/s1/key', { key: 'Escape' }],
    ]);
  });

  it('offers no "Chat about it" for questions whose screen has none (Claude Code 2.1.339 and later)', async () => {
    const p = await sheetPage({ ...QUESTION, noChat: true } as AnswerSheet);
    expect(p.visible(p.$('.sheet-chat'))).toBe(false);
    expect(p.visible(p.$('.sheet-skip'))).toBe(true);
  });

  it('shows a plan as Markdown in the content area, its choices in the sheet, and the field for what to change', async () => {
    const p = await sheetPage(PLAN);
    expect(p.visible(p.$('.panel.plan'))).toBe(true);
    expect(p.visible(p.$('.panel.transcript'))).toBe(false);
    expect(p.$('.tabs .tab')!.textContent).toBe('Plan');
    expect(p.$('.panel.plan h1, .panel.plan .md-h1, .panel.plan [class*="md-h"]')?.textContent).toBe('Plan: add greet.txt');
    expect(p.$$('.panel.plan li').map((l) => l.textContent)).toEqual(['Create greet.txt.', 'Check it.']);
    expect(p.$$('.sheet-label').map((l) => l.textContent)).toEqual(['Yes, and use auto mode', 'Yes, manually approve edits', 'Tell Claude what to change']);
    expect(primary(p).textContent).toBe('Approve plan');
    tap(rowOf(p, 'Tell Claude what to change'));
    await p.settle();
    expect(primary(p).textContent).toBe('Send to Claude');
    expect(primary(p).disabled).toBe(true);
    const box = p.$('.sheet-own') as HTMLTextAreaElement;
    box.value = 'Say hello';
    box.dispatchEvent(new p.win.Event('input'));
    tap(primary(p));
    await p.settle();
    expect(p.posts()[0].body).toEqual({ kind: 'plan', tool: 'toolu_2', sheet: 'p:toolu_2', choice: 2, label: 'Tell Claude what to change', text: 'Say hello' });
  });

  it('approves a plan with the choice picked', async () => {
    const p = await sheetPage(PLAN);
    tap(rowOf(p, 'Yes, manually approve edits'));
    tap(primary(p));
    await p.settle();
    expect(p.posts()[0].body).toEqual({ kind: 'plan', tool: 'toolu_2', sheet: 'p:toolu_2', choice: 1, label: 'Yes, manually approve edits' });
  });

  it('shows a permission prompt with the command it asks about, and answers it with the row picked', async () => {
    const p = await sheetPage(BASH);
    expect(p.$('.sheet-title')!.textContent).toBe('Bash command');
    expect(p.$('.sheet-call-name')!.textContent).toBe('Bash');
    expect(p.$('.sheet-call-arg')!.textContent).toBe('rm -rf build');
    expect(p.$('.sheet-call-note')!.textContent).toBe('Clean the build');
    expect(p.$('.sheet-prompt')!.textContent).toBe('Do you want to proceed?');
    // One choice, one tap: no Answer button; the row tapped says Sending…, the others are off meanwhile.
    expect(primary(p)).toBeNull();
    tap(rowOf(p, 'No'));
    expect(rowOf(p, 'No').querySelector('.sheet-sending')!.textContent).toBe('Sending…');
    expect((rowOf(p, 'Yes') as HTMLButtonElement).disabled).toBe(true);
    tap(rowOf(p, 'Yes'));
    await p.settle();
    expect(p.posts().map((c) => c.body)).toEqual([{ kind: 'dialog', sheet: 'd:toolu_3', choice: 2, label: 'No' }]);
  });

  it('shows the keys and the Screen tab for a dialog without a sheet, and for one whose answer was refused', async () => {
    const none = await sheetPage(undefined);
    // On the Screen tab, the terminal box with the dialog's digits.
    expect(none.visible(none.$('.term-input'))).toBe(true);
    expect(none.$$('.term-digits button').map((b) => b.textContent)).toEqual(['1', '2', '3']);
    expect(none.visible(none.$('.keys'))).toBe(false);
    expect(none.visible(none.$('.panel.screen'))).toBe(true);
    dom?.window.close();
    const p = await sheetPage(BASH, () => ({ status: 409, body: { error: 'DevDesk stopped answering: it expected the dialog to close. Finish on the Screen tab.', code: 'blocked' } }));
    tap(rowOf(p, 'Yes'));
    await p.settle();
    expect(p.$('.dock-notice .notice-text')!.textContent).toMatch(/Finish on the Screen tab/);
    expect(p.visible(p.$('.sheet'))).toBe(false);
    expect(p.visible(p.$('.term-input'))).toBe(true);
    expect(p.visible(p.$('.panel.screen'))).toBe(true);
    tap(p.$('.tabs .tab')!);
    tap(p.$('.keys .show-screen')!);
    expect(p.visible(p.$('.panel.screen'))).toBe(true);
  });

  it('ignores taps on a sheet that just appeared (they were aimed at what it replaced)', async () => {
    const d = detail(card({ state: 'waiting' }), { prompt: DIALOG, sheet: BASH });
    const p = await page((m, url) => (m === 'POST' ? { status: 200, body: { ok: true } } : m === 'GET' && url === 'api/sessions/s1' ? { status: 200, body: d } : undefined), '#/s/s1');
    tap(rowOf(p as never, 'Yes'));
    await p.settle();
    expect(p.calls.filter((c) => c.method === 'POST')).toEqual([]);
    expect(rowOf(p as never, 'Yes').classList.contains('sending')).toBe(false);
    await swapGrace();
    tap(rowOf(p as never, 'Yes'));
    await p.settle();
    expect(p.calls.filter((c) => c.method === 'POST').map((c) => c.body)).toEqual([{ kind: 'dialog', sheet: 'd:toolu_3', choice: 0, label: 'Yes' }]);
  });

  it('keeps what was picked while the polls bring the same sheet, and goes back to the reply box when the dialog closed', async () => {
    const p = await sheetPage(QUESTION);
    tap(rowOf(p, 'French'));
    p.set(detail(card({ state: 'waiting' }), { prompt: DIALOG, sheet: { ...QUESTION } }));
    await new Promise((r) => setTimeout(r, 2300));
    await p.settle();
    expect(rowOf(p, 'French').classList.contains('sel')).toBe(true);
    p.set(detail(card(), { turns: [{ kind: 'tool', text: '- AskUserQuestion Which language?' }, { kind: 'answer', text: 'Which language? → French' }] }));
    await new Promise((r) => setTimeout(r, 2300));
    await p.settle();
    expect(p.visible(p.$('.sheet'))).toBe(false);
    expect(p.visible(p.$('textarea.reply-text'))).toBe(true);
    expect(p.$('.turn-answer')!.textContent).toContain('Which language? → French');
  });

  it('answers on either tab: a question keeps the Screen tab the reader is on, a plan brings the Transcript (its plan) back', async () => {
    const p = await sheetPage(undefined);
    expect(p.$('.tab[aria-selected="true"]')!.textContent).toBe('Screen');
    p.set(detail(card({ state: 'waiting' }), { prompt: DIALOG, sheet: QUESTION }));
    await new Promise((r) => setTimeout(r, 2300));
    await p.settle();
    expect(p.visible(p.$('.sheet'))).toBe(true);
    expect(p.$('.tab[aria-selected="true"]')!.textContent).toBe('Screen');
    expect(p.visible(p.$('.panel.screen'))).toBe(true);
    p.set(detail(card({ state: 'waiting' }), { prompt: DIALOG, sheet: PLAN }));
    await new Promise((r) => setTimeout(r, 2300));
    await p.settle();
    expect(p.$('.tab[aria-selected="true"]')!.textContent).toBe('Plan');
  });

  it("shows 'Reading Claude's question…' (no keys to tap) while the tool call is not in the transcript yet", async () => {
    const p = await sheetPage({ kind: 'wait', key: 'w:1' });
    expect(p.visible(p.$('.sheet-wait'))).toBe(true);
    expect(p.$('.sheet-wait')!.textContent).toBe("Reading Claude's question…");
    expect(p.visible(p.$('.keys'))).toBe(false);
    expect(p.visible(p.$('.panel.screen'))).toBe(false);
  });

  it('gives the keys as many digits as the dialog has rows, and the side arrows', async () => {
    const d = detail(card({ state: 'waiting' }), { prompt: DIALOG, choices: 6 });
    const p = await page((m, url) => (m === 'GET' && url === 'api/sessions/s1' ? { status: 200, body: d } : undefined), '#/s/s1');
    expect(p.$$('.keys button[data-key]').map((b) => b.dataset.key)).toEqual(['1', '2', '3', '4', '5', '6', 'Left', 'Up', 'Down', 'Right', 'Escape', 'Enter']);
  });

  it('labels the rows by their question, and the question tabs are pressed buttons', async () => {
    const p = await sheetPage(QUESTION);
    const rows = p.$('.sheet-rows')!;
    expect(p.doc.getElementById(rows.getAttribute('aria-labelledby')!)!.textContent).toBe('Which language should I greet you in?');
    expect(p.$('.sheet-tabs')!.getAttribute('role')).toBe('group');
    expect(p.$$('.sheet [role="tab"]')).toEqual([]);
    dom?.window.close();
    const b = await sheetPage(BASH);
    expect(b.doc.getElementById(b.$('.sheet-rows')!.getAttribute('aria-labelledby')!)!.textContent).toBe('Do you want to proceed?');
  });

  it('answers one question with one choice in one tap; your own answer takes Send; a multi-select still picks', async () => {
    const one: AnswerSheet = { ...QUESTION, questions: [(QUESTION as Extract<AnswerSheet, { kind: 'question' }>).questions[0]] };
    const p = await sheetPage(one);
    expect(p.visible(p.$('.sheet-tabs'))).toBe(false);
    expect(p.visible(primary(p))).toBe(false);
    tap(rowOf(p, 'Spanish'));
    expect(rowOf(p, 'Spanish').textContent).toContain('Sending…');
    await p.settle();
    expect(p.posts().map((c) => c.body)).toEqual([{ kind: 'question', tool: 'toolu_1', sheet: 'q:toolu_1', answers: [{ choices: [1] }] }]);
    dom?.window.close();
    const own = await sheetPage(one);
    tap(rowOf(own, 'Your own answer'));
    await own.settle();
    expect(own.visible(primary(own))).toBe(true);
    expect(primary(own).textContent).toBe('Send');
    const field = own.$('.sheet-own') as HTMLTextAreaElement;
    field.value = 'Klingon';
    field.dispatchEvent(new own.win.Event('input'));
    expect(own.posts()).toEqual([]);
    tap(primary(own));
    await own.settle();
    expect(own.posts().map((c) => c.body)).toEqual([{ kind: 'question', tool: 'toolu_1', sheet: 'q:toolu_1', answers: [{ choices: [], text: 'Klingon' }] }]);
    dom?.window.close();
    const multi = await sheetPage({ ...QUESTION, questions: [(QUESTION as Extract<AnswerSheet, { kind: 'question' }>).questions[1]] });
    tap(rowOf(multi, 'Olives'));
    await multi.settle();
    expect(multi.posts()).toEqual([]);
    expect(primary(multi).textContent).toBe('Submit');
  });

  describe('a risky one-tap row (auto mode, "don\'t ask again") takes a second tap', () => {
    const RISKY: AnswerSheet = { ...BASH, options: [{ label: 'Yes' }, { label: 'Yes, and switch to auto mode', confirm: true }, { label: 'No' }] };
    it('posts nothing on the first tap, says so, and posts once on a second tap within 3 s', async () => {
      const p = await sheetPage(RISKY);
      const row = rowOf(p, 'Yes, and switch to auto mode');
      tap(row);
      await p.settle();
      expect(p.posts()).toEqual([]);
      expect(row.classList.contains('armed')).toBe(true);
      expect(row.querySelector('.sheet-confirm')!.textContent).toBe('Tap again to confirm');
      expect((rowOf(p, 'No') as HTMLButtonElement).disabled).toBe(false);
      tap(row);
      tap(row);
      await p.settle();
      // The second tap says it is one, so the daemon knows the choice was confirmed.
      expect(p.posts().map((c) => c.body)).toEqual([{ kind: 'dialog', sheet: 'd:toolu_3', choice: 1, label: 'Yes, and switch to auto mode', confirmed: true }]);
    });
    it('forgets the first tap after 3 s, and a tap on another row sends that one', async () => {
      const p = await sheetPage(RISKY);
      const row = rowOf(p, 'Yes, and switch to auto mode');
      tap(row);
      await new Promise((r) => setTimeout(r, 3100));
      expect(row.classList.contains('armed')).toBe(false);
      tap(row);
      await p.settle();
      expect(p.posts()).toEqual([]);
      tap(rowOf(p, 'No'));
      await p.settle();
      expect(p.posts().map((c) => c.body)).toEqual([{ kind: 'dialog', sheet: 'd:toolu_3', choice: 2, label: 'No' }]);
      expect(row.classList.contains('armed')).toBe(false);
    });
    it('ignores taps in the first moment after the sheet appeared, and still gives way on a stale 409', async () => {
      const d = detail(card({ state: 'waiting' }), { prompt: DIALOG, sheet: RISKY });
      const p = await page((m, url) => (m === 'POST' ? { status: 409, body: { error: 'The question changed before your answer was sent.', code: 'blocked' } } : m === 'GET' && url === 'api/sessions/s1' ? { status: 200, body: d } : undefined), '#/s/s1');
      const row = () => p.$$('.sheet-row').find((r) => r.querySelector('.sheet-label')!.textContent === 'Yes, and switch to auto mode')!;
      tap(row());
      expect(row().classList.contains('armed')).toBe(false);
      await swapGrace();
      tap(row());
      tap(row());
      await p.settle();
      expect(p.calls.filter((c) => c.method === 'POST')).toHaveLength(1);
      expect(p.visible(p.$('.sheet'))).toBe(false);
      expect(p.visible(p.$('.term-input'))).toBe(true);
    });
  });

  it('calls Esc on a plan what it does: Reject plan', async () => {
    const p = await sheetPage(PLAN);
    expect(p.$('.sheet-skip')!.textContent).toBe('Reject plan');
  });

  it('says when another device or the terminal answered first, hides the sheet and stays on its tab', async () => {
    const p = await sheetPage(BASH, () => ({ status: 409, body: { error: 'Already answered on another device.', code: 'answered', answered: { by: 'web', at: 1 } } }));
    expect(p.$('.tab[aria-selected="true"]')!.textContent).toBe('Transcript');
    rowOf(p, 'Yes').click();
    await p.settle();
    expect(p.$('.dock-notice')!.textContent).toContain('Already answered on another device.');
    expect(p.$('.dock-notice')!.classList.contains('error')).toBe(false);
    expect(p.visible(p.$('.sheet'))).toBe(false);
    // The dialog still shows a moment longer: not a reason to bring up the Screen tab, nor the same sheet again.
    expect(p.$('.tab[aria-selected="true"]')!.textContent).toBe('Transcript');
    await new Promise((r) => setTimeout(r, 2300));
    await p.settle();
    expect(p.visible(p.$('.sheet'))).toBe(false);
    expect(p.$('.tab[aria-selected="true"]')!.textContent).toBe('Transcript');
    // Another dialog: its sheet shows.
    p.set(detail(card({ state: 'waiting' }), { prompt: DIALOG, sheet: { ...BASH, key: 'd:toolu_4' } }));
    await new Promise((r) => setTimeout(r, 2300));
    await p.settle();
    expect(p.visible(p.$('.sheet'))).toBe(true);
  });

  it("names its tab and each request: the tab's id stays, each answer gets its own", async () => {
    const p = await sheetPage(BASH);
    rowOf(p, 'No').click();
    await p.settle();
    const [first] = p.posts();
    expect(first.ids?.clientId).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
    expect(first.ids?.msgId).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
    expect(p.win.sessionStorage.getItem('devdesk.clientId')).toBe(first.ids?.clientId);
    p.set(detail(card({ state: 'waiting' }), { prompt: DIALOG, sheet: { ...BASH, key: 'd:toolu_5' } }));
    await new Promise((r) => setTimeout(r, 2300));
    await p.settle();
    await swapGrace();
    rowOf(p, 'No').click();
    await p.settle();
    const second = p.posts()[1];
    expect(second.ids?.clientId).toBe(first.ids?.clientId);
    expect(second.ids?.msgId).not.toBe(first.ids?.msgId);
  });

  it('brings the sheet back after a refused answer once the screen shows another dialog', async () => {
    const p = await sheetPage(BASH, () => ({ status: 409, body: { error: 'The question changed before your answer was sent.', code: 'blocked' } }));
    rowOf(p, 'Yes').click();
    await p.settle();
    expect(p.visible(p.$('.sheet'))).toBe(false);
    p.set(detail(card({ state: 'waiting' }), { prompt: DIALOG, sheet: { ...BASH, key: 'd:toolu_4' } }));
    await new Promise((r) => setTimeout(r, 2300));
    await p.settle();
    expect(p.visible(p.$('.sheet'))).toBe(true);
  });
});

describe('the inbox', () => {
  type Page = Awaited<ReturnType<typeof page>>;
  const folders: FoldersResponse = { folders: [{ dir: '/ws/main', name: 'main', isMain: true, project: '/ws' }] };
  const projectsAnswer: ProjectsResponse = { projects: [{ root: '/ws', name: 'project', isDefault: true }] };
  const base = (m: string, url: string, _body?: unknown): Answer | undefined => {
    if (m === 'GET' && url === 'api/folders') return { status: 200, body: folders };
    if (m === 'GET' && url === 'api/projects') return { status: 200, body: projectsAnswer };
    if (m === 'POST' && url.endsWith('/read')) return { status: 200, body: { ok: true } };
    return undefined;
  };
  const waiting = card({ id: 'q', title: 'Greeting test', group: 'waiting', state: 'waiting', look: 'question', label: 'QUESTION FOR YOU', tone: 'yellow', line: 'Which language?' });
  const working = card({ id: 'w', title: 'Summarize the project', group: 'working', state: 'working', look: 'working', label: 'WORKING', tone: 'blue', spin: true, line: 'Bash · wc -l' });
  const unread = (id: string, title: string, updatedAt = 100) =>
    card({ id, title, group: 'unread', state: 'done', look: 'done', label: 'DONE', tone: 'green', line: `${title}: done`, updatedAt });
  const earlier = (n: number) => Array.from({ length: n }, (_, i) => card({ id: `e${i}`, title: `Old ${i}`, group: 'earlier', updatedAt: 50 - i }));
  const groups = (p: Page) => p.$$('section.group').map((s) => [s.dataset.group, s.querySelector('.group-title')!.firstChild!.textContent, s.querySelector('.count')!.textContent]);
  const ids = (p: Page) => p.$$('a.card').map((a) => a.dataset.id);
  const emit = async (p: Page, cards: WebCard[]) => {
    p.streams[0].emit('cards', cardsAnswer(cards));
    await p.settle();
  };

  it('groups who needs you and why, with counts: waiting on you, working, done unread, then earlier, folded to the newest few', async () => {
    const p = await page(base);
    await emit(p, [waiting, working, unread('u1', 'Say hi'), unread('u2', 'Greet Ana'), ...earlier(6)]);
    expect(groups(p)).toEqual([
      ['waiting', 'Waiting on you', '1'],
      ['working', 'Working', '1'],
      ['unread', 'Done, unread', '2'],
      ['earlier', 'Earlier', '6'],
    ]);
    expect(p.$$('section[data-group="earlier"] a.card').map((a) => a.dataset.id)).toEqual(['e0', 'e1', 'e2']);
    expect(p.$$('a.card.unread').map((a) => a.dataset.id)).toEqual(['u1', 'u2']);
    expect(p.$('a.card[data-id="u1"] .unread-dot')).not.toBeNull();
    // Done under Done, unread and Earlier goes without saying; another state keeps its label.
    expect(p.$('a.card[data-id="u1"] .label')).toBeNull();
    expect(p.$('a.card[data-id="u1"] .glyph')).not.toBeNull();
    expect(p.$('a.card[data-id="q"] .label')!.textContent).toBe('Question for you');
    expect(p.$('a.card[data-id="e0"] .label')!.textContent).toBe('Ready');
    (p.$('button.show-more') as HTMLButtonElement).click();
    expect(p.$('button.show-more')).toBeNull();
    expect(p.$$('section[data-group="earlier"] a.card')).toHaveLength(6);
    expect(p.$('.all-read')).toBeNull();
  });

  it('says nothing needs you when all is read, and invites a task when there are no sessions', async () => {
    const p = await page(base);
    await emit(p, earlier(2));
    expect(p.$('.all-read')!.textContent).toBe('Nothing needs you');
    await emit(p, []);
    expect(p.$('.empty-none p')!.textContent).toBe('No Claude sessions yet.');
    (p.$('.empty-none button.empty-start') as HTMLButtonElement).click();
    expect(p.visible(p.$('form.composer'))).toBe(true);
  });

  it('marks a session read when it is opened: it goes from Done, unread to Earlier at once, and the daemon is told', async () => {
    const u = unread('u1', 'Say hi', 777);
    const p = await page((m, url, body) => (m === 'GET' && url === 'api/sessions/u1' ? { status: 200, body: detail(u) } : base(m, url, body)));
    await emit(p, [u, ...earlier(1)]);
    expect(p.$('a.card[data-id="u1"]')!.closest('section')!.dataset.group).toBe('unread');
    p.win.location.hash = '#/s/u1';
    await p.settle();
    expect(p.calls.filter((c) => c.method === 'POST' && c.url === 'api/sessions/u1/read').map((c) => c.body)).toEqual([{ at: 777 }]);
    p.win.location.hash = '#/';
    await p.settle();
    expect(p.$('a.card[data-id="u1"]')!.closest('section')!.dataset.group).toBe('earlier');
    expect(p.$('a.card[data-id="u1"].unread')).toBeNull();
    // Something new in it: unread again.
    await emit(p, [{ ...u, updatedAt: 900 }, ...earlier(1)]);
    expect(p.$('a.card[data-id="u1"]')!.closest('section')!.dataset.group).toBe('unread');
  });

  it("keeps a session's name while its prompts change, and shows the latest one as the subtitle when there is no other", async () => {
    const first = card({ id: 's1', title: '/greet Ana', prompt: '/greet Ana', line: '' });
    const p = await page((m, url, body) => (m === 'GET' && url === 'api/sessions/s1' ? { status: 200, body: detail(first) } : base(m, url, body)), '#/s/s1');
    await emit(p, [first]);
    expect(p.$('.view-session .title')!.textContent).toBe('/greet Ana');
    const later = { ...first, prompt: '/greet Bob', updatedAt: 5 };
    await emit(p, [later]);
    expect(p.$('.view-session .title')!.textContent).toBe('/greet Ana');
    expect(p.$('a.card[data-id="s1"] .title')!.textContent).toBe('/greet Ana');
    expect(p.$('a.card[data-id="s1"] .line')!.textContent).toBe('/greet Bob');
  });

  it('drops the folder label when every session shown is in the same folder, and shows it when they differ', async () => {
    const p = await page(base);
    await emit(p, [card({ id: 'a', feature: 'main' }), card({ id: 'b', feature: 'main' })]);
    expect(p.$$('.card .feature')).toHaveLength(0);
    await emit(p, [card({ id: 'a', feature: 'main' }), card({ id: 'b', feature: 'feat-x' })]);
    expect(p.$$('.card .feature').map((e) => e.textContent)).toEqual(['main', 'feat-x']);
  });

  it('does not move the list under a finger: new cards wait until it lifts, and the card at the top stays in place', async () => {
    const p = await page(base);
    await emit(p, [unread('a', 'A'), unread('b', 'B')]);
    const list = p.$('.content.list')!;
    list.dispatchEvent(new p.win.Event('pointerdown', { bubbles: true }));
    await emit(p, [unread('b', 'B'), unread('a', 'A'), unread('c', 'C')]);
    expect(ids(p)).toEqual(['a', 'b']);
    p.win.dispatchEvent(new p.win.Event('pointerup'));
    await p.settle();
    expect(ids(p)).toEqual(['b', 'a', 'c']);
  });

  it('keeps the card at the top of what shows in place when cards above it change group', async () => {
    const p = await page(base);
    const many = earlier(8).map((c) => ({ ...c, group: 'unread' as const }));
    await emit(p, many);
    const list = p.$('.content.list')!;
    // jsdom lays nothing out: each card is 60 px tall, one under the other.
    const place = () => p.$$('a.card').forEach((a, i) => Object.defineProperties(a, { offsetTop: { value: i * 60, configurable: true }, offsetHeight: { value: 60, configurable: true } }));
    place();
    list.scrollTop = 130;
    const top = 'e2';
    // e0 and e1 were read elsewhere: they leave the group above.
    p.win.HTMLElement.prototype.replaceChildren = new Proxy(p.win.HTMLElement.prototype.replaceChildren, {
      apply(fn, self, args) {
        const r = Reflect.apply(fn, self, args);
        place();
        return r;
      },
    });
    await emit(p, [...many.slice(2), ...many.slice(0, 2).map((c) => ({ ...c, group: 'earlier' as const }))]);
    const el = p.$(`a.card[data-id="${top}"]`)!;
    expect(el.offsetTop - list.scrollTop).toBe(2 * 60 - 130);
  });

  it('opens the new-task sheet from the bar at the bottom, keeps the draft, starts the session and closes', async () => {
    const p = await page((m, url, body) =>
      m === 'POST' && url === 'api/sessions' ? { status: 201, body: { tmuxSession: 'cc-main-9', server: 'devdesk' } } : base(m, url, body),
    );
    await emit(p, [card({ id: 'a' })]);
    const bar = p.$('button.newtask-bar') as HTMLButtonElement;
    expect(p.$('.newtask-text')!.textContent).toBe('New task in project…');
    expect(p.$('.newtask-folder')!.textContent).toBe('main');
    bar.click();
    const prompt = p.$('textarea.prompt') as HTMLTextAreaElement;
    expect(p.visible(prompt)).toBe(true);
    prompt.value = 'Summarize the project';
    prompt.dispatchEvent(new p.win.Event('input', { bubbles: true }));
    // A tap outside closes it; the draft stays, on the bar too.
    (p.$('.layer-backdrop') as HTMLElement).click();
    expect(p.visible(prompt)).toBe(false);
    expect(p.$('.newtask-text')!.textContent).toBe('Summarize the project');
    bar.click();
    expect(prompt.value).toBe('Summarize the project');
    (p.$('.bsheet button.bsheet-close') as HTMLButtonElement).click();
    expect(p.visible(prompt)).toBe(false);
    bar.click();
    (p.$('button.start') as HTMLButtonElement).click();
    await p.settle();
    expect(p.calls.find((c) => c.method === 'POST' && c.url === 'api/sessions')!.body).toEqual({ dir: '/ws/main', prompt: 'Summarize the project' });
    expect(p.visible(prompt)).toBe(false);
    expect(p.$('.newtask-status')!.textContent).toBe('Starting Claude…');
    await emit(p, [card({ id: 'a' }), card({ id: 'new', tmuxSession: 'cc-main-9' })]);
    expect(p.win.location.hash).toBe('#/s/new');
  });

  it('#/new opens the sheet with the prompt box focused', async () => {
    const p = await page(base, '#/new');
    expect(p.visible(p.$('form.composer'))).toBe(true);
    expect(p.doc.activeElement).toBe(p.$('textarea.prompt'));
  });

  it('ends a session from a long press on its card, after a confirmation that says what End does', async () => {
    const live = card({ id: 'a', title: 'Fix tests', tmuxSession: 'cc-main-3', canEnd: true });
    const p = await page((m, url, body) => (m === 'POST' && url === 'api/sessions/a/end' ? { status: 200, body: { ok: true } } : base(m, url, body)));
    await emit(p, [live, card({ id: 'b' })]);
    const a = p.$('a.card[data-id="a"]')!;
    a.dispatchEvent(new p.win.MouseEvent('pointerdown', { bubbles: true, clientX: 5, clientY: 5 }));
    await new Promise((r) => setTimeout(r, 600));
    const sheet = p.$('.bsheet[aria-label="Session actions"]')!;
    expect(p.visible(sheet)).toBe(true);
    p.win.dispatchEvent(new p.win.Event('pointerup'));
    // The click the long press ends with does not open the session.
    a.dispatchEvent(new p.win.MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(p.win.location.hash).not.toBe('#/s/a');
    const button = (text: string) => [...sheet.querySelectorAll('button')].find((b) => b.textContent === text) as HTMLButtonElement;
    button('End session…').click();
    expect(sheet.querySelector('.bsheet-title')!.textContent).toBe('End “Fix tests”?');
    expect(sheet.querySelector('.bsheet-text')!.textContent).toContain('Claude stops whatever it is doing, and its terminal closes (tmux session cc-main-3)');
    expect(p.calls.some((c) => c.url.endsWith('/end'))).toBe(false);
    button('End session').click();
    await p.settle();
    const post = p.calls.find((c) => c.url === 'api/sessions/a/end')!;
    expect(post.method).toBe('POST');
    expect(post.headers['Content-Type']).toBe('application/json');
    expect(p.visible(sheet)).toBe(false);
    expect(ids(p)).toEqual(['b']);
  });

  it('keeps an ended session out of the list until the daemon shows it ended (no flash back under Earlier)', async () => {
    const live = card({ id: 'a', title: 'Fix tests', tmuxSession: 'cc-main-3', canEnd: true, state: 'done', group: 'earlier' });
    const p = await page((m, url, body) => (m === 'POST' && url === 'api/sessions/a/end' ? { status: 200, body: { ok: true } } : base(m, url, body)));
    await emit(p, [live, card({ id: 'b' })]);
    p.$('a.card[data-id="a"]')!.dispatchEvent(new p.win.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    const sheet = p.$('.bsheet[aria-label="Session actions"]')!;
    const button = (text: string) => [...sheet.querySelectorAll('button')].find((b) => b.textContent === text) as HTMLButtonElement;
    button('End session…').click();
    button('End session').click();
    await p.settle();
    expect(ids(p)).toEqual(['b']);
    // The next cards still list it as it was (its tmux session closing): it stays out.
    await emit(p, [live, card({ id: 'b' })]);
    expect(ids(p)).toEqual(['b']);
    // Then not running: it shows there, once, under its one heading.
    await emit(p, [card({ id: 'b' }), card({ id: 'a', title: 'Fix tests', state: 'parked', look: 'parked', label: 'PARKED (NOT RUNNING)', group: 'parked', resumable: true })]);
    expect(ids(p)).toEqual(['b', 'a']);
    const parked = p.$('section.group-parked')!;
    expect(parked.querySelector('.group-title')!.firstChild!.textContent).toBe('Not running');
    expect(parked.querySelector('.label')).toBeNull();
  });

  it('shows how long a question has waited, prominently, once it is a day old (it keeps its place)', async () => {
    const p = await page(base);
    const now = Date.now();
    await emit(p, [{ ...waiting, id: 'old', updatedAt: now - 3 * 24 * 3600_000, ago: '3d ago' }, { ...waiting, id: 'new', updatedAt: now - 60_000, ago: '1m ago' }]);
    expect(ids(p)).toEqual(['old', 'new']);
    const old = p.$('a.card[data-id="old"] .ago')!;
    expect([old.textContent, old.classList.contains('ago-old')]).toEqual(['3d', true]);
    expect(p.$('a.card[data-id="new"] .ago')!.classList.contains('ago-old')).toBe(false);
  });

  it("opens the new-task sheet on its folder picker from the bar's folder", async () => {
    const p = await page(base);
    await emit(p, [card({ id: 'b' })]);
    await p.settle();
    const folder = p.$('.list-foot button.newtask-folder') as HTMLButtonElement;
    expect(folder.textContent).toBe('main');
    folder.click();
    await p.settle();
    expect(p.visible(p.$('.layer .composer'))).toBe(true);
    expect(p.doc.activeElement).toBe(p.$('.layer select.folder-pick'));
  });

  it('offers no End for a session it cannot end, and Cancel ends nothing', async () => {
    const p = await page(base);
    await emit(p, [card({ id: 'a' })]);
    p.$('a.card[data-id="a"]')!.dispatchEvent(new p.win.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    const sheet = p.$('.bsheet[aria-label="Session actions"]')!;
    expect([...sheet.querySelectorAll('button')].map((b) => b.textContent)).toEqual(['Open', 'Cancel']);
    expect(sheet.querySelector('.bsheet-note')!.textContent).toContain('cannot be ended');
    (sheet.querySelector('button.bsheet-cancel') as HTMLButtonElement).click();
    expect(p.visible(sheet)).toBe(false);
  });

  it('shows the model, effort and context under the name, and ends the session from … in the header', async () => {
    const live = card({ id: 's1', title: 'Fix tests', canEnd: true });
    const d = detail(live, { mode: 'auto', meta: { model: 'Opus 5.5', effort: 'medium', contextPct: 12, contextTokens: 43_000 } });
    const p = await page((m, url, body) => {
      if (m === 'GET' && url === 'api/sessions/s1') return { status: 200, body: d };
      if (m === 'POST' && url === 'api/sessions/s1/end') return { status: 200, body: { ok: true } };
      return base(m, url, body);
    }, '#/s/s1');
    await p.settle();
    expect(p.$('.view-session .session-meta')!.textContent).toBe('Opus 5.5 · medium · 12% context');
    expect(p.$('.view-session .mode-chip')!.textContent).toBe('Auto');
    (p.$('.view-session button.more') as HTMLButtonElement).click();
    const sheet = p.$('.bsheet[aria-label="Session actions"]')!;
    expect([...sheet.querySelectorAll('button')].map((b) => b.textContent)).toEqual(['End session…', 'Cancel']);
    (sheet.querySelector('button.bsheet-danger') as HTMLButtonElement).click();
    (sheet.querySelector('button.bsheet-danger') as HTMLButtonElement).click();
    await p.settle();
    expect(p.calls.some((c) => c.method === 'POST' && c.url === 'api/sessions/s1/end')).toBe(true);
    expect(p.win.location.hash).toBe('#/');
  });

  it('shows the context in tokens when no percentage is known', async () => {
    const d = detail(card({ id: 's1' }), { meta: { model: 'Haiku 5.5', contextTokens: 43_442 } });
    const p = await page((m, url, body) => (m === 'GET' && url === 'api/sessions/s1' ? { status: 200, body: d } : base(m, url, body)), '#/s/s1');
    await p.settle();
    expect(p.$('.session-meta')!.textContent).toBe('Haiku 5.5 · 43k tokens context');
  });
});

describe('polish: following a new session, starting up, the header, tool rows, the screen', () => {
  type Page = Awaited<ReturnType<typeof page>>;
  const poll = async (p: Page) => {
    p.timers!.fire();
    await p.settle();
  };

  it("follows a new session's first link to its id now, as the daemon answers it, so a reload finds it", async () => {
    const first = 'tmux:uxlab:%43';
    const d = detail(card({ id: 'sess-9', pane: '%43' }));
    const p = await page((m, url) => (m === 'GET' && url === `api/sessions/${encodeURIComponent(first)}` ? { status: 200, body: d } : m === 'GET' && url === 'api/sessions/sess-9' ? { status: 200, body: d } : undefined), `#/s/${encodeURIComponent(first)}`);
    await p.settle();
    expect(p.win.location.hash).toBe('#/s/sess-9');
  });

  it("says a session it cannot find ended or is not there after a while, with Send off and the way back", async () => {
    const p = await page(() => undefined, '#/s/gone', { holdTimers: true });
    const t0 = Date.now();
    let skew = 0;
    p.win.Date.now = () => t0 + skew;
    expect(p.$('.dock-notice .notice-text')!.textContent).toBe('Looking for this session… It may have ended.');
    expect((p.$('.reply .send') as HTMLButtonElement).disabled).toBe(true);
    skew = 11_000;
    await poll(p);
    const ended = p.$('.dock .ended')!;
    expect(p.visible(ended)).toBe(true);
    expect(ended.querySelector('strong')!.textContent).toBe("This session ended or can't be found");
    expect((ended.querySelector('a.ended-back') as HTMLAnchorElement).getAttribute('href')).toBe('#/');
    expect(p.visible(p.$('.reply'))).toBe(false);
    // No more polls: it was looked for long enough.
    expect(p.timers!.pending).toBe(0);
  });

  it('says Starting… while a new session starts, and switches no tab for what its screen shows meanwhile', async () => {
    const starting = card({ state: 'unknown', look: 'unknown', label: 'STARTING…', tone: 'blue', spin: true, starting: true });
    const d = detail(starting, { turns: [], prompt: { empty: false, dialog: true, working: true, inMode: false, exited: false } });
    const p = await page((m, url) => (m === 'GET' && url === 'api/sessions/s1' ? { status: 200, body: d } : undefined), '#/s/s1');
    expect(p.$('.view-session .title-sub .state')!.textContent).toBe('Starting…');
    expect(p.$('.view-session .title-sub .state .glyph.spin')).not.toBeNull();
    expect(p.$('.tab[aria-selected="true"]')!.textContent).toBe('Transcript');
    expect(p.visible(p.$('.dock-notice'))).toBe(false);
  });

  it('keeps the last context percentage and mode while a dialog hides the status line, in a two-line header', async () => {
    let d = detail(card(), { mode: 'plan', meta: { model: 'Sonnet 5.5', effort: 'medium', contextPct: 11, contextTokens: 44_000 } });
    const p = await page((m, url) => (m === 'GET' && url === 'api/sessions/s1' ? { status: 200, body: d } : undefined), '#/s/s1', { holdTimers: true });
    const meta = p.$('.view-session .title-sub .session-meta')!;
    const chip = p.$('.view-session .title-sub .mode-chip')!;
    expect(meta.textContent).toBe('Sonnet 5.5 · medium · 11% context');
    // The state, the mode and the meta share the line under the name.
    expect([...p.$('.view-session .title-sub')!.children].map((c) => c.className.split(' ')[0])).toEqual(['state', 'mode-chip', 'session-meta']);
    d = detail(card(), { meta: { model: 'Sonnet 5.5', effort: 'medium', contextTokens: 45_000 } });
    await poll(p);
    expect(meta.textContent).toBe('Sonnet 5.5 · medium · 11% context');
    expect(chip.textContent).toBe('Plan');
    // A frame mid-turn that names no mode does not turn the chip to Default; two reads in a row do.
    d = detail(card(), { mode: 'default', meta: { contextPct: 12 } });
    await poll(p);
    expect(chip.textContent).toBe('Plan');
    await poll(p);
    expect(chip.textContent).toBe('Default');
    expect(meta.textContent).toBe('12% context');
  });

  it('says what each tool call did and opens it to its output (Show all) or its change, and keeps it open as the run goes on', async () => {
    const out = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n');
    const tools: Turn[] = [
      { kind: 'tool', id: 't1', text: '- Read /w/app/src/math.js', tool: 'Read', arg: '/w/app/src/math.js', state: 'done', result: out },
      { kind: 'tool', id: 't2', text: '- Edit /w/app/src/math.js', tool: 'Edit', arg: '/w/app/src/math.js', state: 'done', diff: [' a', '-b', '+B'], added: 1, removed: 1 },
      { kind: 'tool', id: 't3', text: '- Bash List files', tool: 'Bash', arg: 'ls -la', note: 'List files', state: 'running' },
    ];
    let d = detail(card(), { dir: '/w/app', turns: [{ kind: 'user', text: 'fix', id: 'u' }, ...tools] });
    const p = await page((m, url) => (m === 'GET' && url === 'api/sessions/s1' ? { status: 200, body: d } : undefined), '#/s/s1', { holdTimers: true });
    const run = () => p.$$('.turns > li')[1];
    expect(run().querySelector('.tool-group > summary')!.textContent).toBe('3 steps: Read src/math.js, Edit src/math.js (+1 −1), Bash · ls -la');
    expect([...run().querySelectorAll('.tool-what')].map((e) => e.textContent)).toEqual(['Read src/math.js', 'Edit src/math.js (+1 −1)', 'Bash · ls -la']);
    expect(run().querySelector('.tool-note')!.textContent).toBe('List files');
    const calls = () => [...run().querySelectorAll<HTMLDetailsElement>('.tool-call > details')];
    expect(calls()[0].querySelector('.tool-out')!.textContent!.split('\n')).toHaveLength(20);
    (calls()[0].querySelector('.tool-all') as HTMLButtonElement).click();
    expect(calls()[0].querySelector('.tool-out')!.textContent!.split('\n')).toHaveLength(30);
    expect([...calls()[1].querySelectorAll('.diff-line')].map((l) => [l.textContent, l.className])).toEqual([
      [' a\n', 'diff-line'],
      ['-b\n', 'diff-line diff-del'],
      ['+B\n', 'diff-line diff-add'],
    ]);
    expect(calls()[2].querySelector('.tool-empty')!.textContent).toBe('Running…');
    // The reader opens the run and its first call; the Bash call's output comes in: both stay open, with all its lines.
    (run().querySelector('.tool-group') as HTMLDetailsElement).open = true;
    calls()[0].open = true;
    d = detail(card(), { dir: '/w/app', turns: [{ kind: 'user', text: 'fix', id: 'u' }, ...tools.slice(0, 2), { ...tools[2], state: 'done', result: 'total 0' }] });
    await poll(p);
    expect((run().querySelector('.tool-group') as HTMLDetailsElement).open).toBe(true);
    expect(calls()[0].open).toBe(true);
    expect(calls()[0].querySelector('.tool-out')!.textContent!.split('\n')).toHaveLength(30);
    expect(calls()[2].querySelector('.tool-out')!.textContent).toBe('total 0');
  });

});

describe('the detail stream', () => {
  const ok = { status: 200, body: { ok: true } };
  type Page = Awaited<ReturnType<typeof page>>;
  const serve = (d: () => SessionDetail): Handler => (m, url) => {
    if (m === 'GET' && url === 'api/sessions/s1') return { status: 200, body: d() };
    if (m === 'POST') return ok;
    return undefined;
  };
  const streamsOf = (p: Page) => p.streams.filter((x) => x.url.startsWith('api/sessions/s1/events'));
  const gets = (p: Page) => p.calls.filter((c) => c.method === 'GET' && c.url === 'api/sessions/s1').length;
  const said = (text: string): SessionDetail => detail(card(), { turns: [{ kind: 'assistant', id: `a-${text}`, text }] });

  it('shows what the stream sends, does not poll while it is live, and reads no detail after an action', async () => {
    const p = await page(serve(() => said('From a load.')), '#/s/s1', { holdTimers: true });
    const [es] = streamsOf(p);
    expect(es.url).toBe('api/sessions/s1/events');
    expect(p.doc.body.textContent).toContain('From a load.');
    es.emit('open');
    es.emit('detail', said('From the stream.'));
    await p.settle();
    expect(p.doc.body.textContent).toContain('From the stream.');
    const before = gets(p);
    p.timers!.fire();
    await p.settle();
    p.timers!.fire();
    await p.settle();
    expect(gets(p)).toBe(before);
    const text = p.$('textarea.reply-text') as HTMLTextAreaElement;
    text.value = 'hello';
    text.dispatchEvent(new p.win.Event('input', { bubbles: true }));
    (p.$('.reply button.send') as HTMLButtonElement).click();
    await p.settle();
    expect(p.calls.filter((c) => c.method === 'POST')).toHaveLength(1);
    expect(gets(p)).toBe(before);
  });

  it('falls back to polling after 3 errors and opens the stream again later', async () => {
    const p = await page(serve(() => said('x')), '#/s/s1', { holdTimers: true });
    const [es] = streamsOf(p);
    es.emit('open');
    await p.settle();
    const before = gets(p);
    // The first error: the browser reconnects, and the page reads the detail meanwhile.
    es.emit('error');
    await p.settle();
    expect(gets(p)).toBe(before + 1);
    es.emit('error');
    es.emit('error');
    await p.settle();
    expect(es.readyState).toBe(2);
    expect(streamsOf(p)).toHaveLength(1);
    const polled = gets(p);
    p.timers!.fire();
    await p.settle();
    expect(gets(p)).toBeGreaterThan(polled);
    expect(streamsOf(p)).toHaveLength(2);
  });

  it('polls on end busy and tries the stream again; end ended ends the session', async () => {
    const p = await page(serve(() => said('x')), '#/s/s1', { holdTimers: true });
    const [es] = streamsOf(p);
    es.emit('open');
    await p.settle();
    const before = gets(p);
    es.emit('end', { code: 'busy' });
    await p.settle();
    expect(es.readyState).toBe(2);
    expect(gets(p)).toBe(before + 1);
    p.timers!.fire();
    await p.settle();
    const [, again] = streamsOf(p);
    expect(again).toBeDefined();
    again.emit('end', { code: 'ended' });
    await p.settle();
    expect(p.visible(p.$('.ended'))).toBe(true);
    expect(p.$('.ended')!.textContent).toContain('Session ended');
  });

  it('opens an idle stream again with the last event id for a reader who touched the page; polls for one who did not', async () => {
    const p = await page(serve(() => said('x')), '#/s/s1', { holdTimers: true });
    const [es] = streamsOf(p);
    es.emit('open');
    for (const fn of es.listeners.get('detail') ?? []) fn({ data: JSON.stringify(said('y')), lastEventId: 'b0.1.4' } as { data: string });
    await p.settle();
    es.emit('end', { code: 'idle' });
    await p.settle();
    // Opened a moment ago: that counts as touched.
    expect(streamsOf(p).map((x) => x.url)).toEqual(['api/sessions/s1/events', 'api/sessions/s1/events?last=b0.1.4']);
    const win = p.win as unknown as { Date: DateConstructor };
    const now = win.Date.now;
    try {
      win.Date.now = () => now() + 11 * 60_000;
      const before = gets(p);
      streamsOf(p)[1].emit('end', { code: 'idle' });
      await p.settle();
      expect(streamsOf(p)).toHaveLength(2);
      // A reader who only watches still sees what comes: the page polls until the next touch.
      expect(gets(p)).toBe(before + 1);
      p.timers!.fire();
      await p.settle();
      expect(gets(p)).toBe(before + 2);
      expect(streamsOf(p)).toHaveLength(2);
      p.doc.body.dispatchEvent(new p.win.Event('pointerdown', { bubbles: true }));
      await p.settle();
      expect(streamsOf(p)).toHaveLength(3);
    } finally {
      win.Date.now = now;
    }
  });
});
