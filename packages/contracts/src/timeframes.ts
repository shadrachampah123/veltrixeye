import { z } from 'zod';

/**
 * Canonical timeframe vocabulary.
 *
 * The strategy engine MUST operate on these canonical values only.
 * User input (e.g. "1D", "60m", "4H") is normalized into this vocabulary
 * before persistence. Adding a timeframe here is an additive change.
 */
export const TIMEFRAMES = [
  '1m',
  '3m',
  '5m',
  '15m',
  '30m',
  '1h',
  '2h',
  '4h',
  '8h',
  '12h',
  '1d',
  '3d',
  '1w',
  '1M',
] as const;

export type Timeframe = (typeof TIMEFRAMES)[number];

/** The role a timeframe plays inside a strategy. Roles are independent:
 *  a user may pick any combination (e.g. htf_bias=4h, setup=1h, entry=5m). */
export const TIMEFRAME_ROLES = ['htf_bias', 'setup', 'entry'] as const;
export type TimeframeRole = (typeof TIMEFRAME_ROLES)[number];

export const TIMEFRAME_ROLE_LABELS: Record<TimeframeRole, string> = {
  htf_bias: 'Higher-timeframe bias',
  setup: 'Setup timeframe',
  entry: 'Entry timeframe',
};

export const timeframeSchema = z.enum(TIMEFRAMES);
export const timeframeRoleSchema = z.enum(TIMEFRAME_ROLES);

/** A complete per-role timeframe assignment for a strategy version. */
export const strategyTimeframesSchema = z
  .object({
    htf_bias: timeframeSchema,
    setup: timeframeSchema,
    entry: timeframeSchema,
  })
  .strict();
export type StrategyTimeframes = z.infer<typeof strategyTimeframesSchema>;

/** Explicit duration (in minutes) of each canonical timeframe. */
const CANONICAL_MINUTES: Record<string, number> = {
  '1m': 1,
  '3m': 3,
  '5m': 5,
  '15m': 15,
  '30m': 30,
  '1h': 60,
  '2h': 120,
  '4h': 240,
  '8h': 480,
  '12h': 720,
  '1d': 1440,
  '3d': 4320,
  '1w': 10080,
  '1M': 43200, // the canonical MONTH timeframe
};

const MINUTES_BY_CANONICAL = new Map<string, Timeframe>(
  TIMEFRAMES.map((tf) => [`${CANONICAL_MINUTES[tf] ?? 0}min`, tf] as [string, Timeframe]),
);

/**
 * Parse free-form units to a duration in minutes.
 * For free-form input, 'm'/'M' both mean MINUTES (trading convention, e.g.
 * TradingView's "15M"); the month timeframe is only reachable via the
 * canonical value '1M', which `normalizeTimeframe` matches exactly BEFORE
 * this parser runs (see below).
 */
function parseTimeframeMinutes(input: string): number | null {
  const match = /^(\d+)([mhdwM])$/i.exec(input.trim());
  if (!match) return null;
  const num = Number(match[1]);
  const raw = match[2] ?? '';
  const unit = raw === 'm' || raw === 'M' ? 'm' : raw.toLowerCase();
  const unitMinutes = unit === 'm' ? 1 : unit === 'h' ? 60 : unit === 'd' ? 1440 : unit === 'w' ? 10080 : null;
  if (unitMinutes === null) return null;
  return num * unitMinutes;
}

/**
 * Normalize free-form timeframe input ("1D", "60m", "4h", "1m") to a
 * canonical timeframe. Returns `null` when the value is not representable.
 * This is the single place where display formats meet the domain.
 *
 * An exact canonical value is returned as-is, BEFORE the free-form parser.
 * This matters for exactly one entry — the month `1M`: the parser reads `M`
 * as minutes (so "15M" is 15 minutes), which used to turn the canonical
 * month into the 1-minute timeframe. Persisted strategy configs already hold
 * canonical values, so a strategy with `htf_bias: '1M'` was silently scanned
 * on 1-minute candles for that role. Every other canonical value round-trips
 * through the parser unchanged.
 */
export function normalizeTimeframe(input: string): Timeframe | null {
  const trimmed = input.trim();
  if ((TIMEFRAMES as readonly string[]).includes(trimmed)) return trimmed as Timeframe;
  const minutes = parseTimeframeMinutes(trimmed);
  if (minutes === null) return null;
  return MINUTES_BY_CANONICAL.get(`${minutes}min`) ?? null;
}

export function describeTimeframe(tf: Timeframe): string {
  return tf.toUpperCase();
}

/**
 * Nominal duration of a canonical timeframe in minutes (the 1M month is the
 * conventional 30-day 43200). Used for provider pagination, backfill
 * estimates, and resampling math — never for business-logic branching
 * (that belongs to the role; see docs/timeframes.md).
 */
export function timeframeMinutes(tf: Timeframe): number {
  const minutes = CANONICAL_MINUTES[tf];
  if (minutes === undefined) throw new Error(`Unknown timeframe: ${tf}`);
  return minutes;
}
