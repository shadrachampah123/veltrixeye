/**
 * Stage D follow-up (B3-4) — button label contrast in every state.
 *
 * The shared `buttonClass()` is the single source for `<Button>` and
 * `<LinkButton>`; this test imports it and checks each variant's label against
 * the background it has in each state, from the token values:
 *
 *  - rest: label on the variant background — ≥ 4.5:1 (normal text);
 *  - hover: label on the hover background — ≥ 4.5:1 (the previous primary
 *    variant fell to 2.54:1 here: white on `signal-500`);
 *  - focus-visible: the outline colour against the surfaces the indicator sits
 *    next to (card `ink-800`, page `ink-950`) — ≥ 3:1 (WCAG 1.4.11 / 2.4.11);
 *  - disabled: inactive components are exempt from WCAG 1.4.3. The test pins
 *    that the state IS styled and functionally inactive (`disabled:opacity-50
 *    disabled:pointer-events-none`, unchanged) and records the measured ratio
 *    of the dimmed label as a diagnostic — it is a product floor to revisit,
 *    not a WCAG requirement.
 *
 * The raw controls that mirror the primary variant (CTA links, the starred
 * watchlist toggle, the two skip links) are checked on their class strings:
 * `hover:bg-signal-500` must pair with `text-ink-950`, never `text-white`.
 *
 * Before: white on signal-600 3.77:1 / hover 2.54:1.
 * After: ink-950 on signal-600 5.29:1 / hover 7.86:1 (brand green unchanged).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { buttonClass, type ButtonVariant } from '../components/ui';
import { WEB_ROOT, composite, contrastRatio, parseHex, readThemeTokens, readWebSources, scanTags, type Rgb } from './support/contrast';

const tokens = readThemeTokens();
const rgb = (name: string): Rgb => parseHex(name === 'white' ? '#ffffff' : name === 'black' ? '#000000' : tokens[name]);
const AA_NORMAL_TEXT = 4.5;
const AA_GRAPHICS = 3;
const CARD = rgb('ink-800');
const PAGE = rgb('ink-950');

interface States {
  base: string[];
  hover: string[];
  focus: string[];
  disabled: string[];
}

function splitStates(cls: string): States {
  const states: States = { base: [], hover: [], focus: [], disabled: [] };
  for (const c of cls.split(/\s+/).filter(Boolean)) {
    if (c.startsWith('hover:')) states.hover.push(c.slice(6));
    else if (c.startsWith('focus-visible:')) states.focus.push(c.slice(14));
    else if (c.startsWith('disabled:')) states.disabled.push(c.slice(9));
    else states.base.push(c);
  }
  return states;
}

/** Background of a class list: `bg-<token>` with its alpha (tinted `/NN`), composited over the card. */
function backgroundOf(classes: string[], over: Rgb): { name: string; rgb: Rgb } | null {
  const m = classes.map((c) => /^bg-([a-z]+-\d+)(?:\/(\d+))?$/.exec(c)).filter(Boolean).pop();
  if (!m) return null;
  const base = rgb(m[1]);
  return { name: m[2] ? `${m[1]}/${m[2]}` : m[1], rgb: m[2] ? composite(base, Number(m[2]) / 100, over) : base };
}

function textOf(classes: string[]): string | null {
  const m = classes.map((c) => /^text-([a-z]+-\d+|white|black)$/.exec(c)).filter(Boolean).pop();
  return m ? m[1] : null;
}

const VARIANTS: ButtonVariant[] = ['primary', 'secondary', 'ghost', 'danger'];

test('every button variant keeps its label at AA in the rest and hover states', (t) => {
  for (const variant of VARIANTS) {
    const cls = buttonClass(variant);
    const states = splitStates(cls);
    const label = textOf(states.base);
    assert.ok(label, `${variant}: base label colour`);
    // Rest: an absent background means the label sits on the card; a tinted one
    // is composited over the card, as the browser renders it.
    const restBg = backgroundOf(states.base, CARD);
    const rest = contrastRatio(rgb(label), restBg ? restBg.rgb : CARD);
    assert.ok(rest >= AA_NORMAL_TEXT, `${variant}: label ${label} on ${restBg?.name ?? 'card'} is ${rest.toFixed(2)}:1`);
    // Hover: hover classes override the base classes.
    const hoverLabel = textOf(states.hover) ?? label;
    const hoverBg = backgroundOf(states.hover, CARD) ?? restBg;
    const hover = contrastRatio(rgb(hoverLabel), hoverBg ? hoverBg.rgb : CARD);
    assert.ok(hover >= AA_NORMAL_TEXT, `${variant}: hover label ${hoverLabel} on ${hoverBg?.name ?? 'card'} is ${hover.toFixed(2)}:1`);
    t.diagnostic(`${variant}: rest ${rest.toFixed(2)}:1, hover ${hover.toFixed(2)}:1`);
  }
});

test('the primary button uses the dark label on the unchanged brand green: 5.29:1 at rest, 7.86:1 on hover', () => {
  const states = splitStates(buttonClass('primary'));
  assert.ok(states.base.includes('bg-signal-600'), 'brand green background unchanged');
  assert.ok(states.base.includes('text-ink-950'), 'dark label');
  assert.ok(states.hover.includes('bg-signal-500'), 'hover background unchanged');
  assert.ok(!states.hover.some((c) => c.startsWith('text-')), 'hover does not swap the label colour');
  assert.ok(Math.abs(contrastRatio(rgb('ink-950'), rgb('signal-600')) - 5.29) < 0.01);
  assert.ok(Math.abs(contrastRatio(rgb('ink-950'), rgb('signal-500')) - 7.86) < 0.01);
  assert.ok(!buttonClass('primary').includes('text-white'));
});

test('the focus-visible indicator meets 3:1 against the surfaces it sits next to, for every variant', () => {
  for (const variant of VARIANTS) {
    const states = splitStates(buttonClass(variant));
    assert.ok(states.focus.some((c) => c === 'outline' || c.startsWith('outline-')), `${variant}: has a focus-visible outline`);
    const outline = states.focus.map((c) => /^outline-([a-z]+-\d+)$/.exec(c)).filter(Boolean).pop()?.[1];
    assert.ok(outline, `${variant}: explicit outline colour (not currentColor)`);
    for (const [surfaceName, surface] of [['ink-800', CARD], ['ink-950', PAGE]] as const) {
      const r = contrastRatio(rgb(outline), surface);
      assert.ok(r >= AA_GRAPHICS, `${variant}: focus outline ${outline} against ${surfaceName} is ${r.toFixed(2)}:1`);
    }
    assert.ok(states.focus.includes('outline-offset-2'), `${variant}: the outline is offset outside the button`);
  }
});

test('disabled buttons are styled and functionally inactive; the dimmed label is exempt from WCAG 1.4.3 (recorded, not required)', (t) => {
  for (const variant of VARIANTS) {
    const states = splitStates(buttonClass(variant));
    assert.ok(states.disabled.includes('opacity-50'), `${variant}: disabled dims the control (intended appearance preserved)`);
    assert.ok(states.disabled.includes('pointer-events-none'), `${variant}: disabled is functionally inactive`);
    const label = rgb(textOf(states.base) ?? 'ink-100');
    const bg = backgroundOf(states.base, CARD);
    for (const [surfaceName, surface] of [['card', CARD], ['page', PAGE]] as const) {
      const dimmedBg = bg ? composite(bg.rgb, 0.5, surface) : surface;
      const dimmedLabel = composite(label, 0.5, surface);
      t.diagnostic(`${variant} disabled on ${surfaceName}: ${contrastRatio(dimmedLabel, dimmedBg).toFixed(2)}:1 — inactive component, WCAG 1.4.3 exemption applies`);
    }
  }
});

test('raw controls that mirror the primary variant pair the brand green with the dark label: CTA links, starred toggle, skip links', () => {
  let checked = 0;
  for (const [file, source] of readWebSources()) {
    for (const tag of scanTags(source)) {
      // Labelled controls only: a `hover:bg-signal-500` state on a tag that carries a text
      // colour. (Decorative accents such as `group-hover:bg-signal-500` stripes carry no label.)
      const hasLabel = /(?<![\w-])text-(?:ink|signal|danger|info|amber)-\d+|(?<![\w-])text-white/.test(tag.attrs);
      if (!hasLabel) continue;
      if (!/(^|[\s"'`])hover:bg-signal-500(?![\w-])/.test(tag.attrs) && !tag.attrs.includes('focus:bg-signal-600')) continue;
      checked++;
      assert.ok(!tag.attrs.includes('text-white'), `${file}: white label on the brand green`);
      assert.ok(tag.attrs.includes('text-ink-950'), `${file}: dark label on the brand green`);
    }
  }
  // 3 CTA links (dashboard, dashboard widget, support) + 2 skip links; the starred
  // watchlist toggle has no hover/focus background and is covered by the component scan.
  assert.ok(checked >= 5, `raw brand-green controls checked: ${checked}`);
  // Both skip links: visible only on focus, so the focused label is the one that counts.
  for (const rel of ['components/error-screen.tsx', 'components/public-page.tsx']) {
    const source = readFileSync(new URL(rel, WEB_ROOT), 'utf8');
    assert.ok(source.includes('focus:bg-signal-600'), `${rel}: skip link uses the brand green`);
    assert.ok(source.includes('focus:text-ink-950'), `${rel}: skip link label is the dark label`);
    assert.ok(!source.includes('focus:text-white'), `${rel}: skip link label is not white`);
  }
});
