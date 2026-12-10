// The web access page: the session list with a prompt box on top that starts a session, and a session's transcript and
// live screen (read-only, liveScreen.ts) with a reply box (with a `/` menu and a Keys tray), an answer sheet or dialog
// keys. On a phone the list and a session take turns; from 900 px wide (app.css) they sit side by side, the list on the
// left. Hash routes `#/` and `#/s/<id>` (and `#/new`, which focuses the prompt box). It talks only to the daemon's JSON
// API (core/web/types.ts), with relative URLs.
// All data goes in as text (dom.ts, screen.ts, markdown.ts), never as markup; no inline script or style (CSP `default-src 'self'`).
import type {
  AnswerRequest,
  AnswerSheet,
  CardsResponse,
  ComposerResponse,
  DetailEnd,
  FoldersResponse,
  KeyRequest,
  NewSessionRequest,
  NewSessionResponse,
  OkResponse,
  ProjectsResponse,
  ReadRequest,
  ResumeResponse,
  SendRequest,
  SessionDetail,
  WebCard,
  WebFolder,
  WebGroup,
  WebKey,
  WebProject,
  WorkProgress,
} from '../../core/web/types';
import { workStrip } from '../../core/web/progress';
import { type ClaudeMode, MODE_NAMES, nextModeRisky } from '../../core/web/claudeMode';
import { api, type ApiResult, clientId, newMsgId } from './api';
import { afterTap, draft, growRows, keepDraft, keepFocus, trackViewport, unsent } from './composerKit';
import { h, sentenceCase, sessionHref } from './dom';
import { TurnList } from './turns';
import { liveScreen } from './liveScreen';
import { termInput } from './termInput';
import { DEFAULT_CHOICE } from '../../core/composer';
import { boxAction, replyAction, replyMenu } from '../../core/web/promptBox';
import { promptTools } from './promptTools';
import { buildSheet, type SheetView } from './sheet';
import { type Layer, layer, sheetButton } from './overlay';

/** Stream errors in a row before the list falls back to polling `api/sessions`. */
const STREAM_ERRORS = 3;
const FALLBACK_POLL_MS = 5000;
/** While polling, how often the page tries the event stream again. */
const STREAM_RETRY_MS = 30_000;
const DETAIL_POLL_MS = 2000;
/** The detail stream (api/sessions/<id>/events) ends idle after this long; the page opens it again if touched since. */
const DETAIL_IDLE_MS = 10 * 60_000;
const ENDED_BACK_MS = 2000;
/** How long a session the daemon cannot find (404) is looked for before the page says it ended or is not there. */
const LOST_MS = 10_000;
const NEW_SESSION_WAIT_MS = 30_000;
/** While the Claude CLI is still listing a folder's commands and models, a prompt box asks again this often, this many times. */
const COMPOSER_RETRY_MS = 3000;
const COMPOSER_RETRIES = 10;
/** Opening the `/` menu asks for the commands again (a plugin was installed meanwhile) when the last answer is older than this. */
const COMPOSER_FRESH_MS = 5000;

// ---- The card feed: one event stream for every screen, or polling when the stream keeps failing. ----

type Link = 'connecting' | 'live' | 'polling';
const feed = {
  cards: undefined as WebCard[] | undefined,
  link: 'connecting' as Link,
  error: undefined as string | undefined,
  listeners: new Set<() => void>(),
};
let stream: EventSource | undefined;
/** The last cards event's id: a stream opened again after polling names it (`?last=`), and gets no repeat. */
let streamLastId = '';
let streamErrors = 0;
let pollTimer: number | undefined;
let retryTimer: number | undefined;

function notify(): void {
  for (const fn of [...feed.listeners]) fn();
}

/**
 * Sessions ended from this page, by id, with when: each stays out of the list until the daemon shows it ended (not
 * running, or gone), so it does not come back for a poll or two while its tmux session closes. At most ENDING_MS.
 */
const ending = new Map<string, number>();
const ENDING_MS = 30_000;

/** `cards` without the sessions still ending (`ending`), whose tombstones go once the feed shows them ended. */
function withoutEnding(cards: WebCard[]): WebCard[] {
  if (!ending.size) return cards;
  const now = Date.now();
  for (const [id, at] of ending) {
    const c = cards.find((x) => x.id === id);
    if (!c || c.state === 'parked' || c.state === 'stopped' || now - at > ENDING_MS) ending.delete(id);
  }
  return cards.filter((c) => !ending.has(c.id));
}

function gotCards(r: CardsResponse | undefined): void {
  if (!r || !Array.isArray(r.cards)) return;
  feed.cards = withoutEnding(r.cards);
  feed.error = undefined;
  notify();
}

function openStream(): void {
  if (stream) return;
  if (typeof EventSource === 'undefined') return startPolling();
  const es = new EventSource(streamLastId ? `api/events?last=${encodeURIComponent(streamLastId)}` : 'api/events');
  stream = es;
  es.addEventListener('open', () => {
    streamErrors = 0;
    stopPolling();
    feed.link = 'live';
    notify();
  });
  es.addEventListener('cards', (e) => {
    streamErrors = 0;
    stopPolling();
    feed.link = 'live';
    const lastId = (e as MessageEvent<string>).lastEventId;
    if (typeof lastId === 'string') streamLastId = lastId;
    try {
      gotCards(JSON.parse((e as MessageEvent<string>).data) as CardsResponse);
    } catch {
      // A garbled event: the next one replaces it.
    }
  });
  es.addEventListener('error', () => {
    streamErrors++;
    // The browser reconnects on its own unless the stream is closed (a 403, for one).
    if (streamErrors < STREAM_ERRORS && es.readyState !== 2) return;
    es.close();
    if (stream === es) stream = undefined;
    startPolling();
    window.clearTimeout(retryTimer);
    retryTimer = window.setTimeout(openStream, STREAM_RETRY_MS);
  });
}

async function pollOnce(): Promise<void> {
  const r = await api<CardsResponse>('GET', 'api/sessions');
  if (r.data) gotCards(r.data);
  else {
    feed.error = r.error;
    notify();
  }
}

function startPolling(): void {
  if (pollTimer !== undefined) return;
  feed.link = 'polling';
  notify();
  void pollOnce();
  pollTimer = window.setInterval(() => void pollOnce(), FALLBACK_POLL_MS);
}

function stopPolling(): void {
  if (pollTimer === undefined) return;
  window.clearInterval(pollTimer);
  pollTimer = undefined;
}

/** Each card's pane as last seen, so a session whose id changes (tmux:… to its session id) can be followed. */
const paneOf = new Map<string, string>();
feed.listeners.add(() => {
  for (const c of feed.cards ?? []) if (c.pane) paneOf.set(c.id, c.pane);
});

// ---- Projects: the daemon serves every project a window on its machine opened lately; this browser picks one or all. ----

const PROJECT_KEY = 'devdesk.web.project';
const projects = {
  list: [] as WebProject[],
  listeners: new Set<() => void>(),
};

/** The project this browser shows ('' for all of them): its choice while the daemon still serves it. */
function projectNow(): string {
  let v = '';
  try {
    v = localStorage.getItem(PROJECT_KEY) ?? '';
  } catch {
    // No storage (private mode): all projects.
  }
  return projects.list.some((p) => p.root === v) ? v : '';
}

function pickProject(root: string): void {
  try {
    if (root) localStorage.setItem(PROJECT_KEY, root);
    else localStorage.removeItem(PROJECT_KEY);
  } catch {
    // Not kept: the page still switches.
  }
  for (const fn of [...projects.listeners]) fn();
}

async function loadProjects(): Promise<void> {
  const r = await api<ProjectsResponse>('GET', 'api/projects');
  if (!r.data || !Array.isArray(r.data.projects)) return;
  const before = JSON.stringify(projects.list);
  projects.list = r.data.projects;
  if (JSON.stringify(projects.list) === before) return;
  foldersLoad = undefined;
  for (const fn of [...projects.listeners]) fn();
}

/** The cards of the project shown (all with no project picked). */
const shownCards = (cards: readonly WebCard[]): WebCard[] => {
  const root = projectNow();
  return root ? cards.filter((c) => c.project === root) : [...cards];
};

/** The project picker in the list's bar: hidden while there is one project or none. Counts the sessions that need you. */
function projectPick(): { el: HTMLElement; render(): void } {
  const select = h('select', { class: 'project-pick', attrs: { 'aria-label': 'Project' }, on: { change: () => pickProject(select.value) } });
  const el = h('label', { class: 'project-chip', attrs: { title: 'Project' } }, select);
  const render = () => {
    el.hidden = projects.list.length < 2;
    const cards = feed.cards ?? [];
    const needs = (root: string) => cards.filter((c) => c.group === 'waiting' && (!root || c.project === root)).length;
    const label = (name: string, root: string) => (needs(root) ? `${name} · ${needs(root)}` : name);
    select.replaceChildren(
      h('option', { text: label('All projects', ''), attrs: { value: '' } }),
      ...projects.list.map((p) => h('option', { text: label(p.name, p.root), attrs: { value: p.root, title: p.root } })),
    );
    select.value = projectNow();
  };
  return { el, render };
}

/** The setting an earlier version kept in this browser (the experimental terminal's), removed once. */
const OLD_VIEW_KEY = 'devdesk.web.sessionView';

// ---- Views ----

interface View {
  el: HTMLElement;
  dispose(): void;
}

const GROUPS: ReadonlyArray<{ group: WebGroup; title: string }> = [
  { group: 'waiting', title: 'Waiting on you' },
  { group: 'working', title: 'Working' },
  { group: 'unread', title: 'Done, unread' },
  { group: 'earlier', title: 'Earlier' },
  { group: 'parked', title: 'Not running' },
];
/** How many of the Earlier group show until "Show N more" is tapped. */
const EARLIER_SHOWN = 3;
/** How long a finger rests on a card before its actions open. */
const LONG_PRESS_MS = 500;
/** How far a finger may move (scrolling) before a press no longer counts as a long press. */
const LONG_PRESS_SLOP_PX = 10;

const LINK_TEXT: Record<Link, string> = { connecting: 'Connecting', live: 'Live', polling: 'Reconnecting' };

/** The feed's state, updated in place. */
function showLink(badge: HTMLElement): void {
  badge.className = `link link-${feed.link}`;
  badge.textContent = LINK_TEXT[feed.link];
}

/** The state's glyph; a working state gets a small ring spinner (app.css) instead of a rotating text glyph. */
function stateGlyph(c: WebCard): HTMLElement {
  return c.spin
    ? h('span', { class: 'glyph spin', attrs: { 'aria-hidden': 'true' } })
    : h('span', { class: 'glyph', text: c.glyph, attrs: { 'aria-hidden': 'true' } });
}

/**
 * Sessions this page opened, with the card's `updatedAt` then: one the daemon still lists as unread (its read mark is a
 * poll behind) shows as read until it changes again.
 */
const readHere = new Map<string, number>();

/** The card's group as this page shows it (`readHere`). */
function groupOf(c: WebCard): WebGroup {
  const at = readHere.get(c.id);
  return c.group === 'unread' && at !== undefined && (c.updatedAt ?? 0) <= at ? 'earlier' : c.group;
}

/** Tells the daemon the page opened (or still shows) `c` as it is now, so it is no longer unread for this user. */
function markRead(c: WebCard): void {
  const at = c.updatedAt ?? 0;
  const was = readHere.get(c.id);
  if (was !== undefined && was >= at) return;
  readHere.set(c.id, at);
  if (c.group !== 'unread') return;
  void api<OkResponse>('POST', `api/sessions/${encodeURIComponent(c.id)}/read`, { at } satisfies ReadRequest);
  notify();
}

/** A card waiting on you this long shows its age prominently (`3d`). */
const STALE_WAIT_MS = 24 * 3600_000;

/** `3d`, `26h`: how long a question has waited, short. */
function shortAge(ms: number): string {
  const hours = Math.floor(ms / 3600_000);
  return hours < 48 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

/** `showFeature`: the folder label shows only when the sessions listed are not all in the same one. */
function cardRow(c: WebCard, showFeature: boolean): HTMLElement {
  const group = groupOf(c);
  const unread = group === 'unread';
  const sub = c.line || c.prompt || '';
  // Under Done, unread and Earlier the heading says it is done, and under Not running that it does not run: the label
  // shows only a state that differs.
  const said = ((group === 'unread' || group === 'earlier') && c.look === 'done') || (group === 'parked' && (c.look === 'parked' || c.look === 'stopped'));
  const label = said ? null : h('span', { class: 'label', text: sentenceCase(c.label) });
  // A question waiting for days is easy to miss among fresh ones: its age stands out (it keeps its place).
  const old = group === 'waiting' && c.updatedAt !== undefined && Date.now() - c.updatedAt >= STALE_WAIT_MS;
  return h(
    'a',
    { class: `card tone-${c.tone}${unread ? ' unread' : ''}`, attrs: { href: sessionHref(c.id), 'data-id': c.id } },
    stateGlyph(c),
    h(
      'span',
      { class: 'body' },
      h(
        'span',
        { class: 'top' },
        unread ? h('span', { class: 'unread-dot', attrs: { role: 'img', 'aria-label': 'Unread' } }) : null,
        h('span', { class: 'title', text: c.title }),
        label,
        old ? h('span', { class: 'ago ago-old', text: shortAge(Date.now() - c.updatedAt!), attrs: { title: c.ago, 'aria-label': `waiting ${c.ago}` } }) : c.ago ? h('span', { class: 'ago', text: c.ago }) : null,
      ),
      sub ? h('span', { class: 'line', text: sub }) : null,
      showFeature && c.feature ? h('span', { class: 'meta' }, h('span', { class: 'feature', text: c.feature })) : null,
    ),
  );
}

// ---- A session's actions (a long press on its card, or … in its header) and End session's confirmation ----

let actionsLayer: Layer | undefined;

/** The actions sheet for `c`: Open (from the list), End session (with a confirmation that says what it does), Cancel. */
function showActions(c: WebCard, inSession: boolean): void {
  const l = (actionsLayer ??= layer('Session actions'));
  if (!l.el.isConnected) shell.el.append(l.el);
  const head = h('div', { class: 'bsheet-head' }, h('h2', { class: 'bsheet-title', text: c.title }), h('p', { class: 'bsheet-sub', text: [sentenceCase(c.label), c.ago].filter(Boolean).join(' · ') }));
  const rows: HTMLElement[] = [];
  if (!inSession) rows.push(sheetButton('Open', () => (l.close(), go(sessionHref(c.id)))));
  if (c.canEnd) rows.push(sheetButton('End session…', () => confirmEnd(c, l), 'danger'));
  else rows.push(h('p', { class: 'bsheet-note', text: c.state === 'parked' ? 'This session is not running.' : 'This session does not run in a tmux session, so it cannot be ended from here.' }));
  rows.push(sheetButton('Cancel', () => l.close(), 'cancel'));
  l.sheet.replaceChildren(head, ...rows);
  l.open();
  (rows[0] as HTMLElement).focus?.({ preventScroll: true });
}

/** What End session does, said before it does it; End ends the session's tmux session (POST api/sessions/<id>/end). */
function confirmEnd(c: WebCard, l: Layer): void {
  const error = h('p', { class: 'bsheet-error', attrs: { role: 'alert' } });
  error.hidden = true;
  const where = c.tmuxSession ? ` (tmux session ${c.tmuxSession})` : '';
  const end = sheetButton('End session', () => void run(), 'danger');
  const cancel = sheetButton('Cancel', () => l.close(), 'cancel');
  l.sheet.replaceChildren(
    h('div', { class: 'bsheet-head' }, h('h2', { class: 'bsheet-title', text: `End “${c.title}”?` })),
    h('p', { class: 'bsheet-text', text: `Claude stops whatever it is doing, and its terminal closes${where}. The conversation stays on disk, so it can be resumed later.` }),
    error,
    end,
    cancel,
  );
  cancel.focus({ preventScroll: true });
  async function run(): Promise<void> {
    end.disabled = true;
    end.textContent = 'Ending…';
    const r = await api<OkResponse>('POST', `api/sessions/${encodeURIComponent(c.id)}/end`, {});
    if (r.error && r.status !== 410) {
      error.textContent = r.error;
      error.hidden = false;
      end.disabled = false;
      end.textContent = 'End session';
      return;
    }
    l.close();
    // Gone from the list at once, and kept out of it until the daemon shows it ended.
    ending.set(c.id, Date.now());
    if (feed.cards) {
      feed.cards = withoutEnding(feed.cards);
      notify();
    }
    if ((location.hash || '#/') === sessionHref(c.id)) go('#/');
  }
}

interface ListView extends View {
  /** Marks the open session's card (the list stays on screen beside it on a wide screen). */
  select(id: string | undefined): void;
  /** Opens the new-task sheet with its prompt box focused. */
  focusPrompt(): void;
  /** The list's scroll, kept while a session shows on a phone (the list is hidden then, which loses it). */
  scroll: { get(): number; set(top: number): void };
}

/**
 * The inbox: who needs you and why, in groups (`GROUPS`), each newest first, with the new-task bar at the bottom. The
 * list never moves under a finger: while one is down on it, new cards wait until it lifts; and when cards change group
 * while the reader is scrolled down, the card at the top of what shows stays where it is.
 */
function listView(): ListView {
  let selected: string | undefined;
  let earlierOpen = false;
  let held = false;
  let heldRender = false;
  const badge = h('span', { attrs: { role: 'status' } });
  const body = h('div', { class: 'content list' });
  const start = composer(() => sheet.close());
  const pick = projectPick();
  // The new-task bar: one line at the bottom, in thumb reach; tapped, it opens the composer as a sheet.
  const barText = h('span', { class: 'newtask-text' });
  const bar = h('button', { class: 'newtask-bar', attrs: { type: 'button', 'aria-haspopup': 'dialog' }, on: { click: () => openSheet() } }, barText);
  // The folder, beside it: tapped, the sheet opens on its folder picker.
  const barFolder = h('button', {
    class: 'newtask-folder',
    attrs: { type: 'button', 'aria-haspopup': 'dialog' },
    on: {
      click: () => {
        sheet.open();
        start.pickFolder();
      },
    },
  });
  const sheet = layer('New task', () => showBar(), 'bsheet-composer');
  const cancel = h('button', { class: 'button bsheet-close', text: 'Cancel', attrs: { type: 'button' }, on: { click: () => sheet.close() } });
  sheet.sheet.append(h('div', { class: 'bsheet-bar' }, h('h2', { class: 'bsheet-title', text: 'New task' }), cancel), start.el);
  const barStatus = h('p', { class: 'newtask-status', attrs: { role: 'status', 'aria-live': 'polite' } });
  barStatus.hidden = true;
  const foot = h('footer', { class: 'list-foot' }, barStatus, h('div', { class: 'newtask-row' }, bar, barFolder));
  const el = h('div', { class: 'view view-list' }, h('header', { class: 'bar' }, h('h1', { class: 'heading', text: 'Claude sessions' }), pick.el, badge), body, foot, sheet.el);

  function openSheet(): void {
    sheet.open();
    start.focus();
  }
  function showBar(): void {
    const d = start.draftText().replace(/\s+/g, ' ').trim();
    barText.textContent = d || `New task in ${start.projectName() || 'this project'}…`;
    barText.classList.toggle('draft', !!d);
    const f = start.folderName();
    barFolder.textContent = f;
    barFolder.hidden = !f;
    barFolder.setAttribute('aria-label', `Folder: ${f}. Pick another`);
    bar.setAttribute('aria-label', d ? `New task: ${d}` : barText.textContent);
    const st = start.status();
    barStatus.textContent = st ?? '';
    barStatus.hidden = !st;
  }
  start.changed(showBar);

  // ---- Not under a finger ----
  body.addEventListener('pointerdown', () => (held = true));
  body.addEventListener('touchstart', () => (held = true), { passive: true });
  const lift = () => {
    if (!held) return;
    held = false;
    if (heldRender) render();
  };
  for (const t of ['pointerup', 'pointercancel', 'touchend', 'touchcancel'] as const) window.addEventListener(t, lift);

  // ---- A long press (or a right click) on a card opens its actions ----
  let press: { timer: number; x: number; y: number; id: string } | undefined;
  let pressed = '';
  const cardOf = (t: EventTarget | null) => (t instanceof Element ? t.closest<HTMLElement>('a.card[data-id]') : null);
  const cancelPress = () => {
    if (press) window.clearTimeout(press.timer);
    press = undefined;
  };
  const openFor = (id: string) => {
    const c = feed.cards?.find((x) => x.id === id);
    if (!c) return;
    pressed = id;
    showActions(c, false);
  };
  body.addEventListener('pointerdown', (e) => {
    const a = cardOf(e.target);
    if (!a || (e.pointerType === 'mouse' && e.button !== 0)) return;
    cancelPress();
    pressed = '';
    const id = a.dataset.id!;
    press = { x: e.clientX, y: e.clientY, id, timer: window.setTimeout(() => (press = undefined, openFor(id)), LONG_PRESS_MS) };
  });
  body.addEventListener('pointermove', (e) => {
    if (press && Math.hypot(e.clientX - press.x, e.clientY - press.y) > LONG_PRESS_SLOP_PX) cancelPress();
  });
  for (const t of ['pointerup', 'pointercancel', 'scroll'] as const) body.addEventListener(t, cancelPress, { passive: true });
  body.addEventListener('contextmenu', (e) => {
    const a = cardOf(e.target);
    if (!a) return;
    e.preventDefault();
    cancelPress();
    if (pressed !== a.dataset.id) openFor(a.dataset.id!);
  });
  // The click a long press ends with does not open the session.
  body.addEventListener(
    'click',
    (e) => {
      const a = cardOf(e.target);
      if (a && pressed && pressed === a.dataset.id) {
        e.preventDefault();
        pressed = '';
      }
    },
    true,
  );

  /** The card at the top of what shows, and how far below the list's top it starts (to keep it there). */
  const anchor = (): { id: string; offset: number } | undefined => {
    const top = body.scrollTop;
    if (top <= 0) return undefined;
    for (const a of body.querySelectorAll<HTMLElement>('a.card[data-id]')) {
      if (a.offsetTop + a.offsetHeight > top) return { id: a.dataset.id!, offset: a.offsetTop - top };
    }
    return undefined;
  };

  function render(): void {
    if (held) {
      heldRender = true;
      return;
    }
    heldRender = false;
    showLink(badge);
    pick.render();
    showBar();
    const cards = feed.cards ? shownCards(feed.cards) : undefined;
    if (!cards) {
      body.replaceChildren(h('p', { class: feed.error ? 'notice error' : 'notice', text: feed.error ?? 'Loading sessions…' }));
      return;
    }
    if (cards.length === 0) {
      const project = projects.list.find((p) => p.root === projectNow());
      const none = project ? `No Claude sessions in ${project.name} yet.` : 'No Claude sessions yet.';
      body.replaceChildren(
        h(
          'div',
          { class: 'empty empty-none' },
          h('p', { text: none }),
          h('p', { class: 'hint', text: 'Start one: tap New task below, say what Claude should do, and Start.' }),
          h('button', { class: 'button primary empty-start', text: 'New task', attrs: { type: 'button' }, on: { click: () => openSheet() } }),
        ),
      );
      return;
    }
    const place = anchor();
    // The folder label only tells sessions apart when they are not all in the same folder.
    const showFeature = new Set(cards.map((c) => c.feature ?? '')).size > 1;
    const byGroup = new Map<WebGroup, WebCard[]>(GROUPS.map((g) => [g.group, []]));
    // A group this page does not know (a newer daemon's) shows under Earlier.
    for (const c of cards) (byGroup.get(groupOf(c)) ?? byGroup.get('earlier')!).push(c);
    // Read here a moment ago, Earlier takes it in its place: newest first.
    byGroup.get('earlier')!.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    const sections: HTMLElement[] = [];
    if (!byGroup.get('waiting')!.length && !byGroup.get('working')!.length && !byGroup.get('unread')!.length) {
      sections.push(h('p', { class: 'all-read', attrs: { role: 'status' }, text: 'Nothing needs you' }));
    }
    for (const { group, title } of GROUPS) {
      const mine = byGroup.get(group)!;
      if (mine.length === 0) continue;
      const folded = group === 'earlier' && !earlierOpen && mine.length > EARLIER_SHOWN + 1;
      const shown = folded ? mine.slice(0, EARLIER_SHOWN) : mine;
      sections.push(
        h(
          'section',
          { class: `group group-${group}`, attrs: { 'data-group': group, 'aria-label': title } },
          h('h2', { class: 'group-title' }, title, h('span', { class: 'count', text: String(mine.length) })),
          h(
            'div',
            { class: 'cards' },
            ...shown.map((c) => {
              const row = cardRow(c, showFeature);
              if (c.id === selected) row.setAttribute('aria-current', 'page');
              return row;
            }),
          ),
          folded
            ? h('button', {
                class: 'button show-more',
                text: `Show ${mine.length - EARLIER_SHOWN} more`,
                attrs: { type: 'button' },
                on: {
                  click: () => {
                    earlierOpen = true;
                    render();
                  },
                },
              })
            : null,
        ),
      );
    }
    body.replaceChildren(...sections);
    if (feed.error) body.prepend(h('p', { class: 'notice error', text: feed.error }));
    if (place) {
      const a = [...body.querySelectorAll<HTMLElement>('a.card[data-id]')].find((x) => x.dataset.id === place.id);
      if (a) body.scrollTop = a.offsetTop - place.offset;
    }
  }
  feed.listeners.add(render);
  projects.listeners.add(render);
  render();
  return {
    el,
    select: (id) => {
      if (id === selected) return;
      selected = id;
      render();
    },
    focusPrompt: () => openSheet(),
    scroll: { get: () => body.scrollTop, set: (top) => (body.scrollTop = top) },
    dispose: () => {
      feed.listeners.delete(render);
      projects.listeners.delete(render);
      for (const t of ['pointerup', 'pointercancel', 'touchend', 'touchcancel'] as const) window.removeEventListener(t, lift);
      start.dispose();
    },
  };
}

type Tab = 'transcript' | 'screen';

const typedNote = (where: string) => `Text is already typed at Claude's prompt (see ${where}). Clear it to send your reply.`;

/** The dialog keys: as many digits as the dialog has numbered rows (3 at least, 9 at most), the arrows, Esc and Enter. */
const dialogKeys = (choices = 3): ReadonlyArray<{ key: WebKey; text: string; label: string; wide?: boolean }> => [
  ...Array.from({ length: Math.min(9, Math.max(3, choices)) }, (_, i) => ({ key: String(i + 1) as WebKey, text: String(i + 1), label: `Option ${i + 1}` })),
  { key: 'Left', text: '←', label: 'Left' },
  { key: 'Up', text: '↑', label: 'Up' },
  { key: 'Down', text: '↓', label: 'Down' },
  { key: 'Right', text: '→', label: 'Right' },
  { key: 'Escape', text: 'Esc', label: 'Escape' },
  { key: 'Enter', text: 'Enter', label: 'Enter', wide: true },
];
/** How long the page waits for a question's or plan's tool call to reach the transcript before it shows the keys. */
const SHEET_WAIT_MS = 4000;
/** How long the keys stand in for a sheet whose answer was refused, before the sheet may come back for the same screen. */
const FAILED_SHEET_MS = 8000;

/** How long ^C (and a Shift+Tab into auto mode) in the Keys tray waits for its second tap. */
const ARMED_MS = 3000;
/** After Shift+Tab, how long the page waits for the screen to show another mode before it says the one it shows. */
const MODE_NOTE_WAIT_MS = 4000;
/** How long the "Mode: …" note stays. */
const MODE_NOTE_MS = 3000;
const CTRL_C_AGAIN = 'Press ^C again to send Ctrl+C.';
/** Rows the reply box grows to before it scrolls. */
const REPLY_ROWS = { min: 1, max: 6 };
/** After this page sends or presses a key, how long the "already typed" notice keeps quiet: the poll can catch the paste before its Enter. */
const OWN_ACTION_QUIET_MS = 4000;
/** When the dock swaps the reply box and the dialog keys, how long taps on the controls just shown are ignored (they were aimed at the old ones). */
const SWAP_GRACE_MS = 300;
/** A queued reply not in the transcript once Claude has been done this long offers Retry and Dismiss (it stays until then). */
const PENDING_IDLE_MS = 15_000;
/** After the reader's last touch, wheel or scroll, how long the page leaves a panel's scroll alone. */
const USER_SCROLL_MS = 1000;
/** How close to its end a panel counts as at the end (pinned again once the reader scrolls there). */
const END_PX = 32;

/** Who handlers on the visible area (composerKit.trackViewport) call: the open session re-pins its transcript. */
const viewportListeners = new Set<() => void>();

/** The draft of a session's reply box: by its tmux pane, which stays when its id changes (tmux:… to its session id, /clear). */
const replyDraftKey = (c: WebCard | undefined, id: string) => (c?.pane ? `pane:${c.tmuxSession ?? ''}:${c.pane}` : `id:${id}`);

/** Whitespace-insensitive text, to find a queued reply in the transcript (where a paste may still be wrapped in its tags). */
const norm = (s: string) => s.replace(/<\/?pasted_content\b[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();

/**
 * What a session's view hands to the one that replaces it when the session's id changes (tmux:… to its session id):
 * whether each panel followed its end, and the tab shown, so a reply that comes in meanwhile is not left below the fold.
 */
let handed: { to: string; pinned: { transcript: boolean; screen: boolean }; tab: Tab } | undefined;

/**
 * A session: the Transcript tab and the Screen tab (the pane, live and read-only while it shows: liveScreen.ts). The
 * dock under them has the reply box (with the `/` menu of what runs in a session and the Keys tray), the answer sheet,
 * or the dialog keys, on either tab. Sends and keys go one after the other, in the order tapped.
 */
function sessionView(id: string): View {
  let card: WebCard | undefined = feed.cards?.find((c) => c.id === id);
  let tab: Tab = 'transcript';
  let dir: string | undefined;
  let infoTimer: number | undefined;
  /** When the `/` commands last came (`COMPOSER_FRESH_MS`). */
  let infoAt = 0;
  let dialog = false;
  let ended = false;
  let lost = false;
  let lostSince = 0;
  let disposed = false;
  let sending = false;
  let timer: number | undefined;
  let turnsShown = false;
  let last: SessionDetail | undefined;
  /** What the notice says now: a load's failure, an action's error (a 409), the typed-text note, or a plain note. */
  let noticeKind: 'load' | 'action' | 'typed' | 'note' | undefined;
  /** For an action's error: the screen's state on the first load after it; a later load with another state clears it. */
  let errorState: string | undefined;
  let typedPolls = 0;
  let quietUntil = 0;
  let swapAt = 0;
  let fingerDown = false;
  let screenWanted = false;
  let draftKey = replyDraftKey(card, id);
  let draftLoaded = false;
  let blurTimer: number | undefined;
  /**
   * Replies Claude Code queued (sent while it worked), until they show in the transcript: by their `msgId` on a turn
   * when the daemon matches sends (`pendingSends`), else by counting the user turns with their text (`seen` before).
   * `confirmed`: the daemon lists it as typed and not in the transcript yet.
   */
  let pending: Array<{ text: string; seen: number; idleSince?: number; msgId?: string; confirmed?: boolean }> = [];
  let pendingKey = '';
  const TYPED_NOTE = typedNote('Screen');
  /** Claude's permission mode as the screen last showed it, and a Shift+Tab waiting to say the mode it gave. */
  let mode: ClaudeMode | undefined;
  let defaultReads = 0;
  /** The context percentage Claude's status line last showed. */
  let contextPct: number | undefined;
  let modeAsked: { from: ClaudeMode | undefined; at: number } | undefined;
  let modeNoteTimer: number | undefined;
  const modeChip = h('span', { class: 'mode-chip', attrs: { 'aria-label': 'Permission mode' } });
  modeChip.hidden = true;
  // The model, effort and context the session runs with, when its transcript or screen tell.
  const metaLine = h('span', { class: 'session-meta' });
  metaLine.hidden = true;
  const more = h('button', {
    class: 'button more',
    text: '…',
    attrs: { type: 'button', 'aria-label': 'Session actions', 'aria-haspopup': 'dialog' },
    on: { click: () => card && showActions(card, true) },
  });

  const title = h('h1', { class: 'heading title', text: card?.title ?? 'Session' });
  const state = h('span', { class: 'state' });
  const tabButtons = {
    transcript: h('button', { class: 'tab', text: 'Transcript', attrs: { type: 'button', role: 'tab' }, on: { click: () => pick('transcript') } }),
    screen: h(
      'button',
      { class: 'tab', attrs: { type: 'button', role: 'tab', 'aria-label': 'Screen' }, on: { click: () => pick('screen') } },
      h('span', { text: 'Screen' }),
      h('span', { class: 'live-dot', attrs: { 'aria-hidden': 'true', hidden: '' } }),
    ),
  };
  const turns = h('ol', { class: 'turns' });
  const turnList = new TurnList(turns);
  const pendingList = h('ol', { class: 'turns turns-pending', attrs: { 'aria-label': 'Queued replies' } });
  pendingList.hidden = true;
  // The status strip over the reply box while Claude works: the tool under way (`Bash · wc -l src/*.js`), how long the
  // turn has run and its step; tapped, it lists the turn's steps. Without a known tool, Claude's spinner (`Cogitating…`).
  let progress: WorkProgress | undefined;
  let progressAt = 0;
  let working = false;
  let stepsKey = '';
  const stripWhat = h('span', { class: 'strip-what' });
  const stripMeta = h('span', { class: 'strip-meta' });
  const stepList = h('ol', { class: 'strip-steps', attrs: { id: 'work-steps', 'aria-label': "This turn's steps" } });
  stepList.hidden = true;
  const stripLine = h(
    'button',
    {
      class: 'strip-line',
      attrs: { type: 'button', 'aria-expanded': 'false', 'aria-controls': 'work-steps', 'aria-label': 'Claude is working: show steps' },
      on: { click: () => expandSteps(stepList.hidden) },
    },
    h('span', { class: 'glyph spin', attrs: { 'aria-hidden': 'true' } }),
    h('span', { class: 'strip-text', attrs: { 'aria-hidden': 'true' } }, stripWhat, stripMeta),
    h('span', { class: 'strip-chevron', text: '⌃', attrs: { 'aria-hidden': 'true' } }),
  );
  keepFocus(stripLine);
  // What a screen reader hears: the tool and step when they change, not the time ticking on.
  const stripSaid = h('span', { class: 'sr-only', attrs: { 'aria-live': 'polite' } });
  const strip = h('div', { class: 'strip' }, stepList, stripLine, stripSaid);
  strip.hidden = true;
  const expandSteps = (open: boolean) => {
    stepList.hidden = !open;
    stripLine.setAttribute('aria-expanded', String(open));
    strip.classList.toggle('open', open);
    repin();
  };
  const STEP_MARK = { running: '', done: '✓', error: '✗' } as const;
  const showProgress = () => {
    if (!working) return;
    const w = workStrip({ turns: last?.turns ?? [], line: card?.line, progress, since: (Date.now() - progressAt) / 1000, dir, turnStartedAt: card?.turnStartedAt, queued: pending.length > 0 });
    stripWhat.textContent = w.what;
    const said = w.tool ? `${w.what}${w.meta.match(/step \d+/) ? `, ${w.meta.match(/step \d+/)![0]}` : ''}` : 'Claude is working';
    if (stripSaid.textContent !== said) stripSaid.textContent = said;
    stripMeta.textContent = w.meta;
    strip.classList.toggle('strip-tool', w.tool);
    const sk = JSON.stringify(w.steps);
    if (sk === stepsKey) return;
    stepsKey = sk;
    stepList.replaceChildren(
      ...(w.steps.length
        ? w.steps.map((st) =>
            h(
              'li',
              { class: `strip-step step-${st.state}` },
              st.state === 'running'
                ? h('span', { class: 'glyph spin', attrs: { role: 'img', 'aria-label': 'running' } })
                : h('span', { class: 'step-mark', text: STEP_MARK[st.state], attrs: { role: 'img', 'aria-label': st.state === 'error' ? 'failed' : 'done' } }),
              h('span', { class: 'step-name', text: st.name }),
              h('span', { class: 'step-arg', text: st.arg }),
            ),
          )
        : [h('li', { class: 'strip-step strip-none', text: 'No tools run yet in this turn.' })]),
    );
  };
  const progressTimer = window.setInterval(() => {
    if (working) showProgress();
  }, 1000);
  // A plan to approve shows here, in place of the transcript, while its sheet is open.
  const planPanel = h('section', { class: 'panel plan', attrs: { role: 'tabpanel', 'aria-label': "Claude's plan" } });
  planPanel.hidden = true;
  const panels = {
    transcript: h('section', { class: 'panel transcript', attrs: { role: 'tabpanel' } }, turns, pendingList),
    screen: h('section', { class: 'panel screen', attrs: { role: 'tabpanel', 'aria-label': 'Screen' } }),
  };
  // The Screen tab: the pane as a real terminal while it shows and the page is visible (the dot on its tab says so),
  // with the terminal box under it in the dock.
  const screen = liveScreen(id, {
    liveChanged: (on) => {
      const dot = tabButtons.screen.querySelector<HTMLElement>('.live-dot');
      if (dot) dot.hidden = !on;
      tabButtons.screen.setAttribute('aria-label', on ? 'Screen, live' : 'Screen');
    },
    failed: (message) => say(message, 'action'),
  });
  const termBox = termInput({ send: (ops) => screen.send(ops) });
  termBox.el.hidden = true;
  // A tap on the terminal brings up the keyboard for the box.
  panels.screen.addEventListener('click', () => {
    if (!termBox.el.hidden && !window.getSelection()?.toString()) termBox.focus();
  });
  panels.screen.append(screen.paused, screen.note, screen.el);
  screen.zoom.hidden = true;
  // New turns while the reader is up the transcript: a pill to jump to the end, instead of moving them there.
  const newPill = h('button', { class: 'button new-pill', text: '↓ New messages', attrs: { type: 'button' }, on: { click: () => toEnd('transcript') } });
  newPill.hidden = true;
  keepFocus(newPill);

  // ---- Scrolling: a panel follows its end while pinned. The reader unpins it by scrolling up, and pins it again by
  // reaching the end. The page never scrolls a panel while a finger or the mouse is down on it, or within
  // USER_SCROLL_MS of the reader's last touch, wheel or scroll: it catches up after. ----
  const pinned = { transcript: true, screen: true };
  const from = handed?.to === id ? handed : undefined;
  handed = undefined;
  if (from) Object.assign(pinned, from.pinned);
  const lastTop = { transcript: 0, screen: 0 };
  const touch = { down: false, at: 0 };
  let repinTimer: number | undefined;
  const userBusy = () => touch.down || Date.now() - touch.at < USER_SCROLL_MS;
  const atEnd = (box: HTMLElement) => box.scrollHeight - box.scrollTop - box.clientHeight < END_PX;
  const touched = () => (touch.at = Date.now());
  for (const k of ['transcript', 'screen'] as const) {
    const box = panels[k];
    const down = () => {
      touch.down = true;
      touched();
    };
    box.addEventListener('pointerdown', down);
    box.addEventListener('touchstart', down, { passive: true });
    box.addEventListener('wheel', touched, { passive: true });
    box.addEventListener('touchmove', touched, { passive: true });
    box.addEventListener('keydown', touched);
    box.addEventListener('scroll', () => {
      const top = box.scrollTop;
      if (userBusy()) {
        touched();
        if (top < lastTop[k] - 1) pinned[k] = false;
        else if (atEnd(box)) pinned[k] = true;
      }
      lastTop[k] = top;
      if (k === 'transcript' && atEnd(box)) newPill.hidden = true;
    });
  }
  const lifted = () => {
    if (!touch.down) return;
    touch.down = false;
    touched();
  };
  const noticeText = h('span', { class: 'notice-text' });
  const clearTyped = h('button', { class: 'button notice-action', text: "Clear Claude's prompt", attrs: { type: 'button' }, on: { click: () => void key('clear') } });
  clearTyped.hidden = true;
  keepFocus(clearTyped);
  // Over the end of the transcript, so it never pushes the dock or the transcript about.
  const notice = h('div', { class: 'notice dock-notice', attrs: { 'aria-live': 'polite' } }, noticeText, clearTyped);
  notice.hidden = true;

  const text = h('textarea', {
    class: 'reply-text',
    attrs: {
      rows: String(REPLY_ROWS.min),
      placeholder: 'Reply to Claude, / for commands',
      'aria-label': 'Reply',
      autocomplete: 'off',
      autocapitalize: 'sentences',
      role: 'combobox',
      'aria-expanded': 'false',
    },
    on: {
      input: () => {
        fit();
        tools.update();
        keepDraft(draftKey, { text: text.value });
      },
      click: () => tools.update(),
      keyup: (e) => {
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Home' || e.key === 'End') tools.update();
      },
      focus: () => {
        window.clearTimeout(blurTimer);
        keepDraft(draftKey, { text: text.value, focused: true });
        // The view is as tall as the visible area: the page itself has nothing to scroll (iOS scrolls it to the box).
        window.setTimeout(() => window.scrollTo?.(0, 0), 0);
      },
      blur: () => {
        // The menu closes once the tap that took the focus has landed (it would move what is under the finger).
        afterTap(() => {
          if (document.activeElement !== text) tools.close();
        });
        // Left for good (not for another page: dispose keeps it): the box no longer takes the focus when shown again.
        window.clearTimeout(blurTimer);
        blurTimer = window.setTimeout(() => {
          if (!disposed && document.activeElement !== text) keepDraft(draftKey, { text: text.value, focused: false });
        }, 600);
      },
      keydown: (e) => {
        if (tools.key(e)) return;
        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
          e.preventDefault();
          void send();
        }
      },
    },
  });
  const tools = promptTools(text, {
    run: () => void send(),
    changed: () => fit(),
    rows: replyMenu,
    pills: false,
    id: 'reply-slash',
    // A command that takes an argument is filled in, not sent: say what it takes.
    needs: (r) => say(`${r.label} takes ${r.hint}: type it after the command, then Send.`, 'note'),
    // The menu opened: ask for the commands again if they may be stale (a plugin installed since).
    opened: () => {
      if (Date.now() - infoAt > COMPOSER_FRESH_MS) void loadInfo();
    },
  });
  const sendButton = h('button', { class: 'button primary send', text: 'Send', attrs: { type: 'submit' } });
  keepFocus(sendButton);
  const interrupt = h(
    'button',
    { class: 'button interrupt', attrs: { type: 'button', 'data-key': 'Escape', 'aria-label': 'Interrupt (Esc)', hidden: '' }, on: { click: () => void key('Escape') } },
    h('span', { class: 'key-cap', text: 'Esc' }),
    h('span', { class: 'key-sub', text: 'Interrupt' }),
  );
  keepFocus(interrupt);
  // The Keys tray: the keys a phone keyboard lacks, for what shows on the Screen tab (a menu, a picker, Claude's
  // prompt). Taps keep the keyboard as it is and go in the order tapped; Ctrl+C asks for a second tap.
  const trayToggle = h('button', {
    class: 'button keys-toggle',
    text: 'Keys',
    attrs: { type: 'button', 'aria-expanded': 'false', 'aria-controls': 'key-tray' },
    on: { click: () => openTray(tray.hidden) },
  });
  keepFocus(trayToggle);
  // Ctrl+C, and Shift+Tab when the next mode would be auto mode, ask for a second tap.
  let armed: { key: WebKey; btn: HTMLElement; label: string; note: string; timer: number } | undefined;
  const trayKey = (k: WebKey, text: string, label: string, onTap: () => void = () => void key(k, true)) =>
    h('button', { class: `button tray-key${k === 'clear' ? ' tray-clear' : ''}`, text, attrs: { type: 'button', 'data-key': k, 'aria-label': label }, on: { click: onTap } });
  const ctrlC = trayKey('C-c', '^C', 'Ctrl+C', () => armOrSend(ctrlC, 'C-c', 'Ctrl+C', CTRL_C_AGAIN, () => void key('C-c', true)));
  const shiftTab = trayKey('BTab', '⇧Tab', 'Shift+Tab', () => {
    if (!nextModeRisky(mode)) return void shiftTabNow();
    const note = mode === undefined ? 'Tap ⇧Tab again: it may turn on auto mode.' : 'Tap ⇧Tab again to turn on auto mode.';
    armOrSend(shiftTab, 'BTab', 'Shift+Tab', note, () => void shiftTabNow());
  });
  // One row, the most used first, each key a full tap wide (44 px); narrower than the row, it scrolls sideways.
  const trayKeys = h(
    'div',
    { class: 'key-tray-keys' },
    trayKey('Escape', 'Esc', 'Escape'),
    trayKey('Up', '↑', 'Up'),
    trayKey('Down', '↓', 'Down'),
    trayKey('Tab', 'Tab', 'Tab'),
    shiftTab,
    ctrlC,
    trayKey('Left', '←', 'Left'),
    trayKey('Right', '→', 'Right'),
    trayKey('clear', 'Clear', "Clear Claude's prompt"),
  );
  // What a key waiting for its second tap asks, said in the tray itself: a notice over the screen's end would cover
  // Claude's prompt line, which is what the reader checks before tapping again.
  const trayHint = h('p', { class: 'tray-hint', attrs: { role: 'status', 'aria-live': 'polite' } });
  trayHint.hidden = true;
  const tray = h('div', { class: 'key-tray', attrs: { id: 'key-tray', role: 'group', 'aria-label': 'Keys' } }, trayHint, trayKeys);
  tray.hidden = true;
  for (const b of tray.querySelectorAll<HTMLElement>('button')) keepFocus(b);
  function openTray(open: boolean): void {
    tray.hidden = !open;
    trayToggle.setAttribute('aria-expanded', String(open));
    trayToggle.classList.toggle('on', open);
    if (!open) disarm();
    repin();
  }
  function disarm(): void {
    if (!armed) return;
    const a = armed;
    armed = undefined;
    window.clearTimeout(a.timer);
    a.btn.classList.remove('armed');
    a.btn.setAttribute('aria-label', a.label);
    trayHint.textContent = '';
    trayHint.hidden = true;
    repin();
  }
  /** The first tap arms `k` and says `note`; a second one within ARMED_MS runs `send`. */
  function armOrSend(btn: HTMLElement, k: WebKey, label: string, note: string, send: () => void): void {
    if (armed?.key === k) {
      disarm();
      return send();
    }
    disarm();
    btn.classList.add('armed');
    btn.setAttribute('aria-label', note);
    trayHint.textContent = note;
    trayHint.hidden = false;
    repin();
    armed = { key: k, btn, label, note, timer: window.setTimeout(disarm, ARMED_MS) };
  }
  /** Shift+Tab, then the mode it gave, once the screen shows it. */
  async function shiftTabNow(): Promise<void> {
    modeAsked = { from: mode, at: Date.now() };
    await key('BTab', true);
  }
  const reply = h(
    'form',
    {
      class: 'reply',
      on: {
        submit: (e) => {
          e.preventDefault();
          void send();
        },
      },
    },
    text,
    tools.menu,
    tray,
    h('div', { class: 'reply-actions' }, tools.bar, trayToggle, interrupt, sendButton),
  );
  const keys = h('div', { class: 'keys', attrs: { role: 'group', 'aria-label': 'Answer the dialog' } });
  let keyCount = -1;
  /** The keys for a dialog with `choices` numbered rows (drawn again only when that changes). */
  const drawKeys = (choices?: number) => {
    const ks = dialogKeys(choices);
    if (ks.length === keyCount) return;
    keyCount = ks.length;
    keys.replaceChildren(
      ...ks.map((k) =>
        h('button', {
          class: `button key${k.wide ? ' wide' : ''}${['Up', 'Down', 'Left', 'Right'].includes(k.key) ? ' arrow' : ''}`,
          text: k.text,
          attrs: { type: 'button', 'data-key': k.key, 'aria-label': k.label },
          on: { click: () => void key(k.key) },
        }),
      ),
      showScreen,
    );
  };
  // The dialog keys are what is left when the sheet cannot answer: the Screen tab shows what they answer.
  const showScreen = h('button', { class: 'button show-screen', text: 'Show screen', attrs: { type: 'button' }, on: { click: () => pick('screen') } });
  drawKeys();
  // The answer sheet (sheet.ts): an open question or dialog as choices to tap, in place of the keys.
  const sheetBox = h('div', { class: 'sheet-box' });
  sheetBox.hidden = true;
  let sheetKey = '';
  /** A sheet whose answer was refused (409): the keys and the Screen tab take over for that question or dialog. */
  let failedSheet = '';
  let failedAt = 0;
  /** A sheet someone else answered first (409 `answered`): hidden until the screen shows another one. */
  let answeredSheet = '';
  /** A wait sheet (the tool call not in the transcript yet) and since when it shows. */
  let waiting = { key: '', since: 0 };
  let planShown = false;
  const endedBox = h('div', { class: 'ended', attrs: { role: 'status' } });
  endedBox.hidden = true;
  const talk = h('div', { class: 'dock-talk' }, reply, keys, sheetBox, termBox.el);
  const dock = h('footer', { class: 'dock' }, notice, strip, talk, endedBox);
  keys.hidden = true;
  // A tap aimed at the controls the dock just replaced lands on the new ones: ignore it.
  dock.addEventListener(
    'click',
    (e) => {
      if (Date.now() - swapAt >= SWAP_GRACE_MS) return;
      const t = e.target as Node;
      if (keys.contains(t) || reply.contains(t) || sheetBox.contains(t)) {
        e.preventDefault();
        e.stopPropagation();
      }
    },
    true,
  );

  const el = h(
    'div',
    { class: 'view view-session' },
    h(
      'header',
      { class: 'bar' },
      h('a', { class: 'back', text: 'Sessions', attrs: { href: '#/', 'aria-label': 'Back to sessions' } }),
      h('div', { class: 'titles' }, title, h('div', { class: 'title-sub' }, state, modeChip, metaLine)),
      more,
    ),
    // A− and A+ sit at the tab bar's end, beside the tabs, so they never cover the screen's text.
    h('div', { class: 'tab-bar' }, h('nav', { class: 'tabs', attrs: { role: 'tablist' } }, tabButtons.transcript, tabButtons.screen), screen.zoom),
    h('div', { class: 'content panels' }, panels.transcript, planPanel, panels.screen, newPill),
    dock,
  );
  // A dialog that opens while a finger is down does not switch the tab under it: it switches once the finger lifts.
  const fingerUp = () => {
    fingerDown = false;
    if (screenWanted && !disposed) {
      screenWanted = false;
      if (dialog && !sheetKey) pick('screen');
    }
  };
  el.addEventListener('pointerdown', () => (fingerDown = true));
  window.addEventListener('pointerup', fingerUp);
  window.addEventListener('pointercancel', fingerUp);
  for (const t of ['pointerup', 'pointercancel', 'touchend', 'touchcancel'] as const) window.addEventListener(t, lifted);

  // Pinned to the end, a panel stays there when its size changes: the keyboard opens or closes, the reply box grows, the phone turns.
  // Not under the reader's finger: then once they let go.
  function repin(): void {
    window.clearTimeout(repinTimer);
    for (const k of ['transcript', 'screen'] as const) {
      if (!pinned[k] || panels[k].hidden) continue;
      if (userBusy()) repinTimer = window.setTimeout(repin, USER_SCROLL_MS);
      else scrollToEnd(panels[k]);
    }
  }
  /** The reader asked for the end (the pill, a send, the Screen tab): it goes there and stays. */
  function toEnd(k: 'transcript' | 'screen'): void {
    pinned[k] = true;
    scrollToEnd(panels[k]);
    if (k === 'transcript') newPill.hidden = true;
  }
  viewportListeners.add(repin);
  const resized =
    typeof ResizeObserver === 'undefined'
      ? undefined
      : new ResizeObserver(() => {
          screen.refit();
          repin();
        });
  resized?.observe(panels.transcript);
  resized?.observe(panels.screen);

  function fit(): void {
    growRows(text, REPLY_ROWS.min, REPLY_ROWS.max);
    repin();
  }

  function say(message: string | undefined, kind: typeof noticeKind = 'action', error = kind === 'action' || kind === 'load'): void {
    noticeText.textContent = message ?? '';
    notice.hidden = !message;
    noticeKind = message ? kind : undefined;
    notice.classList.toggle('error', !!message && error);
    clearTyped.hidden = kind !== 'typed' || !message;
    if (kind === 'action') errorState = undefined;
  }

  function pick(t: Tab): void {
    tab = t;
    for (const k of ['transcript', 'screen'] as const) {
      panels[k].hidden = k !== t || (k === 'transcript' && planShown);
      tabButtons[k].setAttribute('aria-selected', String(k === t));
    }
    planPanel.hidden = !(t === 'transcript' && planShown);
    tabButtons.transcript.textContent = planShown ? 'Plan' : 'Transcript';
    screen.zoom.hidden = t !== 'screen';
    showLive();
    if (!ended) showDock();
    if (t === 'screen') toEnd('screen');
    if (t !== 'transcript') newPill.hidden = true;
  }

  /** The screen is live only while its tab shows, the page is visible and the session runs. */
  function showLive(): void {
    screen.setActive(!disposed && !ended && tab === 'screen' && document.visibilityState !== 'hidden');
  }

  /** What the reply box's `/` menu offers: the commands of the session's folder, asked for again while the CLI lists them. */
  async function loadInfo(tries = 0): Promise<void> {
    window.clearTimeout(infoTimer);
    if (!dir || disposed) return;
    const asked = dir;
    const r = await api<ComposerResponse>('GET', `api/composer?dir=${encodeURIComponent(asked)}`);
    if (disposed || dir !== asked || !r.data) return;
    infoAt = Date.now();
    tools.setInfo(r.data);
    if (r.data.listing && tries < COMPOSER_RETRIES) infoTimer = window.setTimeout(() => void loadInfo(tries + 1), COMPOSER_RETRY_MS);
  }

  /** The draft, once the session's pane is known (its id may change, its pane does not); the focus too, when the box had it. */
  function restoreDraft(): void {
    const key = replyDraftKey(card, id);
    if (key !== draftKey) {
      // Typed before the pane was known: kept under the pane from now on.
      if (text.value) keepDraft(key, { text: text.value });
      keepDraft(draftKey, { text: '', focused: false });
      draftKey = key;
    }
    if (draftLoaded || !card?.pane) return;
    draftLoaded = true;
    const d = draft(draftKey);
    if (d?.text && !text.value) {
      text.value = d.text;
      fit();
    }
    // The focus is not given back: on a phone it would raise the keyboard over what the user came back to read.
  }

  function showCard(c: WebCard): void {
    card = c;
    title.textContent = c.title;
    showBadge();
    restoreDraft();
    // Read while it shows (not in a background tab): a turn that ends while you watch it is no news.
    if (document.visibilityState !== 'hidden') markRead(c);
  }

  /**
   * `Opus 5.5 · medium · 12% context`, as far as it is known. The percentage shows only with Claude's status line (a
   * dialog hides it): the last one shown stays, rather than the line flickering between it and the token count.
   */
  function showMeta(d: SessionDetail): void {
    const m = d.meta;
    if (m?.contextPct !== undefined) contextPct = m.contextPct;
    const context = contextPct !== undefined ? `${contextPct}% context` : m?.contextTokens ? `${formatTokens(m.contextTokens)} context` : '';
    const text = [m?.model, m?.effort, context].filter(Boolean).join(' · ');
    metaLine.textContent = text;
    metaLine.hidden = !text;
  }

  /** The session's state; one without hooks that the screen shows working says so, as the strip does (isWorking). */
  function showBadge(): void {
    if (!card) return;
    // Starting up, the state settles (No status, Ready, Working): Starting… until a hook says what Claude does.
    const look = !card.starting && card.state === 'unknown' && isWorking() ? { ...card, label: 'WORKING', tone: 'blue' as const, spin: true } : card;
    state.className = `state tone-${look.tone}`;
    state.replaceChildren(stateGlyph(look), h('span', { class: 'state-text', text: sentenceCase(look.label) }));
  }

  function scrollToEnd(box: HTMLElement): void {
    box.scrollTop = box.scrollHeight;
    lastTop[box === panels.transcript ? 'transcript' : 'screen'] = box.scrollTop;
  }

  /** The first turn the reader sees, and how far below the panel's top it starts (negative: it starts above). */
  function anchor(): { key: string; offset: number } | undefined {
    const top = panels.transcript.scrollTop;
    for (const el of turnList.elements) {
      if (el.offsetTop + el.offsetHeight <= top) continue;
      const key = turnList.keyOf(el);
      return key ? { key, offset: el.offsetTop - top } : undefined;
    }
    return undefined;
  }

  /** Whether Claude works, by the latest card (the feed's or the detail's): the badge says the same. */
  function isWorking(): boolean {
    return card?.state === 'working' || (card?.state === 'unknown' && !!last?.prompt.working);
  }

  /** The strip and Esc (interrupt) as the latest card says: shown while Claude works, the step list folded when a turn ends. */
  function showWork(): void {
    const now = isWorking();
    if (!now && working) expandSteps(false);
    working = now;
    showBadge();
    strip.hidden = !now;
    interrupt.hidden = !now;
    if (now) showProgress();
  }

  /**
   * A card from the feed or the detail: the newer one counts (by its hook record's time), so the badge and the strip
   * never disagree when one source is a poll behind the other.
   */
  function takeCard(c: WebCard): boolean {
    if (card && card.id === c.id && (c.updatedAt ?? 0) < (card.updatedAt ?? 0)) return false;
    showCard(c);
    return true;
  }

  /** The queued replies not yet in the transcript, under its last turn. */
  function showPending(d: SessionDetail, isWorking: boolean): void {
    const now = Date.now();
    const count = (t: string) => d.turns.filter((x) => x.kind === 'user' && norm(x.text) === t).length;
    pending = pending.filter((p) => {
      const listed = !!p.msgId && !!d.pendingSends?.some((x) => x.msgId === p.msgId);
      if (p.msgId && d.turns.some((x) => x.msgId === p.msgId)) return false;
      p.confirmed = listed;
      // Neither on a turn nor listed (an older daemon, one that just restarted, or a turn matched long ago): by count.
      if (!listed && count(norm(p.text)) > p.seen) return false;
      if (isWorking) p.idleSince = undefined;
      else p.idleSince ??= now;
      return true;
    });
    // Drawn again only when what it shows changes, so a tap on Retry or Dismiss is not lost to a redraw.
    const stale = (p: (typeof pending)[number]) => p.idleSince !== undefined && now - p.idleSince >= PENDING_IDLE_MS;
    const key = JSON.stringify(pending.map((p) => [p.text, stale(p), !!p.confirmed]));
    if (key === pendingKey) return;
    pendingKey = key;
    pendingList.replaceChildren(
      ...pending.map((p) =>
        h(
          'li',
          { class: 'turn turn-user turn-pending', attrs: { 'data-kind': 'pending', 'aria-label': 'Queued reply', ...(p.confirmed ? { 'data-confirmed': 'true' } : {}) } },
          h('span', { class: 'turn-mark', text: '>', attrs: { 'aria-hidden': 'true' } }),
          h(
            'div',
            { class: 'turn-body' },
            h('span', { class: 'pending-text', text: p.text }),
            stale(p)
              ? h(
                  'span',
                  { class: 'pending-note pending-stale' },
                  h('span', { text: 'Claude is done but this has not shown up yet.' }),
                  h('button', { class: 'button pending-retry', text: 'Retry', attrs: { type: 'button' }, on: { click: () => void retryPending(p) } }),
                  h('button', { class: 'button pending-dismiss', text: 'Dismiss', attrs: { type: 'button' }, on: { click: () => dismissPending(p) } }),
                )
              : h('span', { class: 'pending-note', text: 'Queued · sends when Claude is done' }),
          ),
        ),
      ),
    );
    pendingList.hidden = pending.length === 0;
  }

  function dismissPending(p: (typeof pending)[number]): void {
    pending = pending.filter((x) => x !== p);
    if (last) showPending(last, false);
  }

  /** Sends a queued reply that never showed up again (it is dropped from the list; a new bubble shows if it is queued again). */
  async function retryPending(p: (typeof pending)[number]): Promise<void> {
    dismissPending(p);
    const body: SendRequest = { text: p.text };
    const msgId = newMsgId();
    const r = await queued(() => post<OkResponse>('send', body, msgId));
    if (!r || r.error || disposed) return;
    if (r.data?.queued) {
      const t = norm(p.text);
      pending.push({ text: p.text, seen: (last?.turns ?? []).filter((x) => x.kind === 'user' && norm(x.text) === t).length, msgId });
      if (last) showPending(last, true);
    }
  }

  /** The screen's state as the notices care about it: an action's error goes once it changes. */
  const stateOf = (d: SessionDetail) => JSON.stringify([d.prompt.empty, d.prompt.dialog, d.prompt.working, d.prompt.inMode, d.card.state]);

  function showDetail(d: SessionDetail): void {
    last = d;
    takeCard(d.card);
    if (d.dir && d.dir !== dir) {
      dir = d.dir;
      void loadInfo();
    }
    progress = d.progress;
    progressAt = Date.now();
    showMode(d.mode);
    showMeta(d);
    // The hooks know when a turn ends; the spinner on screen is only a fallback for sessions without hooks.
    const busy = isWorking();
    const pendingBefore = pending.length;
    showPending(d, busy);
    const box = panels.transcript;
    // Where the reader is, kept while turns above change (not under their finger, where the browser keeps it).
    const place = turnsShown && !pinned.transcript && !userBusy() ? anchor() : undefined;
    const view = box.getBoundingClientRect();
    const { changed } = turnList.update(d.turns, d.dir, {
      shown: (el) => {
        const r = el.getBoundingClientRect();
        return r.bottom >= view.top && r.top <= view.bottom;
      },
      // The oldest turns go only off screen above the reader, who is kept in place (the anchor), or at the end.
      trimmable: (els) => (pinned.transcript && !userBusy()) || (!!place && els.every((el) => el.offsetTop + el.offsetHeight <= box.scrollTop)),
    });
    if (place) {
      const el = turnList.elOf(place.key);
      const want = el ? el.offsetTop - place.offset : box.scrollTop;
      if (Math.abs(box.scrollTop - want) >= 1) {
        box.scrollTop = want;
        lastTop.transcript = box.scrollTop;
      }
    }
    const first = !turnsShown;
    turnsShown = true;
    showWork();
    if (first) toEnd('transcript');
    else if (changed || pending.length !== pendingBefore) {
      if (pinned.transcript) repin();
      else if (changed && tab === 'transcript') newPill.hidden = false;
    }
    const open = d.prompt.dialog;
    // A refused sheet gives way to the keys until the screen shows something else, or for FAILED_SHEET_MS.
    if (failedSheet && (d.sheet?.key !== failedSheet || Date.now() - failedAt > FAILED_SHEET_MS)) failedSheet = '';
    // One answered elsewhere stays hidden while the screen still shows it (the dialog is about to close).
    if (answeredSheet && d.sheet?.key !== answeredSheet) answeredSheet = '';
    const hiddenAnswered = !!answeredSheet && d.sheet?.key === answeredSheet;
    let sheet = open && !ended && d.sheet && d.sheet.key !== failedSheet && !hiddenAnswered ? d.sheet : undefined;
    // Waiting for the tool call: a quiet placeholder (no keys to tap by mistake) for up to SHEET_WAIT_MS, then the keys.
    if (sheet?.kind === 'wait') {
      if (waiting.key !== sheet.key) waiting = { key: sheet.key, since: Date.now() };
      if (Date.now() - waiting.since > SHEET_WAIT_MS) sheet = undefined;
      else window.setTimeout(() => void load(), SHEET_WAIT_MS + 100);
    }
    drawKeys(d.choices);
    const sheetChanged = (sheet?.key ?? '') !== sheetKey;
    if (sheetChanged) setSheet(sheet);
    // The Screen tab shows a dialog the sheet cannot answer (not under a finger: once it lifts). A sheet answers on
    // either tab; a plan to approve brings the Transcript tab back, where the plan shows.
    if (open && !sheet && !hiddenAnswered && !card?.starting && (!dialog || sheetChanged)) {
      if (fingerDown) screenWanted = true;
      else pick('screen');
    } else if (sheet && sheetChanged && planShown && !fingerDown) pick('transcript');
    if (open !== dialog || reply.hidden !== open || sheetChanged) {
      // The controls just shown are dimmed while they ignore taps (meant for the ones they replaced).
      swapAt = Date.now();
      talk.classList.add('settling');
      window.setTimeout(() => talk.classList.remove('settling'), SWAP_GRACE_MS);
    }
    dialog = open;
    termBox.setDialog(open ? (d.choices ?? 3) : undefined);
    showDock();
    if (open) tools.close();
    const canSend = card?.canSend ?? d.card.canSend;
    text.disabled = !canSend;
    termBox.setEnabled(canSend);
    sendButton.disabled = sending || !canSend;
    if (!canSend) say('This session has no terminal to type into.', 'note');
    else {
      // Text already typed at Claude's prompt (not a dialog): a reply is refused until it is cleared, so say why up front.
      // Not right after this page's own send or key (a poll can catch the paste before its Enter, or a picker before it
      // counts as a dialog), and only when two polls in a row see it.
      const typed = tab !== 'screen' && !open && !d.prompt.empty && !d.prompt.inMode && !d.prompt.exited && !card?.starting;
      typedPolls = typed ? typedPolls + 1 : 0;
      const showTyped = typed && typedPolls >= 2 && Date.now() >= quietUntil;
      if (showTyped && noticeKind !== 'action') say(TYPED_NOTE, 'typed');
      else if (!showTyped && noticeKind === 'typed') say(undefined);
    }
    // An action's error (a 409) stays while the session is as it was then, and goes once it changes.
    if (noticeKind === 'action') {
      const now = stateOf(d);
      if (errorState === undefined) errorState = now;
      else if (errorState !== now) say(undefined);
    }
  }

  /** The mode chip, and after a Shift+Tab the mode it gave (or, when the screen still shows the old one after a while, that one). */
  function showMode(now: ClaudeMode | undefined): void {
    if (!now) return;
    // The default mode reads as "no mode named": once another showed, it takes two reads in a row (not a frame mid-turn).
    defaultReads = now === 'default' ? defaultReads + 1 : 0;
    if (now === 'default' && mode !== undefined && mode !== 'default' && defaultReads < 2) return;
    mode = now;
    modeChip.hidden = false;
    modeChip.textContent = MODE_NAMES[now];
    modeChip.className = `mode-chip mode-${now}`;
    if (!modeAsked || (now === modeAsked.from && Date.now() - modeAsked.at < MODE_NOTE_WAIT_MS)) return;
    modeAsked = undefined;
    const note = `Mode: ${MODE_NAMES[now]}`;
    say(note, 'note');
    window.clearTimeout(modeNoteTimer);
    modeNoteTimer = window.setTimeout(() => {
      if (noticeKind === 'note' && noticeText.textContent === note) say(undefined);
    }, MODE_NOTE_MS);
  }

  /** The dock for the dialog as it is now: the reply box, or the sheet, or (without one) the dialog keys. */
  function showDock(): void {
    // On the Screen tab the terminal box takes what is typed, a dialog's answer included (its digits and arrows); an
    // answer sheet still answers on either tab while it is open.
    const term = tab === 'screen' && !sheetKey;
    termBox.el.hidden = !term;
    reply.hidden = term || dialog;
    keys.hidden = term || !dialog || !!sheetKey;
    sheetBox.hidden = !sheetKey;
    dock.classList.toggle('dock-sheet', !!sheetKey);
    el.classList.toggle('sheet-open', !!sheetKey);
  }

  /** Shows `s` as the sheet (or none), with its plan in the content area. */
  function setSheet(s: AnswerSheet | undefined): void {
    sheetKey = s?.key ?? '';
    let view: SheetView | undefined;
    if (s) view = buildSheet(s, { answer, key: (k) => void key(k) }, dir);
    sheetBox.replaceChildren(...(view ? [view.el] : []));
    el.classList.toggle('sheet-asks', s?.kind === 'question');
    planShown = !!view?.plan;
    planPanel.replaceChildren(...(view?.plan ? [view.plan] : []));
    planPanel.scrollTop = 0;
    pick(tab);
  }

  /**
   * Sends the sheet's answer; refused (409), its sheet gives way to the keys and the Screen tab, where the user finishes.
   * Answered first elsewhere (409 `answered`): a note says so and the sheet goes, without switching tabs.
   */
  async function answer(req: AnswerRequest): Promise<boolean | 'answered'> {
    const asked = sheetKey;
    const r = await queued(() => post<OkResponse>('answer', req));
    if (!r || disposed) return false;
    if (!r.error) return true;
    generation++;
    if (r.code === 'answered') {
      say(r.error, 'note');
      answeredSheet = asked;
      return 'answered';
    }
    if (sheetKey === asked && dialog) {
      failedSheet = asked;
      failedAt = Date.now();
      setSheet(undefined);
      showDock();
      pick('screen');
    }
    return false;
  }

  function end(message = 'Session ended'): void {
    if (ended) return;
    ended = true;
    window.clearTimeout(timer);
    closeDetailStream();
    window.clearTimeout(detailRetry);
    reply.hidden = true;
    keys.hidden = true;
    sheetBox.hidden = true;
    termBox.el.hidden = true;
    showLive();
    say(undefined);
    endedBox.replaceChildren(h('strong', { text: message }), h('span', { text: 'Going back to your sessions…' }));
    endedBox.hidden = false;
    window.setTimeout(() => {
      if (!disposed) go('#/');
    }, ENDED_BACK_MS);
  }

  /** The view for session `next` (this one under its new id) takes over: the URL says the new id, so a reload finds it. */
  function handOff(next: string): void {
    handed = { to: next, pinned: { ...pinned }, tab };
    location.replace(sessionHref(next));
  }

  /** A 404: the card's id may have changed (tmux:… to the session id once its hooks report). Follow its pane. */
  function follow(): boolean {
    const pane = card?.pane ?? paneOf.get(id);
    const next = pane ? feed.cards?.find((c) => c.pane === pane && c.id !== id) : undefined;
    if (!next) return false;
    handOff(next.id);
    return true;
  }

  /** Looked for LOST_MS in vain: it ended or is not there. Nothing can be sent; the way back is offered. */
  function gone(): void {
    if (ended) return;
    ended = true;
    window.clearTimeout(timer);
    closeDetailStream();
    window.clearTimeout(detailRetry);
    reply.hidden = true;
    keys.hidden = true;
    sheetBox.hidden = true;
    termBox.el.hidden = true;
    text.disabled = true;
    sendButton.disabled = true;
    showLive();
    say(undefined);
    const back = h('a', { class: 'button primary ended-back', text: 'Back to sessions', attrs: { href: '#/' } });
    endedBox.replaceChildren(h('strong', { text: "This session ended or can't be found" }), h('span', { text: 'It is no longer listed.' }), back);
    endedBox.hidden = false;
  }

  /** A detail from a load or the detail stream. */
  function gotDetail(d: SessionDetail): void {
    lost = false;
    lostSince = 0;
    // Asked by its old id (tmux:…): the daemon answered with the session as it is now, under its new id.
    if (d.card.id !== id) return handOff(d.card.id);
    if (d.ended) return end();
    // A failed load's message goes once a load works.
    if (noticeKind === 'load') say(undefined);
    showDetail(d);
  }

  async function load(): Promise<void> {
    window.clearTimeout(timer);
    if (disposed || ended) return;
    const r = await api<SessionDetail>('GET', `api/sessions/${encodeURIComponent(id)}`);
    if (disposed || ended) return;
    if (r.data) {
      gotDetail(r.data);
      if (disposed || ended) return;
    } else if (r.status === 404) {
      if (follow()) return;
      lost = true;
      lostSince ||= Date.now();
      if (Date.now() - lostSince >= LOST_MS) return gone();
      say('Looking for this session… It may have ended.', 'load', false);
      text.disabled = true;
      sendButton.disabled = true;
    } else if (r.status === 410) return end();
    else say(r.error, 'load');
    // Another load (an action's) may have run meanwhile and scheduled its own: keep one poll going, while the detail
    // stream is not live.
    window.clearTimeout(timer);
    if (!detailLive) timer = window.setTimeout(() => void load(), DETAIL_POLL_MS);
  }

  // The detail stream: while it is live (opened, or sent a detail), the page does not poll. It falls back to polling
  // after STREAM_ERRORS errors in a row and tries again after STREAM_RETRY_MS; `end busy` and `end not-found` poll too,
  // and so does `end idle` on a page no one touched within DETAIL_IDLE_MS, until the next touch.
  let detailStream: EventSource | undefined;
  let detailLive = false;
  let detailErrors = 0;
  let detailRetry: number | undefined;
  /** The last detail event's id, named when the stream opens again (`?last=`), so it sends no repeat. */
  let detailLastId = '';
  /** When the reader last touched the page; an idle stream opens again only for a reader who did within DETAIL_IDLE_MS. */
  let pageTouchedAt = Date.now();
  /** The stream ended idle with no one touching the page: the page polls, and the next touch opens the stream again. */
  let idleClosed = false;

  function closeDetailStream(): void {
    detailStream?.close();
    detailStream = undefined;
    detailLive = false;
  }

  /** The stream is not live any more: the polling takes over at once. */
  function toPolling(): void {
    const was = detailLive;
    detailLive = false;
    if (was) void load();
  }

  function openDetailStream(): void {
    window.clearTimeout(detailRetry);
    if (detailStream || disposed || ended || typeof EventSource === 'undefined') return;
    idleClosed = false;
    const q = detailLastId ? `?last=${encodeURIComponent(detailLastId)}` : '';
    const es = new EventSource(`api/sessions/${encodeURIComponent(id)}/events${q}`);
    detailStream = es;
    const mine = () => detailStream === es && !disposed && !ended;
    const live = () => {
      detailErrors = 0;
      detailLive = true;
      window.clearTimeout(timer);
    };
    es.addEventListener('open', () => {
      if (mine()) live();
    });
    es.addEventListener('detail', (e) => {
      if (!mine()) return;
      live();
      const m = e as MessageEvent<string>;
      if (typeof m.lastEventId === 'string' && m.lastEventId) detailLastId = m.lastEventId;
      let d: SessionDetail | undefined;
      try {
        d = JSON.parse(m.data) as SessionDetail;
      } catch {
        // A garbled event: the next one replaces it.
      }
      if (d?.card) gotDetail(d);
    });
    es.addEventListener('end', (e) => {
      if (!mine()) return;
      let code: DetailEnd['code'] | undefined;
      try {
        code = (JSON.parse((e as MessageEvent<string>).data) as DetailEnd).code;
      } catch {
        // No reason given: as busy.
      }
      closeDetailStream();
      if (code === 'ended') return end();
      if (code === 'idle') {
        if (Date.now() - pageTouchedAt < DETAIL_IDLE_MS) return openDetailStream();
        // No one touched the page for a while: the polling keeps a reader who only watches up to date, and the next
        // touch opens the stream again.
        idleClosed = true;
        return void load();
      }
      // busy (too many open) or not-found (the load follows the session, or says it is gone).
      void load();
      if (code !== 'not-found') detailRetry = window.setTimeout(openDetailStream, STREAM_RETRY_MS);
    });
    es.addEventListener('error', () => {
      if (!mine()) return;
      detailErrors++;
      // The browser reconnects on its own unless the stream is closed (a 403 or 404, for one); the polling fills in.
      if (detailErrors < STREAM_ERRORS && es.readyState !== 2) return toPolling();
      closeDetailStream();
      void load();
      detailRetry = window.setTimeout(openDetailStream, STREAM_RETRY_MS);
    });
  }

  const onPageTouch = () => {
    pageTouchedAt = Date.now();
    if (!idleClosed) return;
    openDetailStream();
    void load();
  };
  for (const t of ['pointerdown', 'keydown', 'touchstart'] as const) window.addEventListener(t, onPageTouch, { passive: true });

  // Sends and keys go one at a time, in the order they were tapped (a tap while one is under way waits for it). A key
  // that fails drops the keys queued after it: they were meant for a dialog that is no longer as it was.
  let chain: Promise<unknown> = Promise.resolve();
  let generation = 0;
  function queued<T>(fn: () => Promise<T>): Promise<T | undefined> {
    const gen = generation;
    const next = chain.then(() => (disposed || gen !== generation ? undefined : fn()));
    chain = next.catch(() => undefined);
    return next;
  }

  /**
   * Every answer, key and reply names this tab and itself (`RequestIds`), so a retry is never done twice. Afterwards the
   * detail is read again, unless the detail stream is live (the daemon reads it at once after an action).
   */
  async function post<T>(path: 'answer' | 'key' | 'send', body: object, msgId = newMsgId()): Promise<ApiResult<T> | undefined> {
    quietUntil = Date.now() + OWN_ACTION_QUIET_MS;
    const r = await api<T>('POST', `api/sessions/${encodeURIComponent(id)}/${path}`, { ...body, clientId: clientId(), msgId });
    quietUntil = Date.now() + OWN_ACTION_QUIET_MS;
    // Gone meanwhile (another page opened): the caller still learns whether it went, for the draft.
    if (disposed) return r;
    if (r.status === 410) {
      end();
      return undefined;
    }
    if (r.error) say(r.error, 'action');
    else if (noticeKind === 'action' || noticeKind === 'load' || (noticeKind === 'typed' && path === 'key')) say(undefined);
    if (!detailLive) void load();
    return r;
  }

  async function send(): Promise<void> {
    const value = text.value;
    if (sending || !value.trim() || text.disabled) return;
    tools.close();
    const action = replyAction(value, tools.info()?.commands ?? []);
    if (action.kind === 'notice') return say(action.text, 'note');
    sending = true;
    sendButton.disabled = true;
    sendButton.textContent = 'Sending…';
    const body: SendRequest = { text: action.text };
    const msgId = newMsgId();
    const r = await queued(() => post<OkResponse>('send', body, msgId));
    sending = false;
    sendButton.textContent = 'Send';
    sendButton.disabled = !(card?.canSend ?? true);
    if (!r || r.error) return;
    if (disposed) {
      // Sent after the page moved on: the kept draft loses what went, so it does not come back as unsent.
      keepDraft(draftKey, { text: unsent(text.value, value), focused: false });
      return;
    }
    // Only what was sent goes: anything typed meanwhile stays.
    text.value = unsent(text.value, value);
    keepDraft(draftKey, { text: text.value });
    fit();
    tools.update();
    if (r.data?.queued) {
      const t = norm(action.text);
      pending.push({ text: action.text.trim(), seen: (last?.turns ?? []).filter((x) => x.kind === 'user' && norm(x.text) === t).length, msgId });
      if (last) showPending(last, true);
      toEnd('transcript');
    }
  }

  /** `tray`: from the Keys tray, where the arrows are meant for Claude's prompt too. */
  async function key(k: WebKey, tray = false): Promise<void> {
    const body: KeyRequest = tray ? { key: k, tray } : { key: k };
    const r = await queued(() => post<OkResponse>('key', body));
    if (r?.error) generation++;
  }

  const onVisible = () => {
    if (document.visibilityState === 'hidden') return;
    if (card) markRead(card);
    onPageTouch();
  };
  document.addEventListener('visibilitychange', onVisible);
  const onCards = () => {
    const c = feed.cards?.find((x) => x.id === id);
    if (c && !ended && takeCard(c)) showWork();
    if (lost) follow();
  };
  feed.listeners.add(onCards);
  document.addEventListener('visibilitychange', showLive);
  if (card) showCard(card);
  pick(from?.tab ?? 'transcript');
  showWork();
  openDetailStream();
  void load();
  return {
    el,
    dispose: () => {
      disposed = true;
      window.clearTimeout(timer);
      closeDetailStream();
      window.clearTimeout(detailRetry);
      for (const t of ['pointerdown', 'keydown', 'touchstart'] as const) window.removeEventListener(t, onPageTouch);
      window.clearTimeout(infoTimer);
      window.clearTimeout(blurTimer);
      window.clearInterval(progressTimer);
      window.removeEventListener('pointerup', fingerUp);
      window.removeEventListener('pointercancel', fingerUp);
      for (const t of ['pointerup', 'pointercancel', 'touchend', 'touchcancel'] as const) window.removeEventListener(t, lifted);
      window.clearTimeout(repinTimer);
      disarm();
      window.clearTimeout(modeNoteTimer);
      feed.listeners.delete(onCards);
      viewportListeners.delete(repin);
      resized?.disconnect();
      document.removeEventListener('visibilitychange', showLive);
      document.removeEventListener('visibilitychange', onVisible);
      screen.dispose();
    },
  };
}

/** The folders a session can start in, asked for once. */
let foldersLoad: Promise<{ folders?: WebFolder[]; error?: string }> | undefined;
function loadFolders(): Promise<{ folders?: WebFolder[]; error?: string }> {
  foldersLoad ??= api<FoldersResponse>('GET', 'api/folders').then((r) => {
    if (!r.data) foldersLoad = undefined; // Ask again next time.
    return r.data ? { folders: r.data.folders ?? [] } : { error: r.error };
  });
  return foldersLoad;
}

/** Rows the new-task prompt box shows: two, then up to 8 as you type. */
const PROMPT_ROWS = { min: 2, max: 8 };
/** The draft of the list's new-session box. */
const NEW_DRAFT = 'new';

/** The new-task composer, in the sheet the list's bottom bar opens. */
interface Composer extends View {
  focus(): void;
  /** Brings up the folder picker (the sheet is open). */
  pickFolder(): void;
  /** What is typed, kept as a draft. */
  draftText(): string;
  /** The name of the project the picked folder is in ('' before the folders load). */
  projectName(): string;
  /** The picked folder's name ('' before the folders load). */
  folderName(): string;
  /** While a session it started is on its way: what the bar says. */
  status(): string | undefined;
  /** `fn` runs when the draft, the folder or the status changes. */
  changed(fn: () => void): void;
}

/**
 * The new-task composer: type (with a `/` menu of skills and commands), pick the mode, model and effort pills and a
 * folder (main is picked), Start. Started, it calls `started` (the sheet closes) and opens the new session once it runs.
 */
function composer(started: () => void = () => {}): Composer {
  let disposed = false;
  let status: string | undefined;
  const watchers = new Set<() => void>();
  const changed = () => {
    for (const fn of watchers) fn();
  };
  let waiting: { tmuxSession: string; until: number; from: string } | undefined;
  let waitTimer: number | undefined;
  let infoTimer: number | undefined;
  /** When the `/` commands last came (`COMPOSER_FRESH_MS`). */
  let infoAt = 0;
  /** The text a notice asked to confirm (an unknown command): Start again with it sends it anyway. */
  let confirming: string | undefined;
  const notice = h('p', { class: 'notice', attrs: { 'aria-live': 'polite' } });
  notice.hidden = true;
  const prompt = h('textarea', {
    class: 'prompt',
    attrs: {
      rows: String(PROMPT_ROWS.min),
      placeholder: 'What should Claude do? / for commands',
      'aria-label': 'Prompt for a new session',
      autocapitalize: 'sentences',
      role: 'combobox',
      'aria-expanded': 'false',
    },
    on: {
      input: () => {
        fit();
        tools.update();
        keepDraft(NEW_DRAFT, { text: prompt.value });
        changed();
      },
      click: () => tools.update(),
      keyup: (e) => {
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Home' || e.key === 'End') tools.update();
      },
      focus: () => fit(),
      // The menu stays until the tap that took the focus has landed (it would move what is under the finger).
      blur: () =>
        afterTap(() => {
          if (disposed || document.activeElement === prompt) return;
          tools.close();
        }),
      keydown: (e) => {
        if (tools.key(e)) return;
        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
          e.preventDefault();
          void submit();
        }
      },
    },
  });
  const tools = promptTools(prompt, { run: () => void submit(), changed: () => fit(), opened: () => {
      if (Date.now() - infoAt > COMPOSER_FRESH_MS) void loadInfo(folder.value);
    },
  });
  const folder = h('select', { class: 'folder-pick', attrs: { name: 'dir', 'aria-label': 'Folder' } }, h('option', { text: 'Loading folders…', attrs: { value: '' } }));
  folder.disabled = true;
  folder.addEventListener('change', () => {
    void loadInfo(folder.value);
    changed();
  });
  const start = h('button', { class: 'button primary start', text: 'Start', attrs: { type: 'submit' } });
  start.disabled = true;

  // In the sheet the box and its pills always show: nothing moves when it takes the focus.
  function fit(): void {
    growRows(prompt, PROMPT_ROWS.min, PROMPT_ROWS.max);
  }

  const say = (message: string | undefined, error = true) => {
    notice.textContent = message ?? '';
    notice.hidden = !message;
    notice.classList.toggle('error', error);
  };

  const el = h(
    'form',
    {
      class: 'composer open',
      attrs: { 'aria-label': 'Start a session' },
      on: {
        submit: (e) => {
          e.preventDefault();
          void submit();
        },
      },
    },
    prompt,
    tools.menu,
    tools.bar,
    h('div', { class: 'composer-row' }, h('label', { class: 'folder-chip', attrs: { title: 'Folder the session starts in' } }, folder), start),
    notice,
  );

  /** What the box offers for `dir`; again in a few seconds while the CLI is still listing it. */
  async function loadInfo(dir: string, tries = 0): Promise<void> {
    window.clearTimeout(infoTimer);
    if (!dir) return;
    const r = await api<ComposerResponse>('GET', `api/composer?dir=${encodeURIComponent(dir)}`);
    if (disposed || folder.value !== dir || !r.data) return;
    infoAt = Date.now();
    tools.setInfo(r.data);
    fit();
    if (r.data.listing && tries < COMPOSER_RETRIES) infoTimer = window.setTimeout(() => void loadInfo(dir, tries + 1), COMPOSER_RETRY_MS);
  }

  let folders: WebFolder[] = [];
  async function fill(): Promise<void> {
    const r = await loadFolders();
    if (disposed) return;
    folders = r.folders ?? [];
    if (!r.folders) {
      folder.replaceChildren(h('option', { text: 'No folders', attrs: { value: '' } }));
      say(r.error);
      return;
    }
    if (folders.length === 0) {
      folder.replaceChildren(h('option', { text: 'No folders to start in', attrs: { value: '' } }));
      return;
    }
    // The project shown's folders; with all of them shown, every project's, under its name when there are several.
    const root = projectNow();
    const kept = folder.value;
    const shown = root ? folders.filter((f) => f.project === root) : folders;
    const option = (f: WebFolder) => h('option', { text: f.isMain ? `${f.name} (main repo)` : f.name, attrs: { value: f.dir, title: f.dir } });
    const order = (list: WebFolder[]) => [...list.filter((f) => f.isMain), ...list.filter((f) => !f.isMain)];
    const groups = [...new Set(shown.map((f) => f.project))];
    if (shown.length === 0) {
      folder.replaceChildren(h('option', { text: 'No folders to start in', attrs: { value: '' } }));
      folder.disabled = true;
      start.disabled = true;
      return;
    }
    if (groups.length < 2) folder.replaceChildren(...order(shown).map(option));
    else {
      const names = new Map(projects.list.map((p) => [p.root, p.name]));
      folder.replaceChildren(
        ...groups.map((g) => h('optgroup', { attrs: { label: names.get(g) ?? g } }, ...order(shown.filter((f) => f.project === g)).map(option))),
      );
    }
    folder.value = shown.some((f) => f.dir === kept) ? kept : order(shown.filter((f) => f.project === groups[0]))[0].dir;
    folder.disabled = false;
    if (!waiting) start.disabled = false;
    if (folder.value !== kept) void loadInfo(folder.value);
    changed();
  }

  function arrived(): void {
    if (!waiting || disposed) return;
    const c = feed.cards?.find((x) => x.tmuxSession === waiting!.tmuxSession);
    if (c) {
      const from = waiting.from;
      waiting = undefined;
      window.clearTimeout(waitTimer);
      start.disabled = false;
      say(undefined);
      setStatus(undefined);
      // Open it, unless another session was opened meanwhile: then it just shows up in the list.
      if ((location.hash || '#/') === from) go(sessionHref(c.id));
      return;
    }
    if (Date.now() > waiting.until) {
      setStatus(`Started ${waiting.tmuxSession}, but it hasn't shown up yet. It will appear in your sessions once Claude is running.`);
      waiting = undefined;
      start.disabled = false;
      return;
    }
    // The stream normally brings the new card; ask too, in case it is slow or down. arrived() runs from the feed and
    // after each poll, so a poll already scheduled is replaced, never added to.
    window.clearTimeout(waitTimer);
    waitTimer = window.setTimeout(() => {
      void pollOnce().then(arrived);
    }, 2000);
  }

  async function submit(): Promise<void> {
    const dir = folder.value;
    if (!dir || waiting || start.disabled) return;
    tools.close();
    const text = prompt.value;
    const info = tools.info();
    const choice = tools.choice();
    const action = boxAction(text, {
      commands: info?.commands ?? [],
      models: info?.models ?? [],
      ...(info?.planMode ? { planMode: info.planMode } : {}),
      choice,
      confirmed: confirming === text,
    });
    confirming = undefined;
    if (action.kind === 'notice') {
      if (action.confirm) confirming = text;
      return say(action.text, false);
    }
    if (action.kind === 'clear' || action.kind === 'set') {
      if (action.kind === 'set') tools.set({ ...(action.model ? { model: action.model } : {}), ...(action.effort ? { effort: action.effort } : {}) });
      prompt.value = '';
      keepDraft(NEW_DRAFT, { text: '' });
      fit();
      return say(action.kind === 'set' ? action.note : undefined, false);
    }
    start.disabled = true;
    say(undefined);
    // Only what is off the defaults: the daemon starts the default mode, Claude's own model and effort otherwise.
    const mode = action.mode ?? (info && choice.mode !== info.defaultMode ? choice.mode : undefined);
    const body: NewSessionRequest = {
      dir,
      prompt: action.prompt,
      ...(mode ? { mode } : {}),
      ...(choice.model !== DEFAULT_CHOICE ? { model: choice.model } : {}),
      ...(choice.effort !== DEFAULT_CHOICE ? { effort: choice.effort } : {}),
    };
    const r = await api<NewSessionResponse>('POST', 'api/sessions', body);
    if (disposed) return;
    if (!r.data) {
      say(r.error);
      start.disabled = false;
      return;
    }
    // Only what was sent goes: anything typed while it went stays.
    prompt.value = unsent(prompt.value, text);
    keepDraft(NEW_DRAFT, { text: prompt.value });
    fit();
    say(undefined);
    setStatus('Starting Claude…');
    waiting = { tmuxSession: r.data.tmuxSession, until: Date.now() + NEW_SESSION_WAIT_MS, from: location.hash || '#/' };
    started();
    arrived();
  }

  function setStatus(text: string | undefined): void {
    status = text;
    changed();
  }

  prompt.value = draft(NEW_DRAFT)?.text ?? '';
  if (prompt.value) fit();
  feed.listeners.add(arrived);
  const refill = () => void fill();
  projects.listeners.add(refill);
  void fill();
  return {
    el,
    focus: () => {
      prompt.focus();
      fit();
    },
    pickFolder: () => {
      folder.focus({ preventScroll: true });
      // Opens the list where the browser can (in the tap's own gesture); elsewhere the picker has the focus.
      try {
        (folder as HTMLSelectElement & { showPicker?: () => void }).showPicker?.();
      } catch {
        // Not allowed here: the focus is enough to pick with.
      }
    },
    draftText: () => prompt.value,
    projectName: () => {
      const f = folders.find((x) => x.dir === folder.value);
      const root = f?.project ?? projectNow();
      return projects.list.find((p) => p.root === root)?.name ?? (root ? root.split('/').filter(Boolean).pop() ?? '' : '');
    },
    folderName: () => folders.find((x) => x.dir === folder.value)?.name ?? '',
    status: () => status,
    changed: (fn) => watchers.add(fn),
    dispose: () => {
      disposed = true;
      watchers.clear();
      window.clearTimeout(waitTimer);
      window.clearTimeout(infoTimer);
      feed.listeners.delete(arrived);
      projects.listeners.delete(refill);
    },
  };
}

/** `43k`, `1.2M` tokens. */
function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M tokens`;
  if (n >= 1000) return `${Math.round(n / 1000)}k tokens`;
  return `${n} tokens`;
}

// ---- Routing ----

// The list is made once and stays, so its scroll, the prompt being typed and a session being started survive opening a
// session. `.shell.has-session` (app.css) shows the list or the session on a phone, and both side by side when wide.
let list: ListView | undefined;
let detail: View | undefined;
let listScroll = 0;
/**
 * A parked session opened: resumes it (`claude --resume`, as opening one in VS Code does), then shows it as the open
 * view (`open`) does a running one. A resume that fails says why, with the way back.
 */
function resumingView(card: WebCard, open: (id: string) => View): View {
  let disposed = false;
  let inner: View | undefined;
  const status = h('p', { class: 'notice', attrs: { role: 'status', 'aria-live': 'polite' }, text: 'Resuming this Claude session…' });
  const page = h(
    'div',
    { class: 'view view-session view-resuming' },
    h(
      'header',
      { class: 'bar' },
      h('a', { class: 'back', text: 'Sessions', attrs: { href: '#/', 'aria-label': 'Back to sessions' } }),
      h('div', { class: 'titles' }, h('h1', { class: 'heading title', text: card.title })),
    ),
    h('div', { class: 'content' }, status),
  );
  const el = h('div', { class: 'view-host' }, page);
  void api<ResumeResponse>('POST', `api/sessions/${encodeURIComponent(card.id)}/resume`, {}).then((r) => {
    if (disposed) return;
    if (!r.data) {
      status.className = 'notice error';
      status.textContent = r.error ?? 'DevDesk could not resume this session.';
      return;
    }
    // The feed may still list it as parked: drop that, so the list and this view see it running.
    if (feed.cards) feed.cards = feed.cards.map((c) => (c.id === card.id ? { ...c, resumable: undefined, group: 'working' } : c));
    if (r.data.id !== card.id) return location.replace(sessionHref(r.data.id));
    inner = open(r.data.id);
    el.replaceChildren(inner.el);
  });
  return {
    el,
    dispose: () => {
      disposed = true;
      inner?.dispose();
    },
  };
}

const shell = { el: h('div', { class: 'shell' }), list: h('div', { class: 'pane pane-list' }), detail: h('div', { class: 'pane pane-detail' }) };
shell.el.append(shell.list, shell.detail);

function placeholder(): View {
  return { el: h('div', { class: 'view view-pick' }, h('p', { class: 'hint', text: 'Pick a session, or start a new task.' })), dispose: () => {} };
}

function go(hash: string): void {
  if (location.hash === hash) route();
  else location.hash = hash;
}

function route(): void {
  const hash = location.hash || '#/';
  let id: string | undefined;
  if (hash.startsWith('#/s/')) {
    try {
      id = decodeURIComponent(hash.slice(4));
    } catch {
      id = undefined;
    }
  }
  const open = !!id;
  const wasSession = shell.el.classList.contains('has-session');
  if (open && !wasSession) listScroll = list!.scroll.get();
  detail?.dispose();
  const parked = id ? feed.cards?.find((c) => c.id === id && c.resumable) : undefined;
  detail = parked ? resumingView(parked, sessionView) : id ? sessionView(id) : placeholder();
  shell.detail.replaceChildren(detail.el);
  shell.el.classList.toggle('has-session', open);
  // A session's view is as tall as the visible area (app.css): the page under it does not scroll.
  document.documentElement.classList.toggle('session-open', open);
  list!.select(id);
  if (open) window.scrollTo?.(0, 0);
  else if (wasSession) list!.scroll.set(listScroll);
  // The sheets belong to the screen they opened on.
  if (open !== wasSession) actionsLayer?.close();
  if (hash === '#/new') {
    history.replaceState(null, '', '#/');
    list!.focusPrompt();
  }
}

function startPage(): void {
  window.addEventListener('hashchange', route);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    if (!stream) openStream();
    void loadProjects();
  });
  openStream();
  void loadProjects();
  trackViewport(() => {
    for (const fn of [...viewportListeners]) fn();
  });
  list = listView();
  shell.list.append(list.el);
  (document.getElementById('app') ?? document.body).replaceChildren(shell.el);
  try {
    localStorage.removeItem(OLD_VIEW_KEY);
  } catch {
    // No storage: nothing kept to remove.
  }
  route();
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', startPage);
else startPage();
