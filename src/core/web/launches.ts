import type { SessionCard } from '../sessions';
import { FIRST_PROMPT_MAX } from '../sessionInfo';
import { promptLine, truncate } from '../text';

/**
 * The sessions the daemon started (POST api/sessions), remembered for a while by their tmux session: when it started
 * one and with what prompt. A new session's card knows neither until Claude's registry, hooks and transcript catch
 * up, so until then the card takes them from here: its name is its prompt from the first moment (not "Claude in
 * project"), and the page knows it is starting up (`startingUp`).
 */

/** How long a start is remembered: long past the time its hooks and transcript take to show up. */
export const LAUNCH_KEEP_MS = 10 * 60_000;

export class LaunchMemo {
  private readonly starts = new Map<string, { at: number; prompt?: string }>();

  constructor(private readonly keepMs = LAUNCH_KEEP_MS) {}

  /** The daemon started tmux session `tmuxSession` on `server` at `at`, with `prompt` ('' for none). */
  note(server: string, tmuxSession: string, prompt: string, at: number): void {
    const line = promptLine(prompt).trim();
    // A slash command is no prompt of the user's (Claude Code runs it); the transcript says what it became.
    this.starts.set(`${server}\n${tmuxSession}`, { at, ...(line && !line.startsWith('/') ? { prompt: truncate(line, FIRST_PROMPT_MAX) } : {}) });
  }

  /** Gives each card of a session started here what it does not know yet: its first prompt and when it started. */
  apply(cards: readonly SessionCard[], now: number): void {
    for (const [k, v] of this.starts) if (now - v.at > this.keepMs) this.starts.delete(k);
    if (!this.starts.size) return;
    for (const card of cards) {
      if (!card.tmuxSession || !card.tmuxServer) continue;
      const start = this.starts.get(`${card.tmuxServer}\n${card.tmuxSession}`);
      if (!start) continue;
      if (start.prompt && !card.firstPrompt) card.firstPrompt = start.prompt;
      if (card.startedAt === undefined && card.sessionStartedAt === undefined) card.startedAt = start.at;
    }
  }
}
