/**
 * Stage D (B3-4) — design-token contrast.
 *
 * Pins the palette decisions the authenticated-page sweep relies on, so a
 * token edit cannot silently reintroduce a WCAG AA failure:
 *
 *  - the text tiers (ink-50 … ink-300) are AA (≥ 4.5:1) against every neutral
 *    surface text is placed on (page ink-950, sidebar ink-900, panel ink-850,
 *    Card ink-800, inset row ink-750). `ink-300` is the muted-text tier;
 *  - `ink-400` is the GRAPHICS tier (decorative glyphs, field boundaries):
 *    ≥ 3:1 on those surfaces, below 4.5:1 — which is why the component scan in
 *    authenticated-contrast.test.ts rejects it as text;
 *  - the status colours (signal / amber / danger / info) are AA as text;
 *  - one tracked exception: white on `signal-600` (primary button, brand
 *    tiles) is 3.77:1 — fine for large text and UI, below AA for the 14px
 *    button label. Changing it is a brand decision (see docs/accessibility.md);
 *    the test pins the current floor so it cannot drift further;
 *  - no class references a palette step that does not exist (the sweep removed
 *    72 dead `ink-500` classes that Tailwind silently dropped);
 *  - placeholders use the AA muted tier;
 *  - text fields, selects and textareas have a boundary ≥ 3:1 against the
 *    card they sit on (WCAG 1.4.11) — the shared primitives used to rely on a
 *    `border-ink-600` line at 1.49:1.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  WEB_ROOT,
  contrastRatio,
  parseHex,
  readThemeTokens,
  readWebSources,
  scanTags,
  stripComments,
  type Rgb,
} from './support/contrast';

const tokens = readThemeTokens();
const rgb = (name: string): Rgb => parseHex(tokens[name]);
const ratio = (fg: string, bg: string): number => contrastRatio(rgb(fg), rgb(bg));

/** Neutral surfaces text renders on, darkest → lightest. */
const TEXT_SURFACES = ['ink-950', 'ink-900', 'ink-850', 'ink-800', 'ink-750'] as const;
const AA_NORMAL_TEXT = 4.5;
const AA_LARGE_TEXT_AND_GRAPHICS = 3;

test('every text tier is AA (>= 4.5:1) on every neutral surface it is used on', () => {
  assert.ok(Object.keys(tokens).length > 10, 'palette parsed from globals.css');
  for (const fg of ['ink-50', 'ink-100', 'ink-200', 'ink-300']) {
    for (const bg of TEXT_SURFACES) {
      assert.ok(ratio(fg, bg) >= AA_NORMAL_TEXT, `${fg} on ${bg} is ${ratio(fg, bg).toFixed(2)}:1`);
    }
  }
  // The numbers the sweep reports, pinned so the before/after stays true.
  assert.ok(Math.abs(ratio('ink-300', 'ink-800') - 5.87) < 0.01);
  assert.ok(Math.abs(ratio('ink-300', 'ink-950') - 6.46) < 0.01);
});

test('ink-400 is the graphics tier: >= 3:1 on the surfaces it is used on, and below AA for text', () => {
  for (const bg of TEXT_SURFACES) {
    assert.ok(ratio('ink-400', bg) >= AA_LARGE_TEXT_AND_GRAPHICS, `ink-400 on ${bg} is ${ratio('ink-400', bg).toFixed(2)}:1`);
    assert.ok(ratio('ink-400', bg) < AA_NORMAL_TEXT, `ink-400 on ${bg} is ${ratio('ink-400', bg).toFixed(2)}:1 — if it is now AA, relax the text rule in authenticated-contrast.test.ts`);
  }
  // The failure the sweep fixed, pinned: 3.35–3.68:1 as text.
  assert.ok(Math.abs(ratio('ink-400', 'ink-800') - 3.35) < 0.01);
});

test('status and semantic text tokens are AA on the text surfaces', () => {
  for (const fg of ['signal-400', 'signal-500', 'signal-600', 'amber-450', 'danger-450', 'info-450']) {
    for (const bg of TEXT_SURFACES) {
      assert.ok(ratio(fg, bg) >= AA_NORMAL_TEXT, `${fg} on ${bg} is ${ratio(fg, bg).toFixed(2)}:1`);
    }
  }
});

test('tracked exception: white on signal-600 (primary buttons, brand tiles) is 3.77:1 — large-text/UI only, not AA for the button label', () => {
  const r = contrastRatio(parseHex('#ffffff'), rgb('signal-600'));
  assert.ok(r >= AA_LARGE_TEXT_AND_GRAPHICS, `white on signal-600 is ${r.toFixed(2)}:1`);
  // Tripwire: once the brand green meets AA for normal text, remove the
  // exception in authenticated-contrast.test.ts and update docs/accessibility.md.
  assert.ok(r < AA_NORMAL_TEXT, `white on signal-600 is now ${r.toFixed(2)}:1 — remove the tracked exception`);
});

test('every ink / signal / danger / info step referenced in class names exists in the theme (no dead tokens such as ink-500)', () => {
  const re = /(?<![\w-])(ink|signal|danger|info)-(\d{2,3})(?![\w-])/g;
  const missing = new Set<string>();
  for (const [file, source] of readWebSources()) {
    for (const m of stripComments(source).matchAll(re)) {
      if (!tokens[`${m[1]}-${m[2]}`]) missing.add(`${file}: ${m[0]}`);
    }
  }
  assert.deepEqual([...missing], []);
});

test('input placeholders use the AA muted tier (ink-300)', () => {
  const re = /(?<![\w-])placeholder:text-(ink-\d{2,3}|white|black)(?![\w-])/g;
  const seen: string[] = [];
  for (const [file, source] of readWebSources()) {
    for (const m of source.matchAll(re)) {
      seen.push(`${file}: ${m[0]}`);
      assert.equal(m[1], 'ink-300', `${file}: placeholder uses ${m[1]} (${ratio(m[1], 'ink-850').toFixed(2)}:1 on the field fill)`);
    }
  }
  assert.ok(seen.length > 0, 'placeholders exist and were checked');
});

test('text fields, selects and textareas have a boundary >= 3:1 against their card and fill (WCAG 1.4.11)', () => {
  // Shared primitives: the three field components must use the graphics tier.
  const ui = readFileSync(new URL('components/ui.tsx', WEB_ROOT), 'utf8');
  assert.equal((ui.match(/border border-ink-400 bg-ink-850 px-3 py-2 text-sm text-ink-100/g) ?? []).length, 3, 'Input, TextArea and Select use border-ink-400');

  // Every raw text field too (native checkboxes/radios are drawn by the browser).
  const checked: string[] = [];
  for (const [file, source] of readWebSources()) {
    for (const tag of scanTags(stripComments(source))) {
      if (!['input', 'select', 'textarea'].includes(tag.name) || /type="(checkbox|radio|hidden|range|file)"/.test(tag.attrs)) continue;
      if (/(?<![\w-])sr-only(?![\w-])/.test(tag.attrs)) continue;
      const border = /(?<![\w-])border-ink-(\d{2,3})(?![\w-])/.exec(tag.attrs)?.[1];
      if (!border) continue; // unstyled (browser default) — exempt
      checked.push(`${file}: border-ink-${border}`);
      for (const surface of ['ink-800', 'ink-850', 'ink-900']) {
        assert.ok(ratio(`ink-${border}`, surface) >= AA_LARGE_TEXT_AND_GRAPHICS, `${file}: field boundary ink-${border} on ${surface} is ${ratio(`ink-${border}`, surface).toFixed(2)}:1`);
      }
    }
  }
  assert.ok(checked.length >= 7, `raw fields checked: ${checked.length}`);
});
