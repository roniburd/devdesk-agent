/**
 * Claude Code's permission mode, as its status line under the prompt box says it (checked against Claude Code
 * 2.1.330 and 2.1.337): `⏸ manual mode on`, `⏵⏵ accept edits on (shift+tab to cycle)`, `⏸ plan mode on (shift+tab to cycle)`,
 * `⏵⏵ auto mode on (shift+tab to cycle)`, `⏵⏵ bypass permissions on …`; no such line is the default mode. Shift+Tab
 * cycles manual → accept edits → plan → auto (or bypass permissions, when allowed) → manual. Pure: the page uses
 * `nextModeRisky` too.
 */

export type ClaudeMode = 'default' | 'manual' | 'acceptEdits' | 'plan' | 'auto' | 'bypass';

export const MODE_NAMES: Readonly<Record<ClaudeMode, string>> = {
  default: 'Default',
  manual: 'Manual',
  acceptEdits: 'Accept edits',
  plan: 'Plan',
  auto: 'Auto',
  bypass: 'Bypass permissions',
};

const MODES: ReadonlyArray<[RegExp, ClaudeMode]> = [
  [/^manual mode$/i, 'manual'],
  [/^accept edits$/i, 'acceptEdits'],
  [/^plan mode$/i, 'plan'],
  [/^auto mode$/i, 'auto'],
  [/^bypass permissions$/i, 'bypass'],
];

const ANSI = /\x1b\[[0-9;:?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]/g;

// A rule may carry a label at its end (`──── devdesk-agents ─`).
const RULE = /^\s*─{8,}/;

/**
 * The mode the status line under Claude's prompt box shows in `capture` (capture-pane text, colours or not); undefined
 * when the capture shows no status line under a prompt box (a dialog, Claude gone, a frame drawn half way), so the page
 * keeps what it showed. The prompt box is the `❯` line under a rule, down to the next rule; the status lines are under
 * that. With them showing and no mode named there, the mode is the default one.
 */
export function claudeMode(capture: string): ClaudeMode | undefined {
  const lines = capture.replace(ANSI, '').split('\n');
  // The status lines are the last few under the prompt (`❯`); text Claude printed above it never counts.
  let prompt = -1;
  for (let i = lines.length - 1; i >= 0 && i >= lines.length - 30; i--) {
    if (/^\s*❯/.test(lines[i])) {
      prompt = i;
      break;
    }
  }
  // A dialog's cursor row (`❯ 1. Yes`) is no prompt box: the box has a rule over it.
  if (prompt < 1 || !RULE.test(lines[prompt - 1])) return undefined;
  let bottom = prompt + 1;
  while (bottom < lines.length && !RULE.test(lines[bottom])) bottom++;
  const status = lines.slice(bottom + 1).filter((l) => l.trim());
  if (bottom >= lines.length || !status.length) return undefined;
  for (const line of status) {
    const m = /(?:⏵⏵|⏸|⏵)\s+(.+?)\s+on\b/.exec(line);
    if (!m) continue;
    for (const [re, mode] of MODES) if (re.test(m[1].trim())) return mode;
  }
  return 'default';
}

/** Whether Shift+Tab from `mode` turns on auto mode or bypass permissions (or, unknown, might): the page asks first. */
export const nextModeRisky = (mode: ClaudeMode | undefined) => mode === undefined || mode === 'plan' || mode === 'bypass';
