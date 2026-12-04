/**
 * Tests for scripts/backup/pg-version-guard.mjs — the fail-fast check that the
 * PostgreSQL client image is not older than the source server.
 *
 * Regression context: backup workflow run #1 (2026-12-04) failed because
 * PG_IMAGE shipped pg_dump 17.12 while Neon production was PostgreSQL 18.7.
 * The guard must turn that into an actionable error before pg_dump runs.
 * Each case drives the real CLI as a subprocess, exactly as the workflow does.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "pg-version-guard.mjs");

function guard(...args) {
  const result = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8" });
  assert.equal(result.error, undefined, `spawn failed: ${result.error}`);
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

test("run #1 scenario: pg_dump 17.x against a PostgreSQL 18.7 server fails and names the fix", () => {
  const r = guard("180007", "pg_dump (PostgreSQL) 17.12 (Debian 17.12-1.pgdg120+1)");
  assert.equal(r.status, 1);
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /^::error::/m);
  assert.match(r.stderr, /pg_dump 17\.12/);
  assert.match(r.stderr, /PostgreSQL 18\.7/);
  assert.match(r.stderr, /set PG_IMAGE to postgres:18 \(or newer\)/);
  assert.doesNotMatch(r.stderr, /\n\s+at /, "no stack trace expected");
});

test("same major passes even when the client minor is older than the server minor", () => {
  const r = guard("180007", "pg_dump (PostgreSQL) 18.4 (Debian 18.4-1.pgdg13+1)");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /pg_dump 18\.4 against PostgreSQL server 18\.7: ok/);
  assert.equal(r.stderr, "");
});

test("exact match passes", () => {
  const r = guard("180007", "pg_dump (PostgreSQL) 18.7 (Debian 18.7-1.pgdg13+5)");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /18\.7 against PostgreSQL server 18\.7: ok$/m);
});

test("a client newer than the server is allowed and says so", () => {
  const r = guard("180007", "pg_dump (PostgreSQL) 19.1 (Debian 19.1-1.pgdg13+1)");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /client newer than server — allowed/);
  const older = guard("140013", "pg_dump (PostgreSQL) 18.7");
  assert.equal(older.status, 0, older.stderr);
  assert.match(older.stdout, /against PostgreSQL server 14\.13: ok \(client newer/);
});

test("two majors behind fails", () => {
  const r = guard("180007", "pg_dump (PostgreSQL) 16.10 (Ubuntu 16.10-1.pgdg22.04+1)");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /set PG_IMAGE to postgres:18/);
});

test("a bare version string is accepted for the client", () => {
  const ok = guard("180007", "18.7");
  assert.equal(ok.status, 0, ok.stderr);
  const bad = guard("180007", "17");
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /pg_dump 17, but the source server is PostgreSQL 18\.7/);
});

test("pre-10 server_version_num encodings are rejected (fail closed) rather than misread", () => {
  const r = guard("90624", "pg_dump (PostgreSQL) 9.6.24");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /expected the source server's server_version_num/);
  // PostgreSQL 10.0 encodes as 100000 and must be read as major 10, not 1.
  const ten = guard("100000", "pg_dump (PostgreSQL) 10.0");
  assert.equal(ten.status, 0, ten.stderr);
  const tenBehind = guard("100000", "pg_dump (PostgreSQL) 9.6.24");
  assert.equal(tenBehind.status, 1);
  for (const bad of ["0", "18", "-180007", "180007x", ""]) {
    const rejected = guard(bad, "pg_dump (PostgreSQL) 18.7");
    assert.equal(rejected.status, 1, `server_version_num ${JSON.stringify(bad)} must not pass`);
  }
});

test("misuse fails closed: wrong argument shape, unparsable client, missing arguments", () => {
  const display = guard("18.7", "pg_dump (PostgreSQL) 18.7");
  assert.equal(display.status, 1);
  assert.match(display.stderr, /expected the source server's server_version_num/);

  const garbage = guard("180007", "garbage");
  assert.equal(garbage.status, 1);
  assert.match(garbage.stderr, /could not parse the pg_dump version/);

  const empty = guard("180007", "");
  assert.equal(empty.status, 1);

  const none = guard();
  assert.equal(none.status, 1);
  assert.match(none.stderr, /Usage:/);

  const serverOnly = guard("180007");
  assert.equal(serverOnly.status, 1);
  assert.match(serverOnly.stderr, /Usage:/);

  const negative = guard("-180007", "pg_dump (PostgreSQL) 18.7");
  assert.equal(negative.status, 1);
  for (const r of [display, garbage, empty, none, serverOnly, negative]) {
    assert.doesNotMatch(r.stderr, /\n\s+at /, "no stack trace expected");
  }
});
