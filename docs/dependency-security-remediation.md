# Runtime dependency security remediation

Review target: `a5a36fd4e9df53056e991311d1ccbbfbf91ddd22`  
Remediation: M8.7 dependency-security follow-up on `arena/f03d1cd8-veltrixeye`.

## Changes

- Next.js updated from `15.5.27` to patched `15.5.28` (still the Next.js 15 line; no App Router major migration). The existing PostCSS override is scoped to that Next 15 range and resolves PostCSS to `8.5.30`.
- Zod updated from 3.x to `4.6.7`, the first patched version reported by the package advisory. This is a major upgrade, so schemas were migrated for Zod 4's changed behavior/API: object defaults use `.prefault({})` to preserve Zod 3's parsed defaults; one-argument records now declare the string key schema; UUID checks use `guid()` to retain the repository's former permissive UUID-shaped validation; a web error helper accepts Zod 4's `PropertyKey` paths.
- Nodemailer updated to `10.3.1`, beyond the vulnerable `10.1.3` range.
- `npm audit fix` refreshed vulnerable `fast-uri` instances to `3.1.9` / `4.2.3`.
- Docker runtime stage now copies the nested dependency directories for each runtime workspace, which the lockfile now records after Zod 4 workspace resolution.

No application credentials, payment settings, production records, migrations, or infrastructure were changed. No automation or trading capability was changed.

## Validation evidence

- `npm audit --omit=dev` — **PASS, 0 vulnerabilities** (exit 0 after remediation).
- `npm test` — **PASS**, all workspace suites: contracts 349/349, core 1,944/1,944, Twelve Data 36/36, Paystack 189/189, Bank of Ghana 30/30, API 501/501, web 300/300; no failures (exit 0).
- `npm run typecheck` — **PASS** all workspaces (exit 0).
- `npm run lint` — **PASS** (exit 0).
- `npm run build` — **PASS**, API TypeScript build and Next.js production build completed using Next.js 15.5.28 (exit 0).

## Remaining audit findings

A full `npm audit` (including development dependencies) reports **11 moderate findings and no high/critical findings**. They form a development-tool dependency chain involving ESLint / `@typescript-eslint` and `minimatch` (`minimatch <11.0.1`). `npm audit --omit=dev`, which evaluates the production dependency tree, reports zero. The remaining dev-tree findings were not force-upgraded because npm's proposed forced remediation selects ESLint 4, a breaking downgrade. Follow up separately with a compatible ESLint / typescript-eslint toolchain update or a narrowly tested dev-only override.

## Compatibility review notes

The full workspace test suite, typecheck, lint and production build passed against Zod 4.6.7. The compatibility edits preserve existing object-default and UUID-shape semantics intentionally; re-review the `.guid()` boundaries before merging because Zod 4's `.uuid()` now enforces RFC version/variant bits more strictly than Zod 3 did. Do not deploy based solely on these local checks; standard owner review and CI remain required.

## Follow-up (2026-12-02, Days 5–7 release-readiness pass)

Re-audited at `main` `f71fe97` (PR #163 merge) with the registry state of that day:

- `npm audit --omit=dev` reported **1 moderate** production finding: `next 15.5.28` (SVG rejection bypass in image optimization; HttpOnly cookie exposure on Edge-runtime routes; cross-client response injection in self-hosted deployments). None is reachable in this app (no `next/image`/`<img>` usage, no Edge-runtime routes, Vercel-hosted), but a patched patch release existed.
- The full audit (development tree) reported **8 moderate + 1 critical**: `cross-spawn 7.0.6` under `eslint 9.39.5` (Windows batch-file command injection — dev-only), the `typescript-eslint 8.72.x` family and its nested `minimatch 10.2.6`. This superseded the "11 moderate, no high/critical" statement above, which described an earlier registry state.

Changes (lockfile-only except one declared floor):

- `apps/web/package.json`: `next` `^15.5.28 → ^15.5.29` (patch; swc binaries and `@next/env` move with it). Declaring the floor at the patched version means a fresh `npm ci` can never resolve a vulnerable 15.5.x again.
- `npm audit fix` **without `--force`** refreshed the dev tree inside the existing semver ranges: `typescript-eslint` → `8.74.0`, nested `minimatch` → `11.0.10`, `cross-spawn` → `7.1.2` (+ its new transitive `@isaacs/nonrecursive-glob-match`). Nothing was removed; ESLint itself was not downgraded — the earlier concern that remediation would force ESLint 4 no longer applies.
- Root `package.json` is unchanged.

Validation: `npm audit` → **0 vulnerabilities** (full and `--omit=dev`); web suite 421/421; `apps/api/test/dependency-security.test.ts` 3/3; `next build` on 15.5.29 succeeded (22 static pages) and the production server was exercised against the real API by `scripts/qa/e2e-journey.mjs` (`WITH_WEB=1`); the complete workspace suite, typecheck, lint and build results are recorded in [`day-5-7-release-readiness.md`](./day-5-7-release-readiness.md).

No application credentials, payment settings, production records, migrations, or infrastructure were changed. No automation or trading capability was changed.
