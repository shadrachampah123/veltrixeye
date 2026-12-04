#!/usr/bin/env node
/**
 * Authenticated encryption helper for VeltrixEye database backups.
 *
 *   BACKUP_ENCRYPTION_PASSPHRASE=... node scripts/backup/crypto.mjs encrypt <input> <output>
 *   BACKUP_ENCRYPTION_PASSPHRASE=... node scripts/backup/crypto.mjs decrypt <input> <output>
 *
 * Output files are created with mode 0600 and are never overwritten (O_EXCL).
 * Exit status is 0 on success and 1 on any failure; nothing partial is written.
 *
 * File format ("VEBK", version 2) — integers little-endian:
 *
 *   offset  size  field
 *   0       4     magic "VEBK"
 *   4       1     format version (2)
 *   5       1     key-derivation id (1 = scrypt)
 *   6       4     scrypt N (cost; power of two)
 *   10      4     scrypt r (block size)
 *   14      4     scrypt p (parallelism)
 *   18      16    scrypt salt (random per backup, so every backup gets its own key)
 *   34      12     AES-GCM IV (96-bit, random per backup)
 *   46      16     AES-GCM authentication tag
 *   62      ...   AES-256-GCM ciphertext (same length as the plaintext)
 *
 * Design notes:
 * - AES-256-GCM is authenticated encryption: the tag covers the ciphertext and
 *   the 46 header bytes bound as additional data, so a wrong passphrase, a
 *   flipped bit anywhere in the file, or an edited header all fail decryption.
 * - The scrypt parameters are recorded in every file. They can therefore be
 *   strengthened later without making older backups undecryptable, and the
 *   decrypt path validates them against bounds so a corrupted or malicious
 *   header cannot request unbounded memory.
 * - Only `node:crypto` and `node:fs` are used, so this single file is the whole
 *   recovery tool: copy it out of the repository at any commit that knows
 *   format version 2.
 */
import { createCipheriv, createDecipheriv, randomBytes, scrypt as scryptCallback } from "node:crypto";
import { promisify } from "node:util";
import { readFile, writeFile } from "node:fs/promises";

const scrypt = promisify(scryptCallback);

const MAGIC = Buffer.from("VEBK", "ascii");
const FORMAT_VERSION = 2;
const KDF_SCRYPT = 1;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;
const AAD_LENGTH = 46; // magic … IV (everything before the tag)
const HEADER_LENGTH = AAD_LENGTH + TAG_BYTES;
const MIN_PASSPHRASE_LENGTH = 16;

// scrypt cost parameters written into every archive (OWASP's recommended
// interactive-workload level; ~128 MiB and well under a second on a runner).
const SCRYPT_PARAMS = Object.freeze({ N: 1 << 17, r: 8, p: 1 });
const SCRYPT_MAXMEM = 256 * 1024 * 1024;
// Accepted when reading an archive: enough headroom to raise the parameters
// later, bounded so a hostile header cannot force a multi-gigabyte allocation.
const SCRYPT_LIMITS = Object.freeze({ minN: 1 << 10, maxN: 1 << 18, maxR: 8, maxP: 2, maxmem: 1024 * 1024 * 1024 });

async function deriveKey(passphrase, salt, N, r, p, maxmem) {
  return scrypt(passphrase, salt, KEY_BYTES, { N, r, p, maxmem });
}

function buildHeader(salt, iv) {
  const header = Buffer.alloc(AAD_LENGTH);
  MAGIC.copy(header, 0);
  header.writeUInt8(FORMAT_VERSION, 4);
  header.writeUInt8(KDF_SCRYPT, 5);
  header.writeUInt32LE(SCRYPT_PARAMS.N, 6);
  header.writeUInt32LE(SCRYPT_PARAMS.r, 10);
  header.writeUInt32LE(SCRYPT_PARAMS.p, 14);
  salt.copy(header, 18);
  iv.copy(header, 34);
  return header;
}

function parseHeader(input) {
  if (input.length < HEADER_LENGTH || !input.subarray(0, 4).equals(MAGIC)) {
    throw new Error("Backup format/header is invalid");
  }
  const header = input.subarray(0, AAD_LENGTH);
  const version = header.readUInt8(4);
  if (version !== FORMAT_VERSION) {
    throw new Error(`Unsupported backup format version ${version}; this tool reads version ${FORMAT_VERSION}`);
  }
  if (header.readUInt8(5) !== KDF_SCRYPT) {
    throw new Error("Unsupported key-derivation function in backup header");
  }
  const N = header.readUInt32LE(6);
  const r = header.readUInt32LE(10);
  const p = header.readUInt32LE(14);
  const validN = N >= SCRYPT_LIMITS.minN && N <= SCRYPT_LIMITS.maxN && (N & (N - 1)) === 0;
  if (!validN || r < 1 || r > SCRYPT_LIMITS.maxR || p < 1 || p > SCRYPT_LIMITS.maxP) {
    throw new Error(`Backup header declares out-of-range scrypt parameters (N=${N}, r=${r}, p=${p})`);
  }
  return { header, N, r, p, salt: header.subarray(18, 34), iv: header.subarray(34, 46), tag: input.subarray(AAD_LENGTH, HEADER_LENGTH), ciphertext: input.subarray(HEADER_LENGTH) };
}

async function encrypt(inputPath, outputPath, passphrase) {
  const plaintext = await readFile(inputPath);
  if (plaintext.length === 0) {
    throw new Error(`Refusing to encrypt an empty file: ${inputPath}`);
  }
  const salt = randomBytes(SALT_BYTES);
  const iv = randomBytes(IV_BYTES);
  const { N, r, p } = SCRYPT_PARAMS;
  const key = await deriveKey(passphrase, salt, N, r, p, SCRYPT_MAXMEM);
  try {
    const header = buildHeader(salt, iv);
    const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
    cipher.setAAD(header);
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    await writeFile(outputPath, Buffer.concat([header, cipher.getAuthTag(), ciphertext]), { mode: 0o600, flag: "wx" });
  } finally {
    key.fill(0);
  }
}

async function decrypt(inputPath, outputPath, passphrase) {
  const { header, N, r, p, salt, iv, tag, ciphertext } = parseHeader(await readFile(inputPath));
  const key = await deriveKey(passphrase, salt, N, r, p, SCRYPT_LIMITS.maxmem);
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
    decipher.setAAD(header);
    decipher.setAuthTag(tag);
    let plaintext;
    try {
      plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } catch {
      throw new Error("Decryption failed: wrong passphrase or corrupted backup (authentication tag did not verify)");
    }
    await writeFile(outputPath, plaintext, { mode: 0o600, flag: "wx" });
  } finally {
    key.fill(0);
  }
}

async function main() {
  const [mode, inputPath, outputPath] = process.argv.slice(2);
  const passphrase = process.env.BACKUP_ENCRYPTION_PASSPHRASE ?? "";
  if (!["encrypt", "decrypt"].includes(mode) || !inputPath || !outputPath || !passphrase) {
    throw new Error("Usage: BACKUP_ENCRYPTION_PASSPHRASE=... node scripts/backup/crypto.mjs <encrypt|decrypt> <input> <output>");
  }
  if (passphrase.length < MIN_PASSPHRASE_LENGTH) {
    throw new Error(`BACKUP_ENCRYPTION_PASSPHRASE must be at least ${MIN_PASSPHRASE_LENGTH} characters; generate one with: openssl rand -base64 48`);
  }
  if (mode === "encrypt") {
    await encrypt(inputPath, outputPath, passphrase);
  } else {
    await decrypt(inputPath, outputPath, passphrase);
  }
  console.info(`backup crypto: ${mode} ok (${outputPath})`);
}

main().catch((error) => {
  console.error(`backup crypto: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
