import type { ScreenLine } from './types';

/** How a screen frame follows from the one before (ScreenFrame): pure, for the daemon and the page alike. */

/**
 * How `next` follows from `prev` (lines compared by key): drop `drop` lines from the top of `prev`, keep the `keep`
 * after them, and append the rest of `next`. A screen that scrolled by k lines is drop k, keep (all but what changed
 * at the bottom); a full redraw is drop 0, keep 0. Picks the drop that keeps the most lines (n is a few hundred).
 */
export function screenDiff(prev: readonly string[], next: readonly string[]): { drop: number; keep: number } {
  let best = { drop: 0, keep: 0 };
  for (let drop = 0; drop < prev.length && prev.length - drop > best.keep; drop++) {
    let keep = 0;
    while (keep < next.length && drop + keep < prev.length && prev[drop + keep] === next[keep]) keep++;
    if (keep > best.keep) best = { drop, keep };
  }
  return best;
}

/** `prev` with `frame` applied (see `ScreenFrame`). */
export function applyScreenFrame<T>(prev: readonly T[], frame: { drop: number; keep: number; lines: readonly T[] }): T[] {
  return [...prev.slice(frame.drop, frame.drop + frame.keep), ...frame.lines];
}

/** A screen line's key, to compare captures. */
export const lineKey = (l: ScreenLine) => JSON.stringify(l);
