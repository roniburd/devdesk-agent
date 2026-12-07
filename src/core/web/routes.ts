import { isWebKey } from './keys';
import type { AnswerRequest, KeyRequest, NewSessionRequest, QuestionAnswer, ReadRequest, SendRequest } from './types';

/** The web access routes (see the table in the plan): which request is which, and their bodies checked. */
export type Route =
  | { kind: 'page'; asset: 'html' | 'js' | 'css' }
  | { kind: 'screen'; id: string }
  | { kind: 'cards' }
  | { kind: 'events' }
  | { kind: 'folders' }
  | { kind: 'projects' }
  | { kind: 'composer' }
  | { kind: 'detail'; id: string }
  | { kind: 'send'; id: string }
  | { kind: 'key'; id: string }
  | { kind: 'answer'; id: string }
  | { kind: 'resume'; id: string }
  | { kind: 'end'; id: string }
  | { kind: 'read'; id: string }
  | { kind: 'start' };

export const isMutating = (r: Route) =>
  r.kind === 'send' || r.kind === 'key' || r.kind === 'answer' || r.kind === 'resume' || r.kind === 'end' || r.kind === 'read' || r.kind === 'start';

/** Request bodies over this many bytes get 413 before parsing. */
export const MAX_BODY_BYTES = 131072;
/** Text typed into a session, or a new session's prompt, is at most this many UTF-8 bytes. */
export const MAX_TEXT_BYTES = 65536;

const FIXED: Readonly<Record<string, { GET?: Route; POST?: Route }>> = {
  '/': { GET: { kind: 'page', asset: 'html' } },
  '/app.js': { GET: { kind: 'page', asset: 'js' } },
  '/app.css': { GET: { kind: 'page', asset: 'css' } },
  '/api/sessions': { GET: { kind: 'cards' }, POST: { kind: 'start' } },
  '/api/events': { GET: { kind: 'events' } },
  '/api/folders': { GET: { kind: 'folders' } },
  '/api/projects': { GET: { kind: 'projects' } },
  '/api/composer': { GET: { kind: 'composer' } },
};

const decode = (s: string): string | undefined => {
  try {
    return decodeURIComponent(s);
  } catch {
    return undefined;
  }
};

/** `path` without the query; ids are decodeURIComponent'd (a malformed escape, `.`, `..` or a `/` in one is 404). */
export function parseRoute(method: string, path: string): Route | { status: 404 | 405 } {
  const p = path.split('?')[0];
  const by = (routes: { GET?: Route; POST?: Route }) => (method === 'GET' || method === 'POST' ? routes[method] : undefined) ?? { status: 405 as const };
  if (Object.hasOwn(FIXED, p)) return by(FIXED[p]);
  const m = /^\/api\/sessions\/([^/]+)(?:\/(send|key|answer|resume|end|read|screen))?$/.exec(p);
  if (!m) return { status: 404 };
  const id = decode(m[1]);
  if (!id || id === '.' || id === '..' || id.includes('/')) return { status: 404 };
  if (!m[2]) return by({ GET: { kind: 'detail', id } });
  if (m[2] === 'screen') return by({ GET: { kind: 'screen', id } });
  if (m[2] === 'resume') return by({ POST: { kind: 'resume', id } });
  if (m[2] === 'end') return by({ POST: { kind: 'end', id } });
  if (m[2] === 'read') return by({ POST: { kind: 'read', id } });
  if (m[2] === 'answer') return by({ POST: { kind: 'answer', id } });
  return by({ POST: m[2] === 'send' ? { kind: 'send', id } : { kind: 'key', id } });
}

type BodyError = { status: 400 | 413; error: string };
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const tooLong = (s: string) => Buffer.byteLength(s, 'utf8') > MAX_TEXT_BYTES;

export function parseSendBody(raw: unknown): SendRequest | BodyError {
  if (!isObject(raw) || typeof raw.text !== 'string') return { status: 400, error: 'Send {"text": "…"}.' };
  if (!raw.text.trim()) return { status: 400, error: 'There is nothing to send.' };
  if (tooLong(raw.text)) return { status: 413, error: `The text is over ${MAX_TEXT_BYTES / 1024} KiB.` };
  return { text: raw.text };
}

export function parseKeyBody(raw: unknown): KeyRequest | { status: 400; error: string } {
  if (!isObject(raw) || !isWebKey(raw.key) || (raw.tray !== undefined && typeof raw.tray !== 'boolean')) return { status: 400, error: 'Not a key web access can press.' };
  return raw.tray ? { key: raw.key, tray: true } : { key: raw.key };
}

/** How many questions, choices or rows an answer may name. */
const MAX_ANSWER_ITEMS = 32;
const isIndex = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0 && (v as number) < MAX_ANSWER_ITEMS;
const isToolId = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(v);

/** An answer sheet's answer (see `AnswerRequest`): its kind, the tool call's id, indexes, labels and texts checked. */
export function parseAnswerBody(raw: unknown): AnswerRequest | BodyError {
  const bad = { status: 400 as const, error: 'Not an answer web access can send.' };
  if (!isObject(raw) || typeof raw.sheet !== 'string' || !raw.sheet || raw.sheet.length > 512) return bad;
  const sheet = raw.sheet;
  const text = (v: unknown): string | undefined | BodyError => {
    if (v === undefined) return undefined;
    if (typeof v !== 'string') return bad;
    return tooLong(v) ? { status: 413, error: `The text is over ${MAX_TEXT_BYTES / 1024} KiB.` } : v;
  };
  const isErr = (v: unknown): v is BodyError => isObject(v) && 'status' in v;
  if (raw.kind === 'question') {
    if (!isToolId(raw.tool) || !Array.isArray(raw.answers) || !raw.answers.length || raw.answers.length > MAX_ANSWER_ITEMS) return bad;
    const answers: QuestionAnswer[] = [];
    for (const a of raw.answers) {
      if (!isObject(a) || !Array.isArray(a.choices) || a.choices.length > MAX_ANSWER_ITEMS || !a.choices.every(isIndex)) return bad;
      const t = text(a.text);
      if (isErr(t)) return t;
      answers.push({ choices: [...new Set(a.choices as number[])], ...(t?.trim() ? { text: t } : {}) });
    }
    return { kind: 'question', tool: raw.tool, answers, sheet };
  }
  if (raw.kind === 'chat') return isToolId(raw.tool) ? { kind: 'chat', tool: raw.tool, sheet } : bad;
  if (raw.kind !== 'plan' && raw.kind !== 'dialog') return bad;
  if (!isIndex(raw.choice) || typeof raw.label !== 'string' || !raw.label || raw.label.length > 1000) return bad;
  if (raw.kind === 'dialog') return { kind: 'dialog', choice: raw.choice, label: raw.label, sheet };
  if (!isToolId(raw.tool)) return bad;
  const t = text(raw.text);
  if (isErr(t)) return t;
  return { kind: 'plan', tool: raw.tool, choice: raw.choice, label: raw.label, ...(t?.trim() ? { text: t } : {}), sheet };
}

/** POST api/sessions/<id>/read: `at`, the card's `updatedAt` as the page showed it (a session that changed since stays unread). */
export function parseReadBody(raw: unknown): ReadRequest | BodyError {
  if (!isObject(raw) || (raw.at !== undefined && (typeof raw.at !== 'number' || !Number.isFinite(raw.at)))) return { status: 400, error: 'Send {"at": <updatedAt>}.' };
  return raw.at === undefined ? {} : { at: raw.at as number };
}

export function parseNewSessionBody(raw: unknown): NewSessionRequest | BodyError {
  if (!isObject(raw) || typeof raw.dir !== 'string' || !raw.dir) return { status: 400, error: 'Send {"dir": "…", "prompt": "…"}.' };
  const prompt = raw.prompt === undefined ? '' : raw.prompt;
  if (typeof prompt !== 'string') return { status: 400, error: 'The prompt must be text.' };
  if (tooLong(prompt)) return { status: 413, error: `The prompt is over ${MAX_TEXT_BYTES / 1024} KiB.` };
  const out: NewSessionRequest = { dir: raw.dir, prompt };
  for (const k of ['mode', 'model', 'effort'] as const) {
    const v = raw[k];
    if (v === undefined) continue;
    if (typeof v !== 'string' || v.length > 512) return { status: 400, error: `The ${k} must be a name.` };
    out[k] = v;
  }
  return out;
}
