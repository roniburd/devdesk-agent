import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { SessionCard } from '../core/sessions';
import { existsSync } from 'node:fs';
import { type ActionDeps, type ActionResult, answerSession, endSession, featureOf, pressKey, resumeSession, sendText, sessionDetail, startSession } from '../core/web/actions';
import { readClaudeRegistries } from '../core/sessionCards';
import { STATE_INFO } from '../core/sessionStates';
import { processAlive } from '../core/sessions';
import { composerResponse, webModels } from '../core/web/composer';
import type { ComposerCache } from '../core/web/composerCache';
import type { AccessKeys } from '../core/web/cfAccess';
import { answeredPublicHost, authorize, crossSiteRequest, deniedPage, hostAllowed, mutationCheck, SECURITY_HEADERS } from '../core/web/auth';
import { LaunchMemo } from '../core/web/launches';
import { cardById, webCards, webFolders, webProjects, type WebView } from '../core/web/cards';
import { mkdir, readFile } from 'node:fs/promises';
import { writeFileAtomic } from '../core/atomicWrite';
import type { DaemonConfig } from '../core/web/config';
import { pollLoop } from '../core/web/pollLoop';
import { RequestTimings, stepTimer, TIMINGS_SUMMARY_MS } from '../core/web/timings';
import { ActionLog, actionKey } from '../core/web/actionLog';
import {
  isMutating,
  MAX_BODY_BYTES,
  parseKeyBody,
  parseAnswerBody,
  parseNewSessionBody,
  parseReadBody,
  parseRoute,
  parseSendBody,
  type Route,
} from '../core/web/routes';
import type { SessionSnapshot } from '../core/web/snapshot';
import { parseWebSeen, webSeenPath } from '../core/web/webState';
import { WebReadStore, webReadPath } from '../core/web/webRead';
import type { CardsResponse, ErrorCode, ErrorResponse, ResumeResponse, SessionDetail } from '../core/web/types';
import type { PageAssets } from './pageAssets';
import { ScreenHub, type ScreenSetup } from './screenStream';
import { DETAIL_EVENT_ID, DetailHub, type DetailSetup } from './detailStream';
import { SendLog, withSends } from '../core/web/sends';
import { claudeGone } from '../core/sessionSend';
import { isPaneId, paneTarget, tmuxTargetGone } from '../core/tmux';
import { parseInputBody, parseSizeBody, termSize } from '../core/web/terminal';
import type { FoldersResponse, ProjectsResponse, ScreenEnd, TermSize } from '../core/web/types';

/**
 * The web access HTTP server: `node:http` on 127.0.0.1 only, wired to the web core. Every request, the page's assets
 * and the event streams included, goes through the same gates in this order: Host, auth, route, then for the streams
 * the cross-site check, for POSTs Content-Type and Origin, then the body size. Everything the routes do is the core's (actions.ts, cards.ts).
 */

/** The only address the daemon listens on. There is no setting, flag or variable for it. */
export const LOOPBACK = '127.0.0.1';

export interface WebServerOptions {
  config: DaemonConfig;
  snapshot: Pick<SessionSnapshot, 'cards' | 'features' | 'projects' | 'sessionNames'>;
  actions: ActionDeps;
  page: PageAssets;
  /** config.publicHost || the tunnel's. */
  publicHost: () => string;
  log: (line: string) => void;
  /** What the Claude CLI and the skill folders offer per folder, for the prompt box (`api/composer`). */
  composer?: Pick<ComposerCache, 'get' | 'listing'>;
  /** For `cloudflare` auth: the team's keys now, and a refresh for a token signed by a key not fetched yet. */
  accessKeys?: { current: AccessKeys | undefined; refresh(): Promise<void> };
  /** processAlive, for resuming (whether Claude still runs a conversation elsewhere). */
  alive?: (pid: number) => boolean;
  /** How long a resume waits for the session to run again (RESUME_WAIT_MS). */
  resumeWaitMs?: number;
  /** How often the request timings' summary goes to the log (TIMINGS_SUMMARY_MS). */
  timingsSummaryMs?: number;
  /** For tests: the screen streams' timings and tmux process (ScreenSetup). */
  screen?: Pick<ScreenSetup, 'idleMs' | 'flushMs' | 'spawn' | 'guard'>;
  /** For tests: the detail streams' limits and timings (DetailSetup). */
  detailStreams?: Pick<DetailSetup, 'max' | 'idleMs' | 'pingMs'>;
}

/** How long a resume waits for its session to run again before it answers anyway. */
export const RESUME_WAIT_MS = 20_000;
const RESUME_POLL_MS = 500;

export interface WebServer {
  /** Always on LOOPBACK. Rejects with node's error (`EADDRINUSE`). */
  listen(): Promise<{ port: number }>;
  close(): Promise<void>;
  /** SSE clients (the poll runs while > 0). */
  readonly clients: number;
  /** Open screen streams (the live Screen tab). */
  readonly screens: number;
  /** Open detail stream watchers (one per user and session). */
  readonly details: number;
}

/** A comment line on the event stream this often keeps proxies from closing it. */
const PING_MS = 15_000;

const JSON_TYPE = 'application/json; charset=utf-8';
const HTML_TYPE = 'text/html; charset=utf-8';
const JS_TYPE = 'text/javascript; charset=utf-8';
const CSS_TYPE = 'text/css; charset=utf-8';
const ASSET_TYPES = { html: HTML_TYPE, js: JS_TYPE, css: CSS_TYPE } as const;
const SSE_HEADERS = { 'Content-Type': 'text/event-stream; charset=utf-8', 'X-Accel-Buffering': 'no', Connection: 'keep-alive' } as const;
/** What a cards event id looks like: `<boot>.<n>`. */
const CARDS_EVENT_ID = /^[a-z0-9]{1,16}\.\d{1,12}$/;

/**
 * The event id a reconnecting page names: the browser's `Last-Event-ID` header, else `?last=` (a page that opens a new
 * stream after polling). undefined unless it has the form `pattern` gives.
 */
function lastEventId(req: IncomingMessage, pattern: RegExp): string | undefined {
  const header = req.headers['last-event-id'];
  const raw = typeof header === 'string' && header ? header : new URL(req.url ?? '/', 'http://x').searchParams.get('last');
  return raw && pattern.test(raw) ? raw : undefined;
}

const CODES: Readonly<Record<number, ErrorCode>> = {
  400: 'bad-request',
  403: 'forbidden',
  404: 'not-found',
  405: 'not-found',
  409: 'blocked',
  410: 'ended',
  413: 'too-large',
  415: 'unsupported-type',
  502: 'tmux',
};

class BodyTooLarge extends Error {}

/** What `cardFor` sends when there is no such session, as an action's result. */
const NO_CARD: ActionResult<never> = { status: 404, body: { error: 'There is no such session.', code: 'not-found' } };

/** The request body, at most MAX_BODY_BYTES (BodyTooLarge past that, before reading the rest). */
function readBody(req: IncomingMessage): Promise<string> {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return Promise.reject(new BodyTooLarge());
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        req.removeAllListeners('data');
        req.resume();
        reject(new BodyTooLarge());
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

export function createWebServer(o: WebServerOptions): WebServer {
  const { config, snapshot, actions, page, log } = o;
  /** The event stream's clients, with the user each one is (their read marks differ). */
  const sse = new Map<ServerResponse, string>();
  const reads = new WebReadStore({
    read: () => readFile(webReadPath(config.webDir), 'utf8'),
    write: async (text) => {
      await mkdir(config.webDir, { recursive: true });
      await writeFileAtomic(webReadPath(config.webDir), text);
    },
  });
  const screens = new ScreenHub({
    bin: config.tmux.bin,
    ...(config.tmux.configFile ? { configFile: config.tmux.configFile } : {}),
    configServer: config.tmux.server,
    log,
    run: (server, args) => actions.tmux(server)(args),
    ...o.screen,
  });
  /** Names this run in the event ids: a page from before a restart never names a current one. */
  const boot = Date.now().toString(36);
  /** What each user's streams were sent last, and its event id (`<boot>.<n>`). */
  const lastSent = new Map<string, string>();
  const lastId = new Map<string, string>();
  /**
   * Each user's cards event count. Never reset while the daemon runs (lastId is, when the last stream closes), so an id
   * a page kept from earlier never names a later state.
   */
  const eventCount = new Map<string, number>();
  const nextCardsId = (user: string) => {
    const n = (eventCount.get(user) ?? 0) + 1;
    eventCount.set(user, n);
    return `${boot}.${n}`;
  };
  /** The replies typed with a tab id and a message id, to tell the page which turn each became (core/web/sends.ts). */
  const sends = new SendLog();
  /** The answers to sends, keys and answers that named their tab and themselves: a retry gets the first one's. */
  const actionLog = new ActionLog<ActionResult<unknown>>();
  /** `fn`'s result, or the first one's for a request sent again with the same ids (`ActionLog`). */
  const once = (user: string, id: string, body: { clientId?: string; msgId?: string }, fn: () => Promise<ActionResult<unknown>>) =>
    body.clientId && body.msgId ? actionLog.run(actionKey(user, id, body.clientId, body.msgId), fn) : fn();
  let ping: NodeJS.Timeout | undefined;
  let cached: { at: number; cards: SessionCard[] } | undefined;
  const timings = new RequestTimings();
  const noteTiming = (label: string, steps: ReturnType<typeof stepTimer>) => {
    const line = timings.note(label, steps.total(), steps.describe(), Date.now());
    if (line) log(line);
  };
  const summaryTimer = setInterval(() => {
    const line = timings.summary();
    if (line) log(line);
  }, o.timingsSummaryMs ?? TIMINGS_SUMMARY_MS);
  summaryTimer.unref();

  /** The sessions this daemon started: their cards know their prompt and start time before Claude's files do. */
  const launches = new LaunchMemo();
  const snapshotCards = async () => {
    const cards = await snapshot.cards();
    launches.apply(cards, Date.now());
    return cards;
  };
  /** Cards for GETs: a snapshot at most pollMs old (Decision 6). */
  const recentCards = async () => {
    const now = Date.now();
    if (cached && now - cached.at < config.pollMs) return cached.cards;
    const cards = await snapshotCards();
    cached = { at: Date.now(), cards };
    return cards;
  };
  /** Cards for actions: a fresh snapshot, so an action only reaches a session that is live and in scope now. */
  const freshCards = async () => {
    const cards = await snapshotCards();
    cached = { at: Date.now(), cards };
    return cards;
  };
  /**
   * What the list goes by: what `user` has not read (the Claude view's marks in seen.json, from the extension, and the
   * user's own on the page, in read.json) and the idle and stuck limits.
   */
  const view = async (cards: readonly SessionCard[], user: string): Promise<WebView> => {
    const seen = parseWebSeen(await readFile(webSeenPath(config.webDir), 'utf8').catch(() => ''));
    return { now: Date.now(), stuckMs: config.stuckMs, idleMs: config.idleMs, unread: await reads.unread(user, seen, cards), ...config.sort };
  };
  const cardsResponse = async (cards: readonly SessionCard[], user: string): Promise<CardsResponse> => {
    const [v, projects] = await Promise.all([view(cards, user), snapshot.projects()]);
    return { cards: webCards(cards, v, projects), at: v.now };
  };
  const serverOf = (card: SessionCard) => card.tmuxServer ?? config.tmux.server;

  const send = (res: ServerResponse, status: number, type: string, body: string, extra: Record<string, string> = {}) => {
    res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': type, 'Content-Length': String(Buffer.byteLength(body)), ...extra });
    res.end(body);
  };
  const sendJson = (res: ServerResponse, status: number, body: unknown) => send(res, status, JSON_TYPE, JSON.stringify(body));
  const sendError = (res: ServerResponse, status: number, error: string, extra?: Record<string, string>) =>
    send(res, status, JSON_TYPE, JSON.stringify({ error, code: CODES[status] ?? 'bad-request' } satisfies ErrorResponse), extra);
  const sendResult = (res: ServerResponse, r: ActionResult<unknown>) => sendJson(res, r.status, r.body);

  // The event stream: every client gets the cards at connect; while any is connected the snapshot is read every
  // pollMs and sent to all of them when the cards changed.
  // Each event is the whole list, so the last one is exact catch-up: a page that reconnects naming it gets nothing at
  // connect, and one naming any other (or one from before a restart) gets the whole list.
  const event = (body: CardsResponse, id: string) => `id: ${id}\nevent: cards\ndata: ${JSON.stringify(body)}\n\n`;
  const broadcast = (text: string, user?: string) => {
    for (const [res, u] of sse) if (user === undefined || u === user) res.write(text);
  };
  // One poll chain however clients come and go, even while a tick waits on tmux (pollLoop).
  const poll = pollLoop(async () => {
    try {
      const steps = stepTimer();
      const cards = await freshCards();
      noteTiming('poll cards', steps);
      if (!sse.size) return;
      for (const user of new Set(sse.values())) {
        const body = await cardsResponse(cards, user);
        const key = JSON.stringify(body.cards);
        if (key !== lastSent.get(user)) {
          const id = nextCardsId(user);
          lastSent.set(user, key);
          lastId.set(user, id);
          broadcast(event(body, id), user);
        }
      }
    } catch (err) {
      log(`poll failed: ${(err as Error).message}`);
    }
  }, config.pollMs);
  const startLoop = () => {
    poll.start();
    ping ??= setInterval(() => broadcast(': ping\n\n'), PING_MS);
  };
  const stopLoop = () => {
    poll.stop();
    clearInterval(ping);
    ping = undefined;
    lastSent.clear();
    lastId.clear();
  };
  /** `last`: the event id the page has (lastEventId). */
  const openEvents = async (res: ServerResponse, user: string, last: string | undefined) => {
    res.writeHead(200, { ...SECURITY_HEADERS, ...SSE_HEADERS });
    res.flushHeaders();
    // The page has the list as this user's streams were sent it last: the poll sends what changes from there.
    const current = last !== undefined && last === lastId.get(user);
    sse.set(res, user);
    res.on('close', () => {
      sse.delete(res);
      if (!sse.size) stopLoop();
    });
    startLoop();
    if (current) return;
    const body = await cardsResponse(await recentCards(), user);
    if (!sse.has(res)) return;
    const key = JSON.stringify(body.cards);
    let id = lastSent.get(user) === key ? lastId.get(user) : undefined;
    if (!id) {
      id = nextCardsId(user);
      // The other streams of this user were sent another list: theirs stays the one the poll compares with.
      if (!lastSent.has(user)) {
        lastSent.set(user, key);
        lastId.set(user, id);
      }
    }
    res.write(event(body, id));
  };

  /** The session detail as the GET route gives it, with this user's sends matched to their turns. */
  const detailFor = async (user: string, id: string, mark?: (step: string) => void): Promise<ActionResult<SessionDetail>> => {
    // A read the page repeats every 2 s: cards at most pollMs old, as the list's (an action's are fresh).
    const cards = await recentCards();
    const card = cardById(cards, id);
    mark?.('cards');
    if (!card) return NO_CARD;
    const r = await sessionDetail(card, { ...(await view(cards, user)), server: serverOf(card) }, actions, mark);
    return r.status === 200 ? { status: 200, body: withSends(r.body, sends.sent(card.id, user), Date.now()) } : r;
  };
  const details = new DetailHub({ detail: (user, id) => detailFor(user, id), boot, pollMs: config.pollMs, log, ...o.detailStreams });

  /**
   * The open session's stream (DetailHub): `detail` events, and `end` (DetailEnd). A session the user cannot see is a
   * 404 before the stream opens, as for the GET route.
   */
  const openDetail = async (req: IncomingMessage, res: ServerResponse, id: string, user: string): Promise<void> => {
    const card = await cardFor(res, id, recentCards);
    if (!card) return;
    res.writeHead(200, { ...SECURITY_HEADERS, ...SSE_HEADERS });
    res.flushHeaders();
    let open = true;
    const leave = details.open(
      {
        write: (text) => {
          if (open) res.write(text);
        },
        end: () => {
          open = false;
          res.end();
        },
      },
      user,
      id,
      lastEventId(req, DETAIL_EVENT_ID),
    );
    res.on('close', () => {
      open = false;
      leave();
    });
  };

  /** The card `id` among the live cards in scope, else a 404 sent. */
  const cardFor = async (res: ServerResponse, id: string, cards: () => Promise<SessionCard[]> = freshCards) => {
    // A tmux:… id still names its session once its hooks gave it a session id (the detail then has the new id).
    const card = cardById(await cards(), id);
    if (!card) sendError(res, 404, 'There is no such session.');
    return card;
  };

  /** The card `id` among the live cards in scope (fresh), for an action whose answer `ActionLog` keeps. */
  const liveCard = async (id: string) => cardById(await freshCards(), id);

  /** The card's pane id: its own, or the one its tmux session shows. undefined: no terminal (410 sent). */
  const paneOf = async (res: ServerResponse, card: SessionCard): Promise<string | undefined> => {
    const target = paneTarget(card);
    if (!target || claudeGone(card)) {
      sendError(res, 410, 'The session has ended.');
      return undefined;
    }
    if (isPaneId(target)) return target;
    try {
      const pane = (await actions.tmux(serverOf(card))(['display-message', '-p', '-t', target, '#{pane_id}'])).trim();
      if (isPaneId(pane)) return pane;
      sendError(res, 410, 'The session has ended.');
    } catch (err) {
      if (tmuxTargetGone((err as Error).message)) sendError(res, 410, 'The session has ended.');
      else sendError(res, 502, `tmux failed: ${(err as Error).message}`);
    }
    return undefined;
  };

  /** Resumes in flight, by card id: a second open (another tab, a double tap) waits on the same one. */
  const resuming = new Map<string, Promise<ActionResult<ResumeResponse>>>();
  /**
   * Resumes the parked card `id` (resumeSession), then waits until the session runs again (its card live, up to
   * RESUME_WAIT_MS), so the page opens it as a running session and not the parked card it was.
   */
  const resume = (card: SessionCard): Promise<ActionResult<ResumeResponse>> => {
    const pending = resuming.get(card.id);
    if (pending) return pending;
    const run = (async (): Promise<ActionResult<ResumeResponse>> => {
      const [features, existing, registry] = await Promise.all([snapshot.features(), snapshot.sessionNames(), readClaudeRegistries(config.claudeSessionsDirs)]);
      const cards = await recentCards();
      const ctx = { cards, registry, existing, features, exists: existsSync, alive: o.alive ?? processAlive };
      const r = await resumeSession(card, ctx, config, actions);
      if (r.status !== 201) return r;
      const id = r.body.id;
      for (const until = Date.now() + (o.resumeWaitMs ?? RESUME_WAIT_MS); Date.now() < until; ) {
        const now = (await freshCards()).find((c) => c.id === id);
        if (now && STATE_INFO[now.state].live) break;
        await new Promise((done) => setTimeout(done, RESUME_POLL_MS));
      }
      return r;
    })().finally(() => resuming.delete(card.id));
    resuming.set(card.id, run);
    return run;
  };

  /**
   * The Screen tab's terminal: `hello` (the stream id, for its input), `size` (the pane's), `data` (the pane's output,
   * base64, the first one its whole picture) and `end` (ScreenEnd) when it closes. The pane takes the page's size
   * (`cols`, `rows` in the query) while the stream is open; closing the stream closes its tmux client.
   */
  const openScreen = async (req: IncomingMessage, res: ServerResponse, id: string, user: string): Promise<void> => {
    const card = await cardFor(res, id);
    if (!card) return;
    const pane = await paneOf(res, card);
    if (!pane) return;
    const q = new URL(req.url ?? '/', 'http://x').searchParams;
    const size: TermSize = termSize(Number(q.get('cols')), Number(q.get('rows'))) ?? { cols: 80, rows: 24 };
    res.writeHead(200, { ...SECURITY_HEADERS, ...SSE_HEADERS });
    res.flushHeaders();
    let gone = false;
    let streamId: string | undefined;
    const ev = (name: string, data: string) => {
      if (!gone) res.write(`event: ${name}\ndata: ${data}\n\n`);
    };
    const keepAlive = setInterval(() => {
      if (!gone) res.write(': ping\n\n');
    }, PING_MS);
    const sink = {
      size: (s: TermSize) => ev('size', JSON.stringify(s)),
      data: (b: Buffer) => ev('data', JSON.stringify({ data: b.toString('base64') })),
      end: (e: ScreenEnd) => {
        ev('end', JSON.stringify(e));
        log(`screen ${streamId ?? '-'} on ${pane} closed: ${e.reason}`);
        clearInterval(keepAlive);
        gone = true;
        res.end();
      },
    };
    res.on('close', () => {
      gone = true;
      clearInterval(keepAlive);
      if (streamId) screens.close(streamId);
    });
    try {
      const r = await screens.open(serverOf(card), pane, size, user, sink);
      if (r === 'busy') return sink.end({ code: 'busy', reason: 'Too many screens are open.' });
      streamId = r;
      // Right after the picture: the page types once it has the id.
      ev('hello', JSON.stringify({ stream: r }));
      log(`screen ${r} on ${pane} opened ${size.cols}x${size.rows} user=${user}`);
      if (gone) screens.close(r);
    } catch (err) {
      // open() already ended the stream through the sink.
      log(`screen on ${pane} failed: ${(err as Error).message}`);
    }
  };

  const run = async (req: IncomingMessage, res: ServerResponse, route: Route, user?: string, mark?: (step: string) => void): Promise<void> => {
    switch (route.kind) {
      case 'page':
        return send(res, 200, ASSET_TYPES[route.asset], page[route.asset]);
      case 'cards':
        return sendJson(res, 200, await cardsResponse(await recentCards(), user ?? ''));
      case 'events':
        return openEvents(res, user ?? '', lastEventId(req, CARDS_EVENT_ID));
      case 'detailEvents':
        return openDetail(req, res, route.id, user ?? '');
      case 'screen':
        return openScreen(req, res, route.id, user ?? '');
      case 'folders':
        return sendJson(res, 200, { folders: webFolders(await snapshot.projects()) } satisfies FoldersResponse);
      case 'projects':
        return sendJson(res, 200, { projects: webProjects(await snapshot.projects(), config.root) } satisfies ProjectsResponse);
      case 'composer': {
        const dir = new URL(req.url ?? '/', 'http://x').searchParams.get('dir') ?? '';
        const feature = featureOf(dir, await snapshot.features());
        if (!feature) return sendError(res, 400, 'Not one of the listed folders.');
        const got = o.composer ? await o.composer.get(feature.dir) : { listing: undefined, onDisk: [], pending: false };
        return sendJson(res, 200, composerResponse({ claude: config.claude, ...got }));
      }
      case 'detail':
        return sendResult(res, await detailFor(user ?? '', route.id, mark));
      default:
        return mutate(req, res, route, user ?? '');
    }
  };

  /** A POST that passed the request checks: its body read (capped) and parsed, then the action. */
  const mutate = async (req: IncomingMessage, res: ServerResponse, route: Route, user: string): Promise<void> => {
    let raw: unknown;
    try {
      raw = JSON.parse(await readBody(req));
    } catch (err) {
      if (err instanceof BodyTooLarge) return sendError(res, 413, `The request is over ${MAX_BODY_BYTES / 1024} KiB.`, { Connection: 'close' });
      return sendError(res, 400, 'The request body is not JSON.');
    }
    if (route.kind === 'send') {
      const body = parseSendBody(raw);
      if ('status' in body) return sendError(res, body.status, body.error);
      sendResult(res, await once(user, route.id, body, async () => {
        const card = await liveCard(route.id);
        if (!card) return NO_CARD;
        const at = Date.now();
        const r = await sendText(card, body.text, serverOf(card), actions);
        if (r.status === 200 && body.clientId && body.msgId) {
          sends.noteSend(card.id, { user, clientId: body.clientId, msgId: body.msgId, text: body.text, at, queued: r.body.queued === true });
        }
        return r;
      }));
      details.kick(route.id);
    } else if (route.kind === 'key') {
      const body = parseKeyBody(raw);
      if ('status' in body) return sendError(res, body.status, body.error);
      sendResult(res, await once(user, route.id, body, async () => {
        const card = await liveCard(route.id);
        return card ? pressKey(card, body.key, serverOf(card), actions, { tray: body.tray }) : NO_CARD;
      }));
      details.kick(route.id);
    } else if (route.kind === 'answer') {
      const body = parseAnswerBody(raw);
      if ('status' in body) return sendError(res, body.status, body.error);
      sendResult(res, await once(user, route.id, body, async () => {
        const card = await liveCard(route.id);
        return card ? answerSession(card, body, serverOf(card), actions, { user }) : NO_CARD;
      }));
      details.kick(route.id);
    } else if (route.kind === 'screenInput' || route.kind === 'screenSize') {
      const card = await cardFor(res, route.id);
      if (!card) return;
      const pane = await paneOf(res, card);
      if (!pane) return;
      if (route.kind === 'screenInput') {
        const body = parseInputBody(raw);
        if ('status' in body) return sendError(res, body.status, body.error);
        const r = await screens.input(body.stream, user, pane, body.seq, body.ops);
        if (r.status !== 200) return sendError(res, r.status, r.error);
      } else {
        const body = parseSizeBody(raw);
        if ('status' in body) return sendError(res, body.status, body.error);
        const r = await screens.resize(body.stream, user, pane, body);
        if (r.status !== 200) return sendError(res, r.status, r.error);
      }
      sendJson(res, 200, { ok: true });
    } else if (route.kind === 'end') {
      const card = await cardFor(res, route.id);
      if (card) sendResult(res, await endSession(card, serverOf(card), actions));
      cached = undefined;
      details.kick(route.id);
    } else if (route.kind === 'read') {
      const body = parseReadBody(raw);
      if ('status' in body) return sendError(res, body.status, body.error);
      const card = await cardFor(res, route.id, recentCards);
      if (!card) return;
      // Only what the page showed: a session that changed since is news the user has not seen yet.
      if (body.at === undefined || (card.updatedAt ?? 0) <= body.at) await reads.markRead(user, card);
      sendJson(res, 200, { ok: true });
    } else if (route.kind === 'resume') {
      const card = await cardFor(res, route.id);
      if (card) sendResult(res, await resume(card));
      cached = undefined;
    } else if (route.kind === 'start') {
      const body = parseNewSessionBody(raw);
      if ('status' in body) return sendError(res, body.status, body.error);
      const [features, names] = await Promise.all([snapshot.features(), snapshot.sessionNames()]);
      const dir = featureOf(body.dir, features)?.dir;
      const models = webModels(config.claude, dir ? o.composer?.listing(dir) : undefined);
      const r = await startSession(body, features, names, config, actions, models);
      if (r.status === 201) launches.note(r.body.server, r.body.tmuxSession, body.prompt, Date.now());
      sendResult(res, r);
      cached = undefined;
    }
  };

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const method = req.method ?? 'GET';
    const path = (req.url ?? '/').split('?')[0];
    const api = path.startsWith('/api/');
    const publicHost = answeredPublicHost(config, o.publicHost());
    const deny = (html: string, message: string) => (api ? sendError(res, 403, message) : send(res, 403, HTML_TYPE, html));

    if (!hostAllowed(req.headers.host, config.port, publicHost)) return deny(deniedPage({ reason: 'host' }), 'This host is not allowed.');
    const auth = authorize(req.headers, config, { accessKeys: o.accessKeys?.current });
    if (!auth.ok && auth.unknownKey) void o.accessKeys?.refresh();
    if (!auth.ok) return deny(deniedPage(auth), 'Access denied.');
    const route = parseRoute(method, path);
    if ('status' in route) {
      return route.status === 405 ? sendError(res, 405, 'Method not allowed.', { Allow: 'GET, POST' }) : sendError(res, 404, 'Not found.');
    }
    const stream = route.kind === 'screen' || route.kind === 'events' || route.kind === 'detailEvents';
    if (stream && crossSiteRequest(req.headers, config.port, publicHost)) return sendError(res, 403, 'This request did not come from the DevDesk page.');
    if (!isMutating(route)) {
      // The streams stay open as long as the page does: not timed.
      if (stream) return run(req, res, route, auth.user);
      const steps = stepTimer();
      await run(req, res, route, auth.user, steps.mark);
      return noteTiming(`${method} ${route.kind}`, steps);
    }
    const steps = stepTimer();
    const check = mutationCheck(req.headers, config.port, publicHost);
    if (!check.ok) {
      sendError(res, check.status, check.message);
    } else {
      await run(req, res, route, auth.user);
    }
    // One line per action: what, how it went and who; never the text typed.
    noteTiming(`${method} ${route.kind}`, steps);
    const id = 'id' in route ? ` ${route.id}` : '';
    log(`${method} ${route.kind}${id} ${res.statusCode}${auth.user !== undefined ? ` user=${auth.user}` : ''}`);
  };

  const server = createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      log(`${req.method} ${req.url} failed: ${(err as Error).stack ?? err}`);
      if (!res.headersSent) sendError(res, 500, 'Something went wrong in DevDesk.');
      else res.end();
    });
  });
  // Clients that never finish sending a request are dropped (the event stream is a response, so it stays open).
  server.headersTimeout = 20_000;
  server.requestTimeout = 30_000;

  return {
    listen: () =>
      new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen({ port: config.port, host: LOOPBACK, exclusive: true }, () => {
          server.off('error', reject);
          const addr = server.address();
          resolve({ port: typeof addr === 'object' && addr ? addr.port : config.port });
        });
      }),
    close: () =>
      new Promise((resolve) => {
        stopLoop();
        clearInterval(summaryTimer);
        screens.closeAll();
        details.closeAll();
        for (const res of sse.keys()) res.end();
        sse.clear();
        server.close(() => resolve());
        server.closeAllConnections();
      }),
    get clients() {
      return sse.size;
    },
    get screens() {
      return screens.size;
    },
    get details() {
      return details.size;
    },
  };
}
