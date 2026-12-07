# Accessibility

## Authenticated-page contrast (B3-4 Stage D) — 2026-12-07 checkpoint

Web-only change (`apps/web`). The sweep covers muted text on every
authenticated route (`/dashboard`, `/strategies`, `/scanner`, `/setups`,
`/backtests`, `/alerts`, `/markets`, `/trading`, `/workbench`, `/settings`),
the authentication pages (`/login`, `/register`) and the shared components
they render, plus the boundary of text fields (WCAG 1.4.11). It changes **no
token value** — the ink palette is exactly as before — and nothing in the
API, middleware, environment variables or Vercel/Render/Neon configuration.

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

Counts on the audited tree (`bdafb1ee`): 328 `text-ink-400` / `text-ink-500`
classes in 43 `.tsx` files. 317 became `text-ink-300`; 10 glyph spans became
`text-ink-400` + `aria-hidden="true"`; one state variant
(`group-hover:text-ink-400`, a hover-brightened arrow) was left as is. Three
further decorative `text-ink-600` glyphs gained `aria-hidden="true"`. Ten
field boundaries (3 shared primitives + 7 raw fields/selects) moved to
`border-ink-400`.

### Known exceptions and limitations

1. **Primary button label** — white on `signal-600` (#059669) is **3.77 : 1**,
   and **2.54 : 1** on hover (`signal-500`), for a 14 px `font-medium` label.
   That meets the 3 : 1 large-text / UI floor but not AA for normal text. The
   same pairing is used for the brand tiles on the auth pages and the sidebar
   logo. Fixing it is a brand decision, so it was measured and pinned (the
   test asserts ≥ 3 : 1 today and trips when the pairing becomes AA, so the
   exception can be removed): either (a) add `signal-700` (#047857) /
   `signal-800` (#065f46) tokens for the button background and its hover
   (5.3 : 1 / 7.3 : 1 with white), or (b) keep the green and use dark text
   (`text-ink-950` on `signal-500` is 7.85 : 1).
2. **Secondary button and neutral badge boundaries** — `bg-ink-700` fill and
   `border-ink-600` line are 1.18 : 1 / 1.49 : 1 against the `Card`. Their
   label identifies the control (`text-ink-100`, 12 : 1), so they were left
   as-is. A strict 1.4.11 reading would apply the same `border-ink-400` lift.
3. **Decorative borders** — `Card` (`ink-700`), dividers and table-row lines
   are decoration, not component boundaries; no requirement applies.
4. **No browser-level verification** — the ratios are computed from the token
   values and the resolved class context; the sandbox has no Chromium, so
   computed-style checks in a real browser were not performed. The existing
   E2E journey is HTTP-level and does not render pages.
5. **Scanner limitation** — a component whose background lives in its own
   file is known to the test only if listed in its `componentBackgrounds` map
   (`Card`, `AppShell`); others are treated as transparent, i.e. their
   children are judged against the nearest known ancestor surface.
