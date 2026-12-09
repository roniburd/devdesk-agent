import type { ClaudeMode } from './web/claudeMode';

/**
 * Types shaped like the Agent Client Protocol's (ACP) tool calls, plans, permission options and session modes, with the
 * helpers that build them from what Claude Code's hooks and transcripts say. Only the hook answer paths use them; the
 * rest of DevDesk keeps its own types. Pure.
 */

/** What a tool call does, by ACP's kinds: the page picks an icon and a summary by it. */
export type ToolKind = 'read' | 'edit' | 'delete' | 'move' | 'search' | 'execute' | 'think' | 'fetch' | 'switch_mode' | 'other';
export type ToolCallStatus = 'pending' | 'in_progress' | 'completed' | 'failed';
/** Text a tool call shows, or a file change (`oldText` is null for a file the call creates). */
export type ToolCallContent = { type: 'content'; text: string } | { type: 'diff'; path: string; oldText: string | null; newText: string };
export interface ToolCall {
  toolCallId: string;
  title: string;
  kind: ToolKind;
  status: ToolCallStatus;
  content: ToolCallContent[];
  /** The files the call reads or changes. */
  locations?: { path: string; line?: number }[];
  /** The tool input as Claude sent it. */
  rawInput?: unknown;
}
export interface PlanEntry {
  content: string;
  priority: 'high' | 'medium' | 'low';
  status: 'pending' | 'in_progress' | 'completed';
}
export type PermissionOptionKind = 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always';
export interface PermissionOption {
  optionId: string;
  name: string;
  kind: PermissionOptionKind;
}
/** Claude Code's permission modes, as its hooks name them in `permission_mode`. */
export type SessionModeId = 'default' | 'acceptEdits' | 'plan' | 'auto' | 'dontAsk' | 'bypassPermissions';
export interface SessionMode {
  id: SessionModeId;
  name: string;
  description?: string;
}

const KINDS: Readonly<Record<string, ToolKind>> = {
  Read: 'read',
  NotebookRead: 'read',
  Edit: 'edit',
  MultiEdit: 'edit',
  Write: 'edit',
  NotebookEdit: 'edit',
  Grep: 'search',
  Glob: 'search',
  Bash: 'execute',
  BashOutput: 'execute',
  KillShell: 'execute',
  WebFetch: 'fetch',
  WebSearch: 'fetch',
  ExitPlanMode: 'switch_mode',
  Task: 'think',
  Agent: 'think',
};

/** The kind of Claude Code's tool `name`; `other` for a tool not listed, such as an MCP server's. */
export function toolKind(name: string): ToolKind {
  return Object.hasOwn(KINDS, name) ? KINDS[name] : 'other';
}

const SESSION_MODES: ReadonlySet<string> = new Set(['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions']);

/**
 * The permission mode a hook's `permission_mode` names, or undefined for anything else. Claude Code calls the default
 * mode `manual` in some versions, so that maps to `default`.
 */
export function sessionModeOf(raw: unknown): SessionModeId | undefined {
  if (raw === 'manual') return 'default';
  return typeof raw === 'string' && SESSION_MODES.has(raw) ? (raw as SessionModeId) : undefined;
}

/**
 * The mode the page shows (`ClaudeMode`, which it reads from the status line) for the hook's mode `m`. `dontAsk` has no
 * status line of its own, so it maps to undefined, as does a missing mode.
 */
export function claudeModeOf(m?: SessionModeId): ClaudeMode | undefined {
  switch (m) {
    case 'default':
    case 'acceptEdits':
    case 'plan':
    case 'auto':
      return m;
    case 'bypassPermissions':
      return 'bypass';
    default:
      return undefined;
  }
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
const record = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/** The file a tool input names (`file_path`, `notebook_path`, or `path`). */
function inputPath(input: Record<string, unknown>): string | undefined {
  return str(input.file_path) ?? str(input.notebook_path) ?? str(input.path);
}

/** The file changes an Edit, MultiEdit or Write input makes; none for other tools or an input without a path. */
function diffsOf(name: string, input: Record<string, unknown>): ToolCallContent[] {
  const path = inputPath(input);
  if (!path) return [];
  const diff = (oldText: unknown, newText: unknown): ToolCallContent[] =>
    typeof newText === 'string' ? [{ type: 'diff', path, oldText: typeof oldText === 'string' ? oldText : null, newText }] : [];
  switch (name) {
    case 'Edit':
      return typeof input.old_string === 'string' ? diff(input.old_string, input.new_string) : [];
    case 'MultiEdit':
      return Array.isArray(input.edits) ? input.edits.flatMap((e) => (typeof record(e).old_string === 'string' ? diff(record(e).old_string, record(e).new_string) : [])) : [];
    case 'Write':
      return diff(null, input.content);
    default:
      return [];
  }
}

/** A short title for a call of tool `name` with `input`: the tool and what it works on (a file, a command, a pattern). */
function titleOf(name: string, input: Record<string, unknown>): string {
  const what =
    name === 'Bash'
      ? str(input.description) ?? str(input.command)
      : inputPath(input) ?? str(input.pattern) ?? str(input.url) ?? str(input.query) ?? str(input.description);
  return what ? `${name} ${what}` : name;
}

/**
 * The ACP tool call for Claude's tool use `t` (its id, tool name and input, and a title when the caller has a better
 * one). An Edit, MultiEdit or Write carries its change as a diff; a Write's `oldText` is null, as for a new file.
 */
export function toolCallOf(t: { id: string; name: string; input?: unknown; title?: string }, status: ToolCallStatus): ToolCall {
  const input = record(t.input);
  const path = inputPath(input);
  return {
    toolCallId: t.id,
    title: t.title ?? titleOf(t.name, input),
    kind: toolKind(t.name),
    status,
    content: diffsOf(t.name, input),
    ...(path ? { locations: [{ path }] } : {}),
    ...(t.input !== undefined ? { rawInput: t.input } : {}),
  };
}

const PLAN_STATUSES: ReadonlySet<string> = new Set(['pending', 'in_progress', 'completed']);

/**
 * The plan entries of a TodoWrite list (`todos`: `{content, status}` items, or the tool input holding them). TodoWrite
 * has no priorities, so each entry is `medium`. Items without text or with an unknown status are left out.
 */
export function planEntriesOf(todos: unknown): PlanEntry[] {
  const items = Array.isArray(todos) ? todos : record(todos).todos;
  if (!Array.isArray(items)) return [];
  return items.flatMap((item): PlanEntry[] => {
    const { content, status } = record(item);
    if (!str(content) || typeof status !== 'string' || !PLAN_STATUSES.has(status)) return [];
    return [{ content: content as string, priority: 'medium', status: status as PlanEntry['status'] }];
  });
}
