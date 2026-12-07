#!/usr/bin/env node
// End-to-end user-journey QA against the REAL API process.
//
// What this exercises that the per-suite tests do not: the production entry
// point (`apps/api/src/server.ts` → startup probe → migrations → listen →
// workers), the real provider adapter over real HTTP (against the synthetic
// Twelve-Data-shaped stub in `synthetic-market-data-stub.mjs`), real cookies,
// real rate limiting, and real recovery from a database outage — all against
// an isolated embedded PostgreSQL with synthetic data. Nothing here touches a
// production system, a live provider, a broker, or a real payment.
//
//   node scripts/qa/e2e-journey.mjs
//
// Exit status is non-zero if any asserted step fails. Steps marked `info`
// only record what was observed (used where behaviour is environment-driven).
// Logs: .test/e2e-journey/api.log (full server output).

import { spawn } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdirSync, rmSync, createWriteStream, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { startEmbeddedPostgres, stopEmbeddedPostgres } from '../db/embedded.mjs';
// Batch A: the legal document versions are read from the contracts package (the single source of
// truth the API validates against) — Node 22 strips the types, so no build step is needed.
import { LEGAL_DOCUMENT_VERSIONS } from '../../packages/contracts/src/legal.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT_DIR = path.join(REPO_ROOT, '.test', 'e2e-journey');
const API_LOG = path.join(OUT_DIR, 'api.log');

const PG_PORT = 5541;
const API_PORT = 4100;
/**
 * Stage A / PR 2 — HMAC secret for signed client-IP forwarding, generated fresh for every
 * run and handed to BOTH the API (verifier) and the web server (signer). Never committed,
 * never a production value; it exists only inside this process tree.
 */
const CLIENT_IP_SECRET = randomBytes(32).toString('hex');
const CLIENT_IP_HEADER = 'x-veltrixeye-client';
const STUB_PORT = 4101;
const WEB_PORT = 3100;
const WEB = `http://127.0.0.1:${WEB_PORT}`;
const WEB_DIR = path.join(REPO_ROOT, 'apps', 'web');
const WITH_WEB = process.env.WITH_WEB === '1';
const API = `http://127.0.0.1:${API_PORT}`;
const COOKIE = 've_session';
const PASSWORD = 'E2e-Journey-Passw0rd-2026!';
const PASSWORD2 = 'E2e-Journey-Passw0rd-2027!';

/**
 * Every external provider is disabled EXPLICITLY, not merely by absence: the
 * API child inherits this process's environment (see `child()`), so a
 * developer shell that exports a real Paystack / Resend / SMTP / WhatsApp /
 * VAPID credential would otherwise hand it to the journey and the "no
 * provider → fail closed" expectations below would be tested against a live
 * provider. Empty strings are the config schema's own defaults — the
 * provider is simply not registered — so the journey behaves identically in
 * CI (where none of these exist) and on a developer machine (where some
 * might). No real payment, e-mail, message or push can leave the journey.
 */
const PROVIDERS_DISABLED = Object.freeze({
  PAYSTACK_SECRET_KEY: '',
  PAYSTACK_MODE: 'test',
  RESEND_API_KEY: '',
  NOTIFICATION_FROM: '',
  SMTP_HOST: '',
  SMTP_USER: '',
  SMTP_PASS: '',
  WHATSAPP_TOKEN: '',
  WHATSAPP_PHONE_NUMBER_ID: '',
  WHATSAPP_APP_SECRET: '',
  ADMIN_ALERT_EMAIL: '',
  ADMIN_ALERT_WHATSAPP: '',
  VAPID_PUBLIC_KEY: '',
  VAPID_PRIVATE_KEY: '',
});

const results = [];
let fatal = null;

function record(name, status, detail) {
  results.push({ name, status, detail });
  const mark = status === 'pass' ? '✔' : status === 'fail' ? '✘' : '•';
  console.info(`  ${mark} ${name}${detail ? ` — ${detail}` : ''}`);
}
function check(name, cond, detail) {
  record(name, cond ? 'pass' : 'fail', detail);
  return cond;
}

// ---------------------------------------------------------------- utilities
function cookieJar() {
  const store = new Map();
  return {
    header() {
      return [...store.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
    },
    absorb(res) {
      const raw = res.headers.getSetCookie?.() ?? [];
      for (const c of raw) {
        const [pair] = c.split(';');
        const eq = pair.indexOf('=');
        if (eq > 0) {
          const name = pair.slice(0, eq).trim();
          const value = pair.slice(eq + 1).trim();
          if (value === '' || value === 'deleted') store.delete(name);
          else store.set(name, value);
        }
      }
      return raw;
    },
    snapshot() {
      return new Map(store);
    },
    restore(snapshot) {
      store.clear();
      for (const [k, v] of snapshot) store.set(k, v);
    },
  };
}

async function api(method, url, { jar, body, headers = {}, raw = false, redirect = 'manual' } = {}) {
  const h = { ...headers };
  if (jar && jar.header()) h.cookie = jar.header();
  let payload;
  if (body !== undefined) {
    if (typeof body === 'string') payload = body;
    else {
      payload = JSON.stringify(body);
      h['content-type'] = 'application/json';
    }
  }
  const res = await fetch(`${API}${url}`, { method, headers: h, body: payload, redirect });
  if (jar) jar.absorb(res);
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return raw ? { status: res.status, headers: res.headers, text, json } : { status: res.status, json, text };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForHealth(timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${API}/api/health`);
      last = `HTTP ${r.status}`;
      if (r.ok) return true;
    } catch (err) {
      last = err.message;
    }
    await sleep(500);
  }
  throw new Error(`API did not become healthy: ${last}`);
}

const TSX_BIN = path.join(REPO_ROOT, 'node_modules', '.bin', 'tsx');

/**
 * Spawn a child in its OWN process group and signal the whole group on stop,
 * so a wrapper's grandchildren (tsx → node) can never outlive the journey.
 */
function child(name, cmd, args, env, logPath, cwd = REPO_ROOT) {
  const out = createWriteStream(logPath, { flags: 'a' });
  const proc = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  proc.stdout.pipe(out, { end: false });
  proc.stderr.pipe(out, { end: false });
  proc.on('exit', (code, signal) => {
    out.write(`\n[${name}] exited code=${code} signal=${signal}\n`);
  });
  return proc;
}

function signalGroup(proc, signal) {
  try {
    process.kill(-proc.pid, signal);
    return true;
  } catch {
    try {
      proc.kill(signal);
    } catch {
      /* already gone */
    }
    return false;
  }
}

function stopChild(proc) {
  return new Promise((resolve) => {
    if (!proc || proc.exitCode !== null) return resolve();
    const timer = setTimeout(() => {
      signalGroup(proc, 'SIGKILL');
      setTimeout(resolve, 500);
    }, 10_000);
    proc.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    signalGroup(proc, 'SIGTERM');
  });
}

async function readLog() {
  try {
    return (await import('node:fs/promises')).readFile(API_LOG, 'utf8');
  } catch {
    return '';
  }
}

// ------------------------------------------------------------------- journey
async function journey(ctx) {
  const { db, dbUrl, ip } = ctx;
  const admin = new pg.Client({ connectionString: dbUrl });

  // --- 1. Health -----------------------------------------------------------
  const health = await api('GET', '/api/health');
  check('health: GET /api/health → 200 {status:"ok"} with workers registry', health.status === 200 && health.json?.status === 'ok' && health.json?.workers !== undefined, `HTTP ${health.status}`);

  const ready = await api('GET', '/api/health/ready');
  const schema = ready.json?.schema ?? {};
  check(
    'health: GET /api/health/ready → 200, applied == expected, no pending, checksums match',
    ready.status === 200 && schema.applied === schema.expected && Array.isArray(schema.pending) && schema.pending.length === 0 && schema.checksumsMatch === true,
    `HTTP ${ready.status} applied=${schema.applied} expected=${schema.expected} pending=${JSON.stringify(schema.pending)} checksums=${schema.checksumsMatch}`,
  );

  // --- 2. Authentication boundaries ---------------------------------------
  const anon = await api('GET', '/api/users/me');
  check('auth: unauthenticated GET /api/users/me → 401', anon.status === 401, `HTTP ${anon.status}`);

  const anonStrategies = await api('GET', '/api/strategies');
  check('auth: unauthenticated GET /api/strategies → 401', anonStrategies.status === 401, `HTTP ${anonStrategies.status}`);

  const badEmail = await api('POST', '/api/auth/register', { body: { email: 'not-an-email', password: PASSWORD }, headers: { 'x-forwarded-for': ip(1) } });
  check('auth: register with malformed email → 400 (validation, no user created)', badEmail.status === 400, `HTTP ${badEmail.status}`);

  const badJson = await api('POST', '/api/auth/register', { body: '{not json', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip(1) } });
  check('auth: malformed JSON body → 400 (not 500)', badJson.status === 400, `HTTP ${badJson.status}`);

  const noConsent = await api('POST', '/api/auth/register', { body: { email: 'no-consent@e2e.example', password: PASSWORD, name: 'No Consent' }, headers: { 'x-forwarded-for': ip(1) } });
  check('auth: register without accepting the current legal documents → 400 (no account created)', noConsent.status === 400, `HTTP ${noConsent.status}`);
  const noConsentLogin = await fetch(`${API}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip(1) }, body: JSON.stringify({ email: 'no-consent@e2e.example', password: PASSWORD }) });
  check('auth: the refused registration left no account (login → 401)', noConsentLogin.status === 401, `HTTP ${noConsentLogin.status}`);

  // --- 3. Register two users ----------------------------------------------
  const jarA = cookieJar();
  const regA = await api('POST', '/api/auth/register', { jar: jarA, body: { email: 'alice@e2e.example', password: PASSWORD, name: 'Alice E2E', acceptedLegalVersions: LEGAL_DOCUMENT_VERSIONS }, headers: { 'x-forwarded-for': ip(2) } });
  const cookieA = jarA.header();
  check('auth: register Alice → 2xx with session cookie', regA.status >= 200 && regA.status < 300 && cookieA.includes(`${COOKIE}=`), `HTTP ${regA.status}`);

  const setCookieRaw = (await fetch(`${API}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip(3) }, body: JSON.stringify({ email: 'alice@e2e.example', password: PASSWORD }) })).headers.getSetCookie?.()[0] ?? '';
  check('auth: session cookie is HttpOnly + SameSite, path=/', /httponly/i.test(setCookieRaw) && /samesite=(lax|strict)/i.test(setCookieRaw) && /path=\//i.test(setCookieRaw), setCookieRaw.replace(/=[^;]+/, '=<redacted>'));

  const dup = await api('POST', '/api/auth/register', { body: { email: 'alice@e2e.example', password: PASSWORD, acceptedLegalVersions: LEGAL_DOCUMENT_VERSIONS }, headers: { 'x-forwarded-for': ip(4) } });
  check('auth: duplicate email → 409 conflict', dup.status === 409, `HTTP ${dup.status}`);

  const jarB = cookieJar();
  const regB = await api('POST', '/api/auth/register', { jar: jarB, body: { email: 'bob@e2e.example', password: PASSWORD, name: 'Bob E2E', acceptedLegalVersions: LEGAL_DOCUMENT_VERSIONS }, headers: { 'x-forwarded-for': ip(5) } });
  check('auth: register Bob → 2xx with session cookie', regB.status >= 200 && regB.status < 300 && jarB.header().includes(`${COOKIE}=`), `HTTP ${regB.status}`);

  const meA = await api('GET', '/api/users/me', { jar: jarA });
  check('session: GET /api/users/me with cookie → 200 alice (+ sessions list)', meA.status === 200 && meA.json?.user?.email === 'alice@e2e.example' && Array.isArray(meA.json?.sessions), `HTTP ${meA.status} sessions=${meA.json?.sessions?.length}`);

  const wrongPassword = await api('POST', '/api/auth/login', { body: { email: 'alice@e2e.example', password: 'wrong-password' }, headers: { 'x-forwarded-for': ip(6) } });
  check('auth: wrong password → 401 (generic)', wrongPassword.status === 401 && !JSON.stringify(wrongPassword.json).toLowerCase().includes('hash'), `HTTP ${wrongPassword.status}`);

  // login rate limit: 10/min per IP → the 11th attempt from ONE ip is 429
  let limited = null;
  for (let i = 0; i < 12; i += 1) {
    const r = await api('POST', '/api/auth/login', { body: { email: 'alice@e2e.example', password: 'definitely-wrong' }, headers: { 'x-forwarded-for': ip(7) } });
    if (r.status === 429) {
      limited = { at: i + 1, retryAfter: r.json?.retryAfterSeconds ?? r.json?.error?.retryAfterSeconds ?? null };
      break;
    }
    if (r.status !== 401) {
      limited = { unexpected: r.status, at: i + 1 };
      break;
    }
  }
  check('rate-limit: 11th login attempt from one IP → 429 (first 10 were 401)', limited?.at === 11, limited ? `429 on attempt ${limited.at}${limited.unexpected ? ` (unexpected ${limited.unexpected})` : ''}` : 'no 429 seen in 12 attempts');

  // a different IP is unaffected
  const otherIp = await api('POST', '/api/auth/login', { body: { email: 'alice@e2e.example', password: 'definitely-wrong' }, headers: { 'x-forwarded-for': ip(8) } });
  check('rate-limit: a different client IP is not penalised → 401', otherIp.status === 401, `HTTP ${otherIp.status}`);

  // --- 4. Profile + password ----------------------------------------------
  const patchMe = await api('PATCH', '/api/users/me', { jar: jarA, body: { name: 'Alice Renamed' } });
  check('users: PATCH /api/users/me {name} → 200 with updated user', patchMe.status === 200 && patchMe.json?.user?.name === 'Alice Renamed', `HTTP ${patchMe.status}`);

  const badPatch = await api('PATCH', '/api/users/me', { jar: jarA, body: { name: '' } });
  check('users: PATCH /api/users/me with empty name → 400', badPatch.status === 400, `HTTP ${badPatch.status}`);

  // --- 4b. Account recovery + e-mail verification (Batch 2) -----------------
  // No mail provider is configured in this journey (PROVIDERS_DISABLED), so
  // these checks pin the HTTP contract and the anti-enumeration guarantee; the
  // real adapter path (local Resend stub, retries, honest failures) is covered
  // by apps/api/test/account-recovery.test.ts.
  const ghost = await api('POST', '/api/auth/forgot-password', { body: { email: 'nobody@e2e.example' }, headers: { 'x-forwarded-for': ip(30) } });
  check('recovery: forgot-password for an unknown address → 200 generic', ghost.status === 200 && ghost.json?.ok === true && /If an account exists/.test(ghost.json?.message ?? ''), `HTTP ${ghost.status}`);

  const known = await api('POST', '/api/auth/forgot-password', { body: { email: 'alice@e2e.example' }, headers: { 'x-forwarded-for': ip(31) } });
  check('recovery: forgot-password for a known address → byte-identical generic body (no enumeration)', known.status === 200 && known.text === ghost.text, `HTTP ${known.status} identical=${known.text === ghost.text}`);

  const throttled = await api('POST', '/api/auth/forgot-password', { body: { email: 'alice@e2e.example' }, headers: { 'x-forwarded-for': ip(32) } });
  check('recovery: a second request inside the per-account cooldown → same generic body', throttled.status === 200 && throttled.text === ghost.text, `HTTP ${throttled.status}`);

  const badReset = await api('POST', '/api/auth/reset-password', { body: { token: 'nope', password: PASSWORD }, headers: { 'x-forwarded-for': ip(33) } });
  check('recovery: reset-password with a malformed token → 400 invalid_input', badReset.status === 400 && badReset.json?.error?.code === 'invalid_input', `HTTP ${badReset.status}`);

  const unknownToken = randomBytes(32).toString('base64url');
  const unknownReset = await api('POST', '/api/auth/reset-password', { body: { token: unknownToken, password: PASSWORD }, headers: { 'x-forwarded-for': ip(33) } });
  check('recovery: reset-password with an unknown token → 400 generic, password unchanged', unknownReset.status === 400 && unknownReset.json?.error?.message === 'Invalid or expired link', `HTTP ${unknownReset.status}`);
  const stillOldPassword = await api('POST', '/api/auth/login', { body: { email: 'alice@e2e.example', password: PASSWORD }, headers: { 'x-forwarded-for': ip(34) } });
  check('recovery: the original password still signs in after refused reset attempts', stillOldPassword.status === 200, `HTTP ${stillOldPassword.status}`);

  const weakReset = await api('POST', '/api/auth/reset-password', { body: { token: unknownToken, password: 'short1' }, headers: { 'x-forwarded-for': ip(33) } });
  check('recovery: reset-password rejects a weak password under the existing policy → 400 with field error', weakReset.status === 400 && Boolean(weakReset.json?.error?.fields?.password), `HTTP ${weakReset.status}`);

  const unknownVerify = await api('POST', '/api/auth/verify-email', { body: { token: unknownToken }, headers: { 'x-forwarded-for': ip(35) } });
  check('verification: verify-email with an unknown token → 400 generic', unknownVerify.status === 400 && /invalid, has expired or has already been used/.test(unknownVerify.json?.error?.message ?? ''), `HTTP ${unknownVerify.status}`);

  const anonStatus = await api('GET', '/api/auth/email-verification', { headers: { 'x-forwarded-for': ip(35) } });
  check('verification: GET /api/auth/email-verification without a session → 401', anonStatus.status === 401, `HTTP ${anonStatus.status}`);

  const status = await api('GET', '/api/auth/email-verification', { jar: jarA, headers: { 'x-forwarded-for': ip(35) } });
  check(
    'verification: owner status → unverified, link pending, provider honestly reported unconfigured',
    status.status === 200 && status.json?.verified === false && status.json?.pending === true && status.json?.emailConfigured === false && !JSON.stringify(status.json).includes(unknownToken),
    `HTTP ${status.status} verified=${status.json?.verified} pending=${status.json?.pending} emailConfigured=${status.json?.emailConfigured}`,
  );

  const anonResend = await api('POST', '/api/auth/verify-email/resend', { headers: { 'x-forwarded-for': ip(35) } });
  check('verification: resend without a session → 401', anonResend.status === 401, `HTTP ${anonResend.status}`);

  // No e-mail adapter is configured in this journey, so the honest answer is
  // 503 — never a claimed "sent". (The cooldown 429 + retryAfterMs path is
  // covered by apps/api/test/account-recovery.test.ts with a stub provider.)
  const resend = await api('POST', '/api/auth/verify-email/resend', { jar: jarA, headers: { 'x-forwarded-for': ip(36) } });
  check(
    'verification: resend with no e-mail adapter configured → 503 provider_unavailable (honest, nothing claimed sent)',
    resend.status === 503 && resend.json?.error?.code === 'provider_unavailable' && !JSON.stringify(resend.json).match(/sent/i),
    `HTTP ${resend.status} code=${resend.json?.error?.code}`,
  );

  const meUnverified = await api('GET', '/api/users/me', { jar: jarA });
  check('verification: an unverified existing user keeps full access (/me → 200, emailVerified=false)', meUnverified.status === 200 && meUnverified.json?.user?.emailVerified === false, `HTTP ${meUnverified.status}`);

  // --- 5. Strategy lifecycle ----------------------------------------------
  const VERSION_CONFIG = {
    timeframes: { htf_bias: '1d', setup: '1h', entry: '15m' },
    marketScope: { mode: 'all' },
    risk: { minRr: 2 },
    ruleGroups: [
      {
        name: 'Structure',
        logic: 'AND',
        conditions: [
          { conditionType: 'liquidity_sweep', classification: 'required', timeframeRole: 'setup', params: { side: 'below' } },
          { conditionType: 'news_filter', classification: 'disqualifying', timeframeRole: 'any', params: { maxImportance: 'high' } },
        ],
      },
    ],
  };
  const created = await api('POST', '/api/strategies', { jar: jarA, body: { name: 'E2E Journey Strategy', description: 'created by scripts/qa/e2e-journey.mjs', version: VERSION_CONFIG } });
  const strategyId = created.json?.strategy?.id;
  const versionId = created.json?.strategy?.versions?.[0]?.id;
  check('strategy: POST /api/strategies → 201 {strategy:{id, versions:[{id}]}}', created.status === 201 && typeof strategyId === 'string' && typeof versionId === 'string', `HTTP ${created.status} strategy=${strategyId?.slice(0, 8)} version=${versionId?.slice(0, 8)}`);
  if (typeof strategyId !== 'string' || typeof versionId !== 'string') throw new Error('strategy/version id missing — later authz checks would be vacuous');

  const listA = await api('GET', '/api/strategies', { jar: jarA });
  check('strategy: GET /api/strategies lists Alice\'s strategy', listA.status === 200 && JSON.stringify(listA.json).includes(strategyId), `HTTP ${listA.status}`);

  const listB = await api('GET', '/api/strategies', { jar: jarB });
  check('authz: Bob\'s strategy list does not contain Alice\'s strategy', listB.status === 200 && !JSON.stringify(listB.json).includes(strategyId), `HTTP ${listB.status}`);

  const bReadsA = await api('GET', `/api/strategies/${strategyId}`, { jar: jarB });
  check('authz: Bob GET Alice\'s strategy → 404 (existence hidden)', bReadsA.status === 404, `HTTP ${bReadsA.status}`);

  const bPatchA = await api('PATCH', `/api/strategies/${strategyId}`, { jar: jarB, body: { name: 'Hijacked' } });
  check('authz: Bob PATCH Alice\'s strategy → 404 (no write)', bPatchA.status === 404, `HTTP ${bPatchA.status}`);

  const notUuid = await api('GET', '/api/strategies/not-a-uuid', { jar: jarA });
  check('validation: non-UUID strategy id → 400/404 (not 500)', notUuid.status === 400 || notUuid.status === 404, `HTTP ${notUuid.status}`);

  const publish = await api('POST', `/api/strategies/${strategyId}/versions/${versionId}/publish`, { jar: jarA, body: {} });
  check('strategy: publish draft version → 2xx', publish.status >= 200 && publish.status < 300, `HTTP ${publish.status}`);

  const evaluateNoData = await api('POST', `/api/strategies/${strategyId}/versions/${versionId}/evaluate`, { jar: jarA, body: {} });
  check('evaluation: evaluate with NO candles in store → non-5xx (graceful missing data)', evaluateNoData.status < 500, `HTTP ${evaluateNoData.status} ${JSON.stringify(evaluateNoData.json).slice(0, 120)}`);

  // --- 6. Market data ingestion through the real adapter --------------------
  const providers = await api('GET', '/api/market-data/providers', { jar: jarA });
  check('market-data: GET /api/market-data/providers → 200 listing twelve-data', providers.status === 200 && JSON.stringify(providers.json).includes('twelve'), `HTTP ${providers.status}`);

  const DAY = 86_400_000;
  const to = Date.now();
  const from = to - 120 * DAY;
  const narrowTo = to;
  const narrowFrom = to - 10 * DAY; // 10 days of 1h bars = 240 candles (< 500-candle request limit)
  const backfill = await api('POST', '/api/market-data/backfill', {
    jar: jarA,
    body: {
      instruments: [
        { assetClass: 'forex', symbol: 'EURUSD' },
        { assetClass: 'commodity', symbol: 'XAUUSD' },
      ],
      timeframes: ['1d', '1h', '15m'],
      from,
      to,
    },
  });
  check('market-data: POST /api/market-data/backfill (synthetic provider) → 2xx', backfill.status >= 200 && backfill.status < 300, `HTTP ${backfill.status} ${JSON.stringify(backfill.json).slice(0, 160)}`);

  const candles = await api('GET', `/api/market-data/candles?assetClass=forex&symbol=EURUSD&timeframe=1h&from=${narrowFrom}&to=${narrowTo}&limit=500`, { jar: jarA });
  const candleCount = Array.isArray(candles.json?.candles) ? candles.json.candles.length : Array.isArray(candles.json?.items) ? candles.json.items.length : -1;
  check('market-data: GET /api/market-data/candles EURUSD 1h → 200 with candles', candles.status === 200 && candleCount > 0, `HTTP ${candles.status} candles=${candleCount}`);

  const unknownInstrument = await api('GET', `/api/market-data/candles?assetClass=forex&symbol=ZZZUSD&timeframe=1h&from=${narrowFrom}&to=${narrowTo}`, { jar: jarA });
  check('market-data: candles for an UNREGISTERED instrument → 404 before any provider call (nothing fabricated)', unknownInstrument.status === 404 && /unknown instrument/i.test(JSON.stringify(unknownInstrument.json)), `HTTP ${unknownInstrument.status} ${JSON.stringify(unknownInstrument.json).slice(0, 100)}`);
  const fetchThrough = await api('GET', `/api/market-data/candles?assetClass=forex&symbol=GBPUSD&timeframe=1h&from=${narrowFrom}&to=${narrowTo}`, { jar: jarA });
  const ftCount = Array.isArray(fetchThrough.json?.candles) ? fetchThrough.json.candles.length : -1;
  check('market-data: registered universe instrument with no stored candles → bounded provider fetch-through fills the gap', fetchThrough.status === 200 && ftCount > 0, `HTTP ${fetchThrough.status} candles=${ftCount}`);
  const tooWide = await api('GET', `/api/market-data/candles?assetClass=forex&symbol=EURUSD&timeframe=15m&from=${from}&to=${to}`, { jar: jarA });
  check('market-data: a range beyond the 500-candle limit → 400 asking to narrow it', tooWide.status === 400, `HTTP ${tooWide.status} ${JSON.stringify(tooWide.json).slice(0, 100)}`);

  const badTf = await api('GET', `/api/market-data/candles?assetClass=forex&symbol=EURUSD&timeframe=7m&from=${from}&to=${to}`, { jar: jarA });
  check('market-data: unsupported timeframe "7m" → 400', badTf.status === 400, `HTTP ${badTf.status}`);

  const coverage = await api('GET', '/api/market-data/coverage', { jar: jarA });
  check('market-data: GET /api/market-data/coverage → 200', coverage.status === 200, `HTTP ${coverage.status}`);

  const instruments = await api('GET', '/api/markets/instruments', { jar: jarA });
  check('market-data: GET /api/markets/instruments → 200', instruments.status === 200, `HTTP ${instruments.status}`);

  // --- 7. Evaluation / detection across timeframes --------------------------
  const evaluated = await api('POST', `/api/strategies/${strategyId}/versions/${versionId}/evaluate`, { jar: jarA, body: {} });
  const instrumentsSeen = Array.isArray(evaluated.json?.instruments) ? evaluated.json.instruments.length : -1;
  check('evaluation: evaluate after ingestion → 200 with per-instrument results', evaluated.status === 200 && instrumentsSeen > 0, `HTTP ${evaluated.status} instruments=${instrumentsSeen} ${JSON.stringify(evaluated.json).slice(0, 140)}`);

  const detect = await api('POST', `/api/strategies/${strategyId}/versions/${versionId}/detect`, { jar: jarA, body: { instrument: { assetClass: 'forex', symbol: 'EURUSD' }, direction: 'long', asOf: to } });
  const setupId = detect.json?.setup?.id ?? detect.json?.setupId ?? null;
  check('detection: detect on EURUSD → 2xx (setup may or may not form on synthetic data)', detect.status >= 200 && detect.status < 300, `HTTP ${detect.status} setup=${setupId ? 'created' : 'none'} ${JSON.stringify(detect.json).slice(0, 120)}`);

  const detectBad = await api('POST', `/api/strategies/${strategyId}/versions/${versionId}/detect`, { jar: jarA, body: { instrument: { assetClass: 'forex', symbol: 'EURUSD' }, asOf: -1 } });
  check('detection: invalid asOf → 400', detectBad.status === 400, `HTTP ${detectBad.status}`);

  const backtest = await api('POST', '/api/backtests', { jar: jarA, body: { strategyId, versionId, instrument: { assetClass: 'forex', symbol: 'EURUSD' }, from, to } });
  check('backtest: POST /api/backtests on ingested data → 2xx', backtest.status >= 200 && backtest.status < 300, `HTTP ${backtest.status} ${JSON.stringify(backtest.json).slice(0, 120)}`);

  const backtests = await api('GET', '/api/backtests', { jar: jarA });
  check('backtest: GET /api/backtests → 200 listing the run', backtests.status === 200, `HTTP ${backtests.status}`);

  // --- 9. Notifications preferences ----------------------------------------
  const prefs = await api('GET', '/api/notifications/preferences', { jar: jarA });
  check('notifications: GET preferences → 200', prefs.status === 200, `HTTP ${prefs.status}`);

  const prefsPut = await api('PUT', '/api/notifications/preferences', { jar: jarA, body: { preferences: [{ channel: 'email', enabled: true }] } });
  check('notifications: PUT preferences (valid shape) → 2xx or 400 if shape differs', prefsPut.status === 200 || prefsPut.status === 400, `HTTP ${prefsPut.status} ${JSON.stringify(prefsPut.json).slice(0, 100)}`);

  const internalNoToken = await api('POST', '/api/internal/notifications/deliveries/run', { body: {} });
  check('internal: POST /api/internal/notifications/deliveries/run without token → 401/403', internalNoToken.status === 401 || internalNoToken.status === 403, `HTTP ${internalNoToken.status}`);

  const internalWrongToken = await api('POST', '/api/internal/scanner/run', { body: {}, headers: { authorization: 'Bearer wrong' } });
  check('internal: POST /api/internal/scanner/run with wrong token → 401/403', internalWrongToken.status === 401 || internalWrongToken.status === 403, `HTTP ${internalWrongToken.status}`);

  // --- 10. Billing: fail-closed without provider; entitlement gating --------
  const billingMe = await api('GET', '/api/billing/me', { jar: jarA });
  record(`billing: GET /api/billing/me with NO Paystack provider → ${billingMe.status}`, billingMe.status === 200 || billingMe.status === 503 ? 'pass' : 'fail', JSON.stringify(billingMe.json).slice(0, 140));

  const checkout = await api('POST', '/api/billing/checkout', { jar: jarA, body: { plan: 'pro' } });
  check('billing: POST /api/billing/checkout without provider → non-2xx, non-500 (fail closed)', (checkout.status === 404 || checkout.status === 503 || checkout.status === 400), `HTTP ${checkout.status} ${JSON.stringify(checkout.json).slice(0, 120)}`);

  const webhookNoProvider = await api('POST', '/api/billing/webhook', { body: '{}', headers: { 'x-paystack-signature': 'deadbeef' } });
  check('billing: POST /api/billing/webhook without provider → 404 (route not registered)', webhookNoProvider.status === 404, `HTTP ${webhookNoProvider.status}`);

  const scannerFree = await api('POST', '/api/scanner/trigger', { jar: jarA, body: {} });
  check('entitlement: Free user POST /api/scanner/trigger → 403', scannerFree.status === 403, `HTTP ${scannerFree.status} ${JSON.stringify(scannerFree.json).slice(0, 100)}`);

  const scannerHealthFree = await api('GET', '/api/scanner/health', { jar: jarA });
  check('entitlement: Free user GET /api/scanner/health → 403', scannerHealthFree.status === 403, `HTTP ${scannerHealthFree.status}`);

  const secondStrategyFree = await api('POST', '/api/strategies', { jar: jarA, body: { name: 'Second strategy on Free' } });
  check('entitlement: Free user creating a SECOND strategy → 403 (plan maxStrategies=1)', secondStrategyFree.status === 403, `HTTP ${secondStrategyFree.status} ${JSON.stringify(secondStrategyFree.json).slice(0, 120)}`);

  // grant Pro out-of-band (operator CLI, synthetic account) — the entitlement path real customers reach via verified payment
  const grant = await new Promise((resolve) => {
    const p = spawn(process.execPath, [TSX_BIN, 'scripts/billing/grant-entitlements.ts', '--user', 'alice@e2e.example', '--plan', 'pro', '--by', 'e2e-journey', '--reason', 'synthetic e2e qa'], { cwd: REPO_ROOT, env: { ...process.env, DATABASE_URL: dbUrl }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    p.on('exit', (code) => resolve({ code, out }));
  });
  check('entitlement: operator grant of Pro to the synthetic account → exit 0', grant.code === 0, grant.out.trim().split('\n').slice(-1)[0]?.slice(0, 140) ?? `exit ${grant.code}`);

  const billingMePro = await api('GET', '/api/billing/me', { jar: jarA });
  record(`billing: GET /api/billing/me after grant → ${billingMePro.status} ${JSON.stringify(billingMePro.json).slice(0, 120)}`, billingMePro.status === 200 ? 'pass' : 'fail');

  const scannerPro = await api('POST', '/api/scanner/trigger', { jar: jarA, body: {} });
  const runId = scannerPro.json?.run?.id ?? null;
  check('scanner: Pro user POST /api/scanner/trigger → 2xx with a run', scannerPro.status >= 200 && scannerPro.status < 300 && typeof runId === 'string', `HTTP ${scannerPro.status} run=${runId?.slice(0, 8)} ${JSON.stringify(scannerPro.json).slice(0, 140)}`);

  const runs = await api('GET', '/api/scanner/runs', { jar: jarA });
  check('scanner: GET /api/scanner/runs → 200', runs.status === 200, `HTTP ${runs.status}`);

  const scannerHealthPro = await api('GET', '/api/scanner/health', { jar: jarA });
  check('scanner: Pro user GET /api/scanner/health → 200', scannerHealthPro.status === 200, `HTTP ${scannerHealthPro.status}`);

  const scannerBob = await api('POST', '/api/scanner/trigger', { jar: jarB, body: { strategyId } });
  check('authz+entitlement: Bob (Free) triggering Alice\'s strategy → 403', scannerBob.status === 403, `HTTP ${scannerBob.status}`);

  // --- 8b. (as Pro) Detection that FORMS a setup, then setup → alert → acknowledge → transition
  const HOUR = 3_600_000;
  const sweepTime = Math.floor(to / HOUR / 1000) * 1000 * HOUR; // the stub's deterministic sweep bar (every 1000 bars)
  const sweepAsOf = sweepTime + HOUR; // that bar is the last CLOSED 1h candle at asOf
  const SWEEP_CONFIG = {
    timeframes: { htf_bias: '1d', setup: '1h', entry: '15m' },
    marketScope: { mode: 'all' },
    risk: { minRr: 1 }, // lowest allowed; the policy below is lowered to the platform floor too
    ruleGroups: [
      {
        name: 'Sweep',
        logic: 'AND',
        conditions: [
          { conditionType: 'liquidity_sweep', classification: 'required', timeframeRole: 'setup', params: { side: 'below', lookbackCandles: 100, minWickRatio: 0.3 } },
        ],
      },
    ],
  };
  const sweepStrategy = await api('POST', '/api/strategies', { jar: jarA, body: { name: 'E2E Sweep Strategy', version: SWEEP_CONFIG } });
  const sweepStrategyId = sweepStrategy.json?.strategy?.id;
  const sweepVersionId = sweepStrategy.json?.strategy?.versions?.[0]?.id;
  check('strategy: create sweep-only strategy → 201', sweepStrategy.status === 201 && typeof sweepVersionId === 'string', `HTTP ${sweepStrategy.status}`);
  const sweepPublish = await api('POST', `/api/strategies/${sweepStrategyId}/versions/${sweepVersionId}/publish`, { jar: jarA, body: {} });
  check('strategy: publish sweep strategy version → 2xx', sweepPublish.status >= 200 && sweepPublish.status < 300, `HTTP ${sweepPublish.status}`);

  const sweepDetect = await api('POST', `/api/strategies/${sweepStrategyId}/versions/${sweepVersionId}/detect`, { jar: jarA, body: { instrument: { assetClass: 'commodity', symbol: 'XAUUSD' }, direction: 'long', asOf: sweepAsOf } });
  const longDetection = (sweepDetect.json?.detections ?? []).find((d) => d.direction === 'long') ?? null;
  const formedSetupId = longDetection?.setup?.id ?? null;
  check('detection: deterministic sweep anchor on XAUUSD 1h → long detection qualified and a setup created', sweepDetect.status === 200 && longDetection?.qualified === true && longDetection?.created === true && typeof formedSetupId === 'string', `HTTP ${sweepDetect.status} qualified=${longDetection?.qualified} created=${longDetection?.created} reasons=${JSON.stringify(longDetection?.failureReasons ?? []).slice(0, 160)}`);
  const sweepDetectAgain = await api('POST', `/api/strategies/${sweepStrategyId}/versions/${sweepVersionId}/detect`, { jar: jarA, body: { instrument: { assetClass: 'commodity', symbol: 'XAUUSD' }, direction: 'long', asOf: sweepAsOf } });
  const againLong = (sweepDetectAgain.json?.detections ?? []).find((d) => d.direction === 'long') ?? null;
  check('detection: re-running detection is idempotent (same setup, not a duplicate)', sweepDetectAgain.status === 200 && againLong?.created === false && againLong?.setup?.id === formedSetupId, `HTTP ${sweepDetectAgain.status} created=${againLong?.created} sameSetup=${againLong?.setup?.id === formedSetupId}`);

  const setups = await api('GET', '/api/setups', { jar: jarA });
  check('setups: GET /api/setups → 200 and lists the formed setup', setups.status === 200 && JSON.stringify(setups.json).includes(formedSetupId ?? '\u0000'), `HTTP ${setups.status}`);
  const setupsBob = await api('GET', `/api/setups/${formedSetupId}`, { jar: jarB });
  check('authz: Bob GET Alice\'s setup → 404', setupsBob.status === 404, `HTTP ${setupsBob.status}`);

  const alerts = await api('GET', '/api/alerts', { jar: jarA });
  check('alerts: GET /api/alerts → 200', alerts.status === 200, `HTTP ${alerts.status}`);

  const alertUnknown = await api('POST', `/api/alerts/${randomUuid()}/acknowledge`, { jar: jarA, body: {} });
  check('alerts: acknowledge unknown alert → 404', alertUnknown.status === 404, `HTTP ${alertUnknown.status}`);

  const alertUnscored = await api('POST', `/api/setups/${formedSetupId}/alerts`, { jar: jarA, body: {} });
  check('alerts: alert on an UNSCORED setup → 400 with a clear reason (score-before-alert rule)', alertUnscored.status === 400 && /score/i.test(JSON.stringify(alertUnscored.json)), `HTTP ${alertUnscored.status} ${JSON.stringify(alertUnscored.json).slice(0, 120)}`);
  const score = await api('POST', `/api/setups/${formedSetupId}/score`, { jar: jarA, body: {} });
  check('scoring: POST /api/setups/:id/score at the detection anchor → 2xx with a quality score', score.status >= 200 && score.status < 300 && score.json?.score !== undefined, `HTTP ${score.status} ${JSON.stringify(score.json).slice(0, 140)}`);
  const scoreBob = await api('POST', `/api/setups/${formedSetupId}/score`, { jar: jarB, body: {} });
  check('authz: Bob scoring Alice\'s setup → 404', scoreBob.status === 404, `HTTP ${scoreBob.status}`);

  const alert = await api('POST', `/api/setups/${formedSetupId}/alerts`, { jar: jarA, body: {} });
  const alertId = alert.json?.alert?.id ?? alert.json?.id ?? null;
  check('alerts: POST /api/setups/:id/alerts → 2xx with an alert', alert.status >= 200 && alert.status < 300 && typeof alertId === 'string', `HTTP ${alert.status} ${JSON.stringify(alert.json).slice(0, 120)}`);
  const alertBob = await api('POST', `/api/alerts/${alertId}/acknowledge`, { jar: jarB, body: {} });
  check('authz: Bob acknowledging Alice\'s alert → 404', alertBob.status === 404, `HTTP ${alertBob.status}`);
  const ack = await api('POST', `/api/alerts/${alertId}/acknowledge`, { jar: jarA, body: {} });
  check('alerts: owner acknowledges → 2xx', ack.status >= 200 && ack.status < 300, `HTTP ${ack.status} ${JSON.stringify(ack.json).slice(0, 100)}`);
  const alertNotifications = await api('GET', `/api/alerts/${alertId}/notifications`, { jar: jarA });
  check('alerts: GET /api/alerts/:id/notifications → 200 (delivery ledger; email channel unconfigured here)', alertNotifications.status === 200, `HTTP ${alertNotifications.status} ${JSON.stringify(alertNotifications.json).slice(0, 120)}`);

  const NEXT_STATE = { developing: 'watching', watching: 'almost_ready', almost_ready: 'confirmed', confirmed: 'triggered' };
  let setupState = (await api('GET', `/api/setups/${formedSetupId}`, { jar: jarA })).json?.setup?.state ?? null;
  const walked = [];
  for (let i = 0; i < 5 && setupState !== 'triggered' && setupState !== null; i += 1) {
    const next = NEXT_STATE[setupState];
    if (!next) break;
    const t = await api('POST', `/api/setups/${formedSetupId}/transitions`, { jar: jarA, body: { toState: next, asOf: Date.now(), reason: 'e2e lifecycle walk' } });
    walked.push(`${setupState}→${next}:${t.status}`);
    if (t.status >= 300) break;
    setupState = t.json?.setup?.state ?? next;
  }
  check('setups: lifecycle walk developing → watching → almost_ready → confirmed → triggered, every step 2xx', setupState === 'triggered' && walked.every((w) => /:2\d\d$/.test(w)), walked.join(' '));
  const illegal = await api('POST', `/api/setups/${formedSetupId}/transitions`, { jar: jarA, body: { toState: 'watching', asOf: Date.now() } });
  check('setups: ILLEGAL backward transition triggered → watching → refused with the allowed states listed (400)', illegal.status === 400 && /cannot transition/i.test(JSON.stringify(illegal.json)), `HTTP ${illegal.status} ${JSON.stringify(illegal.json).slice(0, 140)}`);
  const transitionBob = await api('POST', `/api/setups/${formedSetupId}/transitions`, { jar: jarB, body: { toState: 'invalidated', asOf: Date.now() } });
  check('authz: Bob transitioning Alice\'s setup → 404', transitionBob.status === 404, `HTTP ${transitionBob.status}`);
  const transitionBad = await api('POST', `/api/setups/${formedSetupId}/transitions`, { jar: jarA, body: { toState: 'not-a-state', asOf: Date.now() } });
  check('setups: transition to an unknown state → 400', transitionBad.status === 400, `HTTP ${transitionBad.status}`);
  ctx.formedSetupId = formedSetupId;


  // --- 11. Execution boundary: paper only, automation OFF --------------------
  const automation = await api('GET', '/api/execution/automation', { jar: jarA });
  check('execution: GET /api/execution/automation → automationEnabled:false', automation.status === 200 && automation.json?.automationEnabled === false, `HTTP ${automation.status} ${JSON.stringify(automation.json).slice(0, 120)}`);

  const automationOn = await api('POST', '/api/execution/automation', { jar: jarA, body: { enabled: true } });
  check('execution: POST /api/execution/automation {enabled:true} → refused (4xx, stays off)', automationOn.status >= 400 && automationOn.status < 500, `HTTP ${automationOn.status} ${JSON.stringify(automationOn.json).slice(0, 120)}`);

  const automationAfter = await api('GET', '/api/execution/automation', { jar: jarA });
  check('execution: automation still disabled after the attempt', automationAfter.status === 200 && automationAfter.json?.automationEnabled === false, `HTTP ${automationAfter.status}`);

  const execProviders = await api('GET', '/api/execution/providers', { jar: jarA });
  const providerRows = Array.isArray(execProviders.json?.providers) ? execProviders.json.providers : [];
  const liveModes = providerRows.filter((p) => (p?.capabilities?.modes ?? []).includes('live')).map((p) => p.id);
  check('execution: GET /api/execution/providers → liveExecutionAvailable:false and no provider offers a "live" mode', execProviders.status === 200 && execProviders.json?.liveExecutionAvailable === false && liveModes.length === 0, `HTTP ${execProviders.status} providers=${providerRows.map((p) => p.id).join(',')} liveModes=${JSON.stringify(liveModes)}`);

  const safety = await api('GET', '/api/execution/safety', { jar: jarA });
  check('execution: GET /api/execution/safety → 200', safety.status === 200, `HTTP ${safety.status}`);

  const liveProfile = await api('POST', '/api/execution/profiles', { jar: jarA, body: { mode: 'live', providerSlug: 'mt5' } });
  check('execution: creating a LIVE execution profile → refused (4xx; no live transport exists)', liveProfile.status >= 400 && liveProfile.status < 500, `HTTP ${liveProfile.status} ${JSON.stringify(liveProfile.json).slice(0, 120)}`);
  const paperProfile = await api('POST', '/api/execution/profiles', { jar: jarA, body: { mode: 'paper', providerSlug: 'paper' } });
  const paperProfileId = paperProfile.json?.id ?? paperProfile.json?.profile?.id ?? null;
  check('execution: creating a PAPER execution profile → 2xx', paperProfile.status >= 200 && paperProfile.status < 300 && typeof paperProfileId === 'string', `HTTP ${paperProfile.status} ${JSON.stringify(paperProfile.json).slice(0, 100)}`);
  if (ctx.formedSetupId && paperProfileId) {
    // Lower the user's R:R floor to the platform minimum (the highest value the API accepts of 1 / 1.5 / 2).
  let policyMinRr = null;
  for (const candidate of [1, 1.5, 2]) {
    const r = await api('PATCH', '/api/risk/policy', { jar: jarA, body: { minRr: candidate } });
    if (r.status === 200) { policyMinRr = candidate; break; }
  }
  const simulate = await api('POST', '/api/execution/paper/simulate', { jar: jarA, body: { setupId: ctx.formedSetupId, executionProfileId: paperProfileId } });
  const fills = await api('GET', '/api/execution/paper/fills', { jar: jarA });
  const fillRows = Array.isArray(fills.json?.fills) ? fills.json.fills.length : -1;
  const knownGate = typeof simulate.json?.gate === 'string' && typeof simulate.json?.reason === 'string';
  if (simulate.json?.simulated === true) {
    check('execution: paper simulate on the TRIGGERED setup → simulated:true (risk gates passed)', simulate.status === 200 && fillRows >= 1, `HTTP ${simulate.status} policyMinRr=${policyMinRr} fills=${fillRows}`);
    check('execution: GET /api/execution/paper/fills → ≥1 SIMULATED fill recorded', fills.status === 200 && fillRows >= 1, `HTTP ${fills.status} fills=${fillRows}`);
  } else {
    check('execution: paper simulate on the TRIGGERED setup → REFUSED by a named gate (risk boundary enforced; no fill)', simulate.status === 200 && simulate.json?.simulated === false && knownGate && fillRows === 0, `HTTP ${simulate.status} gate=${simulate.json?.gate} reason="${simulate.json?.reason}" policyMinRr=${policyMinRr} fills=${fillRows}`);
  }
    const simulateBob = await api('POST', '/api/execution/paper/simulate', { jar: jarB, body: { setupId: ctx.formedSetupId, executionProfileId: paperProfileId } });
    check('authz: Bob simulating against Alice\'s setup/profile → 4xx', simulateBob.status >= 400 && simulateBob.status < 500, `HTTP ${simulateBob.status}`);
    const liveOrders = await api('GET', '/api/execution/orders', { jar: jarA });
    const liveOrdersJson = JSON.stringify(liveOrders.json ?? {});
    check('execution: GET /api/execution/orders (broker orders) → 200 and EMPTY (nothing reached a broker)', liveOrders.status === 200 && (/"orders":\[\]/.test(liveOrdersJson) || /^\[\]$/.test(liveOrdersJson) || /"count":0/.test(liveOrdersJson)), `HTTP ${liveOrders.status} ${liveOrdersJson.slice(0, 120)}`);
  } else {
    record('execution: paper simulate skipped (no setup or profile)', 'fail', `setup=${ctx.formedSetupId} profile=${paperProfileId}`);
  }

  // --- 12. Risk policy ------------------------------------------------------
  const riskPolicy = await api('GET', '/api/risk/policy', { jar: jarA });
  check('risk: GET /api/risk/policy → 200', riskPolicy.status === 200, `HTTP ${riskPolicy.status}`);

  const riskPatch = await api('PATCH', '/api/risk/policy', { jar: jarA, body: { riskPctPerTrade: 0.5 } });
  check('risk: PATCH /api/risk/policy {riskPctPerTrade:0.5} → 200', riskPatch.status === 200, `HTTP ${riskPatch.status}`);

  const riskPatchAbsurd = await api('PATCH', '/api/risk/policy', { jar: jarA, body: { riskPctPerTrade: 95 } });
  check('risk: PATCH /api/risk/policy above platform ceiling → 400 (ceiling enforced)', riskPatchAbsurd.status === 400, `HTTP ${riskPatchAbsurd.status}`);

  // --- 13. Evaluate rate limit (20/min) -------------------------------------
  let evalLimited = null;
  for (let i = 0; i < 22; i += 1) {
    const r = await api('POST', `/api/strategies/${strategyId}/versions/${versionId}/evaluate`, { jar: jarA, body: {} });
    if (r.status === 429) {
      evalLimited = i + 1;
      break;
    }
  }
  check('rate-limit: evaluate hits 429 at the 20/min ceiling (≤2 calls already in the window)', evalLimited !== null && evalLimited >= 19 && evalLimited <= 21, evalLimited ? `429 on loop call ${evalLimited} (20-call limit incl. earlier calls)` : 'no 429 in 22 calls');

  // --- 14. Database outage: connections killed, then full stop & recovery ---
  const logBefore = await readLog();
  await admin.connect();
  await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()`);
  await sleep(300);
  const afterKill = await api('GET', '/api/users/me', { jar: jarA });
  check('recovery: after every DB connection is terminated, a normal request still succeeds (pool reconnects)', afterKill.status === 200, `HTTP ${afterKill.status}`);
  const logAfterKill = await readLog();
  const idleLines = (logAfterKill.length - logBefore.length) > 0 ? logAfterKill.split('\n').filter((l) => l.includes('idle pooled connection error')) : [];
  check('recovery: idle-connection errors were logged, not thrown (PR #163 listener) — process alive', idleLines.length >= 1 && idleLines.every((l) => !/postgres(ql)?:\/\//.test(l)), `${idleLines.length} log line(s), e.g. "${idleLines[0]?.slice(0, 110) ?? ''}"`);

  const readyAfterKill = await api('GET', '/api/health/ready');
  check('recovery: /api/health/ready recovers to 200 after reconnect', readyAfterKill.status === 200, `HTTP ${readyAfterKill.status}`);
  await admin.end();

  await stopEmbeddedPostgres(db);
  const downReady = await api('GET', '/api/health/ready');
  check('outage: with the DB stopped, /api/health/ready → 503 {status:"unavailable"} (bounded wait)', downReady.status === 503 && downReady.json?.status === 'unavailable', `HTTP ${downReady.status} ${JSON.stringify(downReady.json).slice(0, 120)}`);
  const downMe = await api('GET', '/api/users/me', { jar: jarA });
  check('outage: with the DB stopped, an authenticated request fails with 5xx (no hang, no crash)', downMe.status >= 500 && downMe.status < 600, `HTTP ${downMe.status}`);

  const db2 = await startEmbeddedPostgres({ dataDir: path.join(OUT_DIR, 'pg'), port: PG_PORT, user: 'test', password: 'test', database: 'veltrixeye_e2e' });
  ctx.db = db2;
  let recovered = null;
  for (let i = 0; i < 40; i += 1) {
    const r = await api('GET', '/api/health/ready');
    if (r.status === 200) {
      recovered = r;
      break;
    }
    await sleep(500);
  }
  check('recovery: after the DB restarts, /api/health/ready returns 200 without restarting the API', recovered !== null, recovered ? `HTTP 200 applied=${recovered.json?.schema?.applied}` : 'never recovered within 20s');
  const meAfter = await api('GET', '/api/users/me', { jar: jarA });
  check('recovery: the pre-outage session still works after recovery', meAfter.status === 200 && meAfter.json?.user?.email === 'alice@e2e.example', `HTTP ${meAfter.status}`);

  // --- 15. Password change + session revocation -----------------------------
  const pwBad = await api('POST', '/api/users/me/password', { jar: jarA, body: { currentPassword: 'wrong', newPassword: PASSWORD2 } });
  check('session: password change with wrong current password → 401/403', pwBad.status === 401 || pwBad.status === 403, `HTTP ${pwBad.status}`);

  const jarD = cookieJar();
  const loginD = await api('POST', '/api/auth/login', { jar: jarD, body: { email: 'alice@e2e.example', password: PASSWORD }, headers: { 'x-forwarded-for': ip(13) } });
  check('session: another device signs in BEFORE the password change', loginD.status === 200 && jarD.header().includes(`${COOKIE}=`), `HTTP ${loginD.status}`);

  const pwOk = await api('POST', '/api/users/me/password', { jar: jarA, body: { currentPassword: PASSWORD, newPassword: PASSWORD2 } });
  check('session: password change with correct current password → 2xx (rotated cookie)', pwOk.status >= 200 && pwOk.status < 300 && jarA.header().includes(`${COOKIE}=`), `HTTP ${pwOk.status}`);

  const deviceD = await api('GET', '/api/users/me', { jar: jarD });
  check('session: the other device is revoked by the password change (atomic hash + session revocation)', deviceD.status === 401, `HTTP ${deviceD.status}`);
  const deviceA = await api('GET', '/api/users/me', { jar: jarA });
  check('session: the changing device keeps working with its rotated cookie', deviceA.status === 200, `HTTP ${deviceA.status}`);

  const oldPwLogin = await api('POST', '/api/auth/login', { body: { email: 'alice@e2e.example', password: PASSWORD }, headers: { 'x-forwarded-for': ip(9) } });
  check('session: old password no longer logs in → 401', oldPwLogin.status === 401, `HTTP ${oldPwLogin.status}`);

  const newJar = cookieJar();
  const newLogin = await api('POST', '/api/auth/login', { jar: newJar, body: { email: 'alice@e2e.example', password: PASSWORD2 }, headers: { 'x-forwarded-for': ip(10) } });
  check('session: new password logs in → 2xx with cookie', newLogin.status >= 200 && newLogin.status < 300 && newJar.header().includes(`${COOKIE}=`), `HTTP ${newLogin.status}`);

  // session management: a second device signs in; Alice revokes it from her first device
  const jarC = cookieJar();
  const loginC = await api('POST', '/api/auth/login', { jar: jarC, body: { email: 'alice@e2e.example', password: PASSWORD2 }, headers: { 'x-forwarded-for': ip(12) } });
  const meC = await api('GET', '/api/users/me', { jar: jarC });
  const sessionC = (meC.json?.sessions ?? []).find((x) => x.current === true) ?? null;
  check('session: second device signs in and sees itself as the current session', loginC.status === 200 && sessionC?.id !== undefined, `HTTP ${loginC.status} sessions=${meC.json?.sessions?.length} current=${sessionC?.id?.slice(0, 8)}`);
  const meA2 = await api('GET', '/api/users/me', { jar: jarA });
  const idsForA = (meA2.json?.sessions ?? []).map((x) => x.id);
  check('session: the first device lists the second device\'s session', idsForA.includes(sessionC?.id), `sessions seen from device A=${idsForA.length}`);
  const revokeC = await api('DELETE', `/api/users/me/sessions/${sessionC?.id}`, { jar: jarA, body: {} });
  const replayC = await api('GET', '/api/users/me', { jar: jarC });
  check('session: revoking the second device → 2xx, and its replayed cookie is now 401', revokeC.status >= 200 && revokeC.status < 300 && replayC.status === 401, `revoke HTTP ${revokeC.status}, replay HTTP ${replayC.status}`);
  const stillA = await api('GET', '/api/users/me', { jar: jarA });
  check('session: the revoking device keeps its own session', stillA.status === 200, `HTTP ${stillA.status}`);
  const revokeUnknown = await api('DELETE', `/api/users/me/sessions/${randomUuid()}`, { jar: jarA });
  check('session: revoking an unknown/foreign session id → 404', revokeUnknown.status === 404, `HTTP ${revokeUnknown.status}`);

  const tokenBeforeLogout = newJar.snapshot().get(COOKIE) ?? '';
  const logout = await api('POST', '/api/auth/logout', { jar: newJar, body: {} });
  check('session: POST /api/auth/logout → 2xx and cookie cleared', logout.status >= 200 && logout.status < 300 && !newJar.header().includes(`${COOKIE}=`), `HTTP ${logout.status}`);

  const reused = await fetch(`${API}/api/users/me`, { headers: { cookie: `${COOKIE}=${tokenBeforeLogout}` } });
  const reusedStatus = reused.status;
  check('session: the logged-out token is revoked server-side → 401 when replayed', reusedStatus === 401, `HTTP ${reusedStatus}${reusedStatus === 401 ? '' : ' — token still valid after logout (see finding)'}`);

  // --- 16. Error handling / unknown routes -----------------------------------
  const unknown = await api('GET', '/api/does-not-exist', { jar: jarB });
  check('errors: unknown route → 404 JSON', unknown.status === 404 && unknown.json !== null, `HTTP ${unknown.status}`);

  const methodWrong = await api('DELETE', '/api/health');
  check('errors: wrong method → 404/405 (not 500)', methodWrong.status === 404 || methodWrong.status === 405, `HTTP ${methodWrong.status}`);

  const huge = await api('POST', '/api/auth/login', { body: JSON.stringify({ email: 'a@b.co', password: 'x'.repeat(2_000_000) }), headers: { 'content-type': 'application/json', 'x-forwarded-for': ip(11) } });
  check('errors: oversized body → 413 (body limit enforced)', huge.status === 413, `HTTP ${huge.status}`);

  const cors = await fetch(`${API}/api/users/me`, { method: 'OPTIONS', headers: { origin: 'https://evil.example', 'access-control-request-method': 'GET' } });
  const corsHeaders = JSON.stringify(Object.fromEntries(cors.headers.entries()));
  check('cors: preflight from an unknown origin is not granted credentials', !/access-control-allow-origin["']?:\s*["']?https:\/\/evil\.example/i.test(corsHeaders), `HTTP ${cors.status} ${corsHeaders.includes('evil.example') ? 'origin echoed!' : 'origin not echoed'}`);

  // --- 17. Web app (production build) against this real API -----------------
  if (WITH_WEB) {
    console.info('\n  — web smoke (next start → real API) —');
    await webSmoke(ctx);
  } else {
    record('web: smoke skipped (set WITH_WEB=1 to build/start the web app against the API)', 'info', '');
  }
}

function randomUuid() {
  return '00000000-0000-4000-8000-000000000000';
}

// -------------------------------------------------------------------- main
/** Fail fast if a previous run left a server on our ports (never test against a stale process). */
async function assertPortsFree() {
  const net = await import('node:net');
  for (const port of [API_PORT, STUB_PORT, PG_PORT]) {
    const busy = await new Promise((resolve) => {
      const sock = net.connect({ host: '127.0.0.1', port });
      sock.once('connect', () => { sock.destroy(); resolve(true); });
      sock.once('error', () => { sock.destroy(); resolve(false); });
    });
    if (busy) throw new Error(`port ${port} is already in use — stop the stale process before running the journey`);
  }
}

// ------------------------------------------------------------- web smoke
async function webSmoke(ctx) {
  // Always (re)build: Next bakes the /api/* rewrite destination (API_INTERNAL_BASE)
  // into the build output, so a stale .next from another environment would proxy
  // to the wrong port. A production build takes ~40 s.
  console.info('[e2e] WITH_WEB=1: building the web app (production build, API_INTERNAL_BASE=' + API + ') …');
  await new Promise((resolve, reject) => {
    const b = spawn(process.execPath, [path.join(REPO_ROOT, 'node_modules', '.bin', 'next'), 'build'], {
      cwd: WEB_DIR,
      env: { ...process.env, API_INTERNAL_BASE: API, CLIENT_IP_SIGNING_SECRET: CLIENT_IP_SECRET, NEXT_TELEMETRY_DISABLED: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    b.stdout.on('data', (d) => (out += d));
    b.stderr.on('data', (d) => (out += d));
    b.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`next build failed (${code}):\n${out.slice(-800)}`))));
  });
  const web = child('web', process.execPath, [path.join(REPO_ROOT, 'node_modules', '.bin', 'next'), 'start', '--port', String(WEB_PORT), '--hostname', '127.0.0.1'], {
    API_INTERNAL_BASE: API,
    CLIENT_IP_SIGNING_SECRET: CLIENT_IP_SECRET,
    NEXT_TELEMETRY_DISABLED: '1',
  }, path.join(OUT_DIR, 'web.log'), WEB_DIR);
  try {
    const deadline = Date.now() + 90_000;
    let up = false;
    while (Date.now() < deadline) {
      try {
        const r = await fetch(`${WEB}/login`, { redirect: 'manual' });
        if (r.status > 0) { up = true; break; }
      } catch { /* not yet */ }
      await sleep(500);
    }
    if (!up) throw new Error('next start did not come up within 90s');

    const page = async (p) => {
      const r = await fetch(`${WEB}${p}`, { redirect: 'manual', headers: { 'user-agent': 'e2e-web-smoke' } });
      const html = r.headers.get('content-type')?.includes('text/html') ? await r.text() : '';
      return { status: r.status, location: r.headers.get('location'), headers: r.headers, html };
    };
    const login = await page('/login');
    check('web: GET /login → 200 HTML', login.status === 200 && /<html/i.test(login.html), `HTTP ${login.status}`);
    check('web: security headers on /login (nosniff, X-Frame-Options DENY)', /nosniff/i.test(login.headers.get('x-content-type-options') ?? '') && /deny/i.test(login.headers.get('x-frame-options') ?? ''), `${login.headers.get('x-content-type-options')} / ${login.headers.get('x-frame-options')}`);
    const register = await page('/register');
    check('web: GET /register → 200 HTML', register.status === 200 && /<html/i.test(register.html), `HTTP ${register.status}`);
    // Stage A / PR 1 — a remembered destination must not break either auth page, and the
    // pages keep their cross-links (the client-side redirect itself needs a browser).
    const loginNext = await page('/login?next=%2Fsettings');
    check('web: GET /login?next=/settings → 200 HTML with the "Create one" link', loginNext.status === 200 && /<html/i.test(loginNext.html) && /Create one/.test(loginNext.html), `HTTP ${loginNext.status}`);
    const registerNext = await page('/register?next=%2Fsettings');
    check('web: GET /register?next=/settings → 200 HTML with the sign-up form', registerNext.status === 200 && /<html/i.test(registerNext.html) && /Create account/.test(registerNext.html), `HTTP ${registerNext.status}`);
    const registerHostile = await page('/register?next=https%3A%2F%2Fevil.example%2F');
    check('web: GET /register with a foreign next → 200 HTML (the page never echoes a foreign URL as a link)', registerHostile.status === 200 && /<html/i.test(registerHostile.html) && !/href="https?:\/\/evil\.example/.test(registerHostile.html), `HTTP ${registerHostile.status}`);
    for (const legal of ['/legal/terms', '/legal/privacy', '/legal/cookies', '/legal/risk']) {
      const r = await page(legal);
      check(`web: GET ${legal} → 200 HTML (public legal page)`, r.status === 200 && /<html/i.test(r.html), `HTTP ${r.status}`);
    }
    const root = await page('/');
    check('web: GET / → 200 or 3xx (landing/redirect)', root.status === 200 || (root.status >= 300 && root.status < 400), `HTTP ${root.status}${root.location ? ` → ${root.location}` : ''}`);
    // B3-2 public pages: static HTML, no session, no API call, no private data.
    const publicMarkers = /ve_session=|@e2e\.example|E2E Journey Strategy/i;
    for (const p of ['/pricing', '/help', '/support', '/help/create-an-account']) {
      const r = await page(p);
      const leaked = publicMarkers.test(r.html);
      check(`web: GET ${p} → 200 HTML (public page, no private data)`, r.status === 200 && /<html/i.test(r.html) && !leaked, `HTTP ${r.status}${leaked ? ' — PRIVATE DATA PRESENT' : ''}`);
    }
    const pricing = await page('/pricing');
    check('web: GET /pricing lists the catalogue prices and the sandbox notice', /\$39/.test(pricing.html) && /\$99/.test(pricing.html) && /sandbox/i.test(pricing.html), 'prices $39/$99 and the word sandbox present');
    const helpUnknown = await page('/help/this-guide-does-not-exist');
    check('web: GET /help/<unknown slug> → 404 HTML', helpUnknown.status === 404 && /<html/i.test(helpUnknown.html), `HTTP ${helpUnknown.status}`);
    // Pages are client components gated by <RequireAuth> (spinner → /login). The SSR shell is
    // served without a session, so the invariant to pin is: NO user data in that shell.
    const privateMarkers = /alice@e2e\.example|Alice Renamed|E2E Journey Strategy|E2E Sweep Strategy|ve_session=/i;
    for (const p of ['/dashboard', '/scanner', '/strategies', '/alerts', '/settings', '/trading', '/backtests', '/setups', '/workbench']) {
      const r = await page(p);
      const leaked = privateMarkers.test(r.html);
      check(`web: GET ${p} unauthenticated → client-gated shell, zero user data in the HTML`, r.status === 200 && /<html/i.test(r.html) && !leaked, `HTTP ${r.status}${leaked ? ' — USER DATA PRESENT' : ''}`);
    }
    const missing = await page('/this-page-does-not-exist');
    check('web: unknown page → 404 HTML', missing.status === 404 && /<html/i.test(missing.html), `HTTP ${missing.status}`);
    // Stage B — error boundaries & SEO. The 404 is the branded, server-rendered screen with recovery links …
    check(
      'web: unknown page → branded 404 ("Page not found", brand, links to / /dashboard /help)',
      missing.status === 404 && /Page not found/.test(missing.html) && /VeltrixEye/.test(missing.html) && /href="\/"/.test(missing.html) && /href="\/dashboard"/.test(missing.html) && /href="\/help"/.test(missing.html),
      `HTTP ${missing.status}`,
    );
    const unknownGuide = await page('/help/this-guide-does-not-exist');
    check('web: unknown help slug → 404 via notFound() in the guide layout', unknownGuide.status === 404 && /Page not found/.test(unknownGuide.html), `HTTP ${unknownGuide.status}`);
    // … canonical + Open Graph/Twitter metadata on public pages, all on the production origin …
    const htmlOf = async (p) => (await page(p)).html;
    const homeHtml = await htmlOf('/');
    const pricingHtml = await htmlOf('/pricing');
    const guideHtml = await htmlOf('/help/create-an-account');
    const termsHtml = await htmlOf('/legal/terms');
    // A <link rel="canonical"> whose href is exactly `href` (attribute order agnostic).
    const canonicalTags = (html) => [...html.matchAll(/<link\b[^>]*>/g)].map((m) => m[0]).filter((tag) => /rel="canonical"/.test(tag));
    const canonicalIs = (html, href) => canonicalTags(html).length === 1 && canonicalTags(html)[0].includes(`href="${href}"`);
    const canonicalOf = (html) => (canonicalTags(html)[0] ?? 'none').replace(/^.*href="/, '').replace(/".*$/, '');
    // The home canonical is emitted by `new URL('/', metadataBase)` → "https://www.veltrixeye.com" (no trailing slash);
    // the sitemap writes the equivalent "https://www.veltrixeye.com/". Accept either for the home page only.
    const homeCanonicalOk = canonicalIs(homeHtml, 'https://www.veltrixeye.com') || canonicalIs(homeHtml, 'https://www.veltrixeye.com/');
    check(
      'web: canonical URLs name https://www.veltrixeye.com (/, /pricing, a guide, a legal page)',
      homeCanonicalOk && canonicalIs(pricingHtml, 'https://www.veltrixeye.com/pricing') && canonicalIs(guideHtml, 'https://www.veltrixeye.com/help/create-an-account') && canonicalIs(termsHtml, 'https://www.veltrixeye.com/legal/terms'),
      `home=${canonicalOf(homeHtml)} pricing=${canonicalOf(pricingHtml)} guide=${canonicalOf(guideHtml)} terms=${canonicalOf(termsHtml)}`,
    );
    // The home canonical lives in a route-group layout, so it is NOT inherited by the auth pages,
    // the authenticated sections or the 404 — none of them may carry a canonical tag. (An unknown
    // guide is a 404 raised inside the help section and keeps that section's canonical, never the
    // home page's — see docs/deployment.md, known limitations.)
    const canonicalCount = (html) => canonicalTags(html).length;
    const dashboardHtml = await htmlOf('/dashboard');
    check(
      'web: auth pages, authenticated pages and the 404 carry NO canonical (the home canonical is not inherited)',
      canonicalCount(login.html) === 0 && canonicalCount(register.html) === 0 && canonicalCount(dashboardHtml) === 0 && canonicalCount(missing.html) === 0 && canonicalOf(unknownGuide.html) !== 'https://www.veltrixeye.com' && canonicalOf(unknownGuide.html) !== 'https://www.veltrixeye.com/',
      `login=${canonicalCount(login.html)} register=${canonicalCount(register.html)} dashboard=${canonicalCount(dashboardHtml)} 404=${canonicalCount(missing.html)} unknown-guide=${canonicalOf(unknownGuide.html)}`,
    );
    check(
      'web: Open Graph + Twitter share tags on /pricing (og:site_name, og:title, og:description, twitter:card)',
      /property="og:site_name" content="VeltrixEye"/.test(pricingHtml) && /property="og:title" content="Plans (&amp;|&) pricing/.test(pricingHtml) && /property="og:description" content="[^"]+"/.test(pricingHtml) && /name="twitter:card" content="summary"/.test(pricingHtml),
      ['og:site_name', 'og:title', 'og:description', 'twitter:card'].filter((t) => !pricingHtml.includes(t)).join(',') || 'all present',
    );
    check('web: <html lang="en"> and a meta description are present on public pages', /<html lang="en"/.test(pricingHtml) && /name="description" content="[^"]+"/.test(pricingHtml) && /<html lang="en"/.test(homeHtml), '');
    // … robots.txt and sitemap.xml are generated from the same lists as the pages, public routes only.
    const robotsRes = await fetch(`${WEB}/robots.txt`);
    const robotsText = await robotsRes.text();
    const disallowLines = robotsText.split(/\r?\n/).filter((l) => /^Disallow:\s*\S/.test(l)).map((l) => l.replace(/^Disallow:\s*/, ''));
    check(
      'web: /robots.txt → 200 text; allows /, disallows /api/ + authenticated + auth routes, names the production sitemap',
      robotsRes.status === 200 && /text\/plain/.test(robotsRes.headers.get('content-type') ?? '') && /Allow: \/\n/.test(robotsText + '\n') && !disallowLines.includes('/') && ['/api/', '/dashboard', '/settings', '/strategies', '/login', '/register'].every((p) => disallowLines.includes(p)) && robotsText.includes('Sitemap: https://www.veltrixeye.com/sitemap.xml'),
      `HTTP ${robotsRes.status} · disallow=${disallowLines.length} lines`,
    );
    const sitemapRes = await fetch(`${WEB}/sitemap.xml`);
    const sitemapXml = await sitemapRes.text();
    const locs = [...sitemapXml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
    check(
      'web: /sitemap.xml → 200 XML; every loc is on https://www.veltrixeye.com/; home, pricing, help, legal present',
      sitemapRes.status === 200 && /xml/.test(sitemapRes.headers.get('content-type') ?? '') && locs.length > 20 && locs.every((l) => l.startsWith('https://www.veltrixeye.com/')) && ['https://www.veltrixeye.com/', 'https://www.veltrixeye.com/pricing', 'https://www.veltrixeye.com/help', 'https://www.veltrixeye.com/help/create-an-account', 'https://www.veltrixeye.com/legal/terms'].every((l) => locs.includes(l)) && new Set(locs).size === locs.length,
      `HTTP ${sitemapRes.status} · ${locs.length} URLs`,
    );
    check(
      'web: sitemap.xml advertises no authenticated, auth-flow or API route',
      locs.length > 0 && !locs.some((l) => /^https:\/\/www\.veltrixeye\.com\/(api|dashboard|settings|strategies|scanner|setups|backtests|alerts|markets|trading|workbench|login|register|forgot-password|reset-password|verify-email)(\/|$)/.test(l)),
      '',
    );

    // Stage C (B3-4) — web security headers. Raw responses over node:http so that DUPLICATE header
    // lines are visible (fetch() merges them), compared against the values this build was configured
    // with: next.config.mjs `headers()` is the single source, imported here read-only.
    const { default: nextConfig } = await import(path.join(WEB_DIR, 'next.config.mjs'));
    const configuredHeaders = Object.fromEntries((await nextConfig.headers()).flatMap((rule) => rule.headers).map((h) => [h.key.toLowerCase(), h.value]));
    const rawResponse = (p, extraHeaders = {}) =>
      new Promise((resolve, reject) => {
        const req = httpRequest({ host: '127.0.0.1', port: WEB_PORT, path: p, method: 'GET', headers: extraHeaders }, (res) => {
          const counts = {};
          const values = {};
          for (let i = 0; i < res.rawHeaders.length; i += 2) {
            const key = res.rawHeaders[i].toLowerCase();
            counts[key] = (counts[key] ?? 0) + 1;
            values[key] = res.rawHeaders[i + 1];
          }
          res.resume();
          res.on('end', () => resolve({ status: res.statusCode, counts, values }));
        });
        req.on('error', reject);
        req.end();
      });
    const securityHeaderNames = ['x-content-type-options', 'x-frame-options', 'referrer-policy', 'content-security-policy', 'content-security-policy-report-only', 'permissions-policy'];
    const documentPaths = ['/', '/pricing', '/help/create-an-account', '/legal/terms', '/login', '/register', '/dashboard', '/this-page-does-not-exist'];
    const headerIssues = [];
    for (const p of documentPaths) {
      const r = await rawResponse(p);
      for (const name of securityHeaderNames) {
        if (r.counts[name] !== 1) headerIssues.push(`${p}: ${name} x${r.counts[name] ?? 0}`);
        else if (r.values[name] !== configuredHeaders[name]) headerIssues.push(`${p}: ${name} differs from next.config.mjs`);
      }
      if ((r.counts['strict-transport-security'] ?? 0) !== 0) headerIssues.push(`${p}: HSTS over plain HTTP`);
      if ((r.counts['x-powered-by'] ?? 0) !== 0) headerIssues.push(`${p}: X-Powered-By present`);
    }
    check(
      'web: security headers (nosniff, DENY, referrer, CSP enforcing + report-only, Permissions-Policy) exactly once with the configured values on public, auth, authenticated-shell and 404 documents; no HSTS over HTTP; no X-Powered-By',
      headerIssues.length === 0,
      headerIssues.slice(0, 4).join(' | ') || `${documentPaths.length} documents x ${securityHeaderNames.length} headers`,
    );
    const httpsProbe = await rawResponse('/pricing', { 'x-forwarded-proto': 'https' });
    const hsts = httpsProbe.values['strict-transport-security'];
    check(
      'web: HSTS sent exactly once when the request arrived over HTTPS (x-forwarded-proto), value max-age=63072000, no includeSubDomains/preload',
      httpsProbe.counts['strict-transport-security'] === 1 && hsts === configuredHeaders['strict-transport-security'] && hsts === 'max-age=63072000',
      hsts ?? 'absent',
    );
    const assetProbe = await rawResponse('/sw.js');
    check(
      'web: a static file (public/sw.js) gets the same headers exactly once and no HSTS over HTTP',
      assetProbe.status === 200 && securityHeaderNames.every((n) => assetProbe.counts[n] === 1) && (assetProbe.counts['strict-transport-security'] ?? 0) === 0,
      securityHeaderNames.map((n) => `${n} x${assetProbe.counts[n] ?? 0}`).join(', '),
    );
    const apiProbe = await rawResponse('/api/health');
    check(
      'web: proxied /api/* carries the API\'s own helmet headers only — the web CSP/Permissions-Policy are not layered on and nothing is duplicated',
      apiProbe.status === 200 && apiProbe.counts['content-security-policy'] === 1 && (apiProbe.values['content-security-policy'] ?? '').startsWith("default-src 'none'") && apiProbe.counts['x-content-type-options'] === 1 && (apiProbe.counts['permissions-policy'] ?? 0) === 0 && (apiProbe.counts['content-security-policy-report-only'] ?? 0) === 0,
      `csp x${apiProbe.counts['content-security-policy'] ?? 0}=${apiProbe.values['content-security-policy'] ?? ''} permissions-policy x${apiProbe.counts['permissions-policy'] ?? 0}`,
    );
    const proxiedHealth = await fetch(`${WEB}/api/health`);
    const proxiedHealthJson = await proxiedHealth.json().catch(() => null);
    check('web: /api/health through the server-side proxy → 200 {status:"ok"}', proxiedHealth.status === 200 && proxiedHealthJson?.status === 'ok', `HTTP ${proxiedHealth.status}`);
    const proxiedAnon = await fetch(`${WEB}/api/users/me`);
    check('web: /api/users/me through the proxy without a session → 401', proxiedAnon.status === 401, `HTTP ${proxiedAnon.status}`);

    // Stage A / PR 2 — signed client-IP forwarding through the REAL proxy (middleware → rewrite → API).
    // Locally there is no Vercel edge, so both servers run with CLIENT_IP_SIGNING_SECRET and the journey
    // presents the browser address in the header Vercel's edge sets. Unsigned proxied traffic shares the
    // loopback bucket here — the local stand-in for the shared Vercel-egress bucket.
    const loginViaWeb = (headers) =>
      fetch(`${WEB}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ email: 'nobody-e2e-signed-ip@example.com', password: 'wrong-password-42' }),
      });
    const unsignedCodes = [];
    for (let i = 0; i < 11; i++) unsignedCodes.push((await loginViaWeb({})).status);
    check('web: unsigned proxied logins share one bucket (10 × 401 then 429) — the fail-safe when no signature is present', unsignedCodes.slice(0, 10).every((c) => c === 401) && unsignedCodes[10] === 429, unsignedCodes.join(','));
    const forgedViaWeb = await loginViaWeb({ 'x-vercel-forwarded-for': '203.0.113.201', [CLIENT_IP_HEADER]: 'v1.forged.by-the-browser' });
    check('web: a browser-supplied identity header is replaced by the middleware signature → fresh per-browser bucket (401, not the exhausted shared 429)', forgedViaWeb.status === 401, `HTTP ${forgedViaWeb.status}`);
    const aliceCodes = [];
    for (let i = 0; i < 9; i++) aliceCodes.push((await loginViaWeb({ 'x-vercel-forwarded-for': '203.0.113.201' })).status);
    const aliceEleventh = (await loginViaWeb({ 'x-vercel-forwarded-for': '203.0.113.201' })).status;
    check('web: ten signed logins from one browser exhaust ITS bucket; the eleventh is 429', aliceCodes.every((c) => c === 401) && aliceEleventh === 429, `${aliceCodes.join(',')},${aliceEleventh}`);
    const bobViaWeb = await loginViaWeb({ 'x-vercel-forwarded-for': '203.0.113.202' });
    check('web: a second browser with a valid signature gets an independent bucket (401 while the first is limited)', bobViaWeb.status === 401, `HTTP ${bobViaWeb.status}`);
    const forgedDirect = await fetch(`${API}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': ctx.ip(78), [CLIENT_IP_HEADER]: 'v1.forged.by-the-browser' },
      body: JSON.stringify({ email: 'nobody-e2e-signed-ip@example.com', password: 'wrong-password-42' }),
    });
    check('api: a forged identity header sent DIRECTLY to the API is ignored (401 from the auth guard, never trusted, never a 5xx)', forgedDirect.status === 401, `HTTP ${forgedDirect.status}`);

    // Sign in THROUGH the web origin: the API's Set-Cookie must survive the proxy.
    const loginRes = await fetch(`${WEB}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ctx.ip(20) }, body: JSON.stringify({ email: 'alice@e2e.example', password: PASSWORD2 }) });
    const setCookie = loginRes.headers.getSetCookie?.()[0] ?? '';
    const cookie = setCookie.split(';')[0] ?? '';
    const meViaWeb = await fetch(`${WEB}/api/users/me`, { headers: { cookie } });
    const meJson = await meViaWeb.json().catch(() => null);
    check('web: login through the proxy sets the session cookie; /api/users/me via the proxy → 200 alice', loginRes.status === 200 && /ve_session=/.test(setCookie) && meViaWeb.status === 200 && meJson?.user?.email === 'alice@e2e.example', `login HTTP ${loginRes.status}, me HTTP ${meViaWeb.status}`);
    const dashAuth = await fetch(`${WEB}/dashboard`, { redirect: 'manual', headers: { cookie } });
    const dashHtml = dashAuth.headers.get('content-type')?.includes('text/html') ? await dashAuth.text() : '';
    check('web: GET /dashboard WITH a session → 200 HTML (authenticated page renders)', dashAuth.status === 200 && /<html/i.test(dashHtml), `HTTP ${dashAuth.status}`);
    for (const p of ['/strategies', '/scanner', '/alerts', '/settings', '/trading', '/markets', '/backtests', '/setups', '/workbench']) {
      const r = await fetch(`${WEB}${p}`, { redirect: 'manual', headers: { cookie, 'user-agent': 'e2e-web-smoke' } });
      const body = r.headers.get('content-type')?.includes('text/html') ? await r.text() : '';
      check(`web: GET ${p} with a session → 200 HTML`, r.status === 200 && /<html/i.test(body) && !/Application error|Internal Server Error/i.test(body), `HTTP ${r.status}`);
    }
  } finally {
    await stopChild(web);
  }
}

async function main() {
  await assertPortsFree();
  rmSync(OUT_DIR, { recursive: true, force: true });
  mkdirSync(OUT_DIR, { recursive: true });
  console.info('[e2e] starting embedded PostgreSQL …');
  const db = await startEmbeddedPostgres({ dataDir: path.join(OUT_DIR, 'pg'), port: PG_PORT, user: 'test', password: 'test', database: 'veltrixeye_e2e' });
  console.info(`[e2e] starting synthetic market-data stub on :${STUB_PORT}`);
  const stub = child('stub', process.execPath, ['scripts/qa/synthetic-market-data-stub.mjs'], { PORT: String(STUB_PORT) }, path.join(OUT_DIR, 'stub.log'));
  await sleep(500);
  console.info(`[e2e] starting REAL API server on :${API_PORT} (log: ${path.relative(REPO_ROOT, API_LOG)})`);
  writeFileSync(API_LOG, '');
  const ctx = { db, dbUrl: db.dbUrl, ip: (n) => `203.0.113.${n}` };
  const server = child('api', process.execPath, [TSX_BIN, 'apps/api/src/server.ts'], {
    ...PROVIDERS_DISABLED,
    NODE_ENV: 'development',
    DATABASE_URL: db.dbUrl,
    DATABASE_SSL_MODE: 'disable',
    PORT: String(API_PORT),
    HOST: '127.0.0.1',
    COOKIE_SECURE: 'never',
    TRUSTED_PROXY_CIDRS: '127.0.0.1/32,::1/128',
    CLIENT_IP_SIGNING_SECRET: CLIENT_IP_SECRET,
    TWELVE_DATA_API_KEY: 'synthetic-e2e-key',
    TWELVE_DATA_BASE_URL: `http://127.0.0.1:${STUB_PORT}`,
    NOTIFICATION_WORKER_TOKEN: 'e2e-notification-token',
    SCANNER_WORKER_TOKEN: 'e2e-scanner-token',
    FX_SOURCE_WORKER_TOKEN: 'e2e-fx-token',
    LOG_LEVEL: 'info',
  }, API_LOG);
  try {
    await waitForHealth();
    console.info('[e2e] API healthy — running journey\n');
    await journey(ctx);
  } catch (err) {
    fatal = err;
    record('journey aborted', 'fail', err.message);
  } finally {
    await stopChild(server);
    await stopChild(stub);
    await stopEmbeddedPostgres(ctx.db).catch(() => {});
  }

  const passed = results.filter((r) => r.status === 'pass').length;
  const failed = results.filter((r) => r.status === 'fail').length;
  const info = results.filter((r) => r.status === 'info').length;
  console.info(`\n[e2e] ${passed} passed · ${failed} failed · ${info} info`);
  writeFileSync(path.join(OUT_DIR, 'results.json'), JSON.stringify(results, null, 2));
  process.exit(failed === 0 && !fatal ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
