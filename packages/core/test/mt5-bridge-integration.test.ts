import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';
import test from 'node:test';
import { MT5BridgeCapabilitySigner } from '../src/execution/mt5-bridge-capability.js';
import { MT5BridgeHttpTransport } from '../src/execution/mt5-bridge-client.js';
import { createPool, MIGRATIONS_DIR, ProviderMutationLedger, runMigrations, UserService } from '../src/index.js';
import { startEmbeddedPostgres } from '../../../scripts/db/embedded.mjs';

const fixture = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../services/mt5-bridge/test_server_fixture.py');
const testHmacSecret = 'local-integration-test-hmac-secret-32-bytes';

function openssl(args: string[]) {
  execFileSync('openssl', args, { stdio: 'ignore' });
}

function createCertificates(directory: string) {
  const caKey = path.join(directory, 'ca.key');
  const caCert = path.join(directory, 'ca.crt');
  const serverKey = path.join(directory, 'server.key');
  const serverCsr = path.join(directory, 'server.csr');
  const serverCert = path.join(directory, 'server.crt');
  const clientKey = path.join(directory, 'client.key');
  const clientCsr = path.join(directory, 'client.csr');
  const clientCert = path.join(directory, 'client.crt');
  openssl(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', caKey, '-out', caCert,
    '-days', '2', '-subj', '/CN=VeltrixEye Local Test CA', '-addext', 'basicConstraints=critical,CA:TRUE',
    '-addext', 'keyUsage=critical,keyCertSign,cRLSign']);
  openssl(['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', serverKey, '-out', serverCsr,
    '-subj', '/CN=127.0.0.1']);
  openssl(['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', clientKey, '-out', clientCsr,
    '-subj', '/CN=VeltrixEye API Test Client']);
  const serverExtensions = path.join(directory, 'server.ext');
  const clientExtensions = path.join(directory, 'client.ext');
  writeFileSync(serverExtensions, 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=IP:127.0.0.1\n');
  writeFileSync(clientExtensions, 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=clientAuth\n');
  openssl(['x509', '-req', '-in', serverCsr, '-CA', caCert, '-CAkey', caKey, '-CAcreateserial',
    '-out', serverCert, '-days', '2', '-extfile', serverExtensions]);
  openssl(['x509', '-req', '-in', clientCsr, '-CA', caCert, '-CAkey', caKey, '-CAcreateserial',
    '-out', clientCert, '-days', '2', '-extfile', clientExtensions]);
  return { caCert, serverKey, serverCert, clientKey, clientCert };
}

async function startMockBridge(directory: string, certificates: ReturnType<typeof createCertificates>) {
  const database = path.join(directory, 'bridge.sqlite3');
  const child = spawn('python3', [fixture, '--host', '127.0.0.1', '--port', '0', '--database', database,
    '--cert', certificates.serverCert, '--key', certificates.serverKey, '--client-ca', certificates.caCert,
    '--hmac-secret', testHmacSecret], { cwd: path.dirname(fixture), stdio: ['ignore', 'pipe', 'pipe'] });
  const lines = createInterface({ input: child.stdout });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-2000); });
  const port = await new Promise<number>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGTERM');
      reject(new Error('local mock bridge did not become ready in time'));
    }, 10_000);
    lines.on('line', (line) => {
      const match = /^READY ([0-9]+)$/.exec(line);
      if (!match || settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(Number(match[1]));
    });
    child.once('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.once('exit', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`local mock bridge exited during startup (${code ?? 'signal'}): ${stderr}`));
    });
  });
  return { child, lines, port };
}

test('API mTLS client and capability signer interoperate end-to-end with the isolated Python bridge mock', async () => {
  const issuedBindings: Array<{ gate9IntentId: string; authorizationId: string; capabilityJti: string; bridgeRequestHash: string; broker: string; server: string }> = [];
  const directory = mkdtempSync(path.join(tmpdir(), 'veltrixeye-mt5-e2e-'));
  const certificates = createCertificates(directory);
  const server = await startMockBridge(directory, certificates);
  const client = new MT5BridgeHttpTransport({
    baseUrl: `https://127.0.0.1:${server.port}`,
    ca: readFileSync(certificates.caCert),
    cert: readFileSync(certificates.clientCert),
    key: readFileSync(certificates.clientKey),
    accountRef: 'demo-123', broker: 'Fixture Broker', server: 'Fixture Demo Server',
    timeoutMs: 2_000, mutationsEnabled: true,
    capabilitySigner: new MT5BridgeCapabilitySigner({ secret: testHmacSecret, accountRef: 'demo-123',
      broker: 'Fixture Broker', server: 'Fixture Demo Server' }),
    onCapabilityIssued: async (binding) => { issuedBindings.push(binding); },
    verifySubmitReceipt: async () => {},
    symbols: new Map([['EURUSD', { brokerSymbol: 'EURUSDm', assetClass: 'forex' }]]),
  });
  try {
    assert.deepEqual(await client.health(), { configured: true, authenticated: true, connected: true, healthy: true });
    const result = await client.submitOrder({ clientOrderId: 've-0123456789abcdef01234567',
      idempotencyKey: 'c'.repeat(64), symbol: 'EURUSDm', side: 'buy', orderType: 'market',
      volume: 0.01, price: null, stopLoss: 1.05, takeProfit: 1.08 },
    { gate9IntentId: 'gate9-intent-123', gate9RequestHash: 'e'.repeat(64), authorizationId: 'b1-authorization-123' });
    assert.equal(result.ticket, 'mock-ticket-9');
    assert.equal(result.status, 'partial');
    assert.equal(result.filledVolume, 0.004);
    assert.equal(result.averagePrice, 1.1012);
    const issuedBinding = issuedBindings[0];
    assert.ok(issuedBinding);
    assert.equal(issuedBinding.gate9IntentId, 'gate9-intent-123');
    assert.equal(issuedBinding.authorizationId, 'b1-authorization-123');
    assert.equal(issuedBinding.broker, 'Fixture Broker');
    assert.equal(issuedBinding.server, 'Fixture Demo Server');
    assert.equal(issuedBinding.bridgeRequestHash, (await client.lookupSubmitReceipt('ve-0123456789abcdef01234567'))?.bridgeRequestHash);
    const receiptLookup = await client.lookupSubmitReceipt('ve-0123456789abcdef01234567');
    assert.ok(receiptLookup);
    assert.equal(receiptLookup.gate9IntentId, 'gate9-intent-123');
    assert.equal(receiptLookup.broker, 'Fixture Broker');
    assert.equal(receiptLookup.server, 'Fixture Demo Server');
    assert.equal(receiptLookup.gate9RequestHash, 'e'.repeat(64));
    assert.notEqual(receiptLookup.bridgeRequestHash, receiptLookup.gate9RequestHash);
    await assert.rejects(client.findOrderByClientId('ve-0123456789abcdef01234567', {
      gate9IntentId: 'gate9-intent-123', gate9RequestHash: 'f'.repeat(64), idempotencyKey: 'c'.repeat(64),
    }), /does not match the Gate 9 intent/);
    const recovered = await client.findOrderByClientId('ve-0123456789abcdef01234567', {
      gate9IntentId: 'gate9-intent-123', gate9RequestHash: 'e'.repeat(64), idempotencyKey: 'c'.repeat(64),
    });
    assert.ok(recovered);
    assert.equal(recovered.ticket, 'mock-ticket-9');
    assert.equal(recovered.status, 'partial');
    assert.equal(recovered.filledVolume, 0.004);
    assert.equal(recovered.averagePrice, 1.1012);
  } finally {
    client.close();
    server.child.kill('SIGTERM');
    await new Promise<void>((resolve) => server.child.once('exit', () => resolve()));
    server.lines.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('trusted bridge receipt resolves a real PostgreSQL Gate 9 intent after bridge and API-ledger restart', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'veltrixeye-mt5-reconcile-e2e-'));
  const dataDir = path.join(directory, 'postgres-data');
  const db = await startEmbeddedPostgres({ dataDir, port: 5497, user: 'test',
    password: randomBytes(16).toString('hex'), database: 've_mt5_reconcile_e2e' });
  const pool: pg.Pool = createPool({ databaseUrl: db.dbUrl });
  let bridge: Awaited<ReturnType<typeof startMockBridge>> | undefined;
  let transport: MT5BridgeHttpTransport | undefined;
  try {
    await runMigrations(pool, MIGRATIONS_DIR);
    const owner = await new UserService(pool).create({ email: `mt5-e2e-${randomBytes(8).toString('hex')}@example.test`,
      passwordHash: 'argon2id:test', name: 'MT5 integration owner' });
    const operator = await new UserService(pool).create({ email: `mt5-op-${randomBytes(8).toString('hex')}@example.test`,
      passwordHash: 'argon2id:test', name: 'MT5 integration operator' });
    const profileId = randomUUID();
    await pool.query(
      `INSERT INTO execution_profiles(id,user_id,mode,environment,provider_slug,account_ref,broker_server,enabled,connection_status)
       VALUES($1,$2,'demo','demo','mt5','demo-123','Fixture Demo Server',true,'unavailable')`, [profileId, owner.id],
    );
    const clientOrderId = `ve-${randomBytes(12).toString('hex')}`;
    const idempotencyKey = randomBytes(32).toString('hex');
    const authorizationId = `b1-${randomBytes(12).toString('hex')}`;
    const ledger = new ProviderMutationLedger(pool);
    const prepared = await ledger.prepareSubmit({ userId: owner.id, executionProfileId: profileId,
      clientOrderId, idempotencyKey,
      canonicalRequest: { clientOrderId, idempotencyKey, symbol: 'EURUSD', side: 'buy', quantity: 0.01,
        orderType: 'market', stopLossPrice: 1.05, takeProfitPrice: 1.08, authorizationId },
      providerSlug: 'mt5', environment: 'demo', accountRef: 'demo-123', brokerServerRef: 'Fixture Demo Server',
      brokerIdentity: 'Fixture Broker', authorizationId, symbol: 'EURUSD', direction: 'long', monetaryRisk: '10' });
    assert.equal(prepared.kind, 'authorized');

    const certificates = createCertificates(directory);
    bridge = await startMockBridge(directory, certificates);
    const capabilitySigner = new MT5BridgeCapabilitySigner({ secret: testHmacSecret,
      accountRef: 'demo-123', broker: 'Fixture Broker', server: 'Fixture Demo Server' });
    const makeTransport = (port: number, currentLedger: ProviderMutationLedger) => new MT5BridgeHttpTransport({
      baseUrl: `https://127.0.0.1:${port}`, ca: readFileSync(certificates.caCert),
      cert: readFileSync(certificates.clientCert), key: readFileSync(certificates.clientKey),
      accountRef: 'demo-123', broker: 'Fixture Broker', server: 'Fixture Demo Server', timeoutMs: 2_000,
      mutationsEnabled: true, capabilitySigner,
      onCapabilityIssued: (binding) => currentLedger.recordMT5BridgeCapabilityIssued(binding),
      verifySubmitReceipt: (lookup) => currentLedger.verifyMT5BridgeSubmitReceipt(lookup),
      symbols: new Map([['EURUSD', { brokerSymbol: 'EURUSDm', assetClass: 'forex' }]]),
    });
    transport = makeTransport(bridge.port, ledger);
    const submitted = await transport.submitOrder({ clientOrderId, idempotencyKey, symbol: 'EURUSDm',
      side: 'buy', orderType: 'market', volume: 0.01, price: null, stopLoss: 1.05, takeProfit: 1.08 },
    { gate9IntentId: prepared.barrier.intentId, gate9RequestHash: prepared.barrier.requestHash, authorizationId });
    assert.equal(submitted.status, 'partial');
    assert.equal(submitted.filledVolume, 0.004);

    // Recreate both long-lived components; SQLite and PostgreSQL are the only
    // authorities carried across this restart boundary.
    transport.close();
    transport = undefined;
    bridge.child.kill('SIGTERM');
    await new Promise<void>((resolve) => bridge!.child.once('exit', () => resolve()));
    bridge.lines.close();
    bridge = await startMockBridge(directory, certificates);
    const restartedLedger = new ProviderMutationLedger(pool);
    transport = makeTransport(bridge.port, restartedLedger);
    const lookup = await transport.lookupSubmitReceipt(clientOrderId);
    assert.ok(lookup);
    assert.equal(lookup.broker, 'Fixture Broker');
    assert.equal(lookup.server, 'Fixture Demo Server');
    assert.equal(lookup.gate9IntentId, prepared.barrier.intentId);
    assert.equal(lookup.receipt.providerStatus, 'partial');
    assert.equal(lookup.receipt.filledVolume, 0.004);
    assert.equal(lookup.receipt.averagePrice, 1.1012);

    const resolved = await restartedLedger.resolveMT5BridgeReceiptByOperator({
      intentId: prepared.barrier.intentId, operatorUserId: operator.id, operatorSessionId: randomUUID(),
      requestId: randomUUID(), receipt: lookup, authorizeInTransaction: async () => true,
    });
    assert.equal(resolved.status, 'resolved');
    assert.equal(resolved.outcome, 'accepted');
    assert.equal(resolved.filledVolume, 0.004);
    assert.equal(resolved.averagePrice, 1.1012);
    const evidence = await pool.query<{ broker_identity: string; server_identity: string; filled_volume: string; average_price: string }>(
      `SELECT broker_identity, server_identity, filled_volume::text, average_price::text
         FROM execution_provider_operator_reconciliation_evidence WHERE intent_id=$1`, [prepared.barrier.intentId],
    );
    assert.deepEqual(evidence.rows[0], { broker_identity: 'Fixture Broker', server_identity: 'Fixture Demo Server',
      filled_volume: '0.0040000000', average_price: '1.1012000000' });
  } finally {
    transport?.close();
    if (bridge) {
      bridge.child.kill('SIGTERM');
      await new Promise<void>((resolve) => bridge!.child.once('exit', () => resolve()));
      bridge.lines.close();
    }
    await pool.end();
    await db.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});

