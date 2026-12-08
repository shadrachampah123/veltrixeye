# Neon backup and recovery assessment (VeltrixEye production database)

> **Status: assessment and recommendation only.** Nothing in §1–§6 was
> executed. No snapshot was created, no backup schedule was configured, no
> branch was protected, no restore was performed and no Neon setting was
> changed. Every item marked **owner action** requires explicit authorization
> and is listed here so it can be approved, scheduled and evidenced.
>
> **Update 2026-12-04 — Phase 3 item 11 is implemented** as
> `.github/workflows/neon-r2-backup.yml` (PR #165, reviewed and hardened on
> top of the owner's draft). What it does, how to recover from it and what it
> still does *not* prove is in **§7**.
>
> **Update 2026-12-07 — the workflow runs against production and passes.**
> The manual run on 2026-12-04 (run `47427524071`) and the scheduled runs on
> 2026-12-05, 12-06 and 12-07 (`47508420957`, `47635727849`, `47805608718`)
> each completed every step with `success`: dump, encrypt/verify, R2
> upload/verify, **recovery rehearsal into an isolated PostgreSQL 18
> container**, retention pruning, clean-up (read from the Actions job step
> conclusions; see §7.5). What that rehearsal proves is a *restore into an
> isolated, throw-away PostgreSQL* — it is **not** a restore into production
> Neon. The **Neon restore drill and a measured RTO remain outstanding**
> (§7.5 items 2 and 5).

## 1. What was found

| Observation | Source | Status |
|---|---|---|
| No Neon **snapshots** exist for the production project | previous owner inspection of the Neon console | **not re-verified** here (this environment has no Neon console/API access and no production credentials) |
| No **automatic snapshot/backup schedule** is configured | previous owner inspection | **not re-verified** here |
| Production compute was reported **exhausted**, blocking any read-only production check | owner evidence recorded in [deployment.md](./deployment.md) | carried forward; no production probe was attempted |
| Migrations are **forward-only** and checksum-guarded (`schema_migrations` records version/name/checksum; a changed file fails the runner) | `packages/core/src/db/migrate.ts` | verified in code |
| The repository shipped migrations `0001`–`0040` at assessment time | `packages/core/src/db/migrations/` | verified in code (historical; later batches added `0041`+) |

Because the console state could not be independently read, the honest summary is:
**recovery capability is currently unverified, and the previously observed state
(no snapshots, no schedule) would leave the system with no restore point older
than the platform's rolling change history.**

## 2. What recovery options Neon actually provides

Neon does not use dump-style backups as its primary mechanism. Its storage layer
keeps a continuous change history per **branch**, so a branch can be restored to
any instant inside a *history window* ("instant restore" / point-in-time
recovery). Snapshots are an additional, longer-lived restore point.

| Capability | Detail | Cost / limit |
|---|---|---|
| **Instant restore (PITR)** | Restore the root branch to a chosen timestamp inside the history window. Built into the storage layer — no WAL archive or backup bucket to manage | Included; history storage billed on paid plans |
| **History window** | Free plan: 6 hours (capped at 1 GB of change history). Launch: 1 day by default, up to 7 days. Scale: up to 30 days | Longer windows retain more history |
| **Change-history storage** | Billed only on root branches | $0.20/GB-month (paid plans) |
| **Snapshots** | A fixed restore point that outlives the rolling window; can be restored onto the branch or into a new branch for inspection | $0.09/GB-month; Free plan includes 1 manual snapshot, paid plans 100 |
| **Scheduled backups** | Automated snapshot schedule (paid plans); does not consume the manual snapshot allowance | $0.09/GB-month |
| **Restore semantics** | A restore **overwrites** the whole branch (all databases) and drops writes after the target time; Neon keeps the pre-restore state as a backup branch so the restore can be undone; connections drop briefly | — |
| **Child branches** | Copy-on-write clones; reading a past point does not duplicate history (history is billed on root branches only) | Branch compute/storage while it runs |
| **Deleted project recovery** | A deleted project can be recovered for a short grace period | Plan-dependent |

Sources: Neon documentation/FAQs on history windows, instant restore, snapshots
and change-history pricing (`neon.com/faqs/managed-postgres-providers-point-in-time-recovery`,
`neon.com/faqs/postgres-tools-point-in-time-recovery`,
`neon.com/faqs/best-managed-postgres-services-risky-migration`). Values are as
published for 2026 and **must be re-confirmed in the console for this project's
plan** before being relied on.

## 3. Gap analysis

1. **RPO is unknown and probably poor.** Nothing in the repository evidences a
   snapshot schedule. If the project is on the Free plan, the maximum restore
   reach is the last 6 hours (and only 1 GB of change history); on a paid plan
   the default history window is 1 day unless it was raised. Any incident
   detected later than the window — a slow-burn data problem, a bad migration
   noticed the next morning, a corrupted entitlement table — is **unrecoverable
   from the platform**.
2. **No restore has ever been rehearsed.** A restore point that has never been
   used is an assumption, not a capability. Neon restores overwrite the branch
   and drop newer writes, so the first real use must not also be the first
   practice.
3. **Forward-only migrations widen the blast radius.** There are no down
   migrations; recovery from a destructive schema change is a restore, not a
   rollback. That raises the value of a pre-migration snapshot.
4. **Recovery is not part of the release gate.** [deployment.md](./deployment.md)
   blocks production verification while compute is exhausted, but nothing
   records *backup* status, so "no backups" is invisible to release readiness.
5. **Billing data is financial evidence.** `billing_verified_transactions`,
   `subscriptions` and `billing_pricing_snapshots` are the audit trail for money;
   losing them loses the ability to reconcile with Paystack.

## 4. Recommended plan (owner-authorized, in order)

### Phase 0 — establish facts (read-only, ~15 minutes)

1. In the Neon console, record for the production project: plan, project id,
   primary branch name, **history window**, retention of change history, list of
   snapshots (with ages) and whether a scheduled-backup policy exists.
2. Record the same via the API/CLI if the owner prefers (`neonctl projects list`,
   `neonctl branches list`, snapshot listing) — read-only calls only.
3. Publish the result in this document (or a linked evidence file) so the next
   audit does not have to re-discover it.

### Phase 1 — close the "no restore point" gap (owner action)

4. **Raise the history window** to a value consistent with the risk appetite
   (minimum 7 days; 30 days if the plan allows). This is a setting change with a
   cost implication — it needs explicit approval, not an agent decision.
5. **Enable a scheduled backup/snapshot policy** (daily at minimum) and keep one
   **pre-migration snapshot** as standard practice for every schema change. The
   sequence for any future migration becomes: snapshot → verify snapshot exists →
   migrate → verify `/api/health/ready` → keep the snapshot for the agreed
   period.
6. Agree the retention target: snapshots daily for 7 days, weekly for 4 weeks (or
   the plan's practical equivalent).

### Phase 2 — prove recovery works (non-production, owner action)

7. **Restore a snapshot into a NEW branch** (never the production branch) and
   verify: migrations report in sync (`npm run db:migrate -- --status` against the
   branch), the app boots against it, and row counts for the critical tables
   (`users`, `subscriptions`, `billing_verified_transactions`, `candles`,
   `scanner_runs`, `notification_outbox`) match the snapshot time within
   expectation.
8. **Rehearse a PITR restore into a branch** at a chosen timestamp and record the
   elapsed time — that measured duration is the real RTO.
9. Delete the rehearsal branch afterwards (it costs compute while it exists) and
   record the evidence in this file.

### Phase 3 — make recovery observable and durable

10. Add the snapshot age / schedule status to the release-readiness checklist so
    "no recent backup" is a visible blocker rather than a silent one.
11. Optional durability layer if the plan's window is insufficient: an encrypted,
    off-platform logical dump (`pg_dump --format=custom`) of the production
    database on a schedule, stored outside Neon with its own retention. This is
    the only option that survives losing the Neon project itself.
12. Document the exact restore runbook (commands, who may run them, what to
    announce) in this file before the first real incident.

## 5. Proposed targets (to be confirmed by the owner)

| Metric | Proposal | Rationale |
|---|---|---|
| RPO (max data loss) | ≤ 15 minutes for billing/schema-touching work; ≤ 24 h otherwise | Neon PITR granularity is second-level inside the window, so RPO is bounded by the window, not by snapshot cadence |
| RTO (time to a usable database) | ≤ 1 hour | A branch restore is copy-on-write; the dominant cost is verification |
| Restore rehearsal | quarterly, and before any migration that rewrites or deletes data | Untested recovery is not recovery |
| Snapshot retention | 7 daily + 4 weekly | Covers "noticed a week later" without unbounded history cost |

## 6. What was explicitly NOT done

- No snapshot created, no schedule configured, no history window changed.
- No branch protected, created or deleted.
- No restore attempted, no `pg_dump` taken.
- No production database, credential, secret, Render or Vercel value read or
  modified.

Any of the above requires the owner's explicit authorization; steps 1–3 are the
only read-only actions recommended for the next session, and they need console
or API access this environment does not have.

## 7. Encrypted off-platform dumps to Cloudflare R2 (implemented, PR #165)

This is Phase 3 item 11: the only recovery layer that survives losing the Neon
project itself. It is the **repository's** mechanism; the Neon-side actions in
§4 (history window, snapshot policy, restore drill into a child branch) remain
owner actions and are not replaced by it.

### 7.1 What runs

`.github/workflows/neon-r2-backup.yml` — daily at 02:00 UTC on the default
branch (`schedule`), or manually (`workflow_dispatch`). One job, 45-minute
timeout, serialised by `concurrency: neon-r2-backup` (never cancels a running
backup), `permissions: contents: read`, secrets scoped per step.

| Step | What it proves |
|---|---|
| 1. Fail-fast check (`scripts/backup/pg-version-guard.mjs`) that the `postgres:18` image's `pg_dump` is not older than the source server, then `pg_dump --format=custom --no-owner --no-acl` against `NEON_DATABASE_URL` (the validation step **refuses** a pooled `-pooler` host before anything connects) | a custom-format archive exists and is non-empty; both versions are logged; nothing is written to the source database |
| 2. `scripts/backup/crypto.mjs encrypt` → `decrypt` → `cmp` → `pg_restore --list` | the archive round-trips byte-for-byte under the passphrase and its table of contents is readable |
| 3. `aws s3 cp` to `s3://veltrixeye-db-backups/daily/YYYY/MM/DD/veltrixeye-<run>-<attempt>.dump.veltrixeye-enc`, then download and compare SHA-256 | the exact bytes are stored in R2; object metadata carries the SHA-256 and run id |
| 4. **Recovery rehearsal:** decrypt the *downloaded* copy, start a throw-away PostgreSQL 18 container (same image as the dump, no published ports), `pg_restore --exit-on-error --single-transaction`, then check `schema_migrations` exists, count tables and migrations, and check the critical tables (`users`, `sessions`, `subscriptions`, `billing_verified_transactions`, `alerts`, `notification_deliveries`, `candles`, `scanner_runs`) are present | the object in R2 is restorable by the documented procedure — not just readable. No production data is printed (counts and booleans only; the repository is public). Runs **after** upload so a failed rehearsal never costs a backup, and **before** retention so old backups are only deleted when the newest one is proven restorable |
| 5. Delete `daily/` objects older than `RETENTION_DAYS` (30) **only if their key matches the exact pattern this workflow writes**; refuse (job fails, nothing deleted) if more than `MAX_EXPIRED_DELETIONS` (35) are pending | bounded storage; manual uploads (e.g. a `pre-migration/` snapshot) are never touched |
| 6. `if: always()` — remove the temp directory and the rehearsal container | no plaintext leaves the ephemeral runner |

The crypto helper has a regression suite (`scripts/backup/crypto.test.mjs`,
run by `npm test`): round-trip, fresh salt/IV per archive, wrong passphrase,
single-bit tampering at every header/ciphertext/tag offset, truncated and
wrong-version inputs, no-overwrite, empty-input refusal, usage errors. Two
further suites run alongside it: `pg-version-guard.test.mjs` drives the
version guard CLI with the exact run #1 inputs and every fail-closed path, and
`workflow-consistency.test.mjs` pins the workflow's `PG_IMAGE` knob, the
guard's position before `pg_dump`, the rehearsal image and this document's
stated major together.

### 7.2 Version rules (why `postgres:18`)

- **Production runs PostgreSQL 18.7 on Neon** (reported by the first run of
  this workflow on 2026-12-04; the application's own minimum remains "14+").
  The image at `PG_IMAGE` supplies `pg_dump`, `pg_restore`, `psql` **and** the
  rehearsal target, so dump and rehearsal are always the same major.
- `pg_dump` may be **newer** than the server, never older. It refuses a newer
  server with a terse message, so the dump step checks first:
  `scripts/backup/pg-version-guard.mjs` compares the server's
  `server_version_num` with `pg_dump --version` and fails with
  *"set PG_IMAGE to postgres:<server major> (or newer)"* before anything is
  dumped. `workflow-consistency.test.mjs` keeps the knob, the guard's position
  and this section in step (run by `npm test`).
- The archive `pg_dump 18` writes is custom-format **1.16** — the same number
  as `pg_dump 17` — but its SQL targets PostgreSQL 18. **Recovery therefore
  needs `pg_restore ≥ 18` into PostgreSQL ≥ 18**: the same `postgres:18`
  image, or `postgresql-client-18` from PGDG. Record this next to wherever the
  passphrase is escrowed. (`pg_restore 17` can list this archive — the format
  number is the same — but restoring a pg_dump-18 archive into PostgreSQL 17
  is not supported; do not use it.)
- The encrypted container (`VEBK` v2) is independent of the PostgreSQL
  version: the 8 crypto tests are unchanged by this bump.
- `--no-owner --no-acl` is safe for this schema: the migrations create no
  roles, grants or extensions (verified), so nothing is lost at restore time.

### 7.3 Secrets (repository settings → Actions → Secrets)

`NEON_DATABASE_URL` (the **direct** endpoint — the workflow refuses any URL whose
host contains `-pooler`), `BACKUP_ENCRYPTION_PASSPHRASE` (≥ 16 chars; generate with
`openssl rand -base64 48`), `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`,
`R2_SECRET_ACCESS_KEY` (an R2 API token with **Object Read & Write** scoped to
this one bucket), `R2_BUCKET` (`veltrixeye-db-backups` — the workflow refuses
any other value).

- **Escrow the passphrase outside GitHub** (password manager). It is the only
  way to read a backup: lose it and every archive is unrecoverable; GitHub
  support cannot restore a secret.
- Rotating the passphrase does **not** re-encrypt existing archives. Keep the
  old value until those objects expire (30 days) or re-encrypt them first.
- Create a **second, read-only** R2 token and store it with the passphrase:
  the write token can delete backups, so recovery must not depend on it.
- Public repository: fork pull requests cannot reach these secrets; the
  workflow has no `pull_request` trigger and never prints production data.

### 7.4 Restore runbook (operator; rehearsed nightly in step 4)

```bash
# 0. Have ready: the passphrase, a read-only R2 token, Docker (or pg_restore ≥ 18),
#    and scripts/backup/crypto.mjs from a commit that knows format "VEBK" v2.
# 1. List and download the archive (newest first).
export AWS_ACCESS_KEY_ID=… AWS_SECRET_ACCESS_KEY=… AWS_DEFAULT_REGION=auto
ENDPOINT=https://<R2_ACCOUNT_ID>.r2.cloudflarestorage.com
aws s3api list-objects-v2 --bucket veltrixeye-db-backups --prefix daily/ --endpoint-url "$ENDPOINT" --query "sort_by(Contents,&LastModified)[-1].Key" --output text
aws s3 cp s3://veltrixeye-db-backups/<key> ./backup.veltrixeye-enc --endpoint-url "$ENDPOINT"
# 2. Decrypt (0600, never overwrites) and inspect.
BACKUP_ENCRYPTION_PASSPHRASE=… node scripts/backup/crypto.mjs decrypt ./backup.veltrixeye-enc ./backup.dump
docker run --rm -v "$PWD:/backup" postgres:18 pg_restore --list /backup/backup.dump | head
# 3. Inspect locally first (optional, no production involved):
docker run -d --name inspect -e POSTGRES_PASSWORD=… -v "$PWD:/backup:ro" postgres:18
docker exec inspect pg_restore -U postgres -d postgres --no-owner --no-acl --exit-on-error /backup/backup.dump
# 4. Real recovery — restore into a NEW Neon branch/project (never over the
#    production branch), direct endpoint, then verify before switching the API:
pg_restore --dbname="<new-branch direct URL>" --no-owner --no-acl --exit-on-error ./backup.dump   # pg_restore ≥ 18 (e.g. from the postgres:18 image)
DATABASE_URL="<new-branch direct URL>" npm run db:migrate -- --status     # expect applied = migration files in the repo, pending: []
#    then point a non-production API at it and check /api/health/ready and a signed-in smoke flow.
```

### 7.5 What this does **not** prove — remaining owner actions

1. **Backups now exist and the isolated rehearsal passes — a Neon restore
   has never been performed.** Run #1 (manual `workflow_dispatch`, 2026-12-04)
   failed in the dump step (§7.6). Since the fix, four runs have completed
   with every step `success`: manual `47427524071` (2026-12-04) and scheduled
   `47508420957` (12-05), `47635727849` (12-06), `47805608718` (12-07). Each
   shows `Rehearse recovery: restore the downloaded archive into an isolated
   PostgreSQL and check schema and data` → `success`. **Scope of that
   evidence:** the step conclusions and timestamps read from the GitHub
   Actions API on 2026-12-07; the archive was decrypted and restored with
   `pg_restore --exit-on-error --single-transaction` into an ephemeral
   `postgres:18` container on the GitHub runner. This proves the *backup is
   restorable in isolation*; it does **not** prove a restore into production
   Neon (item 2), and it was not timed (item 5). The 12-07 run also shows a
   `Dead-man's switch — success ping (optional)` step → `success`; whether the
   receiving end is monitored has not been verified here (item 4).
2. **Restore into Neon itself is not rehearsed** (roles, pooled endpoint,
   branch protection, compute allowance). Do §4 Phase 2 step 7 once.
3. **No S3 Object Lock on R2.** A leaked write token can delete every backup
   within its scope; the 35-per-run cap only limits this workflow. Consider
   bucket replication to a second account and an R2 lifecycle rule (delete
   after N days under `daily/`) as a backstop.
4. **Silent failure is possible.** A stopped or failing schedule is visible
   only in the Actions tab (and by e-mail to the workflow's actor). Add an
   external dead-man's switch or an uptime check on "last successful run < 25 h".
5. **RPO is 24 h** for anything the Neon history window does not cover, and
   RTO has never been measured against Neon.

### 7.6 Change log

- **2026-12-04 — run #1 failed in the dump step:** `postgres:17` (pg_dump
  17.12) refused Neon PostgreSQL 18.7. Nothing was dumped, encrypted or
  uploaded; no R2 object was created or deleted. Fix: `PG_IMAGE: postgres:18`
  (the image currently bakes pg_dump 18.7), an explicit client-vs-server guard
  before `pg_dump`, and static consistency tests. The encrypted format,
  retention rules and secret handling are unchanged.
- **2026-12-04 → 2026-12-07 — four consecutive green runs** (`47427524071`
  manual; `47508420957`, `47635727849`, `47805608718` scheduled), each with
  the isolated recovery rehearsal step `success`. Documentation updated to
  say so and to keep the distinction: *isolated rehearsal (done)* ≠ *restore
  into production Neon (not done)*; RTO unmeasured. No workflow or secret was
  changed for this note.

## Addendum — 2026-12-08 (Batch C audit reconciliation)

- The 2026-12-08 02:00 tick was delivered **late**: run `48063757078`,
  **2026-12-08T12:50:20Z**, 55 s, `success` (commit `75fe4a1`). Every step
  passed: custom-format dump, encrypt + byte-verify, R2 upload +
  download-verify, **recovery rehearsal restoring the archive into an isolated
  PostgreSQL with schema and data checks**, retention pruning, and the optional
  dead-man's-switch *success* ping (configured-secret state unverifiable from
  this environment; logs not independently readable). **Newest verified
  restorable point: 2026-12-08T12:50:20Z.**
- Observed `schedule:` delivery pattern: 2026-12-05 10:15 (`47508420957`),
  2026-12-06 09:56 (`47635727849`), 2026-12-07 10:59 (`47805608718`),
  2026-12-08 12:50 (`48063757078`) — ~8–11 h late every day, and GitHub
  exposed no run for 12-08 until 12:50. During 12-06→12-08,
  Monitoring probes firing before the tick landed reported
  `backup_schedule=missed` (critical) — the cause of monitoring runs
  `47633430521`, `47775756459`, `48007399487` (all exit 1 with reporting
  unconfigured). #185 contains the fix (600-minute grace; delivery-confirmed
  advisory rule; dedupe only on confirmed delivery). No backup was triggered,
  rerun or repaired by anyone as part of that fix.
- The #185 report §19.1 ("no backup newer than 2026-12-07T10:59:48Z") was
  written before the 12:50 run landed; it is corrected in place in
  [notifications-and-monitoring.md](./notifications-and-monitoring.md) §19.1.
- **Production restore drill and measured RTO remain unevidenced.** The 24 h
  RPO above remains *proposed and unratified*; no RTO target exists. A restore
  of the R2 archive into the production Neon project has never been performed
  and requires explicit owner authorization; the rehearsal path (throwaway
  isolated PostgreSQL) is the only restore-like execution to date.
- Retention step continues to pass daily; off-platform archive integrity is
  verified on every run (checksum + decrypt), not only on upload.
- One unresolved historical item: `47407576728` (2026-12-04T19:22:12Z,
  `workflow_dispatch`, failure) — cause never established; superseded by the
  same-day scheduled/dispatch success `47427524071` (21:19). Noted for completeness.
