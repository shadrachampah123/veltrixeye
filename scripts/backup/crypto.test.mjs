/**
 * Tests for scripts/backup/crypto.mjs — the authenticated-encryption helper
 * used by the encrypted Neon → Cloudflare R2 backup workflow.
 *
 * Every case runs the real CLI as a subprocess (exactly how the workflow and a
 * recovering operator use it) against temporary files, and asserts both the
 * exit status and that a failed operation leaves no output behind.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, "crypto.mjs");
const PASSPHRASE = "test passphrase — not a real secret — 0123456789";
const HEADER_LENGTH = 62;

let dir;
before(() => {
  dir = mkdtempSync(join(tmpdir(), "vebk-crypto-test-"));
});
after(() => {
  rmSync(dir, { recursive: true, force: true });
});

function run(mode, input, output, env = {}) {
  const result = spawnSync(process.execPath, [CLI, mode, input, output], {
    env: { ...process.env, BACKUP_ENCRYPTION_PASSPHRASE: PASSPHRASE, ...env },
    encoding: "utf8",
  });
  assert.equal(result.error, undefined, `spawn failed: ${result.error}`);
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function path(name) {
  return join(dir, name);
}

function write(name, bytes) {
  writeFileSync(path(name), bytes);
  return path(name);
}

function mode0600(file) {
  return statSync(file).mode & 0o777;
}

function headerOf(file) {
  return readFileSync(file).subarray(0, HEADER_LENGTH);
}

test("encrypt → decrypt round-trips bytes, writes format version 2 and 0600 files", () => {
  const plain = write("plain.bin", randomBytes(1024 * 1024 + 7));
  const enc = path("plain.vbk");
  const dec = path("plain.roundtrip");

  const e = run("encrypt", plain, enc);
  assert.equal(e.status, 0, e.stderr);
  assert.equal(statSync(enc).size, statSync(plain).size + HEADER_LENGTH);
  assert.equal(mode0600(enc), 0o600);

  const header = headerOf(enc);
  assert.equal(header.subarray(0, 4).toString("ascii"), "VEBK");
  assert.equal(header.readUInt8(4), 2, "format version");
  assert.equal(header.readUInt8(5), 1, "kdf id = scrypt");
  assert.equal(header.readUInt32LE(6), 1 << 17, "scrypt N");
  assert.equal(header.readUInt32LE(10), 8, "scrypt r");
  assert.equal(header.readUInt32LE(14), 1, "scrypt p");

  const d = run("decrypt", enc, dec);
  assert.equal(d.status, 0, d.stderr);
  assert.equal(mode0600(dec), 0o600);
  assert.ok(readFileSync(dec).equals(readFileSync(plain)), "decrypted bytes differ from the plaintext");
  assert.ok(!readFileSync(enc).subarray(HEADER_LENGTH).equals(readFileSync(plain)), "ciphertext must not contain the plaintext");
});

test("every encryption draws a fresh salt and IV (no key or nonce reuse across backups)", () => {
  const plain = write("same.bin", randomBytes(4096));
  const a = path("a.vbk");
  const b = path("b.vbk");
  assert.equal(run("encrypt", plain, a).status, 0);
  assert.equal(run("encrypt", plain, b).status, 0);
  const ha = headerOf(a);
  const hb = headerOf(b);
  assert.ok(!ha.subarray(18, 34).equals(hb.subarray(18, 34)), "salt repeated");
  assert.ok(!ha.subarray(34, 46).equals(hb.subarray(34, 46)), "IV repeated");
  assert.ok(!readFileSync(a).equals(readFileSync(b)), "identical archives for the same plaintext");
});

test("a wrong passphrase fails authentication and writes nothing", () => {
  const plain = write("secret.bin", randomBytes(2048));
  const enc = path("secret.vbk");
  const out = path("secret.wrong");
  assert.equal(run("encrypt", plain, enc).status, 0);
  const d = run("decrypt", enc, out, { BACKUP_ENCRYPTION_PASSPHRASE: "a different test passphrase 9876" });
  assert.equal(d.status, 1);
  assert.match(d.stderr, /Decryption failed/);
  assert.equal(existsSync(out), false, "a failed decrypt must not leave an output file");
});

test("flipping one byte anywhere in the archive is detected (ciphertext, tag, IV, salt, KDF params)", () => {
  const plain = write("tamper.bin", randomBytes(3000));
  const enc = path("tamper.vbk");
  assert.equal(run("encrypt", plain, enc).status, 0);
  const original = readFileSync(enc);
  // ciphertext middle, ciphertext last byte, tag, IV, salt, scrypt N field, magic+version byte
  for (const offset of [HEADER_LENGTH + 1500, original.length - 1, 46, 34, 18, 6, 4]) {
    const copy = Buffer.from(original);
    copy[offset] ^= 0x01;
    const name = `tampered-${offset}.vbk`;
    write(name, copy);
    const out = path(`tampered-${offset}.out`);
    const d = run("decrypt", path(name), out);
    assert.equal(d.status, 1, `byte ${offset}: decrypt should fail`);
    assert.equal(existsSync(out), false, `byte ${offset}: no output expected`);
  }
  // a header that asks for an absurd scrypt cost is rejected before deriving
  const hostile = Buffer.from(original);
  hostile.writeUInt32LE(0x7fffffff, 6);
  write("hostile.vbk", hostile);
  const h = run("decrypt", path("hostile.vbk"), path("hostile.out"));
  assert.equal(h.status, 1);
  assert.match(h.stderr, /out-of-range scrypt parameters/);
  assert.equal(existsSync(path("hostile.out")), false);
});

test("truncated archives, a wrong magic, and unknown format versions are rejected", () => {
  const plain = write("shape.bin", randomBytes(1024));
  const enc = path("shape.vbk");
  assert.equal(run("encrypt", plain, enc).status, 0);
  const original = readFileSync(enc);

  const cases = {
    truncated: original.subarray(0, HEADER_LENGTH - 1),
    zeroLength: Buffer.alloc(0),
    badMagic: Buffer.concat([Buffer.from("XEBK"), original.subarray(4)]),
    futureVersion: Buffer.concat([original.subarray(0, 4), Buffer.from([9]), original.subarray(5)]),
    legacyVersion1: Buffer.concat([original.subarray(0, 4), Buffer.from([1]), original.subarray(5)]),
    badKdf: Buffer.concat([original.subarray(0, 5), Buffer.from([2]), original.subarray(6)]),
  };
  for (const [name, bytes] of Object.entries(cases)) {
    write(`${name}.vbk`, bytes);
    const out = path(`${name}.out`);
    const d = run("decrypt", path(`${name}.vbk`), out);
    assert.equal(d.status, 1, `${name}: decrypt should fail`);
    assert.equal(existsSync(out), false, `${name}: no output expected`);
  }
  assert.match(run("decrypt", path("badMagic.vbk"), path("x.out")).stderr, /format\/header is invalid/);
  assert.match(run("decrypt", path("futureVersion.vbk"), path("x.out")).stderr, /Unsupported backup format version 9/);
  assert.match(run("decrypt", path("badKdf.vbk"), path("x.out")).stderr, /Unsupported key-derivation/);
});

test("an existing output file is never overwritten", () => {
  const plain = write("keep.bin", randomBytes(512));
  const enc = path("keep.vbk");
  assert.equal(run("encrypt", plain, enc).status, 0);
  const out = write("existing.out", Buffer.from("do not clobber"));
  const d = run("decrypt", enc, out);
  assert.equal(d.status, 1);
  assert.equal(readFileSync(out).toString(), "do not clobber");
  const e = run("encrypt", plain, enc);
  assert.equal(e.status, 1, "encrypt must refuse to overwrite an existing archive");
});

test("an empty plaintext is refused (a backup of nothing is a failure, not a 62-byte file)", () => {
  const empty = write("empty.bin", Buffer.alloc(0));
  const out = path("empty.vbk");
  const e = run("encrypt", empty, out);
  assert.equal(e.status, 1);
  assert.match(e.stderr, /empty file/);
  assert.equal(existsSync(out), false);
});

test("a missing, too-short, or misused invocation fails with a usage message", () => {
  const plain = write("usage.bin", randomBytes(16));
  const missing = spawnSync(process.execPath, [CLI, "encrypt", plain, path("usage.vbk")], {
    env: { ...process.env, BACKUP_ENCRYPTION_PASSPHRASE: "" },
    encoding: "utf8",
  });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /Usage:/);

  const short = run("encrypt", plain, path("usage.vbk"), { BACKUP_ENCRYPTION_PASSPHRASE: "short" });
  assert.equal(short.status, 1);
  assert.match(short.stderr, /at least 16 characters/);
  assert.equal(existsSync(path("usage.vbk")), false);

  const badMode = run("reencrypt", plain, path("usage.vbk"));
  assert.equal(badMode.status, 1);
  assert.match(badMode.stderr, /Usage:/);
  const missingFile = run("decrypt", path("does-not-exist.vbk"), path("usage.out"));
  assert.equal(missingFile.status, 1);
});
