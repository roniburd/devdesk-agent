import { promptText, toolLine } from '../insights';
import { parseObject } from '../json';
import { slashCommand, truncate } from '../text';
import { answerText } from './answerSheet';
import type { Turn } from './types';

export { slashCommand };

/** A session's conversation as the page's Transcript tab shows it, from the end of its transcript. */

/** How many prompts and replies the detail gives (with the tool calls between them, which don't count). */
export const DETAIL_TURNS = 40;
/** How much of the transcript's end the detail reads. */
export const DETAIL_TAIL_BYTES = 262144;
/** How far back the detail reads at most, when tool output leaves too few messages in the first read. */
export const DETAIL_MAX_TAIL_BYTES = 4194304;
// A reply's tables and lists run long: cap it well past a phone screen, not mid-table.
const TEXT_MAX = 8000;

interface Entry {
  type?: unknown;
  subtype?: unknown;
  uuid?: unknown;
  isSidechain?: unknown;
  isMeta?: unknown;
  isCompactSummary?: unknown;
  timestamp?: unknown;
  content?: unknown;
  message?: { content?: unknown };
  attachment?: { type?: unknown; prompt?: unknown };
  /** What Claude Code made of a tool result (AskUserQuestion's `answers`). */
  toolUseResult?: unknown;
}

interface Result {
  failed: boolean;
  block: { content?: unknown; is_error?: unknown };
  extra?: unknown;
}

/** What Claude Code writes as the user's line when Escape stops Claude: shown as a note, not as the user's words. */
// The summary Claude Code starts a compacted conversation with (core/hooks.ts COMPACT_CONTINUATION): not the user's words.
const COMPACTED = /^\s*This session is being continued from a previous conversation/i;
const INTERRUPTED = /^\[Request interrupted by user[^\]]*\]$/;
// Escape sequences in a local command's output (`/context` draws in colour).
const ANSI = /\u001b(\[[0-9;?:]*[ -/]*[@-~]|\][^\u0007\u001b]*(\u0007|\u001b\\)|.)/g;
const tag = (text: string, name: string) => new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(text)?.[1];

/** What a command run in Claude Code itself printed (`<local-command-stdout>`), without its colours; undefined for other text. */
export function localOutput(text: string): string | undefined {
  const out = tag(text, 'local-command-stdout') ?? tag(text, 'local-command-stderr');
  return out === undefined ? undefined : out.replace(ANSI, '').replace(/\s+$/, '').replace(/^\n+/, '');
}

/** A user line's text blocks (or its string), joined; '' when it holds a tool result. */
function userText(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content) || content.some((b) => (b as { type?: unknown } | null)?.type === 'tool_result')) return '';
  return content
    .filter((b) => (b as { type?: unknown } | null)?.type === 'text')
    .map((b) => String((b as { text?: unknown }).text ?? ''))
    .join('\n')
    .trim();
}

// What a tool call works on, as the card's hook line says it (core/hooks.ts `tool_detail`): the command before its description.
const STEP_KEYS = ['command', 'file_path', 'notebook_path', 'pattern', 'url', 'query', 'description', 'skill', 'prompt'] as const;

/** How much of a tool call's result the detail holds, for the row that opens to show it. */
export const TOOL_RESULT_LINES = 60;
export const TOOL_RESULT_CHARS = 4000;
/** How many lines of an Edit's or a Write's change the detail holds. */
export const TOOL_DIFF_LINES = 80;

const str = (v: unknown) => (typeof v === 'string' ? v : '');

/** A tool result's text: a string, or its text blocks joined (an image says so). */
function resultBody(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((b) => {
      const x = b as { type?: unknown; text?: unknown } | null;
      return x?.type === 'text' ? str(x.text) : x?.type === 'image' ? '[image]' : '';
    })
    .filter(Boolean)
    .join('\n');
}

/**
 * What a tool call's row shows once opened, from its input and its result: Bash's description, an Edit's or a Write's
 * change (`diff`, with how many lines it added and removed), and the first lines of what it returned.
 */
export function toolDetail(block: Record<string, unknown>, result: Result | undefined): Partial<Turn> {
  const name = str(block.name);
  const input = block.input && typeof block.input === 'object' ? (block.input as Record<string, unknown>) : {};
  const out: Partial<Turn> = { ...(name ? { tool: name } : {}) };
  const note = str(input.description).trim();
  if (note && name !== 'Task' && name !== 'Agent') out.note = truncate(note.replace(/\s+/g, ' '), 200);
  const split = (t: string) => (t ? t.replace(/\n$/, '').split('\n') : []);
  let diff: string[] = [];
  let added = 0;
  let removed = 0;
  if (name === 'Edit' || name === 'MultiEdit') {
    const edits = Array.isArray(input.edits) ? (input.edits as Array<Record<string, unknown>>) : [input];
    for (const e of edits) {
      const before = split(str(e?.old_string));
      const after = split(str(e?.new_string));
      // Lines both sides have at their start and end are the context: unchanged.
      let head = 0;
      while (head < before.length && head < after.length && before[head] === after[head]) head++;
      let tail = 0;
      while (tail < before.length - head && tail < after.length - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
      const gone = before.slice(head, before.length - tail);
      const came = after.slice(head, after.length - tail);
      removed += gone.length;
      added += came.length;
      diff.push(...before.slice(0, head).map((l) => ` ${l}`), ...gone.map((l) => `-${l}`), ...came.map((l) => `+${l}`), ...before.slice(before.length - tail).map((l) => ` ${l}`));
    }
  } else if (name === 'Write') {
    diff = split(str(input.content)).map((l) => `+${l}`);
    added = diff.length;
  }
  if (diff.length) {
    out.diff = diff.length > TOOL_DIFF_LINES ? [...diff.slice(0, TOOL_DIFF_LINES), ` … ${diff.length - TOOL_DIFF_LINES} more lines`] : diff;
    out.added = added;
    out.removed = removed;
  }
  // An edit's result only says it was made; its change says more.
  if (result && !(diff.length && !result.failed)) {
    const text = resultBody(result.block.content).replace(/\s+$/, '');
    if (text) {
      const lines = text.split('\n');
      let shown = lines.slice(0, TOOL_RESULT_LINES).join('\n');
      if (shown.length > TOOL_RESULT_CHARS) shown = `${shown.slice(0, TOOL_RESULT_CHARS)}…`;
      out.result = shown;
      if (lines.length > TOOL_RESULT_LINES) out.resultLines = lines.length;
    }
  }
  return out;
}

/** A tool call's argument for the status strip (`wc -l src/*.js`); '' without one. */
function stepArg(block: Record<string, unknown>): string {
  const input = block.input && typeof block.input === 'object' ? (block.input as Record<string, unknown>) : {};
  const key = STEP_KEYS.find((k) => typeof input[k] === 'string' && (input[k] as string).trim());
  const first = key ? (input[key] as string).trim().split('\n')[0] : '';
  return truncate(first.replace(/\s+/g, ' ').trim(), 200);
}

/** Each tool call's result by its id, from the user lines: whether it failed, the block, and the line's toolUseResult. */
function toolResults(entries: readonly (Entry | undefined)[]): Map<string, Result> {
  const results = new Map<string, Result>();
  for (const e of entries) {
    const content = e?.type === 'user' ? e.message?.content : undefined;
    if (!Array.isArray(content)) continue;
    for (const b of content) {
      const r = b as { type?: unknown; tool_use_id?: unknown; is_error?: unknown; content?: unknown } | null;
      if (r?.type === 'tool_result' && typeof r.tool_use_id === 'string') results.set(r.tool_use_id, { failed: r.is_error === true, block: r, extra: e!.toolUseResult });
    }
  }
  return results;
}

/**
 * Main-chain user prompts (promptText, skipping isMeta and tool results; and the messages queued during a turn,
 * `queued_command` attachments), the slash commands the user ran (`/greet Ana`, as a prompt), what a command run in
 * Claude Code printed ('output'), an interrupt ('system', `Interrupted`), assistant text blocks, one 'tool' Turn per
 * tool_use with its state (running until its result shows), and after an AskUserQuestion or ExitPlanMode call with
 * its result what you answered ('answer', `answerText`); the last `max` entries that are not tool calls, with the
 * tool calls among them. Each text capped at 8000 chars. Lines that are not JSON objects (the first, cut by the tail
 * read) are skipped. Each turn's id is its line's uuid (and the block's index in an assistant line), so the page can
 * tell a turn it has from a new one.
 */
export function transcriptTurns(lines: readonly string[], max = DETAIL_TURNS): Turn[] {
  const entries = lines.map((line) => parseObject(line) as Entry | undefined);
  const results = toolResults(entries);
  const turns: Turn[] = [];
  let uuid: string | undefined;
  let stamp: number | undefined;
  const add = (kind: Turn['kind'], text: string, extra: Partial<Turn> = {}, part?: number | string) =>
    turns.push({
      kind,
      text: truncate(text, TEXT_MAX),
      ...(uuid ? { id: part === undefined ? uuid : `${uuid}:${part}` } : {}),
      ...(stamp !== undefined ? { at: stamp } : {}),
      ...extra,
    });
  for (const e of entries) {
    if (!e || e.isSidechain === true) continue;
    uuid = typeof e.uuid === 'string' && e.uuid ? e.uuid : undefined;
    const ms = typeof e.timestamp === 'string' ? Date.parse(e.timestamp) : NaN;
    stamp = Number.isFinite(ms) ? ms : undefined;
    const content = e.message?.content;
    if (e.type === 'user' && (e.isCompactSummary === true || (e.isMeta !== true && COMPACTED.test(userText(content))))) {
      // After /compact (or a compaction of its own): a note, the summary folded under it.
      add('system', 'Conversation compacted', { detail: truncate(userText(content), TEXT_MAX) });
    } else if (e.type === 'user' && e.isMeta !== true) {
      const raw = userText(content);
      const command = slashCommand(raw);
      const output = command === undefined ? localOutput(raw) : undefined;
      if (command) add('user', command);
      else if (output !== undefined) {
        if (output) add('output', output);
      } else if (INTERRUPTED.test(raw)) add('system', 'Interrupted');
      else {
        const p = promptText(content);
        if (p) add('user', p);
      }
    } else if (e.type === 'system' && e.subtype === 'local_command' && typeof e.content === 'string') {
      // A command Claude Code ran itself (`/context`, `/model`): the command as typed, then what it printed.
      const command = slashCommand(e.content);
      const output = command === undefined ? localOutput(e.content) : undefined;
      if (command) add('user', command);
      else if (output) add('output', output);
    } else if (e.type === 'attachment' && e.attachment?.type === 'queued_command' && typeof e.attachment.prompt === 'string' && e.attachment.prompt.trim()) {
      // A message sent while Claude worked, which Claude took in during its turn (it is no user entry of its own).
      add('user', e.attachment.prompt.trim(), { queued: true });
    } else if (e.type === 'assistant' && Array.isArray(content)) {
      content.forEach((b, i) => {
        if (!b || typeof b !== 'object') return;
        const block = b as Record<string, unknown>;
        if (block.type === 'tool_use') {
          const result = typeof block.id === 'string' ? results.get(block.id) : undefined;
          const arg = stepArg(block);
          add('tool', toolLine(block), { state: result === undefined ? 'running' : result.failed ? 'error' : 'done', ...(arg ? { arg } : {}), ...toolDetail(block, result) }, i);
          // What you answered Claude's questions or plan with, under the call.
          const answer = result && typeof block.name === 'string' ? answerText(block.name, result.block, result.extra) : undefined;
          if (answer) add('answer', answer, {}, `${i}:answer`);
        } else if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) add('assistant', block.text.trim(), {}, i);
      });
    }
  }
  // Back to the max-th message from the end: the tool calls before it go with the earlier messages.
  let start = turns.length;
  for (let said = 0; start > 0 && said < max; ) if (turns[--start].kind !== 'tool') said++;
  return turns.slice(start);
}
