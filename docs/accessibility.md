# Accessibility

## Authenticated-page contrast (B3-4 Stage D) — 2026-12-07 checkpoint

Web-only change (`apps/web`). The sweep covers muted text on every
authenticated route (`/dashboard`, `/strategies`, `/scanner`, `/setups`,
`/backtests`, `/alerts`, `/markets`, `/trading`, `/workbench`, `/settings`),
the authentication pages (`/login`, `/register`) and the shared components
they render, the boundary of text fields (WCAG 1.4.11) and — after the first
review — the primary-button label in every state. It changes **no token
value** — the ink palette and the brand greens are exactly as before — and
nothing in the API, middleware, environment variables or
Vercel/Render/Neon configuration.

The app is dark-only (`color-scheme: dark` in `apps/web/app/globals.css`);
there is no light theme to audit.

### Palette convention

Ratios are WCAG 2.x against the page (`ink-950`), the `Card` (`ink-800`) and
inset panels/rows (`ink-850` / `ink-750`), computed from the token values.

| Tier | Token | Ratio on page / Card / panel | Used for |
| --- | --- | --- | --- |
| primary text | `ink-50`, `ink-100` | 13.5–18.2 : 1 | body copy, headings, values |
| secondary text | `ink-200` | 9.6–11.2 : 1 | emphasised labels, neutral badge text |
| **muted text** | `ink-300` | 5.5–6.5 : 1 (5.0 on `ink-700`) | captions, table headers, `<dt>` labels, hints, metadata, empty states, placeholders |
| graphics only | `ink-400` | 3.2–3.7 : 1 (2.9 on `ink-700`, 2.3 on `ink-600`) | decorative glyphs marked `aria-hidden="true"` (arrows, separators) and the text-field boundary. **Never text** — it is below 4.5:1 on every surface |
| — | `ink-500` | does not exist | Tailwind v4 generates no CSS for it; the class is a silent no-op and the element inherits its parent colour. The token test rejects it |
| status | `signal-400/500/600`, `amber-450`, `danger-450`, `info-450` | 4.5–10.4 : 1 | links, badges, alerts, validation messages |

Rules enforced by tests (`apps/web/test/design-tokens-contrast.test.ts`,
`apps/web/test/authenticated-contrast.test.ts`, and the existing Settings /
public pins):

- every base `text-*` class is ≥ 4.5:1 on the surface it actually renders on.
  The test resolves each class to its enclosing surfaces (page, `Card`,
  panel, tinted chip composited in sRGB) rather than trusting token names;
- the brand green (`signal-600`, hover `signal-500`) carries the dark label
  `text-ink-950` on every control — the shared primary button, CTA links, the
  starred watchlist toggle and the skip links: 5.29 : 1 at rest, 7.86 : 1 on
  hover, focus outline `signal-500` ≥ 7 : 1 against the card/page, disabled
  unchanged (`disabled:opacity-50`, exempt as an inactive component — measured
  2.1 : 1 dimmed). `button-states-contrast.test.ts` checks each variant in
  each state from `buttonClass()`; the component scan rejects white on the
  green anywhere except the `{BRAND.short}` monogram tiles;
- `ink-400` may appear only on `aria-hidden="true"` glyphs; `ink-500` never;
- placeholders use `placeholder:text-ink-300`;
- text fields, selects and textareas carry `border-ink-400` — 3.35 : 1 against
  the `Card` they sit on (the previous `border-ink-600` line was 1.49 : 1, and
  the fill `bg-ink-850` vs `bg-ink-800` is 1.08 : 1, so the border was the only
  boundary). Native checkboxes/radios are drawn by the browser and exempt;
- disabled states keep their intended look (`disabled:opacity-50`) — inactive
  components are exempt from 1.4.3 and were deliberately left alone;
- tinted callouts: text on a `bg-amber-450/15` layer over a `Card` must be
  `ink-200` or lighter (`ink-300` is 4.35 : 1 there); on `/10` tints `ink-300`
  passes. Status text on its own tint (`text-amber-450` on
  `bg-amber-450/10`, …) is 4.8–10 : 1.

### Before → after (representative)

| Where | Before | After |
| --- | --- | --- |
| Muted caption inside a `Card` (`text-ink-400` on `bg-ink-800`) | 3.35 : 1 | `text-ink-300` — 5.87 : 1 |
| Muted caption on the page (`text-ink-400` on `bg-ink-950`) | 3.68 : 1 | `text-ink-300` — 6.46 : 1 |
| Inset row (`text-ink-400` on `bg-ink-750`) | 3.16 : 1 | `text-ink-300` — 5.54 : 1 |
| `text-ink-500` (undefined → no CSS, inherited colour) | not styled | `text-ink-300` — 5.87 : 1 on a `Card` |
| Decorative `→` / `·` spans (`text-ink-500`, announced by screen readers) | not styled | `text-ink-400` + `aria-hidden="true"` — 3.35 : 1, hidden from assistive tech |
| Text-field boundary (`border-ink-600` vs `Card`) | 1.49 : 1 | `border-ink-400` — 3.35 : 1 |
| Primary button label (white on `signal-600`; hover `signal-500`) | 3.77 : 1 / **2.54 : 1** on hover | `text-ink-950` on the unchanged greens — **5.29 : 1** / **7.86 : 1** on hover |

Counts on the audited tree (`bdafb1ee`): 328 `text-ink-400` / `text-ink-500`
classes in 43 `.tsx` files. 317 became `text-ink-300`; 10 glyph spans became
`text-ink-400` + `aria-hidden="true"`; one state variant
(`group-hover:text-ink-400`, a hover-brightened arrow) was left as is. Three
further decorative `text-ink-600` glyphs gained `aria-hidden="true"`. Ten
field boundaries (3 shared primitives + 7 raw fields/selects) moved to
`border-ink-400`. Seven green-and-white controls (the shared primary variant,
3 CTA links, the starred toggle, 2 skip links) moved from `text-white` to
`text-ink-950`; the 12 `{BRAND.short}` monogram tiles were left white.

### Resolved after the first review: the primary button label

White on `signal-600` was **3.77 : 1**, and **2.54 : 1** on hover
(`signal-500`), for a 14 px `font-medium` label — below AA for normal text.
The owner chose the dark-label option, which keeps the brand greens exactly
as they were: `text-ink-950` (#07090d) is **5.29 : 1** on `signal-600` and
**7.86 : 1** on `signal-500` (hover now *improves* contrast). The same
pairing was applied to every control that borrows the brand green — the
three CTA links styled as primary buttons, the starred watchlist toggle and
the two "Skip to content" links (visible on focus) — and is pinned per state
in `apps/web/test/button-states-contrast.test.ts`:

| State | Pairing | Ratio | Requirement |
| --- | --- | --- | --- |
| rest | `ink-950` on `signal-600` | 5.29 : 1 | ≥ 4.5 (normal text) |
| hover | `ink-950` on `signal-500` | 7.86 : 1 | ≥ 4.5 |
| focus-visible | `signal-500` outline, offset 2, against `Card` / page | 7.15 / 7.86 : 1 | ≥ 3 (1.4.11 indicator) |
| disabled | label and background both at `opacity-50` | ≈ 2.1 : 1 | none — inactive components are exempt from 1.4.3; appearance deliberately unchanged |

The per-state test also modelled the variants' tinted fills properly for the
first time and found one more hover failure in the same shared file: the
`danger` variant lightened its fill on hover (`bg-danger-450/15` → `/25`),
which drops the red label from 4.79 : 1 to **4.06 : 1** (any fill above ≈18 %
fails, and 18 % leaves a 4.57 : 1 margin too thin to rely on). Hover now
intensifies the **border** instead (`border-danger-450/40` → `/80`) and the
fill — and therefore the label's 4.79 : 1 — is unchanged in both states. The
six destructive controls that use the variant keep a visible hover
affordance; the `secondary` (12.15 / 9.61) and `ghost` (5.87 / 13.47)
variants already passed.

**Brand tiles and the sidebar logo (assessed separately, decorative
branding).** The twelve `{BRAND.short}` monogram tiles (auth pages, 404,
error screen, account recovery, sidebar, mobile header/menu, public header,
footer, legal header, dashboard) keep white on `signal-600` at 3.77 : 1.
They are logotypes — WCAG 1.4.3 exempts text that is part of a logo or brand
name — and they are bold marks, not body copy; the component scan holds them
to the 3 : 1 graphics floor and rejects white on the green everywhere else.
The landing page's numbered step badges are `aria-hidden` (the ordered list
carries the number) and therefore decorative.

### Known exceptions and limitations

1. **Secondary button and neutral badge boundaries** — `bg-ink-700` fill and
   `border-ink-600` line are 1.18 : 1 / 1.49 : 1 against the `Card`. Their
   label identifies the control (`text-ink-100`, 12 : 1), so they were left
   as-is. A strict 1.4.11 reading would apply the same `border-ink-400` lift.
2. **Decorative borders** — `Card` (`ink-700`), dividers and table-row lines
   are decoration, not component boundaries; no requirement applies.
3. **No browser-level verification** — the ratios are computed from the token
   values and the resolved class context; the sandbox has no Chromium, so
   computed-style checks in a real browser were not performed. The existing
   E2E journey is HTTP-level and does not render pages.
4. **Scanner limitation** — a component whose background lives in its own
   file is known to the test only if listed in its `componentBackgrounds` map
   (`Card`, `AppShell`); others are treated as transparent, i.e. their
   children are judged against the nearest known ancestor surface.
