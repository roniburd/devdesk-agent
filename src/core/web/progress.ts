import type { ClaudeSpinner } from '../claudePrompt';
import type { SessionCard } from '../sessions';
import type { ToolState, Turn, WorkProgress } from './types';

/** The line under a session's last turn on the web page while Claude works (`✻ Cogitating… 1m 12s · ↓ 3.4k tokens`). */

/**
 * How Claude's turn goes: the spinner's verb, time and tokens; for its time, when the spinner shows none (or none
 * shows), how long ago the hooks saw the turn start, while they say it still works.
 */
export function workProgress(card: Pick<SessionCard, 'state' | 'turnStartedAt'>, spinner: ClaudeSpinner | undefined, now: number): WorkProgress | undefined {
  const progress: WorkProgress = { ...spinner };
  const fromHooks = card.state === 'working' && card.turnStartedAt !== undefined ? Math.max(0, Math.floor((now - card.turnStartedAt) / 1000)) : undefined;
  const seconds = spinner?.seconds ?? fromHooks;
  if (seconds !== undefined) progress.seconds = seconds;
  return Object.keys(progress).length ? progress : undefined;
}

/** `72` -> `1m 12s`, as Claude's spinner counts: `5s`, `1m 0s`, `1h 2m 3s`. */
export function elapsed(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const [h, m] = [Math.floor(s / 3600), Math.floor((s % 3600) / 60)];
  if (h) return `${h}h ${m}m ${s % 60}s`;
  return m ? `${m}m ${s % 60}s` : `${s}s`;
}

/** `Cogitating… 1m 12s · ↓ 3.4k tokens`, its time `since` seconds on from the progress read; `Working…` with nothing known. */
export function progressLine(p: WorkProgress | undefined, since = 0): string {
  const time = p?.seconds !== undefined ? elapsed(p.seconds + since) : undefined;
  const rest = [time, p?.tokens].filter((x): x is string => !!x).join(' · ');
  return `${p?.verb ?? 'Working'}…${rest ? ` ${rest}` : ''}`;
}

/** A tool call of the turn under way, for the session view's status strip. */
export interface WorkStep {
  name: string;
  arg: string;
  state: ToolState;
}

/** `- Bash npm test` -> Bash, npm test; an MCP tool (`mcp__playwright__browser_click`) by its own name. */
export function toolParts(line: string): { name: string; arg: string } {
  const text = line.replace(/^- /, '');
  const space = text.indexOf(' ');
  const name = (space < 0 ? text : text.slice(0, space)).replace(/^mcp__.+?__/, '');
  return { name, arg: space < 0 ? '' : text.slice(space + 1) };
}

/**
 * `dir`'s files by their path inside it: `/w/app/src/a.ts` -> `src/a.ts`, `/w/app` -> `.`; other paths stay. A path
 * counts where one starts (the start, after a space, a quote, `=` or `(`), so `/private/tmp/p/a` is not `/tmp/p`'s. On
 * macOS `/tmp` and `/var` are `/private/tmp` and `/private/var`: either spelling of `dir` counts.
 */
export function relativePaths(text: string, dir: string | undefined): string {
  const root = dir?.replace(/\/+$/, '');
  if (!root) return text;
  const roots = [root];
  if (/^\/private\/(tmp|var)(\/|$)/.test(root)) roots.push(root.slice('/private'.length));
  else if (/^\/(tmp|var)(\/|$)/.test(root)) roots.push(`/private${root}`);
  const alt = roots
    .sort((a, b) => b.length - a.length)
    .map((r) => r.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|');
  return text.replace(new RegExp(`(?<=^|[\\s'"=(])(?:${alt})(?:/|(?=[\\s'")]|$))`, 'g'), (m) => (m.endsWith('/') ? '' : '.'));
}

/** How long after a prompt's transcript time the hooks may say its turn started, for it still to be that turn. */
const TURN_SLACK_MS = 2000;

/**
 * The tool calls since the user's latest prompt (all of them when none is among the turns), oldest first. A message
 * queued during a turn starts none. When the hooks say a turn started after that prompt (and any message queued since) (`turnStartedAt`: the new
 * prompt is not in the transcript yet), none: the calls are the last turn's.
 */
export function turnSteps(turns: readonly Turn[], turnStartedAt?: number): WorkStep[] {
  let from = turns.length;
  while (from > 0 && !(turns[from - 1].kind === 'user' && !turns[from - 1].queued)) from--;
  // The transcript's latest time since that prompt (a message queued since and Claude's calls included: the hooks start
  // a turn again when Claude takes a queued message in).
  const times = turns.slice(Math.max(0, from - 1)).flatMap((t) => (t.at !== undefined ? [t.at] : []));
  if (turnStartedAt !== undefined && times.length && turnStartedAt > Math.max(...times) + TURN_SLACK_MS) return [];
  return turns
    .slice(from)
    .filter((t) => t.kind === 'tool')
    .map((t) => {
      const parts = toolParts(t.text);
      return { name: parts.name, arg: t.arg ?? parts.arg, state: t.state ?? 'done' };
    });
}

// The hook's line for the tool under way (core/hooks.ts `tool_detail`): `Running Bash: npm test`, `Editing src/a.ts`.
const HOOK_TOOLS: ReadonlyArray<[RegExp, string]> = [
  [/^Running agent: (.*)$/, 'Agent'],
  [/^Running (\S+): (.*)$/, ''],
  [/^Editing (.*)$/, 'Edit'],
  [/^Reading (.*)$/, 'Read'],
  [/^Searching (.*)$/, 'Search'],
  [/^Fetching (.*)$/, 'WebFetch'],
  [/^Running (\S+)$/, ''],
];

/** The tool the session card says runs (`Running Bash: npm test` -> Bash, npm test); undefined for other lines. */
export function hookTool(line: string | undefined): { name: string; arg: string } | undefined {
  for (const [re, name] of HOOK_TOOLS) {
    const m = re.exec(line?.trim() ?? '');
    if (m) return name ? { name, arg: m[1] } : { name: m[1].replace(/^mcp__.+?__/, ''), arg: m[2] ?? '' };
  }
  return undefined;
}

export interface WorkStrip {
  /** `Bash · wc -l src/*.js`, or Claude's spinner verb (`Cogitating…`) when no tool is known to run. */
  what: string;
  /** `18s · step 3` (the spinner's tokens too, when the strip shows its verb). */
  meta: string;
  /** Whether `what` names a tool. */
  tool: boolean;
  steps: WorkStep[];
}

/**
 * The status strip over the reply box while Claude works: the tool under way, from the transcript (a call with no
 * result yet) or else from the card's hook line (the transcript may not have it yet; a line naming a call of this turn
 * that finished is old news), else Claude's spinner; how long the turn has run; and which step it is.
 */
export function workStrip(o: {
  turns: readonly Turn[];
  line?: string;
  progress?: WorkProgress;
  since?: number;
  dir?: string;
  turnStartedAt?: number;
  /** A reply this page sent is queued: a turn the hooks start again for it goes on with the same steps. */
  queued?: boolean;
}): WorkStrip {
  const rel = (s: string) => relativePaths(s, o.dir);
  const steps = turnSteps(o.turns, o.queued ? undefined : o.turnStartedAt).map((s) => ({ ...s, arg: rel(s.arg) }));
  const time = o.progress?.seconds !== undefined ? elapsed(o.progress.seconds + (o.since ?? 0)) : undefined;
  let index = -1;
  for (let i = steps.length - 1; i >= 0 && index < 0; i--) if (steps[i].state === 'running') index = i;
  let tool: { name: string; arg: string } | undefined = index >= 0 ? steps[index] : undefined;
  let step = index + 1;
  if (!tool) {
    const hook = hookTool(o.line);
    const arg = hook ? rel(hook.arg) : '';
    const same = (a: string, b: string) => a.slice(0, 40) === b.slice(0, 40);
    const old = !!hook && steps.some((s) => (arg ? same(arg, s.arg) : hook.name === s.name));
    if (hook && !old) {
      tool = { name: hook.name, arg };
      step = steps.length + 1;
    }
  }
  const stepText = step > 0 ? `step ${step}` : steps.length ? `${steps.length} ${steps.length === 1 ? 'step' : 'steps'}` : undefined;
  if (tool) return { what: tool.arg ? `${tool.name} · ${tool.arg}` : tool.name, meta: [time, stepText].filter(Boolean).join(' · '), tool: true, steps };
  return { what: `${o.progress?.verb ?? 'Working'}…`, meta: [time, o.progress?.tokens, stepText].filter(Boolean).join(' · '), tool: false, steps };
}
