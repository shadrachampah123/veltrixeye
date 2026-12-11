import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { after, before } from 'node:test';
import type pg from 'pg';
import { canonicalBridgeJson } from '../src/execution/mt5-bridge-capability.js';
import type { MT5BridgeSubmitReceiptLookup } from '../src/execution/mt5-bridge-client.js';
import { createPool, MIGRATIONS_DIR, migrationStatus, ProviderMutationLedger, runMigrations } from '../src/index.js';
import { startEmbeddedPostgres } from '../../../scripts/db/embedded.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const dataDir = path.join(root, '.test', 'pg-mt5-operator-reconcile');
const port = 5496;
const password = randomBytes(16).toString('hex');
const hmacKey = 'operator-reconciliation-test-key-more-than-32-bytes';
let stopDb: (() => Promise<void>) | undefined;
let pool: pg.Pool;
let ledger: ProviderMutationLedger;
let operatorUserId: string;
let legacyEvidenceId: string;
let legacyIntentId: string;
let sequence = 0;

before(async () => {
  rmSync(dataDir, { recursive: true, force: true });
  const db = await startEmbeddedPostgres({ dataDir, port, user: 'test', password, database: 've_mt5_operator_reconcile' });
  stopDb = db.stop;
  pool = createPool({ databaseUrl: db.dbUrl });

  // Exercise a populated in-place 0046 → 0047 upgrade. Apply the historical
  // migrations first, seed valid legacy evidence, then use the normal runner
  // to apply 0047 without rewriting that append-only record.
  const historicalDir = mkdtempSync(path.join(root, '.test', 'mt5-reconcile-migrations-'));
  try {
    for (const file of readdirSync(MIGRATIONS_DIR).filter((name) => /^\d{4}_.*\.sql$/.test(name)).sort()) {
      if (Number(file.slice(0, 4)) <= 46) copyFileSync(path.join(MIGRATIONS_DIR, file), path.join(historicalDir, file));
    }
    await runMigrations(pool, historicalDir);
    ledger = new ProviderMutationLedger(pool);
    const user = await pool.query<{ id: string }>(
      `INSERT INTO users(email,password_hash,name) VALUES($1,$2,'Reconciliation Operator') RETURNING id`,
      [`mt5-operator-${randomBytes(8).toString('hex')}@example.com`, 'argon2id:test'],
    );
    operatorUserId = user.rows[0]!.id;
    const legacySeed = await seedIntent();
    legacyIntentId = legacySeed.intentId;
    const legacy = await pool.query<{ id: string }>(
      `INSERT INTO execution_provider_operator_reconciliation_evidence
         (intent_id, bridge_capability_id, user_id, execution_profile_id, account_ref,
          client_order_id, idempotency_key, broker_symbol, side, gate9_request_hash,
          bridge_request_hash, authorization_id, capability_jti, outcome, provider_status,
          provider_ticket, requested_volume, filled_volume, average_price, bridge_time_ms, receipt)
       SELECT c.intent_id, c.id, c.user_id, c.execution_profile_id, c.account_ref,
          c.client_order_id, c.idempotency_key, c.broker_symbol, c.side, c.gate9_request_hash,
          c.bridge_request_hash, c.authorization_id, c.capability_jti, 'uncertain', 'uncertain',
          NULL, c.requested_volume, 0, NULL, $2, '{"legacyEvidence":true}'::jsonb
         FROM execution_provider_bridge_capabilities c WHERE c.intent_id = $1
       RETURNING id`, [legacyIntentId, Date.now()],
    );
    legacyEvidenceId = legacy.rows[0]!.id;
    const beforeUpgrade = await migrationStatus(pool, historicalDir);
    assert.equal(beforeUpgrade.latestApplied, '0046_mt5_receipt_identity_binding.sql');
    assert.equal(beforeUpgrade.pending.length, 0);
    await runMigrations(pool, MIGRATIONS_DIR);
    const preserved = await pool.query<{ broker_identity: string | null; receipt_hash: string | null }>(
      `SELECT broker_identity, receipt_hash FROM execution_provider_operator_reconciliation_evidence WHERE id = $1`,
      [legacyEvidenceId],
    );
    assert.deepEqual(preserved.rows[0], { broker_identity: null, receipt_hash: null });
  } finally {
    rmSync(historicalDir, { recursive: true, force: true });
  }
}, { timeout: 240_000 });

after(async () => {
  await pool?.end();
  await stopDb?.();
  rmSync(dataDir, { recursive: true, force: true });
});

test('0047 preserves populated legacy evidence but rejects new evidence without a receipt binding', async () => {
  const legacy = await pool.query<{ broker_identity: string | null; server_identity: string | null;
    identity_binding: string | null; receipt_hash: string | null }>(
    `SELECT broker_identity, server_identity, identity_binding, receipt_hash
       FROM execution_provider_operator_reconciliation_evidence WHERE id = $1`, [legacyEvidenceId],
  );
  assert.deepEqual(legacy.rows[0], {
    broker_identity: null, server_identity: null, identity_binding: null, receipt_hash: null,
  });
  const missingBinding = await pool.query(
    `INSERT INTO execution_provider_operator_reconciliation_evidence
       (intent_id, bridge_capability_id, user_id, execution_profile_id, account_ref,
        client_order_id, idempotency_key, broker_symbol, side, gate9_request_hash,
        bridge_request_hash, authorization_id, capability_jti, outcome, provider_status,
        provider_ticket, requested_volume, filled_volume, average_price, bridge_time_ms, receipt)
     SELECT c.intent_id, c.id, c.user_id, c.execution_profile_id, c.account_ref,
        c.client_order_id, c.idempotency_key, c.broker_symbol, c.side, c.gate9_request_hash,
        c.bridge_request_hash, c.authorization_id, c.capability_jti, 'uncertain', 'uncertain',
        NULL, c.requested_volume, 0, NULL, $2, '{"legacyEvidence":true}'::jsonb
       FROM execution_provider_bridge_capabilities c WHERE c.intent_id = $1`,
    [legacyIntentId, Date.now() + 1],
  ).then(() => null, (error: { code?: string; constraint?: string }) => error);
  assert.equal(missingBinding?.code, '23514');
  assert.equal(missingBinding?.constraint, 'provider_operator_reconciliation_receipt_binding_check');
});

async function seedIntent() {
  sequence += 1;
  const user = await pool.query<{ id: string }>(
    `INSERT INTO users(email,password_hash,name) VALUES($1,$2,'MT5 Receipt Owner') RETURNING id`,
    [`mt5-owner-${sequence}-${randomBytes(6).toString('hex')}@example.com`, 'argon2id:test'],
  );
  const userId = user.rows[0]!.id;
  const profileId = randomUUID();
  await pool.query(
    `INSERT INTO execution_profiles(id,user_id,mode,environment,provider_slug,account_ref,broker_server,enabled,connection_status)
     VALUES($1,$2,'demo','demo','mt5','demo-123','Exness-MT5Trial',true,'unavailable')`, [profileId, userId],
  );
  const clientOrderId = `ve-${randomBytes(12).toString('hex')}`;
  const idempotencyKey = randomBytes(32).toString('hex');
  const authorizationId = `b1-${randomBytes(12).toString('hex')}`;
  const request = { clientOrderId, idempotencyKey, symbol: 'EURUSD', side: 'buy', quantity: 0.01,
    orderType: 'market', stopLossPrice: 1.05, takeProfitPrice: 1.08, authorizationId };
  const prepared = await ledger.prepareSubmit({ userId, executionProfileId: profileId, clientOrderId,
    idempotencyKey, canonicalRequest: request, providerSlug: 'mt5', environment: 'demo',
    accountRef: 'demo-123', brokerServerRef: 'Exness-MT5Trial', brokerIdentity: 'Exness',
    authorizationId, symbol: 'EURUSD', direction: 'long', monetaryRisk: '10' });
  assert.equal(prepared.kind, 'authorized');
  const intentId = prepared.barrier.intentId;
  const capabilityJti = randomUUID();
  const bridgeRequestHash = createHash('sha256').update(`bridge-${sequence}`).digest('hex');
  await ledger.recordMT5BridgeCapabilityIssued({ accountRef: 'demo-123', broker: 'Exness', server: 'Exness-MT5Trial',
    gate9IntentId: intentId, gate9RequestHash: prepared.barrier.requestHash, authorizationId,
    capabilityJti, bridgeRequestHash, clientOrderId, idempotencyKey, brokerSymbol: 'EURUSDm',
    side: 'buy', requestedVolume: 0.01 });
  return { intentId, userId, profileId, clientOrderId, idempotencyKey, authorizationId,
    capabilityJti, bridgeRequestHash, gate9RequestHash: prepared.barrier.requestHash };
}

function signedLookup(seed: Awaited<ReturnType<typeof seedIntent>>, outcome: 'accepted' | 'rejected' | 'uncertain',
  providerStatus: string, filledVolume: number, averagePrice: number | null, timeMs = Date.now()): MT5BridgeSubmitReceiptLookup {
  const receipt = {
    mutation: 'submit' as const, outcome, outcomeUnknown: outcome === 'uncertain',
    evidence: outcome === 'uncertain' ? null : 'provider_response_verified' as const,
    condition: null, clientOrderId: seed.clientOrderId, idempotencyKey: seed.idempotencyKey,
    providerTicket: outcome === 'accepted' ? `ticket-${sequence}` : null, providerStatus,
    filledVolume, averagePrice, symbol: 'EURUSDm', volume: 0.01, timeMs,
  };
  const receiptHash = createHash('sha256').update(canonicalBridgeJson(receipt), 'utf8').digest('hex');
  const identity = { accountRef: 'demo-123', broker: 'Exness', server: 'Exness-MT5Trial',
    gate9IntentId: seed.intentId, gate9RequestHash: seed.gate9RequestHash,
    clientOrderId: seed.clientOrderId, idempotencyKey: seed.idempotencyKey,
    authorizationId: seed.authorizationId, capabilityJti: seed.capabilityJti,
    bridgeRequestHash: seed.bridgeRequestHash, receiptHash };
  const identityBinding = createHmac('sha256', hmacKey)
    .update('veltrixeye.mt5-bridge:receipt-identity:v1:', 'utf8')
    .update(canonicalBridgeJson(identity), 'utf8').digest('hex');
  return { accountRef: 'demo-123', broker: 'Exness', server: 'Exness-MT5Trial',
    idempotencyKey: seed.idempotencyKey,
    gate9IntentId: seed.intentId, authorizationId: seed.authorizationId, capabilityJti: seed.capabilityJti,
    gate9RequestHash: seed.gate9RequestHash, bridgeRequestHash: seed.bridgeRequestHash,
    identityBinding, receipt };
}

function resolver(receipt: MT5BridgeSubmitReceiptLookup, options: { authorize?: () => Promise<boolean>; intentId?: string } = {}) {
  return ledger.resolveMT5BridgeReceiptByOperator({
    intentId: options.intentId ?? receipt.gate9IntentId,
    operatorUserId,
    operatorSessionId: randomUUID(),
    requestId: randomUUID(),
    receipt,
    authorizeInTransaction: options.authorize ?? (async () => true),
  });
}

async function rowCounts(intentId: string) {
  const { rows } = await pool.query<{
    status: string; reservation_state: string; evidence: number; audits: number; resolutions: number; receipts: number;
  }>(
    `SELECT i.status, r.state AS reservation_state,
       (SELECT count(*)::int FROM execution_provider_operator_reconciliation_evidence WHERE intent_id=i.id) AS evidence,
       (SELECT count(*)::int FROM execution_provider_operator_reconciliation_audit WHERE intent_id=i.id) AS audits,
       (SELECT count(*)::int FROM execution_provider_resolutions WHERE intent_id=i.id) AS resolutions,
       (SELECT count(*)::int FROM execution_provider_receipts WHERE intent_id=i.id) AS receipts
       FROM execution_provider_intents i JOIN execution_provider_mutation_reservations r ON r.intent_id=i.id
      WHERE i.id=$1`, [intentId],
  );
  return rows[0]!;
}

test('verified accepted, rejected and partial receipts atomically resolve and preserve fill quantity/price', async () => {
  const acceptedSeed = await seedIntent();
  const accepted = signedLookup(acceptedSeed, 'accepted', 'filled', 0.01, 1.1012);
  const acceptedResult = await resolver(accepted);
  assert.equal(acceptedResult.status, 'resolved');
  assert.equal(acceptedResult.outcome, 'accepted');
  assert.equal(acceptedResult.filledVolume, 0.01);
  assert.equal(acceptedResult.averagePrice, 1.1012);
  assert.equal((await rowCounts(acceptedSeed.intentId)).status, 'reconciled');

  const rejectedSeed = await seedIntent();
  const rejected = signedLookup(rejectedSeed, 'rejected', 'rejected', 0, null);
  const rejectedResult = await resolver(rejected);
  assert.equal(rejectedResult.status, 'resolved');
  assert.equal(rejectedResult.outcome, 'rejected');
  assert.equal((await rowCounts(rejectedSeed.intentId)).reservation_state, 'known_rejected');

  const partialSeed = await seedIntent();
  const partial = signedLookup(partialSeed, 'accepted', 'partial', 0.004, 1.1007);
  const partialResult = await resolver(partial);
  assert.equal(partialResult.status, 'resolved');
  assert.equal(partialResult.filledVolume, 0.004);
  assert.equal(partialResult.averagePrice, 1.1007);
  const partialStored = await pool.query<{ provider_status: string; filled_volume: string; average_price: string }>(
    `SELECT provider_status, filled_volume::text, average_price::text
       FROM execution_provider_operator_reconciliation_evidence WHERE intent_id=$1`, [partialSeed.intentId],
  );
  assert.deepEqual(partialStored.rows[0], { provider_status: 'partial', filled_volume: '0.0040000000', average_price: '1.1007000000' });
});

test('uncertain receipt remains unresolved; repeated and concurrent exact evidence is idempotent', async () => {
  const seed = await seedIntent();
  const receipt = signedLookup(seed, 'uncertain', 'uncertain', 0, null);
  const results = await Promise.all([resolver(receipt), resolver(receipt)]);
  assert.equal(results.filter((result) => result.status === 'still_uncertain').length, 1);
  assert.equal(results.filter((result) => result.status === 'already_recorded').length, 1);
  const counts = await rowCounts(seed.intentId);
  assert.equal(counts.status, 'uncertain');
  assert.equal(counts.reservation_state, 'uncertain');
  assert.equal(counts.evidence, 1);
  assert.equal(counts.audits, 1);
  const repeated = await resolver(receipt);
  assert.equal(repeated.status, 'already_recorded');
  assert.equal((await rowCounts(seed.intentId)).evidence, 1);
});

test('refuses missing, stale, altered, mismatched or wrong-reservation evidence without writes', async () => {
  const seed = await seedIntent();
  const receipt = signedLookup(seed, 'accepted', 'filled', 0.01, 1.1);
  const bad = [
    { ...receipt, broker: 'OtherBroker' },
    { ...receipt, server: 'OtherServer' },
    { ...receipt, accountRef: 'other-account' },
    { ...receipt, gate9IntentId: randomUUID() },
    { ...receipt, authorizationId: 'wrong-auth' },
    { ...receipt, capabilityJti: randomUUID() },
    { ...receipt, gate9RequestHash: 'f'.repeat(64) },
    { ...receipt, bridgeRequestHash: 'e'.repeat(64) },
    { ...receipt, receipt: { ...receipt.receipt, idempotencyKey: 'd'.repeat(64) } },
    { ...receipt, receipt: { ...receipt.receipt, clientOrderId: `ve-${randomBytes(12).toString('hex')}` } },
  ];
  for (const altered of bad) await assert.rejects(() => resolver(altered), (error: unknown) =>
    ['invalid_binding', 'bridge_receipt_mismatch'].includes((error as { code?: string }).code ?? ''));
  await assert.rejects(() => resolver(receipt, { intentId: randomUUID() }), (error: unknown) =>
    ['invalid_binding', 'bridge_receipt_mismatch'].includes((error as { code?: string }).code ?? ''));
  const stale = signedLookup(seed, 'accepted', 'filled', 0.01, 1.1, Date.now() - 24 * 60 * 60 * 1000);
  await assert.rejects(() => resolver(stale), { code: 'bridge_receipt_stale' });
  const denied = await resolver(receipt, { authorize: async () => false });
  assert.equal(denied.status, 'authorization_denied');
  const counts = await rowCounts(seed.intentId);
  assert.equal(counts.status, 'submitting');
  assert.equal(counts.evidence, 0);
  assert.equal(counts.audits, 0);
  assert.equal(counts.resolutions, 0);
  assert.equal(counts.receipts, 0);
});

test('API-ledger reconstruction retains idempotent resolution against the same durable PostgreSQL rows', async () => {
  const seed = await seedIntent();
  const receipt = signedLookup(seed, 'accepted', 'filled', 0.01, 1.09);
  const first = await resolver(receipt);
  const afterRestart = new ProviderMutationLedger(pool);
  const repeated = await afterRestart.resolveMT5BridgeReceiptByOperator({
    intentId: seed.intentId, operatorUserId, operatorSessionId: randomUUID(), requestId: randomUUID(), receipt,
    authorizeInTransaction: async () => true,
  });
  assert.equal(first.status, 'resolved');
  assert.equal(repeated.status, 'already_resolved');
  assert.equal(repeated.evidenceId, first.evidenceId);
  assert.equal((await rowCounts(seed.intentId)).evidence, 1);
  assert.equal((await rowCounts(seed.intentId)).audits, 1);
});

test('authorization, evidence, receipt, Gate 9 state, resolution and audit all roll back at every injected failure stage', async () => {
  const stages: Array<{ table: string; operation: 'INSERT' | 'UPDATE' }> = [
    { table: 'execution_provider_operator_reconciliation_evidence', operation: 'INSERT' },
    { table: 'execution_provider_receipts', operation: 'INSERT' },
    { table: 'execution_provider_intents', operation: 'UPDATE' },
    { table: 'execution_provider_mutation_reservations', operation: 'UPDATE' },
    { table: 'execution_provider_mutation_events', operation: 'INSERT' },
    { table: 'execution_provider_resolutions', operation: 'INSERT' },
    { table: 'execution_provider_operator_reconciliation_audit', operation: 'INSERT' },
  ];
  for (const [index, stage] of stages.entries()) {
    const seed = await seedIntent();
    const receipt = signedLookup(seed, 'accepted', 'filled', 0.01, 1.11 + index / 100);
    const before = await rowCounts(seed.intentId);
    const trigger = `test_reconcile_fail_${index}`;
    await pool.query(`CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected reconciliation failure'; END $$`);
    await pool.query(`CREATE TRIGGER ${trigger} BEFORE ${stage.operation} ON ${stage.table} FOR EACH ROW EXECUTE FUNCTION ${trigger}()`);
    try {
      await assert.rejects(() => resolver(receipt));
    } finally {
      await pool.query(`DROP TRIGGER ${trigger} ON ${stage.table}`);
      await pool.query(`DROP FUNCTION ${trigger}()`);
    }
    const afterFailure = await rowCounts(seed.intentId);
    assert.deepEqual(afterFailure, before, `rollback at ${stage.table} must leave intent/reservation/evidence/audit unchanged`);
  }
});
