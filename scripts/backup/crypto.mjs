#!/usr/bin/env node
import { createCipheriv, createDecipheriv, randomBytes, scrypt as scryptCallback } from "node:crypto";
import { promisify } from "node:util";
import { readFile, writeFile } from "node:fs/promises";

const scrypt = promisify(scryptCallback);
const [mode, inputPath, outputPath] = process.argv.slice(2);
const passphrase = process.env.BACKUP_ENCRYPTION_PASSPHRASE;

if (!["encrypt", "decrypt"].includes(mode) || !inputPath || !outputPath || !passphrase) {
  throw new Error("Usage: BACKUP_ENCRYPTION_PASSPHRASE=... node scripts/backup/crypto.mjs <encrypt|decrypt> <input> <output>");
}

const MAGIC = Buffer.from("VEBK1");
if (mode === "encrypt") {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = await scrypt(passphrase, salt, 32);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const plaintext = await readFile(inputPath);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const output = Buffer.concat([MAGIC, salt, iv, cipher.getAuthTag(), ciphertext]);
  await writeFile(outputPath, output, { mode: 0o600, flag: "wx" });
  key.fill(0);
} else {
  const input = await readFile(inputPath);
  if (input.length < 49 || !input.subarray(0, 5).equals(MAGIC)) {
    throw new Error("Backup format/header is invalid");
  }
  const salt = input.subarray(5, 21);
  const iv = input.subarray(21, 33);
  const tag = input.subarray(33, 49);
  const ciphertext = input.subarray(49);
  const key = await scrypt(passphrase, salt, 32);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  await writeFile(outputPath, plaintext, { mode: 0o600, flag: "wx" });
  key.fill(0);
}
