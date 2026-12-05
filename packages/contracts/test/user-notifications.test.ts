/**
 * User-notification contracts — inbox pagination cursor (review follow-up R2).
 *
 * The cursor is opaque to clients but the server must be strict about what it
 * accepts back: the regex only checks digit classes, so the timestamp half is
 * additionally validated as a REAL calendar date-time (no month 13, no
 * February 30, no hour 24, no second 60). Anything PostgreSQL would refuse
 * must be rejected here as a client error.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  USER_NOTIFICATION_CURSOR_RE,
  isValidNotificationCursorTimestamp,
  userNotificationCursorSchema,
  userNotificationListQuerySchema,
} from '../src/index.js';

const ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const cursor = (timestamp: string) => `${timestamp}|${ID}`;

describe('user notification cursor', () => {
  test('accepts real timestamps at microsecond precision, including leap days', () => {
    for (const ts of [
      '2026-12-04T12:00:00.100000Z',
      '2026-12-04T23:59:59.999999Z',
      '2024-02-29T00:00:00.000000Z', // leap year
      '2000-02-29T12:30:30.250000Z', // divisible by 400 → leap
      '2026-01-01T00:00:00.000000Z',
      '0001-01-01T00:00:00.000000Z',
    ]) {
      assert.equal(isValidNotificationCursorTimestamp(ts), true, ts);
      assert.equal(userNotificationCursorSchema.safeParse(cursor(ts)).success, true, ts);
      assert.match(cursor(ts), USER_NOTIFICATION_CURSOR_RE);
    }
  });

  test('rejects impossible calendar dates and times that the regex alone would let through', () => {
    for (const ts of [
      '9999-99-99T99:99:99.999999Z',
      '2026-13-01T00:00:00.000000Z',
      '2026-00-10T00:00:00.000000Z',
      '2026-02-30T12:00:00.000000Z',
      '2027-02-29T00:00:00.000000Z', // 2027 is not a leap year
      '2100-02-29T00:00:00.000000Z', // divisible by 100, not by 400 → not a leap year
      '2026-04-31T00:00:00.000000Z',
      '2026-01-00T00:00:00.000000Z',
      '2026-01-01T24:00:00.000000Z',
      '2026-01-01T23:60:00.000000Z',
      '2026-01-01T23:59:60.000000Z',
      '0000-01-01T00:00:00.000000Z',
    ]) {
      assert.equal(isValidNotificationCursorTimestamp(ts), false, ts);
      // The regex accepts the digit classes; the calendar refinement must catch it.
      assert.equal(USER_NOTIFICATION_CURSOR_RE.test(cursor(ts)), true, `regex baseline for ${ts}`);
      const parsed = userNotificationCursorSchema.safeParse(cursor(ts));
      assert.equal(parsed.success, false, ts);
    }
  });

  test('rejects structural garbage before any database work', () => {
    for (const value of [
      '',
      'not-a-cursor',
      '2026-12-04T12:00:00.100000Z', // missing id half
      '2026-12-04T12:00:00.100Z|' + ID, // millisecond precision
      '2026-12-04T12:00:00.100000+00:00|' + ID, // offset instead of Z
      '2026-12-04T12:00:00.100000z|' + ID, // lowercase z
      '2026-12-04 12:00:00.100000Z|' + ID, // space instead of T
      `2026-12-04T12:00:00.100000Z|${ID.toUpperCase()}`,
      '2026-12-04T12:00:00.100000Z|3f2504e0-4f89-41d3-9a0c-0305e82c330', // short uuid
      `2026-12-04T12:00:00.100000Z|${ID}|extra`,
      `2026-12-04T12:00:00.100000Z|${ID}' OR 1=1 --`,
      `'; DROP TABLE notifications; --|${ID}`,
    ]) {
      assert.equal(userNotificationCursorSchema.safeParse(value).success, false, value);
      const parsed = userNotificationListQuerySchema.safeParse({ before: value });
      assert.equal(parsed.success, false, value);
    }
  });

  test('list query: valid cursor passes through verbatim, invalid cursor names the field', () => {
    const ok = userNotificationListQuerySchema.safeParse({ before: cursor('2026-12-04T12:00:00.100000Z'), limit: '25', unread: 'true' });
    assert.equal(ok.success, true);
    if (ok.success) {
      assert.equal(ok.data.before, cursor('2026-12-04T12:00:00.100000Z'));
      assert.equal(ok.data.limit, 25);
      assert.equal(ok.data.unread, true);
    }
    const bad = userNotificationListQuerySchema.safeParse({ before: cursor('2026-02-30T12:00:00.000000Z') });
    assert.equal(bad.success, false);
    if (!bad.success) assert.deepEqual(bad.error.issues.map((i) => i.path.join('.')), ['before']);
  });
});
