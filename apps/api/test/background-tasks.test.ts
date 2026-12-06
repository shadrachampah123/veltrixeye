import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { BackgroundTasks, SHUTDOWN_DRAIN_MAX_MS, shutdownDrainBudgetMs } from '../src/background-tasks.js';

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Batch 2 — fire-and-forget work that must survive shutdown. Account e-mails
 * are sent AFTER the HTTP response; `onClose` drains them through this class.
 */
describe('BackgroundTasks', () => {
  test('tracks in-flight work and resolves once everything has settled', async () => {
    const tasks = new BackgroundTasks();
    const order: string[] = [];
    tasks.track(delay(30).then(() => order.push('a')));
    tasks.track(delay(10).then(() => order.push('b')));
    assert.equal(tasks.pending, 2);
    assert.equal(tasks.total, 2);
    const result = await tasks.waitForInFlight(1_000);
    assert.deepEqual(result, { pending: 0, timedOut: false });
    assert.deepEqual(order, ['b', 'a']);
    assert.equal(tasks.pending, 0);
    assert.equal(tasks.total, 2, 'total counts everything ever registered');
  });

  test('a rejected task never rejects waitForInFlight and still leaves the set', async () => {
    const tasks = new BackgroundTasks();
    const failing = tasks.track(Promise.reject(new Error('provider down')));
    // The caller keeps responsibility for its own error handling …
    await assert.rejects(failing, /provider down/);
    // … while draining only waits for settlement, never throws.
    assert.deepEqual(await tasks.waitForInFlight(1_000), { pending: 0, timedOut: false });
    assert.equal(tasks.pending, 0);
  });

  test('waitForInFlight is bounded: stuck work times out instead of hanging shutdown', async () => {
    const tasks = new BackgroundTasks();
    let release: (() => void) | undefined;
    const stuck = new Promise<void>((resolve) => {
      release = resolve;
    });
    tasks.track(stuck);
    const t0 = Date.now();
    const result = await tasks.waitForInFlight(50);
    assert.equal(result.timedOut, true);
    assert.equal(result.pending, 1, 'the stuck task is still registered');
    assert.ok(Date.now() - t0 < 1_000, 'returned promptly after the timeout');
    release!();
    await delay(5);
    assert.equal(tasks.pending, 0);
  });

  test('work registered while draining is awaited too (shutdown racing a request that finishes late)', async () => {
    const tasks = new BackgroundTasks();
    tasks.track(delay(20));
    const draining = tasks.waitForInFlight(1_000);
    // Registered after the drain took its first snapshot — like a request that
    // completes during `onClose` and hands its mail to the tracker.
    tasks.track(delay(40));
    tasks.track(delay(60).then(() => tasks.track(delay(40))));
    const result = await draining;
    assert.deepEqual(result, { pending: 0, timedOut: false }, 'the drain keeps going until the set is really empty');
  });

  test('the timeout is a TOTAL budget across rounds, not per round', async () => {
    const tasks = new BackgroundTasks();
    let release: (() => void) | undefined;
    tasks.track(
      delay(30).then(() => {
        tasks.track(
          new Promise<void>((resolve) => {
            release = resolve;
          }),
        );
      }),
    );
    const t0 = Date.now();
    const result = await tasks.waitForInFlight(120);
    assert.equal(result.timedOut, true);
    assert.equal(result.pending, 1);
    assert.ok(Date.now() - t0 < 600, 'stopped shortly after the total budget');
    release!();
    await delay(5);
    assert.equal(tasks.pending, 0);
  });

  test('track returns the original promise so callers can chain it', async () => {
    const tasks = new BackgroundTasks();
    const value = await tasks.track(Promise.resolve(42));
    assert.equal(value, 42);
  });
});

describe('shutdownDrainBudgetMs', () => {
  test('covers both provider attempts of one send, but never exceeds the Render-safe cap', () => {
    assert.equal(shutdownDrainBudgetMs(15_000), 20_000, 'default provider timeout → capped (2×15 s + 1 s = 31 s would exceed the 30 s SIGTERM window)');
    assert.equal(shutdownDrainBudgetMs(8_000), 17_000, 'below the cap: timeout + retry delay margin + timeout');
    assert.equal(shutdownDrainBudgetMs(0), 1_000);
    assert.equal(shutdownDrainBudgetMs(Number.NaN), 1_000, 'a nonsense timeout still yields a small, finite budget');
    assert.equal(shutdownDrainBudgetMs(-5), 1_000);
    for (const t of [1, 1_000, 9_500, 9_499, 60_000, 1_000_000]) {
      const budget = shutdownDrainBudgetMs(t);
      assert.ok(budget > 0 && budget <= SHUTDOWN_DRAIN_MAX_MS, `timeout ${t} → budget ${budget}`);
    }
    assert.ok(SHUTDOWN_DRAIN_MAX_MS < 30_000, 'the cap leaves room inside Render’s documented 30 s SIGTERM → SIGKILL window');
  });
});
