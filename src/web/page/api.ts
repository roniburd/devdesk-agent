// The daemon's JSON API (core/web/types.ts). URLs are relative, so a proxy serving the page under a path prefix still
// works; the identity comes from the proxy, so requests carry only the same-origin credentials the browser has.
import type { ErrorCode, ErrorResponse } from '../../core/web/types';

export interface ApiResult<T> {
  /** HTTP status; 0 when the request never got an answer. */
  status: number;
  data?: T;
  /** The daemon's message for a failed request, or one the page words. */
  error?: string;
  code?: ErrorCode;
}

const MESSAGES: Record<number, string> = {
  0: "Can't reach DevDesk. Check your connection; the page retries on its own.",
  401: 'Access denied: sign in through your proxy again, then reload.',
  403: 'Access denied: this proxy user is not allowed, or web access is not configured (see the DevDesk manual).',
};

export async function api<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<ApiResult<T>> {
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      credentials: 'same-origin',
      cache: 'no-store',
      headers: body === undefined ? { Accept: 'application/json' } : { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    return { status: 0, error: MESSAGES[0] };
  }
  let json: unknown;
  if ((res.headers.get('Content-Type') ?? '').includes('application/json')) {
    try {
      json = await res.json();
    } catch {
      json = undefined;
    }
  }
  if (res.ok) return { status: res.status, data: json as T };
  const err = json as Partial<ErrorResponse> | undefined;
  const error = typeof err?.error === 'string' && err.error ? err.error : (MESSAGES[res.status] ?? `DevDesk answered ${res.status}.`);
  return { status: res.status, error, code: err?.code };
}

/** Where a tab keeps its id (`clientId`): sessionStorage, so each tab has its own and a reload keeps it. */
const CLIENT_KEY = 'devdesk.clientId';
let tabId: string | undefined;

/** `n` random values below `max`, from the browser's crypto when there is one. */
function randomValues(n: number, max: number): number[] {
  const out = new Uint32Array(n);
  if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(out);
  else for (let i = 0; i < n; i++) out[i] = Math.floor(Math.random() * 0x100000000);
  return [...out].map((v) => v % max);
}

/**
 * This tab's id, sent with every answer, key and reply (`RequestIds.clientId`): made once per tab (a UUID without its
 * dashes, else 32 random hex digits) and kept in sessionStorage.
 */
export function clientId(): string {
  if (tabId) return tabId;
  let id: string | null = null;
  try {
    id = sessionStorage.getItem(CLIENT_KEY);
  } catch {
    // Storage may be off: the id then lasts as long as the page.
  }
  if (!id || !/^[A-Za-z0-9_-]{8,64}$/.test(id)) {
    id = typeof globalThis.crypto?.randomUUID === 'function' ? globalThis.crypto.randomUUID().replace(/-/g, '') : randomValues(32, 16).map((v) => v.toString(16)).join('');
    try {
      sessionStorage.setItem(CLIENT_KEY, id);
    } catch {
      // As above.
    }
  }
  tabId = id;
  return id;
}

/** A new request id (`RequestIds.msgId`): the time in base 36 and 8 random base-36 characters. */
export function newMsgId(): string {
  return Date.now().toString(36) + randomValues(8, 36).map((v) => v.toString(36)).join('');
}
