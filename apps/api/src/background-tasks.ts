/**
 * Fire-and-forget work that must not be dropped by a shutdown.
 *
 * Some account flows (forgot-password, registration-time verification mail,
 * resend) deliberately continue AFTER the HTTP response has been sent — so
 * that response time never depends on account existence and provider latency
 * never reaches the user. That work still has to finish when Render sends
 * SIGTERM during a deploy: a mail that was promised a moment ago must not be
 * lost to `process.exit`.
 *
 * `track()` registers a promise; `waitForInFlight()` resolves when every
 * tracked promise has settled or after `timeoutMs`, whichever comes first,
 * so shutdown can never hang on a stuck provider. Rejections are absorbed
 * here only for the purpose of waiting — the caller is still responsible for
 * handling its own errors (and logging them).
 */
export class BackgroundTasks {
  private readonly inFlight = new Set<Promise<unknown>>();
  private tracked = 0;

  /** Register background work. Returns the same promise for chaining. */
  track<T>(work: Promise<T>): Promise<T> {
    this.tracked += 1;
    const wrapped = work.catch(() => {}).then(() => {
      this.inFlight.delete(wrapped);
    });
    this.inFlight.add(wrapped);
    return work;
  }

  /** Number of promises currently unsettled (health/diagnostics only). */
  get pending(): number {
    return this.inFlight.size;
  }

  /** Total number of promises ever registered (tests). */
  get total(): number {
    return this.tracked;
  }

  /**
   * Wait until NO tracked work remains, bounded by `timeoutMs` in total.
   * Work registered while waiting (a request finishing during the shutdown
   * drain) is awaited as well. Never rejects.
   */
  async waitForInFlight(timeoutMs = 5_000): Promise<{ pending: number; timedOut: boolean }> {
    const deadline = Date.now() + timeoutMs;
    let timedOut = false;
    // Loop: the snapshot taken below may miss work registered after it was
    // taken; repeat until the set is actually empty or the budget is spent.
    while (this.inFlight.size > 0 && !timedOut) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        timedOut = true;
        break;
      }
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), remaining);
      });
      const all = Promise.all([...this.inFlight]).then(() => 'drained' as const);
      const result = await Promise.race([all, timeout]);
      if (timer) clearTimeout(timer);
      timedOut = result === 'timeout';
    }
    return { pending: this.inFlight.size, timedOut };
  }
}
