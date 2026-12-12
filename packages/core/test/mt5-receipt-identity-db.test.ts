import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { after, before } from 'node:test';
import type pg from 'pg';
import { startEmbeddedPostgres } from '../../../scripts/db/embedded.mjs';
import { createPool, MIGRATIONS_DIR, ProviderMutationLedger, runMigrations } from '../src/index.js';
import type { MT5BridgeSubmitReceiptLookup } from '../src/execution/mt5-bridge-client.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const dataDir = path.join(root, '.test', 'pg-mt5-receipt-identity');
const port = 5494;
const password = randomBytes(16).toString('hex');
let stopDb: (() => Promise<void>) | undefined;
let pool: pg.Pool;
let ledger: ProviderMutationLedger;
let verifiedLookup: MT5BridgeSubmitReceiptLookup;
let intentId: string;

before(async () => {
  rmSync(dataDir, { recursive: true, force: true });
  const db = await startEmbeddedPostgres({ dataDir, port, user: 'test', password, database: 've_mt5_identity' });
  stopDb = db.stop;
  pool = createPool({ databaseUrl: db.dbUrl });
  await runMigrations(pool, MIGRATIONS_DIR);
  ledger = new ProviderMutationLedger(pool);

  const user = await pool.query<{ id: string }>(
    `INSERT INTO users(email,password_hash,name) VALUES($1,$2,'Receipt Identity Test') RETURNING id`,
    [`mt5-identity-${randomBytes(8).toString('hex')}@example.com`, `argon2id:${randomBytes(16).toString('hex')}`],
  );
  const userId = user.rows[0]!.id;
  const profileId = randomUUID();
  await pool.query(
    `INSERT INTO execution_profiles(id,user_id,mode,environment,provider_slug,account_ref,broker_server,enabled,connection_status)
     VALUES($1,$2,'demo','demo','mt5','demo-123','Exness-MT5Trial',true,'unavailable')`,
    [profileId, userId],
  );
  const clientOrderId = `ve-${randomBytes(12).toString('hex')}`;
  const idempotencyKey = randomBytes(32).toString('hex');
  const authorizationId = `b1-${randomBytes(12).toString('hex')}`;
  const request = { clientOrderId, idempotencyKey, symbol: 'EURUSD', side: 'buy', quantity: 0.01,
    orderType: 'market', stopLossPrice: 1.05, takeProfitPrice: 1.08, authorizationId };
  const prepared = await ledger.prepareSubmit({
    userId,
    executionProfileId: profileId,
    clientOrderId,
    idempotencyKey,
    canonicalRequest: request,
    providerSlug: 'mt5',
    environment: 'demo',
    accountRef: 'demo-123',
    brokerServerRef: 'Exness-MT5Trial',
    brokerIdentity: 'Exness',
    authorizationId,
    symbol: 'EURUSD',
    direction: 'long',
    monetaryRisk: '10',
  });
  assert.equal(prepared.kind, 'authorized');
  intentId = prepared.barrier.intentId;
  const capabilityJti = randomUUID();
  const bridgeRequestHash = 'a'.repeat(64);
  await ledger.recordMT5BridgeCapabilityIssued({
    accountRef: 'demo-123', broker: 'Exness', server: 'Exness-MT5Trial',
    gate9IntentId: intentId, gate9RequestHash: prepared.barrier.requestHash,
    authorizationId, capabilityJti, bridgeRequestHash,
    clientOrderId, idempotencyKey, brokerSymbol: 'EURUSDm', side: 'buy', requestedVolume: 0.01,
  });
  verifiedLookup = {
    accountRef: 'demo-123', broker: 'Exness', server: 'Exness-MT5Trial',
    idempotencyKey,
    gate9IntentId: intentId, gate9RequestHash: prepared.barrier.requestHash,
    authorizationId, capabilityJti, bridgeRequestHash, identityBinding: 'b'.repeat(64),
    receipt: {
      mutation: 'submit', outcome: 'accepted', outcomeUnknown: false,
      evidence: 'provider_response_verified', condition: null,
      clientOrderId, idempotencyKey, providerTicket: 'ticket-9001', providerStatus: 'filled',
      filledVolume: 0.01, averagePrice: 1.1, symbol: 'EURUSDm', volume: 0.01, timeMs: 1_800_000_000_000,
    },
  };
}, { timeout: 240_000 });

after(async () => {
  await pool?.end();
  await stopDb?.();
  rmSync(dataDir, { recursive: true, force: true });
});

test('PostgreSQL verifier matches trusted MT5 broker/server to original Gate 9 and capability rows', async () => {
  await ledger.verifyMT5BridgeSubmitReceipt(verifiedLookup);
  const restartedLedger = new ProviderMutationLedger(pool);
  await restartedLedger.verifyMT5BridgeSubmitReceipt(verifiedLookup);
  const { rows } = await pool.query<{ count: string }>(
    `SELECT count(*)::text AS count FROM execution_provider_bridge_capabilities WHERE intent_id=$1`, [intentId],
  );
  assert.equal(rows[0]?.count, '1', 'repeat lookup must not add or rebind a capability');
});

test('PostgreSQL verifier rejects broker, server, and every mutation identity binding mismatch', async () => {
  const badLookups: Array<[string, MT5BridgeSubmitReceiptLookup]> = [
    ['broker', { ...verifiedLookup, broker: 'OtherBroker' }],
    ['server', { ...verifiedLookup, server: 'OtherServer' }],
    ['account', { ...verifiedLookup, accountRef: 'other-account' }],
    ['intent', { ...verifiedLookup, gate9IntentId: randomUUID() }],
    ['Gate 9 request hash', { ...verifiedLookup, gate9RequestHash: 'c'.repeat(64) }],
    ['client order id', { ...verifiedLookup, receipt: { ...verifiedLookup.receipt, clientOrderId: `ve-${randomBytes(12).toString('hex')}` } }],
    ['idempotency key', { ...verifiedLookup, receipt: { ...verifiedLookup.receipt, idempotencyKey: 'd'.repeat(64) } }],
    ['authorization', { ...verifiedLookup, authorizationId: 'wrong-authorization' }],
    ['capability JTI', { ...verifiedLookup, capabilityJti: randomUUID() }],
    ['bridge request hash', { ...verifiedLookup, bridgeRequestHash: 'e'.repeat(64) }],
    ['receipt symbol', { ...verifiedLookup, receipt: { ...verifiedLookup.receipt, symbol: 'OTHER' } }],
    ['receipt volume', { ...verifiedLookup, receipt: { ...verifiedLookup.receipt, volume: 0.02 } }],
  ];
  for (const [name, lookup] of badLookups) {
    await assert.rejects(() => ledger.verifyMT5BridgeSubmitReceipt(lookup), { name: 'ProviderMutationError' }, name);
  }
  await assert.rejects(() => ledger.verifyMT5BridgeSubmitReceipt({ ...verifiedLookup, broker: '' }), { name: 'ProviderMutationError' }, 'missing broker');
  await assert.rejects(() => ledger.verifyMT5BridgeSubmitReceipt({ ...verifiedLookup, server: '' }), { name: 'ProviderMutationError' }, 'missing server');
});

test('PostgreSQL verifier rejects missing durable rows and immutable identity rebinding', async () => {
  const missing = { ...verifiedLookup, receipt: { ...verifiedLookup.receipt, clientOrderId: `ve-${randomBytes(12).toString('hex')}` } };
  await assert.rejects(() => ledger.verifyMT5BridgeSubmitReceipt(missing));
  await assert.rejects(() => pool.query(
    `UPDATE execution_provider_intents SET broker_identity='OtherBroker' WHERE id=$1`, [intentId],
  ));
  await assert.rejects(() => pool.query(
    `UPDATE execution_provider_intents SET broker_server_ref='OtherServer' WHERE id=$1`, [intentId],
  ));
  await assert.rejects(() => pool.query(
    `UPDATE execution_provider_bridge_capabilities SET broker_identity='OtherBroker' WHERE intent_id=$1`, [intentId],
  ));
});

test('uncertain receipt identity is verifiable without changing outcome or issuing another mutation', async () => {
  const uncertain = { ...verifiedLookup, receipt: { ...verifiedLookup.receipt,
    outcome: 'uncertain' as const, outcomeUnknown: true, evidence: null, providerTicket: null,
    providerStatus: 'uncertain', filledVolume: 0, averagePrice: null } };
  await ledger.verifyMT5BridgeSubmitReceipt(uncertain);
  const { rows } = await pool.query<{ status: string; broker_identity: string }>(
    `SELECT status, broker_identity FROM execution_provider_intents WHERE id=$1`, [intentId],
  );
  assert.equal(rows[0]?.status, 'submitting');
  assert.equal(rows[0]?.broker_identity, 'Exness');
});
