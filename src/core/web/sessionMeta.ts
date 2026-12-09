import { parseObject } from '../json';
import type { SessionMeta } from './types';

/**
 * The model, effort and context a session runs with, for the page's session header. The transcript records each API
 * request Claude Code makes for the conversation (`api-request`, with `querySource` `repl_main_thread…` for the main
 * one: its `params.model` and `params.output_config.effort`), and each reply with its model and token usage (checked
 * against Claude Code 2.1.330). How full the context window is shows only on the screen, when the status line under
 * Claude's prompt says it (`Context: 12%`, `context 12%`, or Claude Code's own `Context left until auto-compact: 8%`).
 */

const ANSI = /\x1b\[[0-9;:?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]/g;

/** `claude-opus-5-5`, `global.anthropic.claude-haiku-5-5`, `claude-sonnet-4-5-20250929[1m]` -> `Opus 5.5`, `Haiku 5.5`, `Sonnet 4.5 (1M)`. */
export function modelLabel(id: string): string {
  const big = /\[1m\]$/i.test(id) ? ' (1M)' : '';
  const bare = id.replace(/\[1m\]$/i, '');
  const m = /claude-([a-z]+)((?:-\d{1,2})*)(?:-\d{8})?$/i.exec(bare);
  if (!m) return bare;
  const version = m[2].split('-').filter(Boolean).join('.');
  return `${m[1].charAt(0).toUpperCase()}${m[1].slice(1)}${version ? ` ${version}` : ''}${big}`;
}

interface Line {
  type?: unknown;
  isSidechain?: unknown;
  querySource?: unknown;
  params?: { model?: unknown; output_config?: { effort?: unknown } };
  message?: { model?: unknown; usage?: Record<string, unknown> };
}

const count = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);

/** The model, effort and context tokens from a transcript's last lines (the main conversation's, not a subagent's). */
export function transcriptMeta(lines: readonly string[]): SessionMeta {
  const meta: SessionMeta = {};
  for (let i = lines.length - 1; i >= 0 && (meta.model === undefined || meta.effort === undefined || meta.contextTokens === undefined); i--) {
    const line = lines[i];
    if (!line.includes('"api-request"') && !line.includes('"assistant"')) continue;
    const o = parseObject(line) as Line | undefined;
    if (!o || o.isSidechain === true) continue;
    if (o.type === 'api-request' && typeof o.querySource === 'string' && o.querySource.startsWith('repl_main_thread')) {
      if (meta.model === undefined && typeof o.params?.model === 'string' && o.params.model) meta.model = modelLabel(o.params.model);
      const effort = o.params?.output_config?.effort;
      if (meta.effort === undefined && typeof effort === 'string' && /^[a-z]{1,16}$/.test(effort)) meta.effort = effort;
    } else if (o.type === 'assistant') {
      const model = o.message?.model;
      if (meta.model === undefined && typeof model === 'string' && model && model !== '<synthetic>') meta.model = modelLabel(model);
      const u = o.message?.usage;
      if (meta.contextTokens === undefined && u) {
        const tokens = count(u.input_tokens) + count(u.cache_creation_input_tokens) + count(u.cache_read_input_tokens);
        if (tokens > 0) meta.contextTokens = tokens;
      }
    }
  }
  return meta;
}

/**
 * How full the context is, as the status line under Claude's prompt (the last lines after the `❯` line) says it; Claude
 * Code's own "Context left until auto-compact: N%" counts as 100 − N. Undefined when no such line shows.
 */
export function screenContextPct(capture: string): number | undefined {
  const lines = capture.replace(ANSI, '').split('\n');
  let prompt = -1;
  for (let i = lines.length - 1; i >= 0 && i >= lines.length - 30; i--) {
    if (/^\s*❯/.test(lines[i])) {
      prompt = i;
      break;
    }
  }
  if (prompt < 0) return undefined;
  for (const line of lines.slice(prompt + 1)) {
    const left = /context left[^0-9%]{0,30}(\d{1,3})\s*%/i.exec(line);
    if (left) return clampPct(100 - Number(left[1]));
    const used = /\bcontext\b[^0-9%|·]{0,12}(\d{1,3}(?:\.\d+)?)\s*%/i.exec(line);
    if (used) return clampPct(Math.round(Number(used[1])));
  }
  return undefined;
}

const clampPct = (n: number) => Math.max(0, Math.min(100, n));

/** `transcriptMeta`, with the screen's context percentage; undefined when nothing is known. */
export function sessionMeta(lines: readonly string[], capture: string): SessionMeta | undefined {
  const meta = transcriptMeta(lines);
  const pct = screenContextPct(capture);
  if (pct !== undefined) meta.contextPct = pct;
  return Object.keys(meta).length ? meta : undefined;
}

/**
 * The Claude Code version the newest transcript line names (`"version":"2.1.339"`), as the answer hook reads it; any
 * suffix is dropped. Undefined when no line names one.
 */
export function transcriptClaudeVersion(lines: readonly string[]): string | undefined {
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"version"')) continue;
    const v = (parseObject(lines[i]) as { version?: unknown } | undefined)?.version;
    const m = typeof v === 'string' ? /^\d+\.\d+\.\d+/.exec(v) : null;
    if (m) return m[0];
  }
  return undefined;
}
