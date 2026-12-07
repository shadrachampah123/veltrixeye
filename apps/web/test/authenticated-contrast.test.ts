/**
 * Stage D (B3-4) — authenticated & authentication-page contrast.
 *
 * Extends the B3-3 Settings rule to every page: text must be AA against the
 * surface it ACTUALLY renders on. Instead of listing class names, the scan
 * resolves each `text-<token>` class to its enclosing surfaces (page, Card,
 * panel, tinted chip) and computes the WCAG ratio, so a muted caption inside
 * a `Card` is judged against `bg-ink-800`, and a tinted badge against its own
 * composite background.
 *
 * Rules:
 *  1. every base (state-less) `text-*` class is ≥ 4.5:1 on its surface —
 *     normal text. (There is no large muted text in the app; the rule does
 *     not rely on the 3:1 large-text allowance.)
 *  2. `sr-only` content has no visual rendering; state variants (`hover:`,
 *     `placeholder:`, `group-hover:`) are reviewed by the token tests.
 *  3. Decorative glyphs marked `aria-hidden="true"` (arrows, separators) are
 *     not text content and are exempt from a ratio — WCAG 1.4.11 only covers
 *     graphics required to understand the UI. They may use the `ink-400`
 *     graphics tier; the Settings/public pins enforce the same convention.
 *  4. the brand monogram tiles (`{BRAND.short}`, white on `signal-600`,
 *     3.77:1) are logotypes — WCAG 1.4.3 exempts logotypes — and are kept
 *     ≥ 3:1 as graphics. White is NOT accepted on the brand green anywhere
 *     else: the primary button, CTA links, the starred toggle and the
 *     skip links use a dark label (see button-states-contrast.test.ts).
 *
 * Before Stage D the authenticated pages used `text-ink-400` (3.16–3.68:1) and
 * the undefined `text-ink-500` for 328 captions, labels, hints and metadata;
 * all are now `text-ink-300` (5.54–6.46:1).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  readTailwindDefaults,
  readThemeTokens,
  readWebSources,
  scanTextOccurrences,
  type TextOccurrence,
} from './support/contrast';

const AA_NORMAL_TEXT = 4.5;
const AA_LARGE_TEXT_AND_GRAPHICS = 3;

const palette = { ...readTailwindDefaults(), ...readThemeTokens() };
/** Components whose background lives in their own file. */
const componentBackgrounds: Record<string, string> = { Card: 'bg-ink-800', AppShell: 'bg-ink-950' };

interface LogotypeExemption {
  reason: string;
  floor: number;
  matches: (o: TextOccurrence) => boolean;
}

/** WCAG 1.4.3 exempts logotypes; the monogram tiles still have to clear the graphics floor. */
const LOGOTYPE_EXEMPTIONS: LogotypeExemption[] = [
  {
    reason: 'brand monogram tile ({BRAND.short}, white on signal-600): logotype — exempt from 4.5:1, kept >= 3:1',
    floor: AA_LARGE_TEXT_AND_GRAPHICS,
    matches: (o) => o.token === 'white' && o.innermostBackground === 'signal-600' && o.brandMark,
  },
];

const occurrences: TextOccurrence[] = readWebSources()
  .flatMap(([file, source]) => scanTextOccurrences(source, file, palette, componentBackgrounds))
  .filter((o) => !o.variant && !o.srOnly);

test('every palette step used as a text class resolves to a token (no dead tokens such as ink-500)', () => {
  const unknown = occurrences.filter((o) => !Number.isFinite(o.ratio)).map((o) => `${o.file}:${o.line} ${o.cls}`);
  assert.deepEqual(unknown, []);
});

const describe = (o: TextOccurrence): string => `${o.file}:${o.line} ${o.cls} on ${o.backgroundNote} = ${o.ratio.toFixed(2)}:1`;

test('every visible text class is AA (>= 4.5:1) on the surface it renders on', (t) => {
  const failures: string[] = [];
  let checked = 0;
  let logotypes = 0;
  for (const o of occurrences) {
    if (o.ariaHidden || !Number.isFinite(o.ratio)) continue; // decorative glyph — rule 3; unknown steps fail above
    const exemption = LOGOTYPE_EXEMPTIONS.find((e) => e.matches(o));
    if (exemption) logotypes++;
    const floor = exemption ? exemption.floor : AA_NORMAL_TEXT;
    checked++;
    if (o.ratio < floor) failures.push(describe(o));
  }
  assert.deepEqual(failures, []);
  // Sanity: the scanner must actually see the app, not match nothing.
  assert.ok(checked > 800, `text classes checked: ${checked}`);
  t.diagnostic(`${checked} visible text classes checked, ${logotypes} logotype tiles at the graphics floor, ${occurrences.length - checked} decorative aria-hidden glyphs`);
});

test('white appears on the brand green only on the monogram tiles — every control on signal-600 carries the dark label', () => {
  const whiteOnGreen = occurrences.filter((o) => o.token === 'white' && o.innermostBackground === 'signal-600' && !o.ariaHidden);
  assert.ok(whiteOnGreen.length >= 10, 'monogram tiles are present');
  for (const o of whiteOnGreen) assert.ok(o.brandMark, describe(o));
  // The primary button, CTA links, starred toggle and skip links: ink-950 on signal-600 (5.29:1).
  const darkOnGreen = occurrences.filter((o) => o.token === 'ink-950' && o.innermostBackground === 'signal-600');
  assert.ok(darkOnGreen.length >= 4, `dark labels on the brand green: ${darkOnGreen.length}`);
  for (const o of darkOnGreen) assert.ok(o.ratio >= AA_NORMAL_TEXT, describe(o));
});

test('authenticated and authentication pages use the muted tier ink-300 for text; sub-AA ink tiers appear only on aria-hidden glyphs', () => {
  const offenders = occurrences
    .filter((o) => /^ink-[4-9]00$/.test(o.token) && !o.ariaHidden)
    .map(describe);
  assert.deepEqual(offenders, []);
});

test('the authenticated route tree and the auth pages are covered by the scan', () => {
  const files = new Set(occurrences.map((o) => o.file));
  for (const expected of [
    'app/dashboard/page.tsx',
    'app/strategies/page.tsx',
    'app/strategies/[id]/page.tsx',
    'app/scanner/page.tsx',
    'app/setups/page.tsx',
    'app/backtests/[id]/page.tsx',
    'app/alerts/[id]/page.tsx',
    'app/markets/page.tsx',
    'app/trading/page.tsx',
    'app/workbench/page.tsx',
    'app/login/page.tsx',
    'app/register/page.tsx',
    'components/ui.tsx',
    'components/setup-panels.tsx',
    'components/paper-execution-panel.tsx',
    'components/scanner-observability.tsx',
  ]) {
    assert.ok(files.has(expected), `${expected} is scanned`);
  }
  // Representative before → after: the sweep moved 317 muted captions to
  // ink-300 (3.16–3.68:1 → ≥ 5.00:1 on every surface they render on; 5.87 on
  // a Card, 6.46 on the page — the token numbers are pinned in
  // design-tokens-contrast.test.ts).
  const muted = occurrences.filter((o) => o.token === 'ink-300' && !o.ariaHidden);
  assert.ok(muted.length >= 600, `muted-tier text classes: ${muted.length}`);
  for (const o of muted) assert.ok(o.ratio >= AA_NORMAL_TEXT, describe(o));
  // And the graphics tier survives only on decorative glyphs.
  const ink400 = occurrences.filter((o) => o.token === 'ink-400');
  assert.ok(ink400.length >= 10 && ink400.every((o) => o.ariaHidden), 'ink-400 is used only on aria-hidden glyphs');
});
