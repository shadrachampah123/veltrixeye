import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { containsForbiddenAuditKey } from '@veltrixeye/contracts';

export interface BridgeCapabilityBinding {
  readonly accountRef: string;
  readonly broker: string;
  readonly server: string;
  readonly authorizationId: string;
  readonly gate9IntentId: string;
  readonly gate9RequestHash: string;
}

export interface BridgeReceiptIdentityBinding {
  readonly accountRef: string;
  readonly broker: string;
  readonly server: string;
  readonly gate9IntentId: string;
  readonly gate9RequestHash: string;
  readonly clientOrderId: string;
  readonly idempotencyKey: string;
  readonly authorizationId: string;
  readonly capabilityJti: string;
  readonly bridgeRequestHash: string;
  /** SHA-256 of the exact canonical, sanitized durable receipt payload. */
  readonly receiptHash: string;
}

export interface BridgeCapabilityConfig {
  readonly secret: string | Buffer;
  readonly accountRef: string;
  readonly broker: string;
  readonly server: string;
  readonly ttlSeconds?: number;
  readonly maxAuthorizations?: number;
  readonly nowSeconds?: () => number;
  readonly randomId?: () => string;
}

export interface IssuedBridgeCapability {
  readonly token: string;
  readonly jti: string;
  readonly requestHash: string;
  readonly expiresAt: number;
}

const TOKEN_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const CLIENT_ORDER_ID = /^ve-(?:[0-9a-f]{24}|[0-9a-f]{20}-r[1-9][0-9]{0,8})$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HEX_64 = /^[0-9a-f]{64}$/;
const SUBMIT_BODY_KEYS = new Set(['protocolId', 'protocolVersion', 'accountBinding', 'idempotencyKey', 'clientOrderId', 'symbol', 'side', 'orderType', 'volume', 'price', 'stopLoss', 'takeProfit']);

/** Canonical UTF-8 JSON shared with the bridge: sorted keys, compact encoding, ASCII-only. */
export function canonicalBridgeJson(value: unknown): string {
  const visit = (input: unknown): unknown => {
    if (input === null || typeof input === 'string' || typeof input === 'boolean') return input;
    if (typeof input === 'number') {
      if (!Number.isFinite(input)) throw new Error('invalid capability payload');
      return Object.is(input, -0) ? 0 : input;
    }
    if (Array.isArray(input)) return input.map(visit);
    if (typeof input === 'object') {
      const record = input as Record<string, unknown>;
      const sorted: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      for (const key of Object.keys(record).sort()) sorted[key] = visit(record[key]);
      return sorted;
    }
    throw new Error('invalid capability payload');
  };
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid capability payload');
  if (containsForbiddenAuditKey(value)) throw new Error('capability payload contains a prohibited key');
  const json = JSON.stringify(visit(value));
  let ascii = '';
  for (let index = 0; index < json.length; index += 1) {
    const code = json.charCodeAt(index);
    ascii += code <= 0x7f ? json[index] : `\\u${code.toString(16).padStart(4, '0')}`;
  }
  return ascii;
}

/**
 * Server-only issuer for an exact, short-lived bridge submit capability.
 * It is constructed only by API composition; no route accepts or returns its key.
 * Gate 9 intent and B1 authorization identifiers must come from consumed,
 * server-owned boundaries, never from an HTTP request body.
 */
export class MT5BridgeCapabilitySigner {
  private readonly key: Buffer;
  private readonly ttlSeconds: number;
  private readonly maxAuthorizations: number;
  private readonly nowSeconds: () => number;
  private readonly randomId: () => string;
  private readonly issuedAuthorizationIds = new Map<string, number>();

  constructor(private readonly config: BridgeCapabilityConfig) {
    this.key = Buffer.isBuffer(config.secret) ? Buffer.from(config.secret) : Buffer.from(config.secret, 'utf8');
    this.ttlSeconds = config.ttlSeconds ?? 15;
    this.maxAuthorizations = config.maxAuthorizations ?? 10_000;
    this.nowSeconds = config.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
    this.randomId = config.randomId ?? randomUUID;
    if (this.key.length < 32 || !TOKEN_ID.test(config.accountRef)
      || !config.broker || config.broker.length > 128 || !/exness/i.test(config.broker)
      || !config.server || config.server.length > 128
      || !Number.isInteger(this.ttlSeconds) || this.ttlSeconds < 1 || this.ttlSeconds > 30
      || !Number.isInteger(this.maxAuthorizations) || this.maxAuthorizations < 1) {
      throw new Error('Invalid MT5 bridge capability signer configuration');
    }
  }

  issueSubmit(body: Readonly<Record<string, unknown>>, binding: BridgeCapabilityBinding): IssuedBridgeCapability {
    const authorizationId = binding?.authorizationId;
    const gate9IntentId = binding?.gate9IntentId;
    const gate9RequestHash = binding?.gate9RequestHash;
    const now = this.nowSeconds();
    for (const [id, expiresAt] of this.issuedAuthorizationIds) {
      if (expiresAt <= now) this.issuedAuthorizationIds.delete(id);
    }
    if (binding.accountRef !== this.config.accountRef || binding.broker !== this.config.broker
      || binding.server !== this.config.server
      || !TOKEN_ID.test(authorizationId) || !TOKEN_ID.test(gate9IntentId)
      || typeof gate9RequestHash !== 'string' || !HEX_64.test(gate9RequestHash)
      || authorizationId === gate9IntentId || this.issuedAuthorizationIds.has(authorizationId)
      || this.issuedAuthorizationIds.size >= this.maxAuthorizations) {
      throw new Error('MT5 bridge capability authorization refused');
    }
    const accountBinding = body.accountBinding as Record<string, unknown> | null;
    if (!accountBinding || typeof accountBinding !== 'object' || Array.isArray(accountBinding)
      || Object.keys(body).length !== SUBMIT_BODY_KEYS.size
      || Object.keys(body).some((key) => !SUBMIT_BODY_KEYS.has(key))
      || Object.keys(accountBinding).sort().join(',') !== 'accountRef,broker,environment,protocolId,protocolVersion,server'
      || accountBinding.protocolId !== 'veltrixeye.mt5-bridge'
      || accountBinding.protocolVersion !== '1.0.0'
      || accountBinding.accountRef !== this.config.accountRef
      || accountBinding.broker !== this.config.broker
      || accountBinding.server !== this.config.server
      || accountBinding.environment !== 'demo'
      || body.protocolId !== 'veltrixeye.mt5-bridge' || body.protocolVersion !== '1.0.0'
      || typeof body.idempotencyKey !== 'string' || !HEX_64.test(body.idempotencyKey)
      || typeof body.clientOrderId !== 'string' || !CLIENT_ORDER_ID.test(body.clientOrderId)
      || typeof body.symbol !== 'string' || !TOKEN_ID.test(body.symbol)
      || (body.side !== 'buy' && body.side !== 'sell') || body.orderType !== 'market'
      || typeof body.volume !== 'number' || !Number.isFinite(body.volume) || body.volume <= 0
      || body.price !== null
      || typeof body.stopLoss !== 'number' || !Number.isFinite(body.stopLoss) || body.stopLoss <= 0
      || typeof body.takeProfit !== 'number' || !Number.isFinite(body.takeProfit) || body.takeProfit <= 0) {
      throw new Error('MT5 bridge capability request binding refused');
    }

    let canonical: string;
    try { canonical = canonicalBridgeJson(body); }
    catch { throw new Error('MT5 bridge capability request binding refused'); }
    const requestHash = createHash('sha256').update(canonical, 'utf8').digest('hex');
    const issuedAt = this.nowSeconds();
    if (!Number.isSafeInteger(issuedAt) || issuedAt < 0) throw new Error('MT5 bridge capability clock is invalid');
    const expiresAt = issuedAt + this.ttlSeconds;
    const jti = this.randomId();
    if (!UUID.test(jti)) throw new Error('MT5 bridge capability nonce generation failed');
    const claims = {
      accountRef: this.config.accountRef,
      broker: this.config.broker,
      server: this.config.server,
      authorizationId,
      clientOrderId: body.clientOrderId,
      expiresAt,
      gate9IntentId,
      gate9RequestHash,
      idempotencyKey: body.idempotencyKey,
      jti,
      operation: 'submit',
      requestHash,
    };
    const encoded = Buffer.from(canonicalBridgeJson(claims), 'utf8').toString('base64url');
    const signature = createHmac('sha256', this.key).update(encoded, 'ascii').digest('hex');
    // Reserve synchronously only after all validations pass and before returning the token.
    this.issuedAuthorizationIds.set(authorizationId, expiresAt);
    return Object.freeze({ token: `${encoded}.${signature}`, jti, requestHash, expiresAt });
  }

  /**
   * Verify the bridge's durable journal commitment over the exact original
   * broker/account and Gate 9/capability identity. The domain separator keeps
   * this proof distinct from submit-capability signatures.
   */
  verifyReceiptIdentityBinding(binding: BridgeReceiptIdentityBinding, mac: string): boolean {
    if (!/^[0-9a-f]{64}$/.test(mac)) return false;
    let expected: Buffer;
    try {
      expected = createHmac('sha256', this.key)
        .update('veltrixeye.mt5-bridge:receipt-identity:v1:', 'utf8')
        .update(canonicalBridgeJson(binding), 'utf8')
        .digest();
    } catch {
      return false;
    }
    const provided = Buffer.from(mac, 'hex');
    return provided.length === expected.length && timingSafeEqual(expected, provided);
  }

  /** For tests/operations only; does not expose signing material. */
  get issuedCount(): number { return this.issuedAuthorizationIds.size; }
}
