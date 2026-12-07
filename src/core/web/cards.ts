import { endKindOf, type SessionCard } from '../sessions';
import { claudeGone } from '../sessionSend';
import { cardCapabilities, cardTitles, displayState, stateLook, timeAgo, waitsOnBackground } from '../sessionsView';
import { LOOKS } from '../stateLooks';
import { oneLine, promptLine, truncate } from '../text';
import { isSessionId, paneTarget } from '../tmux';
import type { SortMode } from '../urgency';
import { type Project, projectNames, projectOf } from './projects';
import type { WebCard, WebFolder, WebGroup, WebProject, WebTone } from './types';

/** The session cards as the page shows them: the Claude view's names, looks and labels, in an inbox of groups. */

const TONES: ReadonlySet<string> = new Set<WebTone>(['yellow', 'orange', 'red', 'blue', 'green', 'purple', 'dim']);
const LINE_MAX = 200;

/**
 * What the list goes by, as the Claude view: the time, the stuck and idle limits and the sessions you have not read.
 * `mode`, `recentMs` and `unreadFirst` (`devdesk.sessions.sort`) order the Claude view; the phone's inbox has an order
 * of its own (`webCards`).
 */
export interface WebView {
  now: number;
  stuckMs: number;
  idleMs: number;
  unread: ReadonlySet<string>;
  mode: SortMode;
  recentMs: number;
  unreadFirst: boolean;
}

/** A starting session's label (`startingUp`). */
export const STARTING_LABEL = 'STARTING…';

/** How long a card's title is at most. */
export const TITLE_MAX = 60;

/**
 * A session's name on the page, the Claude view's title (`cardTitles`): a /rename or DevDesk's Haiku title, else its
 * first prompt (a session the daemon started knows it at once: `LaunchMemo`), else Claude Code's own title. Once shown
 * it stays: Claude Code retitling the conversation does not change it. At most TITLE_MAX characters, on one line.
 */
export function webTitle(card: SessionCard): string {
  return truncate(oneLine(cardTitles(card).title), TITLE_MAX);
}

/**
 * The inbox group a session shows under: `waiting` (a question, plan, permission or input form is open, or the turn
 * ended on an error: Claude waits for you), `working` (also done but waiting on background work), `unread` (a finished
 * turn you have not read since it finished, here or in the Claude view; one you interrupted is no news), `earlier`
 * (read, idle, no status, Claude exited) and `parked` (no longer runs; opening one resumes it).
 */
export function webGroup(card: SessionCard, v: Pick<WebView, 'now' | 'idleMs' | 'unread'>): WebGroup {
  if (card.state === 'parked') return 'parked';
  if (waitsOnBackground(card) || displayState(card, v) === 'working') return 'working';
  if (card.state === 'waiting' || card.state === 'blocked') return 'waiting';
  if (card.state === 'done' && v.unread.has(card.id) && endKindOf(card) !== 'interrupted') return 'unread';
  return 'earlier';
}

/** The inbox's groups, in the order the page shows them. */
export const WEB_GROUPS: readonly WebGroup[] = ['waiting', 'working', 'unread', 'earlier', 'parked'];

/**
 * When a card's news is from, for the newest-first order within its group: a working session's turn start (its
 * `updatedAt` changes with every hook event, which would move it all the time), a finished turn's end, a parked
 * session's end, else its last hook event.
 */
export function newsAt(card: SessionCard, group: WebGroup): number {
  if (group === 'working') return card.turnStartedAt ?? card.updatedAt ?? 0;
  if (group === 'unread') return card.turnEndedAt ?? card.updatedAt ?? 0;
  if (group === 'parked') return card.endedAt ?? card.updatedAt ?? 0;
  return card.updatedAt ?? 0;
}

/** How long after it started a session counts as starting up (Claude's welcome screen, the trust dialog, its first hook). */
export const STARTUP_MS = 8000;

/**
 * Whether the session is starting up: it started less than STARTUP_MS ago (Claude's process, or the daemon's launch)
 * and no hook has said it works or waits yet. Its screen is not read as a dialog then unless one is known for sure, and
 * the page says "Starting…" in place of a state that is still settling (No status, then Ready, then Working).
 */
export function startingUp(card: Pick<SessionCard, 'state' | 'sessionStartedAt' | 'startedAt'>, now: number): boolean {
  if (card.state !== 'unknown' && card.state !== 'idle') return false;
  const at = card.sessionStartedAt ?? card.startedAt;
  return at !== undefined && now - at >= -STARTUP_MS && now - at < STARTUP_MS;
}

export function toWebCard(card: SessionCard, o: WebView, projects: readonly Project[] = []): WebCard {
  const starting = startingUp(card, o.now);
  const project = projectOf(card, projects);
  const look = stateLook(card, o);
  const info = LOOKS[look];
  const classes = info.glyphClass.split(/\s+/).filter(Boolean);
  const tone = classes.find((c) => TONES.has(c)) as WebTone | undefined;
  const title = webTitle(card);
  const prompt = card.prompt ? truncate(promptLine(card.prompt), LINE_MAX) : '';
  return {
    id: card.id,
    title,
    state: card.state,
    look,
    label: starting ? STARTING_LABEL : info.label,
    glyph: info.glyph,
    tone: starting ? 'blue' : tone ?? 'dim',
    spin: starting || classes.includes('spin'),
    ...(starting ? { starting: true as const } : {}),
    ...(card.featureName ? { feature: card.featureName } : {}),
    line: truncate(oneLine(card.askSummary || card.liveStatus || card.detail || ''), LINE_MAX),
    ...(prompt && prompt !== title ? { prompt } : {}),
    group: webGroup(card, o),
    ...(card.updatedAt !== undefined ? { updatedAt: card.updatedAt } : {}),
    ...(card.turnStartedAt !== undefined ? { turnStartedAt: card.turnStartedAt } : {}),
    ago: timeAgo(card.updatedAt, o.now),
    ...(card.tmuxPane ? { pane: card.tmuxPane } : {}),
    ...(card.tmuxSession ? { tmuxSession: card.tmuxSession } : {}),
    canSend: !!paneTarget(card) && !claudeGone(card),
    ...(canEnd(card) ? { canEnd: true as const } : {}),
    ...(card.state === 'parked' && isSessionId(card.sessionId) && card.cwd ? { resumable: true as const } : {}),
    ...(project ? { project } : {}),
  };
}

/**
 * The card `id` names among `cards`: the card with that id, else, for a `tmux:<server>:<pane or session>` id (a session
 * whose hooks had not reported yet), the card now in that pane or tmux session on that server, whose id is its session
 * id since. A link to a new session thus outlives its id's change, a reload included.
 */
export function cardById<C extends Pick<SessionCard, 'id' | 'tmuxPane' | 'tmuxSession' | 'tmuxServer'>>(cards: readonly C[], id: string): C | undefined {
  const exact = cards.find((c) => c.id === id);
  if (exact) return exact;
  const m = /^tmux:(.+):([^:]+)$/.exec(id);
  if (!m) return undefined;
  const [, server, target] = m;
  const on = cards.filter((c) => c.tmuxServer === server);
  return target.startsWith('%') ? on.find((c) => c.tmuxPane === target) : on.find((c) => c.tmuxSession === target);
}

/** Whether End may end the session from the page: it runs (not parked) in a tmux session, as End in the Claude view ends it. */
export const canEnd = (card: SessionCard): boolean => card.state !== 'parked' && cardCapabilities(card).inTmuxSession;

/**
 * The inbox: the groups in `WEB_GROUPS` order, each newest first (`newsAt`; ties by id, so rows never swap on a
 * refresh). The Claude view's look, read state and idle limit decide the groups.
 */
export function webCards(cards: readonly SessionCard[], v: WebView, projects: readonly Project[] = []): WebCard[] {
  const rank = new Map(WEB_GROUPS.map((g, i) => [g, i]));
  return cards
    .map((c) => ({ c, g: webGroup(c, v) }))
    .map((x) => ({ ...x, r: rank.get(x.g)!, t: newsAt(x.c, x.g) }))
    .sort((a, b) => a.r - b.r || b.t - a.t || a.c.id.localeCompare(b.c.id))
    .map((x) => toWebCard(x.c, v, projects));
}

/** The folders a new session may start in, project by project: main first, then the others by name. */
export function webFolders(projects: readonly Project[]): WebFolder[] {
  const seen = new Set<string>();
  return projects.flatMap((p) =>
    p.features
      .filter((f) => !seen.has(f.dir) && !!seen.add(f.dir))
      .map((f) => ({ dir: f.dir, name: f.name, isMain: f.isMain, project: p.root }))
      .sort((a, b) => Number(b.isMain) - Number(a.isMain) || a.name.localeCompare(b.name)),
  );
}

/** The projects the page can switch between, in the daemon's order (its own first). */
export function webProjects(projects: readonly Project[], defaultRoot: string | undefined): WebProject[] {
  const names = projectNames(projects.map((p) => p.root));
  return projects.map((p) => ({ root: p.root, name: names.get(p.root) ?? p.root, isDefault: p.root === defaultRoot }));
}
