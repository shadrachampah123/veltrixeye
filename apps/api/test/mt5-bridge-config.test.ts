import assert from 'node:assert/strict';
import test from 'node:test';
import { loadConfig } from '../src/config.js';

const base = { NODE_ENV: 'test', DATABASE_URL: 'postgres://test:test@127.0.0.1:5432/test' };
const requiredBridge = {
  MT5_BRIDGE_ENABLED: 'true',
  MT5_BRIDGE_URL: 'https://bridge.example.test',
  MT5_BRIDGE_CA_PEM: '-----BEGIN CERTIFICATE-----ca-----END CERTIFICATE-----',
  MT5_BRIDGE_CLIENT_CERT_PEM: '-----BEGIN CERTIFICATE-----cert-----END CERTIFICATE-----',
  MT5_BRIDGE_CLIENT_KEY_PEM: '-----BEGIN PRIVATE KEY-----key-----END PRIVATE KEY-----',
  MT5_BRIDGE_HMAC_KEY: 'x'.repeat(48),
  MT5_BRIDGE_ACCOUNT_REF: 'demo-123',
  MT5_BRIDGE_BROKER: 'Exness',
  MT5_BRIDGE_SERVER: 'Exness-MT5Trial',
  MT5_BRIDGE_SYMBOLS_JSON: JSON.stringify({ EURUSD: { brokerSymbol: 'EURUSDm', assetClass: 'forex' } }),
};

test('MT5 bridge config remains disabled by default and bridge submit is a separate pin', () => {
  const config = loadConfig(base as NodeJS.ProcessEnv);
  assert.equal(config.MT5_BRIDGE_ENABLED, false);
  assert.equal(config.MT5_BRIDGE_SUBMIT_ENABLED, false);
  assert.throws(() => loadConfig({ ...base, MT5_BRIDGE_SUBMIT_ENABLED: 'true' } as NodeJS.ProcessEnv), /requires MT5_BRIDGE_ENABLED/);
});

test('MT5 bridge opt-in requires HTTPS, complete TLS/account identity, HMAC, and strict symbol mapping', () => {
  assert.equal(loadConfig({ ...base, ...requiredBridge } as NodeJS.ProcessEnv).MT5_BRIDGE_ENABLED, true);
  for (const override of [
    { MT5_BRIDGE_URL: 'http://bridge.example.test' },
    { MT5_BRIDGE_CLIENT_KEY_PEM: '' },
    { MT5_BRIDGE_ACCOUNT_REF: '' },
    { MT5_BRIDGE_BROKER: 'OtherBroker' },
    { MT5_BRIDGE_HMAC_KEY: 'short' },
    { MT5_BRIDGE_SYMBOLS_JSON: '{"EURUSD":{"brokerSymbol":"EURUSDm","assetClass":"live"}}' },
    { MT5_BRIDGE_SYMBOLS_JSON: '{"EURUSD":{"brokerSymbol":"EURUSDm","assetClass":"forex","extra":true}}' },
  ]) {
    assert.throws(() => loadConfig({ ...base, ...requiredBridge, ...override } as NodeJS.ProcessEnv));
  }
});
