/** `s` cut to at most `max` characters, ending in `…` when cut. */
export function truncate(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

/** `s` on one line: runs of whitespace become one space, ends trimmed. */
export const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim();

/** `s` on one line, cut to `max` characters; undefined when it is empty. */
export function clip(s: string | undefined, max: number): string | undefined {
  const t = s ? oneLine(s) : '';
  return t ? truncate(t, max) : undefined;
}

/**
 * A prompt as a title shows it: on one line (`oneLine`), without the `<pasted_content id="…">` tags Claude Code wraps
 * around pasted text (what was pasted stays).
 */
export const promptLine = (s: string): string => oneLine(unwrapPasted(s));

/**
 * `s` without the `<pasted_content id="…">` and `</pasted_content>` tags Claude Code wraps around a bracketed paste (a
 * reply of several lines sent from web access or the board): what was pasted stays, with its line breaks.
 */
export const unwrapPasted = (s: string): string => s.replace(/<\/?pasted_content\b[^>]*>\n?/g, '').trim();

const tagText = (text: string, name: string) => new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(text)?.[1];

/** A slash command as the user typed it (`/greet Ana`), from the wrapper Claude Code records it in; undefined for other text. */
export function slashCommand(text: string): string | undefined {
  const name = tagText(text, 'command-name')?.trim();
  if (!name) return undefined;
  const args = tagText(text, 'command-args')?.trim();
  return args ? `${name} ${args}` : name;
}
