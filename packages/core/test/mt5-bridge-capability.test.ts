import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { MT5BridgeCapabilitySigner, canonicalBridgeJson } from '../src/execution/mt5-bridge-capability.js';
import { bridgeRequestHash } from '../src/execution/mt5-bridge-client.js';

const body = () => ({
  protocolId: 'veltrixeye.mt5-bridge', protocolVersion: '1.0.0',
  accountBinding: { protocolId: 'veltrixeye.mt5-bridge', protocolVersion: '1.0.0', accountRef: 'demo-123', broker: 'Exness', server: 'Exness-MT5Trial', environment: 'demo' },
  idempotencyKey: 'a'.repeat(64), clientOrderId: 've-0123456789abcdef01234567',
  symbol: 'EURUSDm', side: 'buy', orderType: 'market', volume: 0.01,
  price: null, stopLoss: 1.05, takeProfit: 1.08,
});

const binding = { accountRef: 'demo-123', broker: 'Exness', server: 'Exness-MT5Trial', authorizationId: 'authorization-1', gate9IntentId: 'intent-1', gate9RequestHash: 'b'.repeat(64) };

test('MT5 bridge capability binds exact payload and authority claims, expires quickly, and cannot be issued twice per authorization', () => {
  let now = 1_800_000_000;
  let nonce = 0;
  const key = 'x'.repeat(48);
  const signer = new MT5BridgeCapabilitySigner({ secret: key, accountRef: 'demo-123', broker: 'Exness', server: 'Exness-MT5Trial', ttlSeconds: 10,
    nowSeconds: () => now, randomId: () => `00000000-0000-4000-8000-${String(++nonce).padStart(12, '0')}` });
  const request = body();
  const issued = signer.issueSubmit(request, binding);
  const [encoded, signature] = issued.token.split('.');
  assert.ok(encoded && signature);
  const expected = createHmac('sha256', key).update(encoded, 'ascii').digest('hex');
  assert.equal(signature, expected);
  const claims = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as Record<string, unknown>;
  assert.deepEqual(claims, {
    accountRef: 'demo-123', broker: 'Exness', server: 'Exness-MT5Trial', authorizationId: 'authorization-1',
    clientOrderId: request.clientOrderId, expiresAt: now + 10,
    gate9IntentId: 'intent-1', gate9RequestHash: binding.gate9RequestHash, idempotencyKey: request.idempotencyKey,
    jti: '00000000-0000-4000-8000-000000000001', operation: 'submit', requestHash: bridgeRequestHash(request),
  });
  assert.throws(() => signer.issueSubmit(request, binding), /authorization refused/);
  assert.notEqual(issued.requestHash, bridgeRequestHash({ ...request, volume: 0.02 }));
  assert.equal(signer.issuedCount, 1);
  now += 11;
  const next = signer.issueSubmit(request, binding);
  assert.equal(next.expiresAt, now + 10);
});

test('MT5 bridge capability refuses changed account authority, malformed identity, and forbidden payload fields', () => {
  const signer = new MT5BridgeCapabilitySigner({ secret: 'z'.repeat(48), accountRef: 'demo-123', broker: 'Exness', server: 'Exness-MT5Trial' });
  assert.throws(() => signer.issueSubmit(body(), { ...binding, accountRef: 'other-demo' }), /authorization refused/);
  assert.throws(() => signer.issueSubmit({ ...body(), idempotencyKey: 'not-a-hash' }, binding), /request binding refused/);
  assert.throws(() => signer.issueSubmit({ ...body(), accountBinding: { ...body().accountBinding, environment: 'live' } }, binding), /request binding refused/);
  assert.throws(() => signer.issueSubmit({ ...body(), accountBinding: { ...body().accountBinding, broker: 'OtherBroker' } }, binding), /request binding refused/);
  assert.throws(() => signer.issueSubmit({ ...body(), extra: 'not in the protocol' }, binding), /request binding refused/);
  assert.throws(() => signer.issueSubmit({ ...body(), password: 'must-not-be-signed' }, binding), /request binding refused/);
  assert.throws(() => canonicalBridgeJson({ password: 'must-not-be-signed' }), /prohibited key/);
  assert.equal(canonicalBridgeJson({ z: 1, a: 2 }), '{"a":2,"z":1}');
  assert.equal(canonicalBridgeJson({ text: 'café 😀' }), '{"text":"caf\\u00e9 \\ud83d\\ude00"}');
});
