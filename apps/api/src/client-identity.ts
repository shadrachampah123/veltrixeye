import crypto from 'node:crypto';
import net from 'node:net';
import type { FastifyRequest } from 'fastify';

/**
 * Signed client-identity forwarding — the web app's answer to the one hop the
 * trust list in `trust-proxy.ts` cannot pin (Stage A, PR 2 / audit item P0-2).
 *
 * Browser requests proxied by the Vercel web app (`next.config.mjs` rewrites
 * `/api/*` server-side) reach Cloudflare from a **Vercel egress** address
 * Vercel does not publish as a range. proxy-addr therefore stops at that hop
 * and `req.ip` is the egress address, so every browser behind the web app
 * shares one rate-limit bucket: 5 registrations an hour and 10 logins a minute
 * for the whole site. Vercel Static IPs would pin the hop, but they are a paid
 * add-on this project does not use; a cryptographic attestation is the
 * alternative that costs nothing and needs no address list:
 *
 *   Vercel edge ──► web middleware (holds the secret, sees the real client
 *                   address in Vercel's own overwritten headers)
 *                   signs  v1.<issued-at>.<nonce>.<client-ip>
 *                   sets  X-VeltrixEye-Client: <token>.<hmac>   on the rewrite
 *          ──► Cloudflare ──► Render ──► this process verifies and keys the
 *                                        limiter on <client-ip>
 *
 * What the signature buys and what it does not:
 *  - Only the holder of `CLIENT_IP_SIGNING_SECRET` can mint an identity, and
 *    the secret never leaves server-side code (never `NEXT_PUBLIC_*`, never in
 *    a client bundle). A browser cannot choose its own bucket, and cannot
 *    impersonate another client: anything it sends unsigned is rejected and
 *    the request falls back to `req.ip` — the pinned-proxy-chain value that
 *    `trust-proxy.ts` already guarantees is not caller-chosen.
 *  - The signature says "the web server saw this client address", nothing
 *    more. The web deployment is part of the trust boundary exactly like a
 *    CIDR entry in `TRUSTED_PROXY_CIDRS` — the operator must only enable it
 *    where the edge in front of the web app overwrites the address headers
 *    (Vercel does; see docs/environment.md).
 *
 * Token format (single header, `.`-separated; the IP sits between the nonce
 * and the signature so IPv4-mapped IPv6 forms still parse):
 *
 *   X-VeltrixEye-Client: v1.<iat>.<nonce>.<ip>.<signature>
 *     iat        unix seconds, issued by the signer
 *     nonce      128-bit random, base64url (replay protection)
 *     ip         the client address the signer observed
 *     signature  base64url( HMAC-SHA256(secret, "v1.<iat>.<nonce>.<ip>") )
 *
 * Every rejection is fail-safe: the limiter keys on `req.ip`, which is what
 * happened before this module existed. A verifier that is unsure never widens
 * the trust boundary.
 */

/** Request header carrying the signed identity (lower-case on the wire). */
export const CLIENT_IDENTITY_HEADER = 'x-veltrixeye-client';

/** Token format version — a future format change bumps this and old tokens are rejected. */
export const CLIENT_IDENTITY_VERSION = 'v1';

/** How old a token may be when it reaches the API (signer clock → verifier clock). */
export const CLIENT_IDENTITY_MAX_AGE_MS = 60_000;

/** How far into the future a token's timestamp may be (tolerated signer clock skew). */
export const CLIENT_IDENTITY_MAX_FUTURE_MS = 30_000;

/** A secret shorter than this is refused at boot / ignored by the signer: HMAC-SHA256 wants ≥ 256 bits. */
export const CLIENT_IDENTITY_MIN_SECRET_LENGTH = 32;

/** Upper bound on header length considered at all (cheap DoS hygiene before any parsing). */
const MAX_HEADER_LENGTH = 256;

/** Bound on the replay cache so a flood of valid tokens cannot grow memory without limit. */
const REPLAY_CACHE_MAX_ENTRIES = 100_000;

const NONCE_BYTES = 16;
const SIGNATURE_BYTES = 32;

const IAT_PATTERN = /^\d{9,12}$/;
const NONCE_PATTERN = /^[A-Za-z0-9_-]{22,64}$/;
const SIGNATURE_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export type ClientIdentityRejection =
  | 'disabled' // no secret configured on the API: feature off, nothing is trusted
  | 'missing' // no header on the request (direct API traffic, health checks, webhooks)
  | 'malformed' // wrong shape / version / field grammar
  | 'invalid_ip' // signature valid but the attested address is not an IP
  | 'expired' // older than CLIENT_IDENTITY_MAX_AGE_MS
  | 'future' // further ahead than CLIENT_IDENTITY_MAX_FUTURE_MS
  | 'bad_signature' // HMAC mismatch (forged, tampered, or signed with a rotated-out secret)
  | 'replay'; // a token that was already accepted once

export type ClientIdentityResult =
  | { ok: true; ip: string }
  | { ok: false; reason: ClientIdentityRejection };

export interface VerifyOptions {
  /** Secrets accepted for verification, current first. Empty ⇒ the feature is disabled. */
  secrets: readonly string[];
  /** Verifier clock, milliseconds since the epoch (injectable for tests). */
  now?: number;
  /** Replay cache. Required on purpose: a per-call default would silently turn replay protection off. */
  cache: ReplayCache;
}

/**
 * Nonce → expiry (ms). `checkAndAdd` is the only mutation: it reports whether
 * the key was already present and records it. Bounded: once the map exceeds
 * REPLAY_CACHE_MAX_ENTRIES, expired entries are swept and the oldest are
 * evicted — degrading replay protection slightly under extreme load rather
 * than exhausting memory. In-process by design (one API instance on Render
 * Free); with several instances a token could be accepted once per instance.
 */
export class ReplayCache {
  private readonly seen = new Map<string, number>();

  constructor(private readonly maxEntries = REPLAY_CACHE_MAX_ENTRIES) {}

  get size(): number {
    return this.seen.size;
  }

  /** @returns `true` when `key` was already recorded (a replay). */
  checkAndAdd(key: string, expiresAtMs: number, nowMs: number): boolean {
    if (this.seen.has(key)) return true;
    this.seen.set(key, expiresAtMs);
    if (this.seen.size > this.maxEntries) {
      for (const [k, exp] of this.seen) {
        if (exp <= nowMs) this.seen.delete(k);
      }
      while (this.seen.size > this.maxEntries) {
        const oldest = this.seen.keys().next();
        if (oldest.done) break;
        this.seen.delete(oldest.value);
      }
    }
    return false;
  }
}

/**
 * Sign a client identity (server-side only). This is the API-side twin of the
 * web middleware's signer — kept here so the format has exactly one definition
 * and the tests can round-trip it. Production traffic is signed by the web
 * app, not by the API.
 */
export function signClientIdentity(ip: string, secret: string, nowMs: number = Date.now()): string {
  if (net.isIP(ip) === 0) throw new Error(`signClientIdentity: not an IP address`);
  const iat = Math.floor(nowMs / 1000);
  const nonce = crypto.randomBytes(NONCE_BYTES).toString('base64url');
  const message = `${CLIENT_IDENTITY_VERSION}.${iat}.${nonce}.${ip}`;
  const signature = crypto.createHmac('sha256', secret).update(message).digest('base64url');
  return `${message}.${signature}`;
}

/**
 * Verify one `X-VeltrixEye-Client` token. Pure with respect to its inputs
 * apart from the replay cache; every path returns a reason so callers (and
 * tests) can tell a forged token from an absent one.
 */
export function verifySignedClientIdentity(header: string | string[] | undefined, options: VerifyOptions): ClientIdentityResult {
  const secrets = options.secrets.filter((s) => s.length >= CLIENT_IDENTITY_MIN_SECRET_LENGTH);
  if (secrets.length === 0) return { ok: false, reason: 'disabled' };
  if (header === undefined || header === '') return { ok: false, reason: 'missing' };
  // Fastify folds duplicate headers into one comma-joined string for most
  // headers; either way, more than one value is not a shape we ever issue.
  if (Array.isArray(header) || header.length > MAX_HEADER_LENGTH || header.includes(',')) {
    return { ok: false, reason: 'malformed' };
  }

  const segments = header.split('.');
  if (segments.length < 5) return { ok: false, reason: 'malformed' };
  const version = segments[0];
  const iat = segments[1];
  const nonce = segments[2];
  const signature = segments[segments.length - 1];
  if (version === undefined || iat === undefined || nonce === undefined || signature === undefined) {
    return { ok: false, reason: 'malformed' };
  }
  const ip = segments.slice(3, -1).join('.');
  if (version !== CLIENT_IDENTITY_VERSION || !IAT_PATTERN.test(iat) || !NONCE_PATTERN.test(nonce) || !SIGNATURE_PATTERN.test(signature)) {
    return { ok: false, reason: 'malformed' };
  }
  if (net.isIP(ip) === 0) return { ok: false, reason: 'invalid_ip' };

  const now = options.now ?? Date.now();
  const issuedAt = Number(iat) * 1000;
  if (now - issuedAt > CLIENT_IDENTITY_MAX_AGE_MS) return { ok: false, reason: 'expired' };
  if (issuedAt - now > CLIENT_IDENTITY_MAX_FUTURE_MS) return { ok: false, reason: 'future' };

  // Constant-time comparison against every accepted secret. Lengths are equal
  // by construction (SIGNATURE_PATTERN pins 32 base64url bytes), which is what
  // timingSafeEqual requires; the number of secrets is public configuration.
  const provided = Buffer.from(signature, 'base64url');
  if (provided.length !== SIGNATURE_BYTES) return { ok: false, reason: 'malformed' };
  // Canonical encoding only. A 43-character base64url value carries 32 bytes
  // plus 4 spare bits, and the decoder ignores those bits — so a token that
  // differs only in them decodes to the SAME signature. Nothing can be forged
  // that way, but one token must have exactly one spelling: refuse the rest.
  if (provided.toString('base64url') !== signature) return { ok: false, reason: 'malformed' };
  const message = segments.slice(0, -1).join('.');
  let authentic = false;
  for (const secret of secrets) {
    const expected = crypto.createHmac('sha256', secret).update(message).digest();
    if (expected.length === provided.length && crypto.timingSafeEqual(expected, provided)) {
      authentic = true;
      break;
    }
  }
  if (!authentic) return { ok: false, reason: 'bad_signature' };

  // Replay: a token is single-use. Only tokens that passed the signature check
  // reach the cache, so an attacker without the secret cannot grow it.
  if (options.cache.checkAndAdd(nonce, issuedAt + CLIENT_IDENTITY_MAX_AGE_MS, now)) {
    return { ok: false, reason: 'replay' };
  }

  return { ok: true, ip };
}

export interface ClientIdentityResolver {
  /**
   * The rate-limit key for `req`: the verified client address when a valid
   * signed token is present, else `req.ip` (the pinned-proxy-chain value).
   */
  rateLimitKey(req: FastifyRequest): string;
  /** Last verification outcome for `req` (diagnostics/tests; never logged with the token). */
  inspect(req: FastifyRequest): ClientIdentityResult;
}

export interface ResolverOptions {
  secrets: readonly string[];
  now?: () => number;
  cache?: ReplayCache;
  /** Receives one line per distinct rejection reason per process — no token, secret or address in it. */
  warn?: (message: string) => void;
}

/**
 * Build the resolver the rate limiter is keyed on. Rejections are logged once
 * per reason so a clock-skew or rotation mistake is visible without flooding
 * the log; the log line never contains the token (it carries a valid signature
 * while fresh) nor the secret.
 */
export function createClientIdentityResolver(options: ResolverOptions): ClientIdentityResolver {
  const secrets = [...new Set(options.secrets.filter((s) => s.length >= CLIENT_IDENTITY_MIN_SECRET_LENGTH))];
  const cache = options.cache ?? new ReplayCache();
  const now = options.now ?? (() => Date.now());
  const warned = new Set<ClientIdentityRejection>();

  const inspect = (req: FastifyRequest): ClientIdentityResult => {
    const result = verifySignedClientIdentity(req.headers[CLIENT_IDENTITY_HEADER], { secrets, now: now(), cache });
    if (!result.ok && result.reason !== 'disabled' && result.reason !== 'missing' && !warned.has(result.reason)) {
      warned.add(result.reason);
      (options.warn ?? ((message: string) => console.warn(message)))(
        `[client-identity] signed client header rejected (reason=${result.reason}); rate limiting fell back to req.ip for that request`,
      );
    }
    return result;
  };

  return {
    inspect,
    rateLimitKey(req: FastifyRequest): string {
      const result = inspect(req);
      return result.ok ? result.ip : req.ip;
    },
  };
}
