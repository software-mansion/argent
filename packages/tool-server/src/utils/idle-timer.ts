export const IDLE_CHECK_INTERVAL_MS = 60_000;

interface IdleTimer {
  touch(): void;
  dispose(): void;
  getLastActivityAt(): number;
}

export function createIdleTimer(
  timeoutMs: number,
  onIdle?: () => void,
  isBusy: () => boolean = () => false
): IdleTimer {
  let lastActivityAt = Date.now();
  let interval: ReturnType<typeof setInterval> | null = null;

  if (timeoutMs > 0 && onIdle) {
    const cb = onIdle;
    interval = setInterval(() => {
      if (Date.now() - lastActivityAt >= timeoutMs && !isBusy()) {
        process.stderr.write(
          `[argent] No activity for ${Math.round(timeoutMs / 60_000)}min — shutting down\n`
        );
        cb();
      }
    }, IDLE_CHECK_INTERVAL_MS);
    interval.unref();
  }

  return {
    touch() {
      lastActivityAt = Date.now();
    },
    dispose() {
      if (interval) {
        clearInterval(interval);
        interval = null;
      }
    },
    getLastActivityAt() {
      return lastActivityAt;
    },
  };
}
