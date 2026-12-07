/**
 * Web-side half of signed client-IP forwarding (Stage A, PR 2). The API half —
 * the verifier, the format definition and the threat model — lives in
 * `apps/api/src/client-identity.ts`; this file is its Edge-runtime twin.
 *
 * The browser only ever talks to same-origin `/api/*`, which `next.config.mjs`
 * rewrites server-side to the API. On Vercel that rewrite leaves from an
 * egress address Vercel does not publish, so the API's proxy trust list
 * cannot pin it and every browser shares one rate-limit bucket. `middleware.ts`
 * runs BEFORE the rewrite, inside Vercel's edge, where the real client address
 * IS known (Vercel overwrites the address headers on every request — see
 * `pickClientIp`), and holds the HMAC secret. It signs the address and sets
 * the token as a request header on the rewrite; the API verifies it and keys
 * its limiter on the attested address.
 *
 * Rules this file lives by:
 *  - The secret is read from `process.env.CLIENT_IP_SIGNING_SECRET` in
 *    server-side code only. It is NOT `NEXT_PUBLIC_*`, is never imported by a
 *    client component, and never reaches the browser.
 *  - The address is taken ONLY from headers Vercel's edge overwrites. The raw
 *    `x-forwarded-for` is deliberately not consulted: a proxy in front of
 *    Vercel (or a direct client, off Vercel) can set it.
 *  - Signing is off when the secret is missing or too short, and the
 *    middleware then forwards nothing — the API falls back to `req.ip`.
 *
 * Token format (identical to the API definition):
 *   X-VeltrixEye-Client: v1.<iat>.<nonce>.<ip>.<signature>
 *   signature = base64url( HMAC-SHA256(secret, "v1.<iat>.<nonce>.<ip>") )
 *
 * Uses Web Crypto (`crypto.subtle`) so it runs in the Edge runtime; Node ≥ 19
 * (tests, `next start`) provides the same global.
 */

/** Request header carrying the token (lower-case on the wire). */
export const CLIENT_IDENTITY_HEADER = 'x-veltrixeye-client';

/** Token format version — must equal `CLIENT_IDENTITY_VERSION` on the API side. */
export const CLIENT_IDENTITY_VERSION = 'v1';

/** Name of the environment variable holding the HMAC secret (server-side only). */
export const CLIENT_IP_SIGNING_SECRET_ENV = 'CLIENT_IP_SIGNING_SECRET';

/** HMAC-SHA256 needs ≥ 256 bits; a shorter configured value is ignored (never used). */
export const CLIENT_IP_SIGNING_MIN_SECRET_LENGTH = 32;

const NONCE_BYTES = 16;

/**
 * Address headers Vercel's edge sets on every request to a deployment and
 * overwrites to prevent spoofing (https://vercel.com/docs/headers/request-headers):
 * `x-vercel-forwarded-for` is identical to `x-forwarded-for` but is NOT
 * rewritten by a proxy layered on top of Vercel, so it is preferred;
 * `x-real-ip` is the documented equivalent. `x-forwarded-for` itself is
 * intentionally absent from this list.
 */
const VERCEL_CLIENT_IP_HEADERS: readonly string[] = ['x-vercel-forwarded-for', 'x-real-ip'];

const IPV4_PATTERN = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

/**
 * Shape check for an address taken from a header. Deliberately conservative
 * and not a full parser: the API re-validates with `net.isIP` and rejects
 * anything unusable, so this only has to drop obvious garbage before signing.
 */
export function isIpAddress(value: string): boolean {
  // Longest legal form is 45 characters; refuse anything longer before any
  // pattern runs, so a pathological header can never cost real CPU here.
  if (value.length === 0 || value.length > 64) return false;
  if (IPV4_PATTERN.test(value)) return true;
  // IPv6: hex groups separated by colons, at most one "::" (standing for one or
  // more zero groups), 8 groups in total, optionally ending in an embedded IPv4
  // tail such as ::ffff:203.0.113.9 (which counts as two groups).
  if (!/^[0-9A-Fa-f:.]+$/.test(value) || !value.includes(':')) return false;
  let body = value;
  let tailGroups = 0;
  const tail = /^(.*:)((?:\d{1,3}\.){3}\d{1,3})$/.exec(value);
  if (tail) {
    if (!IPV4_PATTERN.test(tail[2] ?? '')) return false;
    body = (tail[1] ?? '').replace(/:$/, '');
    tailGroups = 2;
  }
  const halves = body.split('::');
  if (halves.length > 2) return false;
  const hexGroup = /^[0-9A-Fa-f]{1,4}$/;
  const groupsOf = (part: string): number => (part === '' ? 0 : part.split(':').length);
  const valid = (part: string): boolean => part === '' || part.split(':').every((group) => hexGroup.test(group));
  const left = halves[0] ?? '';
  const right = halves.length === 2 ? (halves[1] ?? '') : '';
  if (!valid(left) || !valid(right)) return false;
  const total = groupsOf(left) + groupsOf(right) + tailGroups;
  return halves.length === 2 ? total <= 7 : total === 8;
}

/**
 * The client address Vercel's edge observed, or `null` when no trusted header
 * carries a usable address. Never derives one from `x-forwarded-for`.
 */
export function pickClientIp(headers: { get(name: string): string | null }): string | null {
  for (const name of VERCEL_CLIENT_IP_HEADERS) {
    const raw = headers.get(name);
    if (raw === null) continue;
    // Vercel sends a single address; tolerate a list by taking the first entry.
    const first = raw.split(',')[0]?.trim() ?? '';
    if (first !== '' && isIpAddress(first)) return first;
  }
  return null;
}

/**
 * The configured secret if it is usable, else `null` (feature off). Never
 * throws, never logs the value.
 */
export function signingSecret(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  const value = raw.trim();
  return value.length >= CLIENT_IP_SIGNING_MIN_SECRET_LENGTH ? value : null;
}

export function base64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const encoder = new TextEncoder();

// One imported key per secret; the cache holds at most the current secret
// (cleared when the secret changes) so a rotation cannot grow it.
let cachedSecret: string | null = null;
let cachedKey: Promise<CryptoKey> | null = null;

function importKey(secret: string): Promise<CryptoKey> {
  if (cachedSecret !== secret || cachedKey === null) {
    cachedSecret = secret;
    cachedKey = crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  }
  return cachedKey;
}

/**
 * Mint a token for `ip`. `nowMs` and `nonce` are injectable so tests can pin a
 * deterministic vector shared with the API's verifier tests.
 */
export async function signClientIdentity(
  ip: string,
  secret: string,
  nowMs: number = Date.now(),
  nonce: string = base64Url(crypto.getRandomValues(new Uint8Array(NONCE_BYTES))),
): Promise<string> {
  if (!isIpAddress(ip)) throw new Error('signClientIdentity: not an IP address');
  const message = `${CLIENT_IDENTITY_VERSION}.${Math.floor(nowMs / 1000)}.${nonce}.${ip}`;
  const key = await importKey(secret);
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(message));
  return `${message}.${base64Url(new Uint8Array(signature))}`;
}
