import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { Pool } from 'pg';
import { startEmbeddedPostgres } from '../../../../scripts/db/embedded.mjs';
import {
  BillingFxRateVersionStore,
  BillingFxSourceApprovalStore,
  type BillingFxRateVersion,
  type DatabaseIdentityAllowlist,
  type DatabaseIdentityEntry,
  type DatabaseTargetSelector,
  parseDatabaseIdentityAllowlist,
  billingCheckoutReference, billingSubscriptionActivationIdempotencyKey,
  billingVerifiedTransactionEvidenceHash, billingVerifiedTransactionIdempotencyKey,
  createPool, runMigrations, MIGRATIONS_DIR, BILLING_CATALOGUE_VERSION,
  derivePaidThroughPeriodEnd,
  BILLING_PRICING_POLICY_VERSION, BillingPricingSnapshotStore,
  cataloguePriceMinor, computePaymentAmountMinor, priceFromProviderPlanEpoch,
} from '../../src/index.js';
import { internalPlanForCommercialPlan } from '@veltrixeye/contracts';
import type { BillingInterval, BillingProviderMode, CommercialPlanId } from '@veltrixeye/contracts';

export const AS_OF = new Date('2026-09-22T12:00:00.000Z');
/** The capability-evidence plan code that is never a sellable epoch. */
const EXCLUDED_EPOCH_PLAN = ['PLN', 'u0l4961hhipl6ek'].join('_');
export const PRO_MONTHLY = { cataloguePlan: 'pro', interval: 'monthly' } as const;
export const EPOCH_COLUMNS = `id, provider, mode, catalogue_plan, billing_interval, payment_currency,
  payment_amount_minor, payment_amount_exponent, provider_plan_id, provider_plan_reference,
  fx_rate_version_id, pricing_policy_version, catalogue_version, status, valid_from, retired_at, retired_reason`;
let sequence = 0;

export async function startBillingTestDb(port: number) {
  const testDir = path.resolve(MIGRATIONS_DIR, '../../../../../.test');
  mkdirSync(testDir, { recursive: true });
  const dataDir = mkdtempSync(path.join(testDir, 'billing-prc-'));
  const db = await startEmbeddedPostgres({ dataDir, port, user: 'test', password: randomUUID(), database: 'billing_prc' });
  const pool = createPool({ databaseUrl: db.dbUrl });
  await runMigrations(pool, MIGRATIONS_DIR);
  return {
    pool, dbUrl: db.dbUrl,
    async stop() { await pool.end(); await db.stop(); rmSync(dataDir, { recursive: true, force: true }); },
  };
}

/** The allowlist id the embedded TEST database is approved under (tests only). */
export const SANDBOX_TEST_TARGET_ID = 'embedded-test-sandbox';
/** The production-environment id used by live-path tests (the embedded DB, tests only). */
export const PRODUCTION_TEST_TARGET_ID = 'embedded-test-production';

/** A test-only identity: an allowlist injected into a service, and a selector. */
export interface SandboxTestIdentity {
  /** A reviewed-shape allowlist naming ONLY the connected embedded test database. */
  readonly allowlist: DatabaseIdentityAllowlist;
  /** The selector a run supplies (an id, never a name or identifier). */
  readonly target: DatabaseTargetSelector;
  readonly databaseName: string;
  readonly systemIdentifier: string;
}

/**
 * TEST FIXTURE ONLY: approve the CONNECTED embedded test database through an
 * allowlist injected into the service — the same shape the committed allowlist
 * uses. No database comment is written or consulted; nothing outside the
 * embedded test cluster is touched. The committed allowlist stays empty.
 */
export async function approveSandboxDatabase(
  pool: Pool,
  targetId: string = SANDBOX_TEST_TARGET_ID,
  environment: 'sandbox' | 'production' = 'sandbox',
): Promise<SandboxTestIdentity> {
  const { rows } = await pool.query(
    'SELECT current_database() AS name, (SELECT system_identifier::text FROM pg_control_system()) AS sid',
  );
  const databaseName = rows[0].name as string;
  const systemIdentifier = rows[0].sid as string;
  const allowlist = parseDatabaseIdentityAllowlist({
    schemaVersion: 1,
    entries: [{ id: targetId, environment, databaseName, systemIdentifier }],
  });
  return { allowlist, target: { targetId }, databaseName, systemIdentifier };
}

/**
 * TEST FIXTURE ONLY: two NON-superuser login principals, one approver and one
 * publisher, each a member of the DBA roles created by the reviewed script
 * `scripts/billing/fx-approval-roles.sql`. The database — not this helper —
 * decides who may approve and who may publish. Separate logins make the
 * separation-of-duties rule observable (a session login is the principal).
 */
export interface FxPrincipals {
  readonly approverPool: Pool;
  readonly publisherPool: Pool;
  readonly approverLogin: string;
  readonly publisherLogin: string;
  /** The approved target the two stores are bound to (M-A identity gate). */
  readonly identity: DatabaseIdentityEntry;
  readonly approvals: BillingFxSourceApprovalStore;
  readonly publications: BillingFxRateVersionStore;
  readonly close: () => Promise<void>;
}

export async function createFxPrincipals(adminPool: Pool, dbUrl: string): Promise<FxPrincipals> {
  const script = readFileSync(
    path.resolve(MIGRATIONS_DIR, '../../../../../scripts/billing/fx-approval-roles.sql'),
    'utf8',
  );
  await adminPool.query(script);
  // M-A: the stores are bound to the reviewed identity of the CONNECTED embedded
  // test database, exactly as a reviewed allowlist entry would name it.
  const approved = await approveSandboxDatabase(adminPool);
  const identity = approved.allowlist.entries[0]!;
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
  const approverLogin = `fx_approver_${suffix}`;
  const publisherLogin = `fx_publisher_${suffix}`;
  const password = randomUUID();
  for (const login of [approverLogin, publisherLogin]) {
    await adminPool.query(`CREATE ROLE "${login}" LOGIN PASSWORD '${password}'`);
  }
  await adminPool.query(`GRANT veltrixeye_fx_approver TO "${approverLogin}"`);
  await adminPool.query(`GRANT veltrixeye_fx_publisher TO "${publisherLogin}"`);
  const approverPool = createPool({ databaseUrl: databaseUrlAsLogin(dbUrl, approverLogin, password) });
  const publisherPool = createPool({ databaseUrl: databaseUrlAsLogin(dbUrl, publisherLogin, password) });
  return {
    approverPool,
    publisherPool,
    approverLogin,
    publisherLogin,
    identity,
    approvals: new BillingFxSourceApprovalStore(approverPool, undefined, identity),
    publications: new BillingFxRateVersionStore(publisherPool, undefined, identity),
    close: async () => {
      await approverPool.end();
      await publisherPool.end();
    },
  };
}

/** TEST FIXTURE ONLY: the same cluster reached as another login (never a superuser). */
export function databaseUrlAsLogin(dbUrl: string, user: string, password: string): string {
  const url = new URL(dbUrl);
  url.username = user;
  url.password = password;
  return url.toString();
}

/**
 * TEST FIXTURE ONLY: an ordinary login with NO DBA-role membership and NO
 * table grants — the shape of the application's own database access. Used to
 * prove the application cannot write approvals, consumptions or rate rows.
 */
export async function createPlainLogin(adminPool: Pool, dbUrl: string, label: string) {
  const login = `${label}_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
  const password = randomUUID();
  await adminPool.query(`CREATE ROLE "${login}" LOGIN PASSWORD '${password}'`);
  const pool = createPool({ databaseUrl: databaseUrlAsLogin(dbUrl, login, password) });
  return { login, pool };
}

/** The exact rate a test publishes; the approval binds every field of it. */
export interface ApprovedFxInput {
  readonly fxRateScaled?: bigint;
  readonly fxRateScale?: number;
  readonly effectiveFrom: Date;
  readonly capturedAt: Date;
  readonly source?: 'ops' | 'import';
  readonly sourceReference: string;
  readonly reason?: string;
}

/**
 * TEST FIXTURE ONLY: record an approval of EXACTLY this rate as the approver
 * login, then publish through the publisher login. Returns the published
 * version. Every publication in a test database goes through the real,
 * approval-enforcing path.
 */
export async function publishApprovedFx(
  principals: FxPrincipals,
  input: ApprovedFxInput,
): Promise<BillingFxRateVersion> {
  const rateScaled = input.fxRateScaled ?? 12_500_000n;
  const rateScale = input.fxRateScale ?? 6;
  const source = input.source ?? 'ops';
  const approval = await principals.approvals.recordApproval({
    source,
    sourceReference: input.sourceReference,
    fxRateScaled: rateScaled,
    fxRateScale: rateScale,
    effectiveFrom: input.effectiveFrom,
    capturedAt: input.capturedAt,
    reason: input.reason ?? 'test fixture: recorded approval for a publication under test',
  });
  return principals.publications.publish({
    fxRateScaled: rateScaled,
    fxRateScale: rateScale,
    effectiveFrom: input.effectiveFrom,
    capturedAt: input.capturedAt,
    source,
    sourceReference: input.sourceReference,
    sourceApprovalId: approval.approvalId,
  });
}

export async function insertFx(pool: Pool, rateScaled = 12_500_000) {
  // Intentionally hours older than asOf: epoch checkout MUST NOT apply freshness.
  const captured = new Date(Date.parse('2026-09-22T08:00:00.000Z') + sequence++ * 1000);
  const { rows } = await pool.query(
    `INSERT INTO billing_fx_rate_versions (fx_rate_scaled, fx_rate_scale, source, effective_from, captured_at)
     VALUES ($1,6,'ops',$2,$2) RETURNING *`, [rateScaled, captured],
  );
  return rows[0]!;
}

export async function insertEpoch(pool: Pool, options: {
  plan?: CommercialPlanId; interval?: BillingInterval; providerPlanId?: string;
  rateScaled?: number; amount?: number; mode?: BillingProviderMode;
} = {}) {
  const fx = await insertFx(pool, options.rateScaled);
  const plan = options.plan ?? 'pro';
  const interval = options.interval ?? 'monthly';
  const usd = cataloguePriceMinor(plan, interval);
  const amount = options.amount ?? Number(computePaymentAmountMinor({
    usdMinor: BigInt(usd), rateScaled: BigInt(fx.fx_rate_scaled), rateScale: fx.fx_rate_scale,
  }));
  const { rows } = await pool.query(
    `INSERT INTO billing_provider_plans (mode, catalogue_plan, billing_interval, payment_amount_minor,
       provider_plan_id, fx_rate_version_id, pricing_policy_version, catalogue_version,
       catalogue_amount_minor, valid_from)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING ${EPOCH_COLUMNS}`,
    [options.mode ?? 'test', plan, interval, amount,
      options.providerPlanId ?? `PLN_${randomUUID().replaceAll('-', '')}`,
      fx.id, BILLING_PRICING_POLICY_VERSION, BILLING_CATALOGUE_VERSION, usd, fx.effective_from],
  );
  return { epoch: rows[0]!, fx };
}

export async function retireEpoch(pool: Pool, id: string) {
  await pool.query("UPDATE billing_provider_plans SET status='retired', retired_at=now(), retired_reason='rotation' WHERE id=$1", [id]);
}

export async function retireActiveEpochs(pool: Pool) {
  await pool.query("UPDATE billing_provider_plans SET status='retired', retired_at=now(), retired_reason='next test' WHERE status='active'");
}

export async function insertUser(pool: Pool, customer = true) {
  const { rows } = await pool.query(
    "INSERT INTO users(email,password_hash,name) VALUES($1,'unused-test-hash','Checkout test') RETURNING id,email",
    [`${randomUUID()}@example.test`],
  );
  const user = rows[0] as { id: string; email: string };
  // Test fixture only; production checkout never inserts a billing customer.
  if (customer) await pool.query(
    `INSERT INTO billing_customers(user_id,email,provider_customer_code)
     VALUES($1,$2,$3)`, [user.id, user.email, `CUS_${randomUUID().replaceAll('-', '')}`],
  );
  return user;
}

export function deriveSnapshot(facts: Awaited<ReturnType<typeof insertEpoch>>) {
  const mode = facts.epoch.mode;
  if (mode !== 'test' && mode !== 'live') {
    throw new Error(`deriveSnapshot: unexpected epoch mode "${mode}"`);
  }
  return priceFromProviderPlanEpoch({ ...facts, fxVersion: facts.fx, asOf: AS_OF, providerReference: null, mode });
}

/* ==========================================================================
   Billing Step 8 fixtures — the full activation shape, written coherently.

   A test that needs an ACTIVATABLE subscription needs three coherent rows:
   the immutable pricing snapshot, the locked commercial subscription and the
   verified sandbox payment evidence. These helpers write exactly those, plus
   (on request) the immutable activation fact, using the same derivations the
   production services use — never a restatement of them.
   ========================================================================== */

/**
 * Reuse the ACTIVE epoch for a plan + interval when one exists (a test that
 * seeds two users must not fight the one-active-epoch rule), and create a new
 * one only when an explicit provider plan code is requested — in which case
 * the existing active epoch for that key is retired first, exactly as a
 * deliberate rotation would.
 */
async function findOrCreateEpoch(
  pool: Pool,
  plan: CommercialPlanId,
  interval: BillingInterval,
  providerPlanId?: string,
  mode: BillingProviderMode = 'test',
): Promise<Awaited<ReturnType<typeof insertEpoch>>> {
  if (providerPlanId !== undefined) {
    await retireActiveEpochs(pool);
    return insertEpoch(pool, { plan, interval, providerPlanId, mode });
  }
  const existing = await pool.query(
    `SELECT ${EPOCH_COLUMNS} FROM billing_provider_plans
      WHERE catalogue_plan = $1 AND billing_interval = $2 AND mode = $3 AND status = 'active'
      ORDER BY valid_from DESC LIMIT 1`,
    [plan, interval, mode],
  );
  // The capability-evidence plan is never a sellable epoch: if a previous test
  // left it active, retire it and provision a real one instead.
  if (existing.rows[0]?.provider_plan_id === EXCLUDED_EPOCH_PLAN) {
    await retireActiveEpochs(pool);
    existing.rows.length = 0;
  }
  if (existing.rows[0] !== undefined) {
    const fx = await pool.query('SELECT * FROM billing_fx_rate_versions WHERE id = $1', [
      existing.rows[0].fx_rate_version_id,
    ]);
    return { epoch: existing.rows[0], fx: fx.rows[0] };
  }
  return insertEpoch(pool, { plan, interval, mode });
}

export interface SeedCommercialOptions {
  cataloguePlan?: CommercialPlanId;
  interval?: BillingInterval;
  /** Provider domain of the epoch (`test`, the default, or `live`). */
  mode?: BillingProviderMode;
  /** Provider plan epoch code; defaults to a fresh synthetic code. */
  providerPlanId?: string;
  /** Provider state written on the subscription row (defaults to `pending`). */
  providerState?: string | null;
}

export interface SeededCommercial {
  subscriptionId: string;
  pricingSnapshotId: string;
  pricingSnapshotIdempotencyKey: string;
  reference: string;
  amountMinor: number;
  cataloguePlan: CommercialPlanId;
  interval: BillingInterval;
}

/**
 * Materialise the checkout shape for `userId`: an epoch, its immutable pricing
 * snapshot and the locked commercial subscription row that points at it. The
 * user must NOT already have a `subscriptions` row — the 0032 lock is immutable
 * at creation, so a legacy NULL-lock row can never be upgraded.
 */
export async function seedCommercialSubscription(
  pool: Pool,
  userId: string,
  options: SeedCommercialOptions = {},
): Promise<SeededCommercial> {
  const cataloguePlan = options.cataloguePlan ?? 'pro';
  const interval = options.interval ?? 'monthly';
  const facts = await findOrCreateEpoch(pool, cataloguePlan, interval, options.providerPlanId, options.mode ?? 'test');
  const snapshot = deriveSnapshot(facts);
  const persisted = await new BillingPricingSnapshotStore(pool).create(snapshot);
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO subscriptions (user_id, plan, status, catalogue_plan, billing_interval,
       currency, provider, provider_plan_id, provider_state, locked_pricing_snapshot_id)
     VALUES ($1,$2,'active',$3,$4,'USD','paystack',$5,$6,$7)
     ON CONFLICT (user_id) DO NOTHING RETURNING id`,
    [userId, internalPlanForCommercialPlan(cataloguePlan), cataloguePlan, interval,
      facts.epoch.provider_plan_id, options.providerState ?? 'pending', persisted.id],
  );
  if (rows[0] === undefined) {
    throw new Error('seedCommercialSubscription: the user already has a subscription row');
  }
  return {
    subscriptionId: rows[0].id,
    pricingSnapshotId: persisted.id,
    pricingSnapshotIdempotencyKey: persisted.idempotencyKey,
    reference: billingCheckoutReference(userId, persisted.idempotencyKey),
    amountMinor: persisted.snapshot.payment.paymentAmountMinor,
    cataloguePlan,
    interval,
  };
}

export interface SeedEvidenceOptions {
  /** Defaults to the deterministic checkout reference (the coherent case). */
  providerReference?: string;
  /** Defaults to the locked snapshot amount. */
  paymentAmountMinor?: number;
  /** Defaults to `GHS`. */
  paymentCurrency?: 'GHS';
  /** Defaults to `2`. */
  paymentAmountExponent?: number;
  /** Defaults to `success`. */
  providerStatus?: string;
  /** Defaults to `test`; the two-value domain widened by migration 0035. */
  providerDomain?: 'test' | 'live';
  /** Defaults to null; pass a code to model a wrong-customer observation. */
  providerCustomerCode?: string | null;
  paidAt?: Date;
}

/** Insert one durable verified-transaction evidence row for a subscription. */
export async function seedPaymentEvidence(
  pool: Pool,
  userId: string,
  commercial: SeededCommercial,
  options: SeedEvidenceOptions = {},
): Promise<{ evidenceId: string; evidenceHash: string }> {
  const providerReference = options.providerReference ?? commercial.reference;
  const paymentAmountMinor = options.paymentAmountMinor ?? commercial.amountMinor;
  const paymentCurrency = options.paymentCurrency ?? 'GHS';
  const paymentAmountExponent = options.paymentAmountExponent ?? 2;
  const providerStatus = options.providerStatus ?? 'success';
  const providerDomain = options.providerDomain ?? 'test';
  const paidAt = (options.paidAt ?? AS_OF).toISOString();
  const verifiedAt = AS_OF.toISOString();
  // Default to the local billing customer's code so the coherent case
  // reconciles; an explicit code models a wrong-customer observation.
  const customerCode = options.providerCustomerCode !== undefined
    ? options.providerCustomerCode
    : (await pool.query<{ provider_customer_code: string | null }>(
        'SELECT provider_customer_code FROM billing_customers WHERE user_id = $1',
        [userId],
      )).rows[0]?.provider_customer_code ?? null;
  const evidenceHash = billingVerifiedTransactionEvidenceHash({
    provider: 'paystack',
    providerReference,
    providerTransactionId: null,
    providerStatus,
    providerDomain,
    paymentCurrency,
    paymentAmountMinor,
    paymentAmountExponent,
    providerCustomerId: null,
    providerCustomerCode: customerCode,
    paidAt,
    verifiedAt,
  });
  const idempotencyKey = billingVerifiedTransactionIdempotencyKey({
    provider: 'paystack', providerReference, pricingSnapshotId: commercial.pricingSnapshotId,
  });
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO billing_verified_transactions (
       user_id, subscription_id, pricing_snapshot_id, provider, provider_reference,
       provider_transaction_id, payment_amount_minor, payment_currency,
       payment_amount_exponent, provider_status, provider_domain,
       provider_customer_id, provider_customer_code, paid_at, verified_at,
       evidence_hash, idempotency_key
     ) VALUES ($1,$2,$3,'paystack',$4,NULL,$5,$6,$7,$8,$9,NULL,$10,$11,$12,$13,$14)
     ON CONFLICT (provider_reference) DO NOTHING RETURNING id`,
    [userId, commercial.subscriptionId, commercial.pricingSnapshotId, providerReference,
      paymentAmountMinor, paymentCurrency, paymentAmountExponent, providerStatus,
      providerDomain, customerCode, paidAt, verifiedAt,
      evidenceHash, idempotencyKey],
  );
  const evidenceId = rows[0]?.id
    ?? (await pool.query<{ id: string }>(
        'SELECT id FROM billing_verified_transactions WHERE provider_reference = $1',
        [providerReference],
      )).rows[0]!.id;
  return { evidenceId, evidenceHash };
}

export interface SeedActivationOptions extends SeedEvidenceOptions {
  operatorId?: string;
  activationReason?: string;
  activatedAt?: Date;
}

/**
 * Write the immutable activation fact for an ALREADY-SEEDED commercial
 * subscription and its evidence. Coherent by construction: every identity
 * field is copied from the live rows, exactly as the production service does.
 */
export async function activateSeededSubscription(
  pool: Pool,
  userId: string,
  commercial: SeededCommercial,
  evidence: { evidenceId: string; evidenceHash: string },
  options: {
    operatorId?: string;
    activationReason?: string;
    activatedAt?: Date;
    paymentAmountMinor?: number;
    /** The evidence instant the fact was reconciled against; defaults to AS_OF (deterministic). */
    paidAt?: Date;
  } = {},
): Promise<string> {
  const { rows } = await pool.query<{ provider_plan_id: string }>(
    'SELECT provider_plan_id FROM subscriptions WHERE id = $1',
    [commercial.subscriptionId],
  );
  const idempotencyKey = billingSubscriptionActivationIdempotencyKey({
    provider: 'paystack',
    providerReference: commercial.reference,
    pricingSnapshotId: commercial.pricingSnapshotId,
  });
  const inserted = await pool.query<{ id: string }>(
    `INSERT INTO billing_subscription_activations (
       user_id, subscription_id, pricing_snapshot_id, evidence_id,
       catalogue_plan, billing_interval, provider, provider_plan_id, provider_reference,
       payment_currency, payment_amount_minor, payment_amount_exponent, evidence_hash,
       operator_id, activation_reason, activated_at, idempotency_key
     ) VALUES ($1,$2,$3,$4,$5,$6,'paystack',$7,$8,'GHS',$9,2,$10,$11,$12,$13,$14)
     RETURNING id`,
    [userId, commercial.subscriptionId, commercial.pricingSnapshotId, evidence.evidenceId,
      commercial.cataloguePlan, commercial.interval, rows[0]!.provider_plan_id,
      commercial.reference,
      options.paymentAmountMinor ?? commercial.amountMinor,
      evidence.evidenceHash,
      options.operatorId ?? 'ops-test-operator',
      options.activationReason ?? 'sandbox activation for the Step 8 suite',
      (options.activatedAt ?? AS_OF).toISOString(),
      idempotencyKey],
  );
  // The derived paid-through period is persisted ONCE (written by activation,
  // never recomputed): paidAt + the locked interval, UTC, clamped. Historical
  // rows that never carry one stay NULL — a date is never invented.
  const paidAt = (options.paidAt ?? AS_OF).toISOString();
  const derivedEnd = derivePaidThroughPeriodEnd(paidAt, commercial.interval);
  await pool.query(
    `UPDATE subscriptions
        SET current_period_start = $2,
            current_period_end = $3,
            state_version = state_version + 1
      WHERE id = $1
        AND current_period_end IS NULL`,
    [commercial.subscriptionId, paidAt, derivedEnd.toISOString()],
  );
  return inserted.rows[0]!.id;
}

/**
 * The whole Step-8 shape for `userId`: a locked commercial subscription, its
 * verified sandbox payment evidence, and the immutable activation fact that
 * authorizes the paid entitlement.
 */
export async function seedActivatedSubscription(
  pool: Pool,
  userId: string,
  options: SeedCommercialOptions & SeedActivationOptions = {},
): Promise<SeededCommercial & { evidenceId: string; activationId: string }> {
  const commercial = await seedCommercialSubscription(pool, userId, options);
  // A seeded ACTIVATION fixture models a completed purchase: its evidence
  // defaults to NOW, so the derived paid-through period (paidAt + interval)
  // is in the future and the fixture reads as paid. Explicit `paidAt` always
  // wins (deterministic tests pin it).
  const evidence = await seedPaymentEvidence(pool, userId, commercial, { ...options, paidAt: options.paidAt ?? new Date() });
  const activationId = await activateSeededSubscription(pool, userId, commercial, evidence, { ...options, paidAt: options.paidAt ?? new Date() });
  return { ...commercial, evidenceId: evidence.evidenceId, activationId };
}
