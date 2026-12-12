import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { startEmbeddedPostgres } from '../../../scripts/db/embedded.mjs';
import { buildApp, createAppContext } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createOperatorAuth, type OperatorAuthenticatedRequest } from '../src/operator-auth.js';
import { canonicalBridgeJson, createPool, MT5BridgeCapabilitySigner, runMigrations, MIGRATIONS_DIR, UserService, SessionService, ProviderMutationLedger } from '@veltrixeye/core';
import type { AppConfig } from '../src/config.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const DB_PORT = 56633;
const DB_NAME = 'veltrixeye_operator_authz';
const DB_DATA_DIR = path.join(ROOT, '.test', `pg-operator-authz-${process.pid}`);
const DB_USER = 'test';
const DB_PASSWORD = randomBytes(24).toString('hex');
const API_ROLE = 've_operator_api_test';
const ADMIN_ROLE = 've_operator_admin_test';
const API_PASSWORD = randomBytes(24).toString('hex');
const ADMIN_PASSWORD = randomBytes(24).toString('hex');
const SESSION_COOKIE = 've_session';

let db: Awaited<ReturnType<typeof startEmbeddedPostgres>>;
let adminPool: pg.Pool;
let apiPool: pg.Pool;
let app: Awaited<ReturnType<typeof buildApp>>;
let config: AppConfig;
let ctx: ReturnType<typeof createAppContext>;
let adminActorUserId: string;

const env = (databaseUrl: string) => ({
  NODE_ENV: 'test', PORT: '4989', HOST: '127.0.0.1', DATABASE_URL: databaseUrl,
  DATABASE_SSL_MODE: 'disable', SESSION_COOKIE_NAME: SESSION_COOKIE,
  COOKIE_SECURE: 'never', SESSION_TTL_DAYS: '30', LOG_LEVEL: 'silent',
});
const urlFor = (username: string, password: string) => {
  const url = new URL(db.dbUrl);
  url.username = username;
  url.password = password;
  return url.toString();
};

before(async () => {
  db = await startEmbeddedPostgres({
    dataDir: DB_DATA_DIR,
    port: DB_PORT, user: DB_USER, password: DB_PASSWORD, database: DB_NAME,
  });
  adminPool = createPool({ databaseUrl: db.dbUrl });
  await runMigrations(adminPool, MIGRATIONS_DIR);
  const dbaScript = await readFile(path.join(ROOT, 'scripts/security/operator-authorization-roles.sql'), 'utf8');
  await adminPool.query(dbaScript);
  await adminPool.query(`CREATE ROLE ${API_ROLE} LOGIN PASSWORD '${API_PASSWORD}'`);
  await adminPool.query(`CREATE ROLE ${ADMIN_ROLE} LOGIN PASSWORD '${ADMIN_PASSWORD}'`);
  await adminPool.query(`GRANT veltrixeye_operator_runtime TO ${API_ROLE}`);
  await adminPool.query(`GRANT veltrixeye_operator_permission_admin TO ${ADMIN_ROLE}`);
  await adminPool.query(`GRANT SELECT ON users, sessions TO ${API_ROLE}`);
  await adminPool.query(`GRANT UPDATE (last_seen_at) ON sessions TO ${API_ROLE}`);
  await adminPool.query(`GRANT SELECT ON execution_provider_intents, execution_provider_mutation_reservations, execution_provider_mutation_events, execution_provider_bridge_capabilities, execution_provider_resolutions TO veltrixeye_operator_runtime`);
  await adminPool.query(`GRANT UPDATE ON execution_provider_intents, execution_provider_mutation_reservations TO veltrixeye_operator_runtime`);
  await adminPool.query(`GRANT INSERT ON execution_provider_mutation_events, execution_provider_resolutions, execution_provider_receipts TO veltrixeye_operator_runtime`);
  const adminActor = await new UserService(adminPool).create({
    email: `named-db-operator-${randomBytes(8).toString('hex')}@example.test`,
    passwordHash: 'not-used-by-this-test',
    name: 'Named database operator',
  });
  adminActorUserId = adminActor.id;
  await adminPool.query(
    'INSERT INTO operator_authorization_admin_principals(principal_name, user_id, reason) VALUES ($1, $2, $3)',
    [ADMIN_ROLE, adminActorUserId, 'named test administrator identity binding'],
  );
  apiPool = createPool({ databaseUrl: urlFor(API_ROLE, API_PASSWORD) });
  config = loadConfig(env(urlFor(API_ROLE, API_PASSWORD)) as NodeJS.ProcessEnv);
  ctx = createAppContext(apiPool, config);
  app = await buildApp(config, ctx);
  const requireResolveOperator = createOperatorAuth(config, ctx, 'execution.reconciliation.resolve');
  app.get('/test/operator-resolution', async (req, reply) => {
    if (!await requireResolveOperator(req, reply)) return;
    const operator = req as OperatorAuthenticatedRequest;
    return { operatorUserId: operator.operatorAuthorization.userId,
      permission: operator.operatorAuthorization.permission };
  });
  await app.ready();
}, { timeout: 240_000 });

after(async () => {
  await app?.close();
  await apiPool?.end();
  await adminPool?.end();
  await db?.stop();
  await rm(DB_DATA_DIR, { recursive: true, force: true });
});

async function createIdentity(plan: 'free' | 'pro' | 'premium' = 'free') {
  const user = await new UserService(adminPool).create({
    email: `operator-${randomBytes(8).toString('hex')}@example.test`,
    passwordHash: 'not-used-by-this-test',
    name: 'Operator authorization test',
  });
  if (plan !== 'free') await adminPool.query('UPDATE users SET plan = $2 WHERE id = $1', [user.id, plan]);
  const session = await new SessionService(adminPool).create(user.id, { ip: '127.0.0.1', userAgent: 'operator-auth-test' });
  return { user, session, cookie: `${SESSION_COOKIE}=${session.token}` };
}

async function asOperatorAdmin<T>(run: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await adminPool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL SESSION AUTHORIZATION ${ADMIN_ROLE}`);
    const result = await run(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function grant(userId: string, permission = 'execution.reconciliation.resolve') {
  return asOperatorAdmin(async (client) => client.query(
    'SELECT operator_grant_permission($1::uuid, $2, NULL, $3)',
    [userId, permission, 'approved by separate database operator for test'],
  ));
}

async function revoke(userId: string, permission = 'execution.reconciliation.resolve') {
  return asOperatorAdmin(async (client) => client.query(
    'SELECT operator_revoke_permission($1::uuid, $2, $3)',
    [userId, permission, 'operator authorization test revocation'],
  ));
}

async function seedUncertainMT5Intent() {
  const owner = await new UserService(adminPool).create({
    email: `operator-target-${randomBytes(8).toString('hex')}@example.test`, passwordHash: 'unused', name: 'MT5 target',
  });
  const profileId = randomUUID();
  await adminPool.query(
    `INSERT INTO execution_profiles(id,user_id,mode,environment,provider_slug,account_ref,broker_server,enabled,connection_status)
     VALUES($1,$2,'demo','demo','mt5','demo-123','Exness-MT5Trial',true,'unavailable')`, [profileId, owner.id],
  );
  const clientOrderId = `ve-${randomBytes(12).toString('hex')}`;
  const idempotencyKey = randomBytes(32).toString('hex');
  const authorizationId = `b1-${randomBytes(12).toString('hex')}`;
  const ledger = new ProviderMutationLedger(adminPool);
  const prepared = await ledger.prepareSubmit({ userId: owner.id, executionProfileId: profileId,
    clientOrderId, idempotencyKey,
    canonicalRequest: { clientOrderId, idempotencyKey, symbol: 'EURUSD', side: 'buy', quantity: 0.01,
      orderType: 'market', stopLossPrice: 1.05, takeProfitPrice: 1.08, authorizationId },
    providerSlug: 'mt5', environment: 'demo', accountRef: 'demo-123',
    brokerServerRef: 'Exness-MT5Trial', brokerIdentity: 'Exness', authorizationId,
    symbol: 'EURUSD', direction: 'long', monetaryRisk: '10' });
  assert.equal(prepared.kind, 'authorized');
  const capabilityJti = randomUUID();
  const bridgeRequestHash = createHash('sha256').update(randomUUID()).digest('hex');
  await ledger.recordMT5BridgeCapabilityIssued({ accountRef: 'demo-123', broker: 'Exness', server: 'Exness-MT5Trial',
    gate9IntentId: prepared.barrier.intentId, gate9RequestHash: prepared.barrier.requestHash,
    authorizationId, capabilityJti, bridgeRequestHash, clientOrderId, idempotencyKey,
    brokerSymbol: 'EURUSDm', side: 'buy', requestedVolume: 0.01 });
  const receipt = { mutation: 'submit' as const, outcome: 'accepted' as const, outcomeUnknown: false,
    evidence: 'provider_response_verified' as const, condition: null, clientOrderId, idempotencyKey,
    providerTicket: `ticket-${randomBytes(4).toString('hex')}`, providerStatus: 'partial',
    filledVolume: 0.004, averagePrice: 1.1012, symbol: 'EURUSDm', volume: 0.01, timeMs: Date.now() };
  const receiptHash = createHash('sha256').update(canonicalBridgeJson(receipt), 'utf8').digest('hex');
  const signerSecret = 'unit-test-api-bridge-key-32-bytes-minimum';
  const signer = new MT5BridgeCapabilitySigner({ secret: signerSecret, accountRef: 'demo-123', broker: 'Exness', server: 'Exness-MT5Trial' });
  const identityBinding = createHmac('sha256', signerSecret)
    .update('veltrixeye.mt5-bridge:receipt-identity:v1:', 'utf8')
    .update(canonicalBridgeJson({ accountRef: 'demo-123', broker: 'Exness', server: 'Exness-MT5Trial',
      gate9IntentId: prepared.barrier.intentId, gate9RequestHash: prepared.barrier.requestHash,
      clientOrderId, idempotencyKey, authorizationId, capabilityJti, bridgeRequestHash, receiptHash }), 'utf8').digest('hex');
  assert.equal(signer.verifyReceiptIdentityBinding({ accountRef: 'demo-123', broker: 'Exness', server: 'Exness-MT5Trial',
    gate9IntentId: prepared.barrier.intentId, gate9RequestHash: prepared.barrier.requestHash,
    clientOrderId, idempotencyKey, authorizationId, capabilityJti, bridgeRequestHash, receiptHash }, identityBinding), true);
  return { intentId: prepared.barrier.intentId, clientOrderId,
    lookup: { accountRef: 'demo-123', broker: 'Exness', server: 'Exness-MT5Trial', idempotencyKey,
      gate9IntentId: prepared.barrier.intentId, authorizationId, capabilityJti,
      gate9RequestHash: prepared.barrier.requestHash, bridgeRequestHash, identityBinding, receipt } };
}

describe('operator authorization foundation (real PostgreSQL)', () => {
  test('ordinary users and premium/admin-like users have no implicit operator authority', async () => {
    const ordinary = await createIdentity('free');
    const premium = await createIdentity('premium');
    const ordinaryResponse = await app.inject({ method: 'GET', url: '/test/operator-resolution', headers: { cookie: ordinary.cookie } });
    const premiumResponse = await app.inject({ method: 'GET', url: '/test/operator-resolution', headers: { cookie: premium.cookie } });
    assert.equal(ordinaryResponse.statusCode, 403);
    assert.equal(premiumResponse.statusCode, 403, 'subscription plan is not an administrator or operator role');
    assert.equal((await app.inject({ method: 'GET', url: '/test/operator-resolution' })).statusCode, 401);

    const denied = await adminPool.query<{ actor_user_id: string; decision: string; permission: string }>(
      `SELECT actor_user_id, decision, permission FROM operator_authorization_audit_events
        WHERE actor_user_id = ANY($1::uuid[]) ORDER BY id`, [[ordinary.user.id, premium.user.id]],
    );
    assert.deepEqual(denied.rows.map((row) => row.decision), ['denied', 'denied']);
    assert.ok(denied.rows.every((row) => row.permission === 'execution.reconciliation.resolve'));
  });

  test('a DBA-granted operator permission is tied to the authenticated user and audited', async () => {
    const operator = await createIdentity();
    await grant(operator.user.id);
    const response = await app.inject({ method: 'GET',
      url: `/test/operator-resolution?actorUserId=${adminActorUserId}&role=administrator&permission=execution.reconciliation.read`,
      headers: { cookie: operator.cookie } });
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(response.json(), {
      operatorUserId: operator.user.id,
      permission: 'execution.reconciliation.resolve',
    });
    const event = await adminPool.query<{ actor_user_id: string; session_id: string; decision: string; resource_type: string }>(
      `SELECT actor_user_id, session_id, decision, resource_type FROM operator_authorization_audit_events
        WHERE actor_user_id = $1 ORDER BY id DESC LIMIT 1`, [operator.user.id],
    );
    assert.equal(event.rows[0]?.actor_user_id, operator.user.id);
    assert.equal(event.rows[0]?.session_id, operator.session.record.id);
    assert.equal(event.rows[0]?.decision, 'allowed');
    assert.equal(event.rows[0]?.resource_type, 'test.operator-resolution');
  });

  test('database derives the audited subject from the cookie token, not a caller-supplied user ID', async () => {
    const operator = await createIdentity();
    const ordinary = await createIdentity();
    await grant(operator.user.id);
    const { rows } = await apiPool.query<{ allowed: boolean }>(
      `SELECT operator_authorize_request($1::text, $2::text, $3::text, NULL, NULL, NULL) AS allowed`,
      [ordinary.session.token, 'execution.reconciliation.resolve', 'test.direct-call'],
    );
    assert.equal(rows[0]?.allowed, false);
    const event = await adminPool.query<{ actor_user_id: string; decision: string }>(
      `SELECT actor_user_id, decision FROM operator_authorization_audit_events
        WHERE resource_type = 'test.direct-call' ORDER BY id DESC LIMIT 1`,
    );
    assert.equal(event.rows[0]?.actor_user_id, ordinary.user.id);
    assert.equal(event.rows[0]?.decision, 'denied');
  });

  test('revocation takes effect on the next request, without cached permissions', async () => {
    const operator = await createIdentity();
    await grant(operator.user.id);
    assert.equal((await app.inject({ method: 'GET', url: '/test/operator-resolution', headers: { cookie: operator.cookie } })).statusCode, 200);
    await revoke(operator.user.id);
    assert.equal((await app.inject({ method: 'GET', url: '/test/operator-resolution', headers: { cookie: operator.cookie } })).statusCode, 403);
    const events = await adminPool.query<{ event: string; actor_principal: string }>(
      `SELECT event, actor_principal FROM operator_permission_events WHERE subject_user_id = $1 ORDER BY id`, [operator.user.id],
    );
    assert.deepEqual(events.rows.map((row) => row.event), ['granted', 'revoked']);
    assert.ok(events.rows.every((row) => row.actor_principal === ADMIN_ROLE));
  });

  test('concurrent revocation serializes with a transaction-scoped authorization decision', async () => {
    const operator = await createIdentity();
    await grant(operator.user.id);
    const client = await apiPool.connect();
    let revokeFinished = false;
    try {
      await client.query('BEGIN');
      const allowed = await client.query<{ allowed: boolean }>(
        `SELECT operator_authorize_request($1::text, $2::text, $3::text, NULL, NULL, NULL) AS allowed`,
        [operator.session.token, 'execution.reconciliation.resolve', 'test.serialized-revocation'],
      );
      assert.equal(allowed.rows[0]?.allowed, true);
      const revokePending = revoke(operator.user.id).then(() => { revokeFinished = true; });
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(revokeFinished, false, 'revocation waits behind the active authorized transaction');
      await client.query('COMMIT');
      await revokePending;
    } finally {
      await client.query('ROLLBACK').catch(() => {});
      client.release();
    }
    const afterRevocation = await apiPool.query<{ allowed: boolean }>(
      `SELECT operator_authorize_request($1::text, $2::text, $3::text, NULL, NULL, NULL) AS allowed`,
      [operator.session.token, 'execution.reconciliation.resolve', 'test.after-serialized-revocation'],
    );
    assert.equal(afterRevocation.rows[0]?.allowed, false);
  });

  test('expired sessions fail at the existing session boundary before operator authorization', async () => {
    const operator = await createIdentity();
    await grant(operator.user.id);
    await adminPool.query('UPDATE sessions SET expires_at = now() - interval \'1 second\' WHERE id = $1', [operator.session.record.id]);
    const response = await app.inject({ method: 'GET', url: '/test/operator-resolution', headers: { cookie: operator.cookie } });
    assert.equal(response.statusCode, 401);
    const audit = await adminPool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM operator_authorization_audit_events WHERE actor_user_id = $1', [operator.user.id],
    );
    assert.equal(audit.rows[0]?.n, 0, 'expired session never reaches the HTTP operator check');
    const databaseDecision = await apiPool.query<{ allowed: boolean }>(
      `SELECT operator_authorize_request($1::text, $2::text, $3::text, NULL, NULL, NULL) AS allowed`,
      [operator.session.token, 'execution.reconciliation.resolve', 'test.expired-session'],
    );
    assert.equal(databaseDecision.rows[0]?.allowed, false, 'database revalidation catches expiry even if middleware was bypassed or raced');
    const deniedEvent = await adminPool.query<{ denial_reason: string }>(
      `SELECT denial_reason FROM operator_authorization_audit_events
        WHERE actor_user_id = $1 ORDER BY id DESC LIMIT 1`, [operator.user.id],
    );
    assert.equal(deniedEvent.rows[0]?.denial_reason, 'session_invalid');
  });

  test('a mapped human administrator cannot grant themselves operator permission', async () => {
    await assert.rejects(grant(adminActorUserId),
      (error: unknown) => (error as { code?: string }).code === '42501');
    const selfGrant = await adminPool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM operator_permission_events WHERE subject_user_id = $1', [adminActorUserId],
    );
    assert.equal(selfGrant.rows[0]?.n, 0);
  });

  test('permission-administrator database principals cannot impersonate runtime operators', async () => {
    await assert.rejects(asOperatorAdmin((client) => client.query(
      `SELECT operator_authorize_request($1::text, $2::text, $3::text, NULL, NULL, NULL)`,
      [randomBytes(32).toString('hex'), 'execution.reconciliation.resolve', 'test.operator'],
    )), (error: unknown) => (error as { code?: string }).code === '42501');
  });

  test('ordinary application database credentials cannot grant, revoke or edit immutable authorization records', async () => {
    const user = await createIdentity();
    await assert.rejects(apiPool.query(
      'SELECT operator_grant_permission($1::uuid, $2, NULL, $3)',
      [user.user.id, 'execution.reconciliation.resolve', 'self-grant attempt'],
    ), (error: unknown) => (error as { code?: string }).code === '42501');
    await assert.rejects(apiPool.query('UPDATE operator_permission_events SET event = \'granted\''),
      (error: unknown) => (error as { code?: string }).code === '42501');
    await assert.rejects(apiPool.query('DELETE FROM operator_authorization_audit_events'),
      (error: unknown) => (error as { code?: string }).code === '42501');
    assert.equal((await app.inject({ method: 'POST', url: '/test/operator-resolution', payload: {
      actorUserId: user.user.id, permission: 'execution.reconciliation.resolve', role: 'operator',
    } })).statusCode, 404, 'there is no HTTP privilege-grant endpoint');
  });

  test('operator MT5 resolution route ignores spoofed authority/evidence and atomically uses the bridge receipt', async () => {
    const ordinary = await createIdentity('premium');
    const operator = await createIdentity();
    await grant(operator.user.id);
    const denied = await app.inject({ method: 'POST',
      url: `/api/execution/reconciliation/provider-intents/${randomUUID()}/resolve`, headers: { cookie: ordinary.cookie } });
    assert.equal(denied.statusCode, 403);

    const seeded = await seedUncertainMT5Intent();
    let lookupCalls = 0;
    const originalLookup = ctx.execution.lookupMT5SubmitReceipt;
    ctx.execution.lookupMT5SubmitReceipt = async (clientOrderId) => {
      lookupCalls += 1;
      assert.equal(clientOrderId, seeded.clientOrderId);
      return seeded.lookup;
    };
    try {
      const spoofed = await app.inject({ method: 'POST',
        url: `/api/execution/reconciliation/provider-intents/${seeded.intentId}/resolve`,
        headers: { cookie: operator.cookie }, payload: { actorUserId: adminActorUserId,
          resolution: 'provider_rejected', evidence: 'operator_resolution', providerTicket: 'caller-ticket' } });
      assert.equal(spoofed.statusCode, 400);
      assert.equal(lookupCalls, 0, 'caller evidence is refused before any bridge lookup');

      const response = await app.inject({ method: 'POST',
        url: `/api/execution/reconciliation/provider-intents/${seeded.intentId}/resolve`, headers: { cookie: operator.cookie } });
      assert.equal(response.statusCode, 200, response.body);
      assert.equal(response.json().outcome, 'accepted');
      assert.equal(response.json().filledVolume, 0.004);
      assert.equal(response.json().averagePrice, 1.1012);
      assert.equal(lookupCalls, 1);
      const audit = await adminPool.query<{ actor_user_id: string; session_id: string; action: string }>(
        `SELECT actor_user_id, session_id, action FROM execution_provider_operator_reconciliation_audit WHERE intent_id=$1`,
        [seeded.intentId]);
      assert.deepEqual(audit.rows[0], { actor_user_id: operator.user.id, session_id: operator.session.record.id, action: 'resolved' });
      const repeat = await app.inject({ method: 'POST',
        url: `/api/execution/reconciliation/provider-intents/${seeded.intentId}/resolve`, headers: { cookie: operator.cookie } });
      assert.equal(repeat.statusCode, 200);
      assert.equal(repeat.json().status, 'already_resolved');
      const count = await adminPool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM execution_provider_operator_reconciliation_audit WHERE intent_id=$1`, [seeded.intentId]);
      assert.equal(count.rows[0]?.n, 1);
    } finally {
      ctx.execution.lookupMT5SubmitReceipt = originalLookup;
    }
  });

  test('operator route keeps the intent unresolved when the trusted bridge has no receipt', async () => {
    const operator = await createIdentity();
    await grant(operator.user.id);
    const seeded = await seedUncertainMT5Intent();
    const originalLookup = ctx.execution.lookupMT5SubmitReceipt;
    ctx.execution.lookupMT5SubmitReceipt = async () => null;
    try {
      const response = await app.inject({ method: 'POST',
        url: `/api/execution/reconciliation/provider-intents/${seeded.intentId}/resolve`, headers: { cookie: operator.cookie } });
      assert.equal(response.statusCode, 409);
      const rows = await adminPool.query<{ status: string; evidence: number; resolution: number; audit: number }>(
        `SELECT i.status,
          (SELECT count(*)::int FROM execution_provider_operator_reconciliation_evidence WHERE intent_id=i.id) AS evidence,
          (SELECT count(*)::int FROM execution_provider_resolutions WHERE intent_id=i.id) AS resolution,
          (SELECT count(*)::int FROM execution_provider_operator_reconciliation_audit WHERE intent_id=i.id) AS audit
         FROM execution_provider_intents i WHERE i.id=$1`, [seeded.intentId]);
      assert.deepEqual(rows.rows[0], { status: 'submitting', evidence: 0, resolution: 0, audit: 0 });
    } finally {
      ctx.execution.lookupMT5SubmitReceipt = originalLookup;
    }
  });

  test('operator permission revoked during trusted bridge lookup is rechecked in the commit transaction', async () => {
    const operator = await createIdentity();
    await grant(operator.user.id);
    const seeded = await seedUncertainMT5Intent();
    const originalLookup = ctx.execution.lookupMT5SubmitReceipt;
    ctx.execution.lookupMT5SubmitReceipt = async () => {
      await revoke(operator.user.id);
      return seeded.lookup;
    };
    try {
      const response = await app.inject({ method: 'POST',
        url: `/api/execution/reconciliation/provider-intents/${seeded.intentId}/resolve`, headers: { cookie: operator.cookie } });
      assert.equal(response.statusCode, 403, response.body);
      const rows = await adminPool.query<{ status: string; evidence: number; resolution: number; audit: number }>(
        `SELECT i.status,
          (SELECT count(*)::int FROM execution_provider_operator_reconciliation_evidence WHERE intent_id=i.id) AS evidence,
          (SELECT count(*)::int FROM execution_provider_resolutions WHERE intent_id=i.id) AS resolution,
          (SELECT count(*)::int FROM execution_provider_operator_reconciliation_audit WHERE intent_id=i.id) AS audit
         FROM execution_provider_intents i WHERE i.id=$1`, [seeded.intentId]);
      assert.deepEqual(rows.rows[0], { status: 'submitting', evidence: 0, resolution: 0, audit: 0 });
    } finally {
      ctx.execution.lookupMT5SubmitReceipt = originalLookup;
    }
  });

  test('authorization fails closed when the server DB principal lacks the provisioned runtime role', async () => {
    const unprovisionedPool = createPool({ databaseUrl: db.dbUrl });
    try {
      const { rows } = await unprovisionedPool.query<{ allowed: boolean }>(
        `SELECT operator_authorize_request($1::text, $2::text, $3::text, NULL, NULL, $4) AS allowed`,
        [randomBytes(32).toString('hex'), 'execution.reconciliation.resolve', 'test.operator', 'no-session'],
      );
      assert.fail(`expected an unprovisioned principal to be refused, got ${JSON.stringify(rows)}`);
    } catch (error) {
      assert.equal((error as { code?: string }).code, '42501');
    } finally {
      await unprovisionedPool.end();
    }
  });

  test('API application restart recovers the same trusted receipt and idempotent database resolution', async () => {
    const operator = await createIdentity();
    await grant(operator.user.id);
    const seeded = await seedUncertainMT5Intent();
    const firstLookup = ctx.execution.lookupMT5SubmitReceipt;
    ctx.execution.lookupMT5SubmitReceipt = async () => seeded.lookup;
    const first = await app.inject({ method: 'POST',
      url: `/api/execution/reconciliation/provider-intents/${seeded.intentId}/resolve`, headers: { cookie: operator.cookie } });
    assert.equal(first.statusCode, 200, first.body);
    assert.equal(first.json().status, 'resolved');
    await app.close();

    ctx = createAppContext(apiPool, config);
    ctx.execution.lookupMT5SubmitReceipt = async () => seeded.lookup;
    app = await buildApp(config, ctx);
    await app.ready();
    const recovered = await app.inject({ method: 'POST',
      url: `/api/execution/reconciliation/provider-intents/${seeded.intentId}/resolve`, headers: { cookie: operator.cookie } });
    assert.equal(recovered.statusCode, 200, recovered.body);
    assert.equal(recovered.json().status, 'already_resolved');
    const counts = await adminPool.query<{ evidence: number; audit: number }>(
      `SELECT (SELECT count(*)::int FROM execution_provider_operator_reconciliation_evidence WHERE intent_id=$1) AS evidence,
              (SELECT count(*)::int FROM execution_provider_operator_reconciliation_audit WHERE intent_id=$1) AS audit`, [seeded.intentId]);
    assert.deepEqual(counts.rows[0], { evidence: 1, audit: 1 });
    ctx.execution.lookupMT5SubmitReceipt = firstLookup;
  });
});
