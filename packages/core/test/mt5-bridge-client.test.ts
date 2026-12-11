import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import https from 'node:https';
import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http';
import type { TLSSocket } from 'node:tls';
import test from 'node:test';
import { canonicalBridgeJson, MT5BridgeCapabilitySigner } from '../src/execution/mt5-bridge-capability.js';
import { MT5BridgeHttpTransport } from '../src/execution/mt5-bridge-client.js';

function createTestCertificate() {
  const dir = mkdtempSync(path.join(tmpdir(), 'mt5-bridge-test-'));
  const keyPath = path.join(dir, 'test.key');
  const certPath = path.join(dir, 'test.crt');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath,
    '-out', certPath, '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1',
    '-addext', 'basicConstraints=critical,CA:TRUE'], { stdio: 'ignore' });
  return { dir, key: readFileSync(keyPath), cert: readFileSync(certPath) };
}

async function withServer(handler: RequestListener, run: (baseUrl: string, cert: Buffer, key: Buffer) => Promise<void>) {
  const material = createTestCertificate();
  const server = https.createServer({ key: material.key, cert: material.cert, ca: material.cert,
    requestCert: true, rejectUnauthorized: true }, handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  try { await run(`https://127.0.0.1:${address.port}`, material.cert, material.key); }
  finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    rmSync(material.dir, { recursive: true, force: true });
  }
}

const testSecret = 'test-only-secret-'.repeat(3);
const testIdentity = {
  accountRef: 'demo-123', broker: 'Exness', server: 'Exness-MT5Trial',
  gate9IntentId: 'intent-123', gate9RequestHash: 'd'.repeat(64),
  clientOrderId: 've-0123456789abcdef01234567', idempotencyKey: 'b'.repeat(64),
  authorizationId: 'authorization-123', capabilityJti: '00000000-0000-4000-8000-000000000001',
  bridgeRequestHash: 'a'.repeat(64),
};
function signedLookup(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const receipt = { mutation: 'submit', outcome: 'accepted', outcomeUnknown: false,
    evidence: 'provider_response_verified', condition: null, clientOrderId: testIdentity.clientOrderId,
    idempotencyKey: testIdentity.idempotencyKey, providerTicket: 'ticket-9', providerStatus: 'filled',
    filledVolume: 0.01, averagePrice: 1.1, symbol: 'EURUSDm', volume: 0.01, timeMs: 1_800_000_000_000 };
  const identityBinding = createHmac('sha256', testSecret)
    .update('veltrixeye.mt5-bridge:receipt-identity:v1:', 'utf8')
    .update(canonicalBridgeJson({ ...testIdentity, receiptHash: createHash('sha256').update(canonicalBridgeJson(receipt), 'utf8').digest('hex') }), 'utf8').digest('hex');
  return {
    accountRef: testIdentity.accountRef, broker: testIdentity.broker, server: testIdentity.server,
    idempotencyKey: testIdentity.idempotencyKey,
    gate9IntentId: testIdentity.gate9IntentId, gate9RequestHash: testIdentity.gate9RequestHash,
    authorizationId: testIdentity.authorizationId, capabilityJti: testIdentity.capabilityJti,
    bridgeRequestHash: testIdentity.bridgeRequestHash, identityBinding,
    receipt,
    ...overrides,
  };
}

function client(baseUrl: string, cert: Buffer, key: Buffer, timeoutMs = 1_000, persistCapability = true) {
  // This signer key is test-only and never reaches network configuration.
  return new MT5BridgeHttpTransport({ baseUrl, ca: cert, cert, key,
    accountRef: 'demo-123', broker: 'Exness', server: 'Exness-MT5Trial', timeoutMs,
    mutationsEnabled: true, capabilitySigner: new MT5BridgeCapabilitySigner({ secret: testSecret, accountRef: 'demo-123', broker: 'Exness', server: 'Exness-MT5Trial' }),
    ...(persistCapability ? { onCapabilityIssued: async () => {} } : {}),
    verifySubmitReceipt: async () => {},
    symbols: new Map([['EURUSD', { brokerSymbol: 'EURUSDm', assetClass: 'forex' }]]),
  });
}

test('MT5 submit fails closed before network I/O when durable capability persistence is unwired', async () => {
  let requestCount = 0;
  await withServer(() => { requestCount += 1; }, async (baseUrl, cert, key) => {
    const transport = client(baseUrl, cert, key, 1_000, false);
    try {
      await assert.rejects(() => transport.submitOrder({ clientOrderId: 've-0123456789abcdef01234567',
        idempotencyKey: 'b'.repeat(64), symbol: 'EURUSDm', side: 'buy', orderType: 'market',
        volume: 0.01, price: null, stopLoss: 1.05, takeProfit: 1.08 },
      { gate9IntentId: 'intent-123', gate9RequestHash: 'd'.repeat(64), authorizationId: 'authorization-123' }),
      /durable capability binding is not configured/);
      assert.equal(requestCount, 0, 'the bridge must never receive an unbound mutation');
    } finally { transport.close(); }
  });
});

test('MT5 bridge client performs verified mutual TLS and pins demo account identity', async () => {
  await withServer((req, res) => {
    assert.equal((req.socket as TLSSocket).authorized, true);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(req.url === '/v1/account'
      ? { login: 'demo-123', broker: 'Exness', server: 'Exness-MT5Trial', tradeMode: 'demo' }
      : { healthy: true, authenticated: true, connected: true,
        protocolId: 'veltrixeye.mt5-bridge', protocolVersion: '1.0.0', accountRef: 'demo-123',
        environment: 'demo', lastHeartbeatAt: new Date().toISOString() }));
  }, async (baseUrl, cert, key) => {
    const transport = client(baseUrl, cert, key);
    try {
      assert.deepEqual(await transport.health(), { configured: true, authenticated: true, connected: true, healthy: true });
    } finally { transport.close(); }
  });
});

test('MT5 bridge client verifies signed partial-fill result identity and preserves fill metadata', async () => {
  await withServer((req, res) => {
    assert.equal((req.socket as TLSSocket).authorized, true);
    assert.equal(req.method, 'POST');
    assert.ok(req.headers['x-veltrixeye-execution-permit']);
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const request = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { clientOrderId: string; idempotencyKey: string };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ mutation: 'submit', outcome: 'accepted', outcomeUnknown: false,
        evidence: 'provider_response_verified', condition: null, clientOrderId: request.clientOrderId,
        idempotencyKey: request.idempotencyKey, providerTicket: 'ticket-9', providerStatus: 'partial',
        filledVolume: 0.004, averagePrice: 1.1012 }));
    });
  }, async (baseUrl, cert, key) => {
    const transport = client(baseUrl, cert, key);
    try {
      const result = await transport.submitOrder({ clientOrderId: 've-0123456789abcdef01234567',
        idempotencyKey: 'b'.repeat(64), symbol: 'EURUSDm', side: 'buy', orderType: 'market',
        volume: 0.01, price: null, stopLoss: 1.05, takeProfit: 1.08 },
      { gate9IntentId: 'intent-123', gate9RequestHash: 'd'.repeat(64), authorizationId: 'authorization-123' });
      assert.equal(result.ticket, 'ticket-9');
      assert.equal(result.status, 'partial');
      assert.equal(result.filledVolume, 0.004);
      assert.equal(result.averagePrice, 1.1012);
    } finally { transport.close(); }
  });
});

test('MT5 bridge client treats post-submit HTTP 5xx as uncertain and never resends', async () => {
  let postCount = 0;
  await withServer((req, res) => {
    assert.equal((req.socket as TLSSocket).authorized, true);
    if (req.method === 'POST') {
      postCount += 1;
      req.resume();
      req.on('end', () => {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end('{"error":"internal_error"}');
      });
    }
  }, async (baseUrl, cert, key) => {
    const transport = client(baseUrl, cert, key);
    try {
      await assert.rejects(() => transport.submitOrder({ clientOrderId: 've-0123456789abcdef01234567',
        idempotencyKey: 'b'.repeat(64), symbol: 'EURUSDm', side: 'buy', orderType: 'market',
        volume: 0.01, price: null, stopLoss: 1.05, takeProfit: 1.08 },
      { gate9IntentId: 'intent-123', gate9RequestHash: 'd'.repeat(64), authorizationId: 'authorization-123' }),
      (error: unknown) => typeof error === 'object' && error !== null
        && (error as { category?: string }).category === 'uncertain'
        && (error as { uncertain?: boolean }).uncertain === true);
      assert.equal(postCount, 1);
    } finally { transport.close(); }
  });
});

test('MT5 bridge client refuses identity mismatch and treats submit timeout as uncertain without retry', async () => {
  await withServer((req, res) => {
    assert.equal((req.socket as TLSSocket).authorized, true);
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ healthy: true, authenticated: true, connected: true,
        protocolId: 'veltrixeye.mt5-bridge', protocolVersion: '1.0.0', accountRef: 'wrong-demo',
        environment: 'demo', lastHeartbeatAt: new Date().toISOString() }));
      return;
    }
    // Intentionally do not answer: once a submit has been sent the client must
    // classify this as uncertain, and must never retry it automatically.
  }, async (baseUrl, cert, key) => {
    const transport = client(baseUrl, cert, key, 250);
    try {
      await assert.rejects(() => transport.health(), /account identity did not match/);
      await assert.rejects(() => transport.submitOrder({ clientOrderId: 've-0123456789abcdef01234567',
        idempotencyKey: 'b'.repeat(64), symbol: 'EURUSDm', side: 'buy', orderType: 'market',
        volume: 0.01, price: null, stopLoss: 1.05, takeProfit: 1.08 },
      { gate9IntentId: 'intent-123', gate9RequestHash: 'd'.repeat(64), authorizationId: 'authorization-123' }),
      (error: unknown) => typeof error === 'object' && error !== null
        && (error as { category?: string }).category === 'uncertain'
        && (error as { uncertain?: boolean }).uncertain === true);
    } finally { transport.close(); }
  });
});

function serveLookup(payload: Record<string, unknown>) {
  return (req: IncomingMessage, res: ServerResponse) => {
    assert.equal((req.socket as TLSSocket).authorized, true);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  };
}

test('receipt lookup verifies broker/server HMAC identity and invokes the durable verifier on repeat reads', async () => {
  let verified = 0;
  await withServer(serveLookup(signedLookup()), async (baseUrl, cert, key) => {
    // Observe that trusted durable verification runs on every receipt lookup.
    const verifiedTransport = new MT5BridgeHttpTransport({ baseUrl, ca: cert, cert, key,
      accountRef: 'demo-123', broker: 'Exness', server: 'Exness-MT5Trial', timeoutMs: 1_000,
      mutationsEnabled: true, capabilitySigner: new MT5BridgeCapabilitySigner({ secret: testSecret,
        accountRef: 'demo-123', broker: 'Exness', server: 'Exness-MT5Trial' }),
      onCapabilityIssued: async () => {}, verifySubmitReceipt: async () => { verified += 1; },
      symbols: new Map([['EURUSD', { brokerSymbol: 'EURUSDm', assetClass: 'forex' }]]) });
    try {
      const first = await verifiedTransport.lookupSubmitReceipt(testIdentity.clientOrderId);
      const second = await verifiedTransport.lookupSubmitReceipt(testIdentity.clientOrderId);
      assert.equal(first?.broker, 'Exness');
      assert.equal(first?.server, 'Exness-MT5Trial');
      assert.deepEqual(second, first);
      assert.equal(verified, 2);
    } finally { verifiedTransport.close(); }
  });
});

test('receipt lookup rejects wrong broker, wrong server, missing identity, and altered journal proof', async (t) => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ['wrong broker', signedLookup({ broker: 'OtherBroker' })],
    ['wrong server', signedLookup({ server: 'OtherServer' })],
    ['missing broker', (() => { const row = signedLookup(); delete row.broker; return row; })()],
    ['missing server', (() => { const row = signedLookup(); delete row.server; return row; })()],
    ['altered journal proof', signedLookup({ identityBinding: '0'.repeat(64) })],
    ['inconsistent idempotency identity', signedLookup({ idempotencyKey: 'c'.repeat(64) })],
  ];
  for (const [name, payload] of cases) {
    await t.test(name, async () => {
      await withServer(serveLookup(payload), async (baseUrl, cert, key) => {
        const transport = client(baseUrl, cert, key);
        try { await assert.rejects(() => transport.lookupSubmitReceipt(testIdentity.clientOrderId)); }
        finally { transport.close(); }
      });
    });
  }
});

test('receipt lookup does not accept caller substitution parameters', async () => {
  let requestedPath = '';
  await withServer((req, res) => {
    requestedPath = req.url ?? '';
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end('{"error":"invalid_client_order_id"}');
  }, async (baseUrl, cert, key) => {
    const transport = client(baseUrl, cert, key);
    try {
      await assert.rejects(() => transport.lookupSubmitReceipt(`${testIdentity.clientOrderId}?broker=OtherBroker&server=OtherServer`));
      assert.match(requestedPath, /%3Fbroker%3DOtherBroker/);
      assert.doesNotMatch(requestedPath, /[?&](broker|server)=/);
    } finally { transport.close(); }
  });
});

test('receipt lookup fails closed when the database-backed verifier is not configured', async () => {
  await withServer(serveLookup(signedLookup()), async (baseUrl, cert, key) => {
    const transport = new MT5BridgeHttpTransport({ baseUrl, ca: cert, cert, key,
      accountRef: 'demo-123', broker: 'Exness', server: 'Exness-MT5Trial', timeoutMs: 1_000,
      mutationsEnabled: true, capabilitySigner: new MT5BridgeCapabilitySigner({ secret: testSecret,
        accountRef: 'demo-123', broker: 'Exness', server: 'Exness-MT5Trial' }),
      onCapabilityIssued: async () => {},
      symbols: new Map([['EURUSD', { brokerSymbol: 'EURUSDm', assetClass: 'forex' }]]) });
    try {
      await assert.rejects(() => transport.lookupSubmitReceipt(testIdentity.clientOrderId), /Trusted durable receipt verification is not configured/);
    } finally { transport.close(); }
  });
});
