/**
 * Long-timeframe freshness boundaries (1d / 3d / 1w / 1M).
 *
 * `checkFreshness` measures a candle's age from its OPEN time
 * (`nowMs − candle.time`) and reports `stale_candle` once
 * `age > STALE_THRESHOLDS_MS[tf]`. The latest CLOSED bar's open is already
 * one full period old, so a threshold below two periods marks a bar that
 * closed moments ago as stale for most of the following period — which is
 * what the former `1d` 36 h, `3d` 4 d, `1w` 8 d and `1M` 35 d values did.
 *
 * The rule pinned here, for every long timeframe: a just-closed bar is fresh
 * for the whole following period, and a bar whose successor has already
 * closed (one full bar missing) is stale. The boundary itself is inclusive
 * (`age == threshold` is fresh, `threshold + 1 ms` is stale) because the
 * check is a strict `>`.
 *
 * Everything is anchored to a fixed `nowMs`: nothing in this file reads the
 * clock and no database is needed, so the boundaries are exact and stable.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { STALE_THRESHOLDS_MS, timeframeMinutes, type Timeframe } from '@veltrixeye/contracts';
import { checkFreshness, checkMultiTimeframeFreshness } from '../src/scanner/freshness.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** Fixed anchor: 2026-12-02T12:00:00.000Z. */
const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);

/** One valid candle whose OPEN is `openTime`; only `time` matters to freshness. */
const candleOpenedAt = (openTime: number) => [
  { time: openTime, open: 100, high: 105, low: 95, close: 102, volume: 1000 },
];

/** The four long timeframes and the two-period threshold each one must carry. */
const LONG_TIMEFRAMES: { tf: Timeframe; thresholdMs: number }[] = [
  { tf: '1d', thresholdMs: 48 * HOUR },
  { tf: '3d', thresholdMs: 6 * DAY },
  { tf: '1w', thresholdMs: 14 * DAY },
  { tf: '1M', thresholdMs: 60 * DAY },
];

describe('Long-timeframe freshness boundaries (1d / 3d / 1w / 1M)', () => {
  for (const { tf, thresholdMs } of LONG_TIMEFRAMES) {
    const periodMs = timeframeMinutes(tf) * MINUTE;

    test(`${tf}: the pinned threshold is exactly two periods (${thresholdMs / HOUR}h)`, () => {
      assert.equal(STALE_THRESHOLDS_MS[tf], thresholdMs, 'the table value this file pins');
      assert.equal(thresholdMs, 2 * periodMs, 'two periods, by construction');
    });

    test(`${tf}: just inside the threshold is fresh, just outside is stale, and the boundary itself is fresh`, () => {
      // Inside — and exactly AT — the threshold: fresh. The check is a strict `>`.
      for (const age of [thresholdMs - HOUR, thresholdMs - MINUTE, thresholdMs - 1, thresholdMs]) {
        const result = checkFreshness({ candles: candleOpenedAt(NOW - age), timeframe: tf, nowMs: NOW });
        assert.equal(result.fresh, true, `${tf}: an open age of ${age} ms must be fresh`);
        assert.equal(result.reason, undefined);
        assert.equal(result.ageMs, age);
        assert.equal(result.thresholdMs, thresholdMs);
      }
      // Outside by a millisecond, or by a minute: stale.
      for (const age of [thresholdMs + 1, thresholdMs + MINUTE, thresholdMs + HOUR]) {
        const result = checkFreshness({ candles: candleOpenedAt(NOW - age), timeframe: tf, nowMs: NOW });
        assert.equal(result.fresh, false, `${tf}: an open age of ${age} ms must be stale`);
        assert.equal(result.reason, 'stale_candle');
      }
    });

    test(`${tf}: the latest CLOSED bar is fresh for the whole following period; one missing full bar is stale`, () => {
      const open = NOW - 10 * periodMs;
      // While the successor (opened at open + period) is still forming, `open` is
      // the latest closed bar and its age runs from one period up to (not including)
      // two periods — every point in that span must be fresh.
      for (const fraction of [1, 1.25, 1.5, 1.75, 1.999]) {
        const nowMs = open + Math.round(fraction * periodMs);
        const result = checkFreshness({ candles: candleOpenedAt(open), timeframe: tf, nowMs });
        assert.equal(result.fresh, true, `${tf}: the latest closed bar at ${fraction} × period must be fresh`);
      }
      // Once the successor has also closed, a full bar is missing: stale from 2 × period + 1 ms.
      const missing = checkFreshness({ candles: candleOpenedAt(open), timeframe: tf, nowMs: open + 2 * periodMs + 1 });
      assert.equal(missing.fresh, false);
      assert.equal(missing.reason, 'stale_candle');
    });
  }

  test('1d: yesterday\'s bar is fresh at 47h59m and stale at 48h01m — the former 36h rule was stale 12h before the next bar existed', () => {
    const open = Date.UTC(2026, 11, 1); // 2026-12-01 00:00Z, the previous daily bar
    const justInside = checkFreshness({ candles: candleOpenedAt(open), timeframe: '1d', nowMs: open + 48 * HOUR - MINUTE });
    assert.equal(justInside.fresh, true);
    assert.equal(justInside.ageMs, 48 * HOUR - MINUTE);
    const justOutside = checkFreshness({ candles: candleOpenedAt(open), timeframe: '1d', nowMs: open + 48 * HOUR + MINUTE });
    assert.equal(justOutside.fresh, false);
    assert.equal(justOutside.reason, 'stale_candle');
    // Under the former 36 h table this same bar was already reported stale at 12:00
    // on the day it was still the latest closed bar.
    const noonNextDay = checkFreshness({ candles: candleOpenedAt(open), timeframe: '1d', nowMs: open + 36 * HOUR + MINUTE });
    assert.equal(noonNextDay.fresh, true, 'an age the old 36h table reported stale is fresh under the two-period rule');
  });

  test('1w: a weekly bar that closed two days ago is fresh for the whole following week, and stale once a full week is missing', () => {
    const open = Date.UTC(2026, 10, 23); // 2026-11-23 00:00Z
    // 9 days after the open = 2 days after it closed: still the latest closed weekly bar.
    const twoDaysAfterClose = checkFreshness({ candles: candleOpenedAt(open), timeframe: '1w', nowMs: open + 9 * DAY });
    assert.equal(twoDaysAfterClose.fresh, true, 'the former 8d rule reported this stale after one day');
    // 14 days after the open the successor week has closed too: a full week is missing.
    const fullWeekMissing = checkFreshness({ candles: candleOpenedAt(open), timeframe: '1w', nowMs: open + 14 * DAY + 1 });
    assert.equal(fullWeekMissing.fresh, false);
    assert.equal(fullWeekMissing.reason, 'stale_candle');
  });

  test('multi-timeframe: a weekly HTF bar that closed two days ago no longer fails the whole setup', () => {
    // htf 1w opened 9 days ago (closed 2 days ago); setup 1d opened 30h ago (closed 6h ago);
    // entry 1h opened 90 min ago (closed 30 min ago). All are the latest closed bar of
    // their role, so the setup must be fresh — the former 1w 8d table made this
    // `htf_stale_candle` for six days in seven.
    const result = checkMultiTimeframeFreshness({
      htf: candleOpenedAt(NOW - 9 * DAY),
      setup: candleOpenedAt(NOW - 30 * HOUR),
      entry: candleOpenedAt(NOW - 90 * MINUTE),
      htfTimeframe: '1w',
      setupTimeframe: '1d',
      entryTimeframe: '1h',
      nowMs: NOW,
    });
    assert.equal(result.fresh, true);
    assert.equal(result.reason, undefined);
    assert.equal(result.htf.ageMs, 9 * DAY);
    assert.equal(result.htf.thresholdMs, 14 * DAY);
  });

  test('multi-timeframe: one missing full weekly bar is still reported against the HTF role', () => {
    const result = checkMultiTimeframeFreshness({
      htf: candleOpenedAt(NOW - (14 * DAY + 1)),
      setup: candleOpenedAt(NOW - 30 * HOUR),
      entry: candleOpenedAt(NOW - 90 * MINUTE),
      htfTimeframe: '1w',
      setupTimeframe: '1d',
      entryTimeframe: '1h',
      nowMs: NOW,
    });
    assert.equal(result.fresh, false);
    assert.equal(result.reason, 'htf_stale_candle');
  });
});
