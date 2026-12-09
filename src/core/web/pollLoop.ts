/** A loop that runs `tick` `ms` after the previous one finished, from start() to stop(). */
export interface PollLoop {
  /** Starts the loop; does nothing when it runs (a tick under way included). */
  start(): void;
  /** Stops it: a tick under way finishes, but nothing more is scheduled. */
  stop(): void;
  /**
   * While the loop runs, a tick now instead of at its time: at once when none is under way, else right after the one
   * under way (a tick that started before the change it is asked for may have missed it). Does nothing when stopped.
   */
  now(): void;
}

/**
 * One tick at a time and one timer at most: a start() while a tick is under way (a client connecting while the
 * snapshot is read), even after a stop(), never starts a second chain. A tick that throws doesn't end the loop.
 */
export function pollLoop(tick: () => Promise<void>, ms: number): PollLoop {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let ticking = false;
  let wanted = false;
  let again = false;
  const schedule = () => {
    timer = setTimeout(() => void run(), ms);
  };
  const run = async () => {
    timer = undefined;
    ticking = true;
    try {
      await tick();
    } catch {
      // The tick reports its own errors; the loop goes on.
    } finally {
      ticking = false;
    }
    if (again && wanted && !timer) {
      again = false;
      return void run();
    }
    again = false;
    if (wanted && !timer) schedule();
  };
  return {
    start: () => {
      wanted = true;
      if (!timer && !ticking) schedule();
    },
    stop: () => {
      wanted = false;
      again = false;
      clearTimeout(timer);
      timer = undefined;
    },
    now: () => {
      if (!wanted) return;
      if (ticking) {
        again = true;
        return;
      }
      clearTimeout(timer);
      void run();
    },
  };
}
