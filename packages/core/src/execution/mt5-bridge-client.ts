import { createHash, X509Certificate } from 'node:crypto';
import https from 'node:https';
import { createSecureContext } from 'node:tls';
import { URL } from 'node:url';
import { z } from 'zod';
import {
  ASSET_CLASSES,
  ExecutionProviderError,
  normalizeProviderOrderStatus,
  type AssetClass,
  type OrderType,
} from '@veltrixeye/contracts';
import type {
  MT5AccountSnapshot,
  MT5OrderRequest,
  MT5OrderSnapshot,
  MT5PositionSnapshot,
  MT5SymbolSnapshot,
  MT5Transport,
  MT5TransportHealth,
  MT5ExpectedMutationIdentity,
  MT5SubmitCapabilityContext,
} from './mt5.js';
import { canonicalBridgeJson, type BridgeReceiptIdentityBinding, type MT5BridgeCapabilitySigner } from './mt5-bridge-capability.js';

const token = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
const finite = z.number().finite();
const healthSchema = z.object({
  healthy: z.boolean(), authenticated: z.boolean(), connected: z.boolean(),
  protocolId: z.literal('veltrixeye.mt5-bridge'), protocolVersion: z.string().regex(/^1\.0\.(?:0|[1-9][0-9]{0,8})$/),
  accountRef: token, environment: z.literal('demo'), lastHeartbeatAt: z.string().datetime({ offset: true }),
}).strict();
const accountSchema = z.object({
  login: z.string().min(1).max(128), broker: z.string().min(1).max(128), server: z.string().min(1).max(128),
  currency: z.string().max(8).nullable().optional(), balance: finite.nullable().optional(),
  equity: finite.nullable().optional(), marginFree: finite.nullable().optional(), tradeMode: z.literal('demo'),
}).strict();
const symbolSchema = z.object({
  symbol: token, bid: finite.positive(), ask: finite.positive(), timestampMs: z.number().int().positive(),
  digits: z.number().int().min(0).max(12), tradeMode: z.enum(['open', 'closed', 'disabled', 'unknown']),
  volumeMin: finite.positive(), volumeMax: finite.positive(), volumeStep: finite.positive(),
  contractSize: finite.positive(), tickSize: finite.positive(), orderTypes: z.array(z.enum(['market', 'limit', 'stop', 'stop_limit'])).max(4),
}).strict();
const orderSchema = z.object({
  ticket: token, clientOrderId: z.string().regex(/^ve-(?:[0-9a-f]{24}|[0-9a-f]{20}-r[1-9][0-9]{0,8})$/).nullable(), symbol: token, status: z.string().min(1).max(32),
  volume: finite.nonnegative(), filledVolume: finite.nonnegative(), averagePrice: finite.nullable(), timeMs: z.number().int().min(0),
}).strict();
const positionSchema = z.object({
  ticket: token, symbol: token, side: z.enum(['buy', 'sell']), volume: finite.positive(), priceOpen: finite.positive(),
  stopLoss: finite.nullable(), takeProfit: finite.nullable(), profit: finite.nullable(),
  clientOrderId: z.string().regex(/^ve-(?:[0-9a-f]{24}|[0-9a-f]{20}-r[1-9][0-9]{0,8})$/).nullable(),
}).strict();
const submitResultSchema = z.object({
  mutation: z.literal('submit'), outcome: z.enum(['accepted', 'rejected', 'uncertain']), outcomeUnknown: z.boolean(),
  evidence: z.enum(['provider_response_verified']).nullable(), condition: z.string().max(128).nullable(),
  clientOrderId: z.string().regex(/^ve-(?:[0-9a-f]{24}|[0-9a-f]{20}-r[1-9][0-9]{0,8})$/).nullable(),
  idempotencyKey: z.string().regex(/^[0-9a-f]{64}$/), providerTicket: token.nullable(),
  providerStatus: z.string().min(1).max(32).nullable().optional(), filledVolume: finite.nonnegative().optional(), averagePrice: finite.positive().nullable().optional(),
  symbol: token.optional(), volume: finite.positive().optional(), timeMs: z.number().int().nonnegative().optional(),
}).strict();
const durableSubmitReceiptSchema = submitResultSchema.extend({
  symbol: token, volume: finite.positive(), timeMs: z.number().int().nonnegative(),
}).strict();
const mutationLookupSchema = z.object({
  accountRef: token, broker: z.string().min(1).max(128), server: z.string().min(1).max(128),
  idempotencyKey: z.string().regex(/^[0-9a-f]{64}$/),
  gate9IntentId: token, authorizationId: token,
  capabilityJti: z.string().uuid(),
  gate9RequestHash: z.string().regex(/^[0-9a-f]{64}$/),
  bridgeRequestHash: z.string().regex(/^[0-9a-f]{64}$/),
  identityBinding: z.string().regex(/^[0-9a-f]{64}$/),
  receipt: durableSubmitReceiptSchema,
}).strict();
export type MT5BridgeSubmitReceipt = z.infer<typeof durableSubmitReceiptSchema>;
export interface MT5BridgeSubmitReceiptLookup {
  readonly accountRef: string;
  readonly broker: string;
  readonly server: string;
  readonly idempotencyKey: string;
  readonly gate9IntentId: string;
  readonly authorizationId: string;
  readonly capabilityJti: string;
  readonly gate9RequestHash: string;
  readonly bridgeRequestHash: string;
  readonly identityBinding: string;
  readonly receipt: MT5BridgeSubmitReceipt;
}
const listOrdersSchema = z.object({ orders: z.array(orderSchema).max(20_000) }).strict();
const listPositionsSchema = z.object({ positions: z.array(positionSchema).max(20_000) }).strict();
const maxResponseBytes = 1_048_576;

export interface MT5BridgeCapabilityIssued {
  readonly accountRef: string;
  readonly broker: string;
  readonly server: string;
  readonly gate9IntentId: string;
  readonly gate9RequestHash: string;
  readonly authorizationId: string;
  readonly capabilityJti: string;
  readonly bridgeRequestHash: string;
  readonly clientOrderId: string;
  readonly idempotencyKey: string;
  readonly brokerSymbol: string;
  readonly side: 'buy' | 'sell';
  readonly requestedVolume: number;
}

export interface MT5BridgeClientConfig {
  readonly baseUrl: string;
  /** Trusted server CA PEM; TLS verification is mandatory. */
  readonly ca: string | Buffer;
  /** Client certificate/key used for mutual TLS. */
  readonly cert: string | Buffer;
  readonly key: string | Buffer;
  readonly accountRef: string;
  readonly broker: string;
  readonly server: string;
  readonly timeoutMs: number;
  readonly mutationsEnabled: boolean;
  readonly capabilitySigner: MT5BridgeCapabilitySigner;
  /** Must durably bind the one-shot capability to its Gate 9 reservation before any bridge request. */
  readonly onCapabilityIssued?: (capability: MT5BridgeCapabilityIssued) => Promise<void>;
  /** Required: accepts receipt evidence only after comparing it with durable Gate 9/capability rows. */
  readonly verifySubmitReceipt?: (lookup: MT5BridgeSubmitReceiptLookup) => Promise<void>;
  /** Explicit symbol lookup metadata; the bridge never infers canonical symbols. */
  readonly symbols: ReadonlyMap<string, { brokerSymbol: string; assetClass: AssetClass }>;
}

/** Narrow, sanitized HTTP error. Does not retain request/response payloads or TLS exception text. */
class BridgeClientFailure extends ExecutionProviderError {
  constructor(category: 'authentication' | 'timeout' | 'connection' | 'unavailable' | 'validation' | 'uncertain', message: string, uncertain = false, readonly httpStatus?: number) {
    super(category, message, { uncertain });
    this.name = 'BridgeClientFailure';
  }
}

function parseStrict<T>(schema: z.ZodType<T>, value: unknown, operation: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new BridgeClientFailure('validation', `MT5 bridge ${operation} response failed validation`);
  return parsed.data;
}

export class MT5BridgeHttpTransport implements MT5Transport {
  readonly configured = true;
  private readonly baseUrl: URL;
  private readonly agent: https.Agent;
  private readonly symbolsByBroker = new Map<string, { canonical: string; assetClass: AssetClass }>();

  constructor(private readonly config: MT5BridgeClientConfig) {
    let url: URL;
    try { url = new URL(config.baseUrl); }
    catch { throw new Error('Invalid MT5 bridge base URL'); }
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) {
      throw new Error('MT5 bridge URL must be an HTTPS origin without credentials, path, query or fragment');
    }
    const pem = (value: string | Buffer | undefined, header: string) => {
      if (!value) return false;
      const text = Buffer.isBuffer(value) ? value.toString('utf8') : value;
      return text.includes(`-----BEGIN ${header}-----`) && text.includes(`-----END ${header}-----`);
    };
    if (!Number.isInteger(config.timeoutMs) || config.timeoutMs < 250 || config.timeoutMs > 30_000
      || !token.safeParse(config.accountRef).success || !config.broker || config.broker.length > 128
      || !config.server || config.server.length > 128
      || !pem(config.ca, 'CERTIFICATE') || !pem(config.cert, 'CERTIFICATE')
      || !(pem(config.key, 'PRIVATE KEY') || pem(config.key, 'RSA PRIVATE KEY') || pem(config.key, 'EC PRIVATE KEY'))
      || !(config.mutationsEnabled === true || config.mutationsEnabled === false)) {
      throw new Error('Invalid MT5 bridge client configuration');
    }
    try {
      createSecureContext({ ca: config.ca, cert: config.cert, key: config.key, minVersion: 'TLSv1.2' });
      const certificate = new X509Certificate(config.cert);
      const now = Date.now();
      if (now < Date.parse(certificate.validFrom) || now > Date.parse(certificate.validTo)) throw new Error('invalid certificate validity');
    } catch {
      throw new Error('Invalid MT5 bridge TLS material');
    }
    this.baseUrl = url;
    for (const [canonical, entry] of config.symbols) {
      if (!/^[A-Z0-9][A-Z0-9._:-]{0,31}$/.test(canonical)
        || !entry || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,31}$/.test(entry.brokerSymbol)
        || !ASSET_CLASSES.includes(entry.assetClass) || this.symbolsByBroker.has(entry.brokerSymbol)) {
        throw new Error('Invalid MT5 bridge symbol map');
      }
      this.symbolsByBroker.set(entry.brokerSymbol, { canonical, assetClass: entry.assetClass });
    }
    this.agent = new https.Agent({
      ca: config.ca, cert: config.cert, key: config.key,
      rejectUnauthorized: true, minVersion: 'TLSv1.2', maxSockets: 8,
      keepAlive: true,
    });
  }

  private async request(method: string, path: string, body?: Record<string, unknown>, permit?: string): Promise<unknown> {
    const payload = body ? Buffer.from(canonicalBridgeJson(body), 'utf8') : undefined;
    return new Promise((resolve, reject) => {
      let settled = false;
      // eslint-disable-next-line prefer-const -- installed after request construction so it bounds the full request.
      let timer: NodeJS.Timeout | undefined;
      const finishError = (error: Error) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        reject(error);
      };
      const finishValue = (value: unknown) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve(value);
      };
      const req = https.request(new URL(path, this.baseUrl), {
        method, agent: this.agent, headers: {
          accept: 'application/json', ...(payload ? { 'content-type': 'application/json', 'content-length': String(payload.length) } : {}),
          ...(permit ? { 'x-veltrixeye-execution-permit': permit } : {}),
        },
      }, (res) => {
        const chunks: Buffer[] = [];
        let bytes = 0;
        res.on('data', (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > maxResponseBytes) {
            req.destroy(); finishError(new BridgeClientFailure(method === 'POST' ? 'uncertain' : 'validation',
              method === 'POST' ? 'MT5 bridge submit response is uncertain' : 'MT5 bridge response exceeded the size limit', method === 'POST'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('error', () => finishError(new BridgeClientFailure(method === 'POST' ? 'uncertain' : 'connection',
          method === 'POST' ? 'MT5 bridge submit response is uncertain' : 'MT5 bridge response could not be read', method === 'POST')));
        res.on('end', () => {
          if (settled) return;
          let decoded: unknown;
          try { decoded = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
          catch {
            finishError(new BridgeClientFailure(method === 'POST' ? 'uncertain' : 'validation',
              method === 'POST' ? 'MT5 bridge submit response is uncertain' : 'MT5 bridge returned invalid JSON', method === 'POST'));
            return;
          }
          const status = res.statusCode ?? 0;
          if (status === 202 && method === 'POST') { finishValue(decoded); return; }
          if (status < 200 || status >= 300) {
            if (method === 'POST' && (status === 408 || status >= 500)) {
              finishError(new BridgeClientFailure('uncertain', 'MT5 bridge submit response is uncertain', true, status));
              return;
            }
            const category = status === 401 || status === 403 ? 'authentication' : 'unavailable';
            finishError(new BridgeClientFailure(category, 'MT5 bridge refused the request', false, status));
            return;
          }
          finishValue(decoded);
        });
      });
      timer = setTimeout(() => {
        req.destroy();
        finishError(new BridgeClientFailure(method === 'POST' ? 'uncertain' : 'timeout',
          method === 'POST' ? 'MT5 bridge submit response is uncertain' : 'MT5 bridge request timed out', method === 'POST'));
      }, this.config.timeoutMs);
      req.setTimeout(this.config.timeoutMs, () => {
        req.destroy();
        finishError(new BridgeClientFailure(method === 'POST' ? 'uncertain' : 'timeout',
          method === 'POST' ? 'MT5 bridge submit response is uncertain' : 'MT5 bridge request timed out', method === 'POST'));
      });
      req.on('error', (error: NodeJS.ErrnoException) => {
        if (settled) return;
        if (error.code === 'ETIMEDOUT') finishError(new BridgeClientFailure(method === 'POST' ? 'uncertain' : 'timeout',
          method === 'POST' ? 'MT5 bridge submit response is uncertain' : 'MT5 bridge request timed out', method === 'POST'));
        else finishError(new BridgeClientFailure(method === 'POST' ? 'uncertain' : 'connection',
          method === 'POST' ? 'MT5 bridge submit response is uncertain' : 'MT5 bridge connection failed', method === 'POST'));
      });
      req.end(payload);
    });
  }

  async health(): Promise<MT5TransportHealth> {
    const raw = parseStrict(healthSchema, await this.request('GET', '/v1/health'), 'health');
    if (raw.accountRef !== this.config.accountRef || raw.environment !== 'demo') {
      throw new BridgeClientFailure('validation', 'MT5 bridge account identity did not match configuration');
    }
    // A green bridge heartbeat is not enough: pin the terminal's broker/server
    // identity before reporting healthy to the existing readiness gates.
    await this.account();
    const connected = raw.connected === true && raw.authenticated === true && raw.healthy === true;
    return { configured: true, authenticated: raw.authenticated, connected: raw.connected, healthy: connected,
      ...(connected ? {} : { reason: 'mt5_transport_reported_unhealthy' }) };
  }

  async account(): Promise<MT5AccountSnapshot> {
    const row = parseStrict(accountSchema, await this.request('GET', '/v1/account'), 'account');
    if (row.login !== this.config.accountRef || row.broker !== this.config.broker || row.server !== this.config.server || row.tradeMode !== 'demo') {
      throw new BridgeClientFailure('validation', 'MT5 bridge account identity did not match configuration');
    }
    return { login: row.login, broker: row.broker, server: row.server, currency: row.currency ?? undefined,
      balance: row.balance ?? undefined, equity: row.equity ?? undefined, marginFree: row.marginFree ?? undefined };
  }

  async symbol(symbol: string): Promise<MT5SymbolSnapshot | null> {
    const mapped = this.symbolsByBroker.get(symbol);
    if (!mapped) throw new BridgeClientFailure('validation', 'MT5 bridge symbol is not in the explicit server-side map');
    const raw = await this.request('GET', `/v1/symbols/${encodeURIComponent(symbol)}`).catch((error) => {
      if (error instanceof BridgeClientFailure && error.httpStatus === 404) return null;
      throw error;
    });
    const row = parseStrict(symbolSchema, raw, 'symbol');
    if (row.symbol !== symbol) throw new BridgeClientFailure('validation', 'MT5 bridge symbol identity mismatch');
    return { symbol: row.symbol, assetClass: mapped.assetClass, bid: row.bid, ask: row.ask, quoteTimestampMs: row.timestampMs,
      contractSize: row.contractSize, volumeMin: row.volumeMin, volumeMax: row.volumeMax, volumeStep: row.volumeStep,
      digits: row.digits, tickSize: row.tickSize, orderTypes: row.orderTypes as OrderType[], tradeMode: row.tradeMode };
  }

  async orders(): Promise<MT5OrderSnapshot[]> {
    const response = parseStrict(listOrdersSchema, await this.request('GET', '/v1/orders'), 'orders');
    return response.orders.map((row) => ({ ticket: row.ticket, clientOrderId: row.clientOrderId ?? undefined,
      symbol: row.symbol, status: row.status, volume: row.volume, filledVolume: row.filledVolume,
      averagePrice: row.averagePrice ?? undefined, timestampMs: row.timeMs }));
  }

  async lookupSubmitReceipt(clientOrderId: string): Promise<MT5BridgeSubmitReceiptLookup | null> {
    const raw = await this.request('GET', `/v1/mutations/${encodeURIComponent(clientOrderId)}`).catch((error) => {
      if (error instanceof BridgeClientFailure && error.httpStatus === 404) return null;
      throw error;
    });
    if (raw === null) return null;
    const lookup = parseStrict(mutationLookupSchema, raw, 'durable mutation lookup');
    if (lookup.accountRef !== this.config.accountRef || lookup.broker !== this.config.broker
      || lookup.server !== this.config.server || lookup.receipt.clientOrderId !== clientOrderId
      || lookup.idempotencyKey !== lookup.receipt.idempotencyKey
      || !lookup.receipt.idempotencyKey || !lookup.authorizationId || !lookup.capabilityJti) {
      throw new BridgeClientFailure('validation', 'MT5 bridge durable receipt identity did not match configuration');
    }
    const identity: BridgeReceiptIdentityBinding = {
      accountRef: lookup.accountRef,
      broker: lookup.broker,
      server: lookup.server,
      gate9IntentId: lookup.gate9IntentId,
      gate9RequestHash: lookup.gate9RequestHash,
      clientOrderId: lookup.receipt.clientOrderId,
      idempotencyKey: lookup.receipt.idempotencyKey,
      authorizationId: lookup.authorizationId,
      capabilityJti: lookup.capabilityJti,
      bridgeRequestHash: lookup.bridgeRequestHash,
      receiptHash: createHash('sha256').update(canonicalBridgeJson(lookup.receipt), 'utf8').digest('hex'),
    };
    if (!this.config.capabilitySigner.verifyReceiptIdentityBinding(identity, lookup.identityBinding)) {
      throw new BridgeClientFailure('validation', 'MT5 bridge durable receipt identity proof is invalid');
    }
    if (!this.config.verifySubmitReceipt) {
      throw new BridgeClientFailure('unavailable', 'Trusted durable receipt verification is not configured');
    }
    await this.config.verifySubmitReceipt(lookup);
    return lookup;
  }

  async findOrderByClientId(clientOrderId: string, expectedIdentity?: MT5ExpectedMutationIdentity): Promise<MT5OrderSnapshot | null> {
    const lookup = await this.lookupSubmitReceipt(clientOrderId);
    if (lookup) {
      const receipt = lookup.receipt;
      if (expectedIdentity && (lookup.gate9IntentId !== expectedIdentity.gate9IntentId
        || lookup.gate9RequestHash !== expectedIdentity.gate9RequestHash
        || receipt.idempotencyKey !== expectedIdentity.idempotencyKey)) {
        throw new BridgeClientFailure('uncertain', 'MT5 durable receipt does not match the Gate 9 intent; reconciliation is required', true);
      }
      if (receipt.outcome === 'uncertain' || receipt.outcomeUnknown) {
        throw new BridgeClientFailure('uncertain', 'MT5 bridge mutation remains unresolved; reconciliation is required', true);
      }
      if (receipt.outcome === 'rejected') {
        if (expectedIdentity) throw new BridgeClientFailure('unavailable', 'The prior Gate 9 mutation was rejected; a new authorized identity is required');
        return null;
      }
      const normalized = normalizeProviderOrderStatus(receipt.providerStatus);
      if (receipt.evidence !== 'provider_response_verified' || !receipt.providerTicket
        || normalized.statusUncertain || normalized.status === 'rejected'
        || receipt.filledVolume === undefined || receipt.filledVolume > receipt.volume) {
        throw new BridgeClientFailure('uncertain', 'MT5 bridge durable receipt is inconsistent; reconciliation is required', true);
      }
      return { ticket: receipt.providerTicket, clientOrderId, symbol: receipt.symbol,
        status: receipt.providerStatus!, volume: receipt.volume, filledVolume: receipt.filledVolume,
        averagePrice: receipt.averagePrice ?? undefined, timestampMs: receipt.timeMs };
    }
    const existing = (await this.orders()).find((row) => row.clientOrderId === clientOrderId);
    if (existing) {
      if (expectedIdentity) throw new BridgeClientFailure('uncertain', 'MT5 order exists without a matching durable Gate 9 receipt', true);
      return existing;
    }
    const position = (await this.positions()).find((row) => row.clientOrderId === clientOrderId);
    if (position) {
      // A position ticket is not necessarily the originating order ticket. Do
      // not fabricate a mapping; block further submission pending reconciliation.
      throw new BridgeClientFailure('uncertain', 'MT5 client order identity exists as a position; reconciliation is required', true);
    }
    return null;
  }

  async order(ticket: string): Promise<MT5OrderSnapshot | null> {
    return (await this.orders()).find((row) => row.ticket === ticket) ?? null;
  }

  async positions(): Promise<MT5PositionSnapshot[]> {
    const response = parseStrict(listPositionsSchema, await this.request('GET', '/v1/positions'), 'positions');
    return response.positions.map((row) => ({ ticket: row.ticket, clientOrderId: row.clientOrderId ?? undefined,
      symbol: row.symbol, side: row.side, volume: row.volume,
      priceOpen: row.priceOpen, stopLoss: row.stopLoss ?? undefined, takeProfit: row.takeProfit ?? undefined,
      profit: row.profit ?? undefined }));
  }

  async position(ticket: string): Promise<MT5PositionSnapshot | null> {
    return (await this.positions()).find((row) => row.ticket === ticket) ?? null;
  }

  async submitOrder(order: MT5OrderRequest, context?: MT5SubmitCapabilityContext): Promise<MT5OrderSnapshot> {
    if (!this.config.mutationsEnabled || !context) throw new BridgeClientFailure('unavailable', 'MT5 bridge submit is disabled');
    if (!this.config.onCapabilityIssued) {
      // Without this durable pre-request binding, a bridge receipt could not
      // later be tied to the original Gate 9 reservation. Never submit anyway.
      throw new BridgeClientFailure('unavailable', 'MT5 durable capability binding is not configured');
    }
    const body = {
      protocolId: 'veltrixeye.mt5-bridge', protocolVersion: '1.0.0',
      accountBinding: { protocolId: 'veltrixeye.mt5-bridge', protocolVersion: '1.0.0', accountRef: this.config.accountRef,
        broker: this.config.broker, server: this.config.server, environment: 'demo' },
      idempotencyKey: order.idempotencyKey,
      clientOrderId: order.clientOrderId, symbol: order.symbol, side: order.side, orderType: order.orderType,
      volume: order.volume, price: order.price, stopLoss: order.stopLoss, takeProfit: order.takeProfit,
    } as Record<string, unknown>;
    if (typeof body.idempotencyKey !== 'string') throw new BridgeClientFailure('validation', 'MT5 bridge submit identity is incomplete');
    const capability = this.config.capabilitySigner.issueSubmit(body, { accountRef: this.config.accountRef,
      broker: this.config.broker, server: this.config.server,
      authorizationId: context.authorizationId, gate9IntentId: context.gate9IntentId,
      gate9RequestHash: context.gate9RequestHash });
    await this.config.onCapabilityIssued({
      accountRef: this.config.accountRef,
      broker: this.config.broker,
      server: this.config.server,
      gate9IntentId: context.gate9IntentId,
      gate9RequestHash: context.gate9RequestHash,
      authorizationId: context.authorizationId,
      capabilityJti: capability.jti,
      bridgeRequestHash: capability.requestHash,
      clientOrderId: order.clientOrderId,
      idempotencyKey: order.idempotencyKey,
      brokerSymbol: order.symbol,
      side: order.side,
      requestedVolume: order.volume,
    });
    let raw: unknown;
    try { raw = await this.request('POST', '/v1/orders', body, capability.token); }
    catch (error) {
      if (error instanceof BridgeClientFailure && error.category === 'validation') {
        throw new BridgeClientFailure('uncertain', 'MT5 bridge submit response is uncertain', true);
      }
      throw error;
    }
    let result: z.infer<typeof submitResultSchema>;
    try { result = parseStrict(submitResultSchema, raw, 'submit'); }
    catch { throw new BridgeClientFailure('uncertain', 'MT5 bridge submit response is uncertain', true); }
    if (result.clientOrderId !== order.clientOrderId || result.idempotencyKey !== body.idempotencyKey) {
      throw new BridgeClientFailure('uncertain', 'MT5 bridge submit identity was not verified', true);
    }
    if (result.outcome === 'uncertain' || result.outcomeUnknown) {
      throw new BridgeClientFailure('uncertain', 'MT5 bridge submit outcome requires reconciliation', true);
    }
    const normalizedResultStatus = normalizeProviderOrderStatus(result.providerStatus);
    if (result.evidence !== 'provider_response_verified'
      || (result.outcome === 'accepted' && (!result.providerTicket || !result.providerStatus
        || normalizedResultStatus.statusUncertain || normalizedResultStatus.status === 'rejected'))
      || (result.outcome === 'rejected' && result.providerStatus !== 'rejected')
      || (result.filledVolume !== undefined && result.filledVolume > order.volume)) {
      throw new BridgeClientFailure('uncertain', 'MT5 bridge submit evidence is inconsistent; reconciliation is required', true);
    }
    const ticket = result.providerTicket ?? '';
    return { ticket, clientOrderId: order.clientOrderId, symbol: order.symbol,
      status: result.providerStatus ?? result.outcome, volume: order.volume, filledVolume: result.filledVolume ?? 0,
      averagePrice: result.averagePrice ?? undefined, timestampMs: Date.now() };
  }

  async cancelOrder(_ticket: string): Promise<void> { throw new BridgeClientFailure('unavailable', 'MT5 cancel requires a separately reviewed durable mutation boundary'); }
  async modifyOrder(_ticket: string, _changes: { stopLoss?: number | null; takeProfit?: number | null }): Promise<void> { throw new BridgeClientFailure('unavailable', 'MT5 modify requires a separately reviewed durable mutation boundary'); }
  async closePosition(_ticket: string): Promise<void> { throw new BridgeClientFailure('unavailable', 'MT5 close requires a separately reviewed durable mutation boundary'); }

  close(): void { this.agent.destroy(); }
}

export function bridgeRequestHash(body: Readonly<Record<string, unknown>>): string {
  return createHash('sha256').update(canonicalBridgeJson(body), 'utf8').digest('hex');
}
