#!/usr/bin/env node
/**
 * Fail fast — with the fix named — when the PostgreSQL client tools are older
 * than the server they are about to dump.
 *
 *   node scripts/backup/pg-version-guard.mjs <server_version_num> "<pg_dump --version>"
 *
 *   <server_version_num>   `SHOW server_version_num` from the source database,
 *                          e.g. `180007` for PostgreSQL 18.7 (major × 10000 + minor).
 *   <pg_dump --version>    the full output of `pg_dump --version`, e.g.
 *                          `pg_dump (PostgreSQL) 18.7 (Debian 18.7-1.pgdg13+5)`.
 *                          A bare version such as `18.7` is also accepted.
 *
 * Neither value is a secret. `pg_dump` itself refuses a newer server with a
 * terse message ("aborting because of server version mismatch"); this check
 * runs first so the log says exactly which knob to turn (`PG_IMAGE`).
 *
 * Exit 0  client major >= server major (a newer client may dump an older server)
 * Exit 1  client major <  server major, or either value cannot be parsed
 *
 * History: workflow run #1 (2026-12-04) failed because `postgres:17` shipped
 * pg_dump 17.12 while Neon production was PostgreSQL 18.7.
 */

function parseServerVersionNum(raw) {
  const text = String(raw ?? "").trim();
  if (!/^\d{6,}$/.test(text)) {
    throw new Error(`expected the source server's server_version_num (e.g. 180007), got "${text}"`);
  }
  const num = Number(text);
  const major = Math.floor(num / 10000);
  const minor = num % 10000;
  return { major, minor, display: `${major}.${minor}` };
}

function parsePgDumpVersion(raw) {
  const text = String(raw ?? "").trim();
  const inline = text.match(/\(PostgreSQL\)\s*(\d+)(?:\.(\d+))?/);
  const bare = text.match(/^(\d+)(?:\.(\d+))?$/);
  const match = inline ?? bare;
  if (!match) {
    throw new Error(`could not parse the pg_dump version from "${text}"`);
  }
  return { major: Number(match[1]), minor: match[2] === undefined ? null : Number(match[2]), display: match[2] === undefined ? match[1] : `${match[1]}.${match[2]}` };
}

function compareVersions(serverVersionNum, pgDumpVersionOutput) {
  const server = parseServerVersionNum(serverVersionNum);
  const client = parsePgDumpVersion(pgDumpVersionOutput);
  return { server, client, ok: client.major >= server.major };
}

function main() {
  const [serverVersionNum, ...rest] = process.argv.slice(2);
  if (serverVersionNum === undefined || rest.length === 0) {
    throw new Error("Usage: node scripts/backup/pg-version-guard.mjs <server_version_num> \"<pg_dump --version>\"");
  }
  const { server, client, ok } = compareVersions(serverVersionNum, rest.join(" "));
  if (!ok) {
    console.error(
      `::error::PG_IMAGE ships pg_dump ${client.display}, but the source server is PostgreSQL ${server.display}. ` +
        `pg_dump must not be older than the server: set PG_IMAGE to postgres:${server.major} (or newer) in .github/workflows/neon-r2-backup.yml.`,
    );
    process.exitCode = 1;
    return;
  }
  const note = client.major > server.major ? " (client newer than server — allowed)" : "";
  console.info(`pg_dump ${client.display} against PostgreSQL server ${server.display}: ok${note}`);
}

try {
  main();
} catch (error) {
  console.error(`pg-version-guard: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
