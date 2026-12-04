/**
 * Static consistency tests for the encrypted-backup workflow.
 *
 * The failure these guard against: workflow run #1 (2026-12-04) used an image
 * whose pg_dump was older than the Neon server. The fix is one knob (`PG_IMAGE`)
 * used by every docker invocation, a fail-fast version check before pg_dump,
 * and documentation that states the same major. These tests read the workflow
 * and the runbook as text so a future bump that touches only one of them fails
 * `npm test` instead of the next production backup.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const WORKFLOW_PATH = join(ROOT, ".github", "workflows", "neon-r2-backup.yml");
const RUNBOOK_PATH = join(ROOT, "docs", "neon-backup-recovery.md");

const workflow = readFileSync(WORKFLOW_PATH, "utf8");
const runbook = readFileSync(RUNBOOK_PATH, "utf8");

/** Lines that are not YAML comments. */
const codeLines = workflow.split("\n").filter((line) => !line.trimStart().startsWith("#"));

function pgImageMajor(text = workflow) {
  const knobs = text.split("\n").filter((line) => /^\s*PG_IMAGE:\s*postgres:\d+\s*$/.test(line));
  assert.equal(knobs.length, 1, "exactly one `PG_IMAGE: postgres:<major>` knob expected");
  return Number(knobs[0].match(/postgres:(\d+)/)[1]);
}

function section(startMarker, endMarker) {
  const start = workflow.indexOf(startMarker);
  assert.ok(start >= 0, `missing step ${startMarker}`);
  const end = workflow.indexOf(endMarker, start);
  assert.ok(end > start, `missing step ${endMarker} after ${startMarker}`);
  return workflow.slice(start, end);
}

test("PG_IMAGE is a single postgres:<major> knob and nothing else hard-codes an image", () => {
  const major = pgImageMajor();
  assert.ok(Number.isInteger(major) && major >= 10, `implausible PG_IMAGE major ${major}`);
  const literals = codeLines.filter((line) => /postgres:\d+/.test(line) && !/^\s*PG_IMAGE:/.test(line));
  assert.deepEqual(literals, [], "hard-coded postgres:<n> outside the PG_IMAGE knob");
});

test("every `docker run` in the workflow uses \"$PG_IMAGE\" (dump, TOC check and rehearsal share one image)", () => {
  const runLines = codeLines.filter((line) => /\bdocker run\b/.test(line));
  // Floor = the four functional roles (dump, TOC check after encrypt, TOC check
  // in the rehearsal, rehearsal container). Guard invocations are extra.
  assert.ok(runLines.length >= 4, `expected the dump, TOC and rehearsal invocations, found ${runLines.length}`);
  for (const line of runLines) {
    assert.ok(line.includes('"$PG_IMAGE"'), `docker run without "$PG_IMAGE": ${line.trim()}`);
  }
});

test("the version guard runs before pg_dump inside the dump step", () => {
  const dumpStep = section("name: Create PostgreSQL custom-format dump", "name: Encrypt the dump");
  const guardAt = dumpStep.indexOf("scripts/backup/pg-version-guard.mjs");
  const serverNum = dumpStep.indexOf("current_setting('server_version_num')");
  const pgDumpAt = dumpStep.indexOf('pg_dump "$NEON_DATABASE_URL"');
  assert.ok(serverNum >= 0, "dump step must read server_version_num from the source");
  assert.ok(guardAt > serverNum, "guard must run after reading server_version_num");
  assert.ok(pgDumpAt > guardAt, "guard must run before pg_dump");
  assert.ok(dumpStep.includes('"$server_version_num" "$pg_dump_version"'), "guard receives the server number and pg_dump --version output");
});

test("the recovery rehearsal restores into the same image the dump came from", () => {
  const rehearsal = section("name: \"Rehearse recovery", "name: Delete daily backups");
  const starts = rehearsal.split("\n").filter((line) => /\bdocker run -d\b/.test(line));
  assert.equal(starts.length, 1, "rehearsal starts exactly one PostgreSQL container");
  assert.ok(starts[0].includes('"$PG_IMAGE"'), "rehearsal container image must be $PG_IMAGE");
  assert.ok(rehearsal.includes("pg_restore -U postgres -d postgres --no-owner --no-acl --exit-on-error --single-transaction"));
  assert.ok(rehearsal.includes("schema_migrations"), "rehearsal must verify the migrations ledger");
});

test("the runbook states the same major as the workflow: image, pg_restore requirement and target", () => {
  const major = pgImageMajor();
  assert.ok(runbook.includes(`postgres:${major}`), `docs must reference postgres:${major}`);
  assert.ok(runbook.includes(`pg_restore ≥ ${major}`), `docs must state pg_restore ≥ ${major}`);
  assert.ok(runbook.includes(`PostgreSQL ≥ ${major}`), `docs must state a PostgreSQL ≥ ${major} restore target`);
  const stale = new RegExp(`(postgres:|pg_restore ≥ |PostgreSQL ≥ )${major - 1}\\b`);
  const staleLines = runbook.split("\n").filter((line) => stale.test(line) && !/run #1|formerly|was |history|2026-12-04/i.test(line));
  assert.deepEqual(staleLines, [], `runbook still states the previous major as the requirement`);
});
