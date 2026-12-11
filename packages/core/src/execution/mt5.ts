import {
  EXECUTION_FAILURE_CATEGORIES,
  ExecutionProviderError,
  MT5_EXECUTION_PROVIDER_ID,
  normalizeProviderOrderStatus,
  type AssetClass,
  type BridgeQuote,
  type ExecutionAccountInfo,
  type ExecutionFailureCategory,
  type ExecutionInstrumentMetadata,
  type ExecutionProvider,
  type ExecutionProviderCapabilities,
  type ExecutionProviderHealth,
  type ExecutionProviderOrderState,
  type ExecutionProviderPositionState,
  type ExecutionSubmitOrderOutcome,
  type ExecutionSubmitOrderRequest,
  type OrderType,
} from '@veltrixeye/contracts';
import { canonicalMutationRequestHash, type SubmitBarrier } from './provider-mutations.js';

/**
 * B2 — Gate 9 barrier precondition for the M8.4 boundary.
 *
 * When the production composition wires `createMT5ExecutionProvider` with a
 * `gate9.consumeAuthorization` predicate, the legacy `submitOrder` boundary
 * refuses every request that has not produced a fresh, single-use Gate 9
 * `SubmitBarrier`. The predicate runs BEFORE any pre-flight check, BEFORE the
 * health call, BEFORE the symbol lookup, BEFORE the idempotency lookup and
 * BEFORE `transport.submitOrder`. Without it, the transport call is
 * unreachable.
 *
 * The `SubmitBarrier` shape is exactly the Gate 9 barrier
 * (`ProviderMutationLedger.prepareSubmit()` mints and `executeSubmit()`
 * consumes). The predicate is the composition-side adapter that returns the
 * consumed barrier; returning `null` (or throwing) refuses the request.
 *
 * Existing M8.4 unit tests pass without this option and continue to exercise
 * the legacy pre-flight behaviour. Production wiring (a separate, separately
 * reviewed step) supplies it.
 */
export interface Gate9BarrierPredicate {
  /**
   * Returns the consumed Gate 9 `SubmitBarrier` if and only if the canonical
   * submit dispatcher has durably consumed one for THIS exact mutation
   * identity (client order id + idempotency key + canonical request hash)
   * and it has not already been presented. Returns `null` to refuse; throws
   * to refuse.
   *
   * Compositions should wire `createSubmitBarrierHandoff()` (B2): the
   * dispatcher arms the handoff immediately after the ledger's single-use
   * CAS commits, and this predicate presents the barrier at most once. A
   * predicate that merely returns a stored barrier object is insufficient:
   * a consumed barrier must never authorize a second mutation.
   */
  consumeAuthorization(request: ExecutionSubmitOrderRequest): SubmitBarrier | null | Promise<SubmitBarrier | null>;
}

export interface MT5ProviderOptions {
  /**
   * When supplied, the legacy `submitOrder` boundary refuses every request
   * for which `gate9.consumeAuthorization` does not return a Gate 9
   * `SubmitBarrier` that (a) was durably consumed by the canonical
   * dispatcher for THIS exact mutation identity, and (b) has not already
   * been presented to this provider instance. The check is consulted FIRST
   * (before identity, readiness, symbol, idempotency and transport
   * validation), re-verifies the barrier's identity against the request, and
   * refuses a replayed presentation. The legacy direct call to
   * `transport.submitOrder` cannot bypass it. Wire
   * `createSubmitBarrierHandoff()` from the canonical boundary.
   */
  readonly gate9?: Gate9BarrierPredicate;
  /**
   * B1 — execution authorization service.
   *
   * When supplied, `submitOrder` requires `authorizationId` to be a
   * server-issued, one-shot, TTL-bound authorization that exactly matches
   * the request. The check consumes the authorization (single-use) before
   * any transport call. When absent, only presence is checked (legacy M8.4
   * behavior) — production composition must supply it.
   */
  readonly authorization?: {
    consumeAuthorization(authorizationId: string, request: ExecutionSubmitOrderRequest): unknown;
  };
}
import {
  bridgeOrderIdentityError,
  bridgeQuoteError,
  bridgeReadinessError,
  bridgeVolumeError,
  validateBridgeInstrument,
} from './protocol.js';
import { explicitHealthFlags, resolveExecutionReadiness } from './readiness.js';

/** Vendor-neutral records returned by an MT5 terminal/gateway transport. */
export interface MT5AccountSnapshot {
  login: string;
  broker: string;
  server: string;
  currency?: string;
  balance?: number;
  equity?: number;
  marginFree?: number;
}
export interface MT5SymbolSnapshot {
  symbol: string;
  assetClass: AssetClass;
  bid?: number;
  ask?: number;
  quoteTimestampMs?: number;
  contractSize: number;
  volumeMin: number;
  volumeMax: number;
  volumeStep: number;
  digits: number;
  tickSize: number;
  orderTypes: readonly OrderType[];
  tradeMode: 'open' | 'closed' | 'disabled' | 'unknown';
}
export interface MT5OrderRequest {
  clientOrderId: string;
  idempotencyKey: string;
  symbol: string;
  side: 'buy' | 'sell';
  orderType: OrderType;
  volume: number;
  price: number | null;
  stopLoss: number;
  takeProfit: number;
}
export interface MT5OrderSnapshot {
  ticket: string;
  clientOrderId?: string;
  symbol: string;
  status: string;
  volume: number;
  filledVolume?: number;
  averagePrice?: number;
  retcode?: number;
  message?: string;
  timestampMs: number;
}
export interface MT5PositionSnapshot {
  ticket: string;
  /** Optional bridge comment/client identity used only for safe lookup matching. */
  clientOrderId?: string;
  symbol: string;
  side: 'buy' | 'sell';
  volume: number;
  priceOpen: number;
  stopLoss?: number;
  takeProfit?: number;
  profit?: number;
}
export interface MT5TransportHealth {
  configured: boolean;
  authenticated: boolean;
  connected: boolean;
  healthy: boolean;
  reason?: string;
}
export interface MT5TransportError extends Error {
  code?: string | number;
  responseLost?: boolean;
}

/**
 * The sole network/vendor boundary. Core code never assumes HTTP, sockets,
 * terminal APIs, hosting topology, or a particular broker (Exness included).
 */
export interface MT5SubmitCapabilityContext {
  /** Gate 9 intent ID from the barrier consumed by the canonical dispatcher. */
  readonly gate9IntentId: string;
  /** Exact canonical request hash committed in the durable Gate 9 intent. */
  readonly gate9RequestHash: string;
  /** B1 authorization ID, supplied only after its one-shot consumption succeeds. */
  readonly authorizationId: string;
}

export interface MT5ExpectedMutationIdentity {
  readonly gate9IntentId: string;
  readonly gate9RequestHash: string;
  readonly idempotencyKey: string;
}

export interface MT5Transport {
  readonly configured: boolean;
  health(): Promise<MT5TransportHealth>;
  account(): Promise<MT5AccountSnapshot>;
  symbol(symbol: string): Promise<MT5SymbolSnapshot | null>;
  submitOrder(order: MT5OrderRequest, capabilityContext?: MT5SubmitCapabilityContext): Promise<MT5OrderSnapshot>;
  findOrderByClientId(clientOrderId: string, expectedIdentity?: MT5ExpectedMutationIdentity): Promise<MT5OrderSnapshot | null>;
  cancelOrder(ticket: string): Promise<void>;
  modifyOrder(ticket: string, changes: { stopLoss?: number | null; takeProfit?: number | null }): Promise<void>;
  order(ticket: string): Promise<MT5OrderSnapshot | null>;
  orders(): Promise<MT5OrderSnapshot[]>;
  position(ticket: string): Promise<MT5PositionSnapshot | null>;
  positions(): Promise<MT5PositionSnapshot[]>;
  closePosition(ticket: string): Promise<void>;
}

/** Honest production default: no protocol is invented and every operation fails closed. */
export class DisabledMT5Transport implements MT5Transport {
  readonly configured = false;
  async health(): Promise<MT5TransportHealth> {
    return { configured: false, authenticated: false, connected: false, healthy: false, reason: 'mt5_transport_unconfigured' };
  }
  private unavailable(): never {
    throw new ExecutionProviderError('unavailable', 'MT5 transport is not configured; no broker communication was attempted');
  }
  async account(): Promise<MT5AccountSnapshot> { return this.unavailable(); }
  async symbol(): Promise<MT5SymbolSnapshot | null> { return this.unavailable(); }
  async submitOrder(): Promise<MT5OrderSnapshot> { return this.unavailable(); }
  async findOrderByClientId(): Promise<MT5OrderSnapshot | null> { return this.unavailable(); }
  async cancelOrder(): Promise<void> { return this.unavailable(); }
  async modifyOrder(): Promise<void> { return this.unavailable(); }
  async order(): Promise<MT5OrderSnapshot | null> { return this.unavailable(); }
  async orders(): Promise<MT5OrderSnapshot[]> { return this.unavailable(); }
  async position(): Promise<MT5PositionSnapshot | null> { return this.unavailable(); }
  async positions(): Promise<MT5PositionSnapshot[]> { return this.unavailable(); }
  async closePosition(): Promise<void> { return this.unavailable(); }
}

export interface MT5ProviderConfig {
  /** Must remain false in the deployed M8.4 composition. */
  enabled: boolean;
  /** Separate submit pin; false preserves read-only health/account checks. */
  mutationEnabled?: boolean;
  environment: 'demo' | 'live';
  broker: string | null;
  server: string | null;
  accountRef: string | null;
  /** Explicit canonical -> broker mapping. Never accepted on an order request. */
  symbols: ReadonlyMap<string, string>;
  maxQuoteAgeMs?: number;
  /**
   * Forward-drift tolerance accepted on broker quote timestamps (§8). The
   * protocol default is 5000 ms; a deployment may narrow it, never disable it.
   */
  clockSkewMs?: number;
  now?: () => number;
}

/**
 * The provider-status table lives in the protocol contract
 * (`PROVIDER_ORDER_STATUS_VOCABULARY`) so no adapter can maintain a laxer copy.
 * `normalizeProviderOrderStatus` is the only reader of it.
 */

/* -------------------------------------------------------------------------- */
/* Redaction boundary (Gate 10)                                                */
/*                                                                            */
/* Everything a transport hands back — error objects, messages, codes, order   */
/* free text, health reasons, account identifiers — is provider-controlled.    */
/* Nothing below copies such a value into an error, a receipt, a health        */
/* record or an account record: outputs are closed tokens, fixed literals and  */
/* bounded structured numbers only.                                            */
/* -------------------------------------------------------------------------- */

/** Fixed reason emitted whenever a transport reports an unhealthy state with a non-allowlisted reason. */
export const MT5_TRANSPORT_UNHEALTHY_REASON = 'mt5_transport_reported_unhealthy';
/** The only transport health reasons the provider repeats. Anything else collapses to the constant above. */
const SAFE_TRANSPORT_HEALTH_REASONS: ReadonlySet<string> = new Set(['mt5_transport_unconfigured', MT5_TRANSPORT_UNHEALTHY_REASON]);
/**
 * Categories whose outcome is ambiguous when they occur during order
 * submission: the venue may already have accepted the order, so they are
 * always `uncertain` there (fail-closed; reconciliation resolves them).
 */
const AMBIGUOUS_SUBMISSION_CATEGORIES: ReadonlySet<ExecutionFailureCategory> = new Set(['timeout', 'connection', 'uncertain', 'unknown']);
/** Provider code/message characters consulted for classification. Never retained. */
const CLASSIFICATION_TEXT_LIMIT = 2048;
/** Broker order/position identifiers must be short opaque tokens before they may reach persistence (DTO cap is 128). */
const PROVIDER_TICKET_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MAX_RETCODE = 999_999;
const MAX_EPOCH_MS = 9_999_999_999_999;
/** Account currency codes are short alphabetic tokens; anything else is withheld. */
const CURRENCY_PATTERN = /^[A-Za-z]{3,6}$/;

/** Fixed, user-safe message per category. Used to rebuild pass-through errors without their upstream text. */
const SAFE_MESSAGES: Record<ExecutionFailureCategory, (operation: string) => string> = {
  authentication: () => 'Broker authentication failed',
  validation: (operation) => `${operation} failed broker validation`,
  insufficient_funds: () => 'Broker reported insufficient margin',
  market_closed: () => 'Broker market is closed or trading is disabled',
  rate_limited: () => 'Broker rate limit reached',
  timeout: (operation) => `${operation} timed out before submission was confirmed`,
  unavailable: () => 'MT5 provider is unavailable',
  rejected: () => 'Broker rejected the request',
  connection: () => 'Broker connection failed',
  invalid_symbol: () => 'Broker rejected the instrument',
  invalid_volume: () => 'Broker rejected the volume',
  invalid_price: () => 'Broker rejected the price',
  invalid_protection: () => 'Broker rejected the protective levels',
  duplicate: () => 'Broker reported a duplicate order',
  uncertain: (operation) => `${operation} outcome is uncertain; reconciliation is required`,
  unknown: (operation) => `${operation} failed with an unrecognized broker response`,
};

/**
 * Reads only the primitive classification hints from a thrown value. Non-objects,
 * non-primitive fields, proxies and throwing getters all yield nothing, so a
 * hostile transport error can neither escape the normalizer nor steer it.
 */
function transportErrorHints(error: unknown): { text: string; responseLost: boolean } {
  const none = { text: '', responseLost: false };
  if (typeof error !== 'object' || error === null) return none;
  try {
    const e = error as MT5TransportError;
    const code = typeof e.code === 'string' || typeof e.code === 'number' ? String(e.code) : '';
    const message = typeof e.message === 'string' ? e.message : '';
    return { text: `${code} ${message}`.slice(0, CLASSIFICATION_TEXT_LIMIT).toLowerCase(), responseLost: e.responseLost === true };
  } catch {
    return none;
  }
}

/** Broker tickets are identities: a value that is not a short opaque token is refused, never truncated or persisted. */
function requireProviderTicket(ticket: unknown, kind: 'order' | 'position'): string {
  if (typeof ticket === 'string' && PROVIDER_TICKET_PATTERN.test(ticket)) return ticket;
  throw new ExecutionProviderError('uncertain', `Broker ${kind} identifier failed validation; reconciliation is required`, { uncertain: true });
}
function boundedInteger(value: unknown, min: number, max: number): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max ? value : null;
}
function finiteOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * Maps any failure raised by a transport onto the closed `ExecutionProviderError`
 * contract. The result carries a category, a fixed message and the
 * `uncertain`/`retryable` flags — and nothing else: no `cause`, no upstream
 * stack, message, request, header or payload.
 *
 * `responseLost` takes precedence over every other signal. During order
 * submission an ambiguous signal (timeout/connection) takes precedence over
 * every "certain rejection" signal, and an unrecognized failure is uncertain,
 * so provider text can never turn a possibly-accepted order into a certain
 * rejection.
 */
export function normalizeMT5Error(error: unknown, operation: string): ExecutionProviderError {
  const submission = operation === 'order submission';
  const build = (category: ExecutionFailureCategory, message: string, flags: { uncertain?: boolean; retryable?: boolean } = {}) =>
    new ExecutionProviderError(category, message, {
      uncertain: flags.uncertain === true || category === 'uncertain' || (submission && AMBIGUOUS_SUBMISSION_CATEGORIES.has(category)),
      retryable: flags.retryable === true,
    });
  if (error instanceof ExecutionProviderError) {
    // Rebuild from the contract fields only; the upstream instance may carry an
    // arbitrary message, a `cause`, a stack and enumerable provider properties.
    // A category outside the closed set (only reachable through a cast) is `unknown`.
    const category = (EXECUTION_FAILURE_CATEGORIES as readonly string[]).includes(error.category) ? error.category : 'unknown';
    return build(category, SAFE_MESSAGES[category](operation), { uncertain: error.uncertain === true, retryable: error.retryable === true });
  }
  const { text, responseLost } = transportErrorHints(error);
  if (responseLost) return build('uncertain', SAFE_MESSAGES.uncertain(operation), { uncertain: true });
  const ambiguous = /timeout|timed.?out/.test(text) ? 'timeout' : /connect|network|socket/.test(text) ? 'connection' : null;
  if (submission && ambiguous) return build(ambiguous, SAFE_MESSAGES[ambiguous](operation));
  if (/auth|login|credential|10017/.test(text)) return build('authentication', SAFE_MESSAGES.authentication(operation));
  if (ambiguous) return build(ambiguous, SAFE_MESSAGES[ambiguous](operation));
  if (/symbol/.test(text)) return build('invalid_symbol', SAFE_MESSAGES.invalid_symbol(operation));
  if (/volume|lot/.test(text)) return build('invalid_volume', SAFE_MESSAGES.invalid_volume(operation));
  if (/margin|fund/.test(text)) return build('insufficient_funds', SAFE_MESSAGES.insufficient_funds(operation));
  if (/market.closed|trade.disabled/.test(text)) return build('market_closed', SAFE_MESSAGES.market_closed(operation));
  if (submission) return build('uncertain', 'Order submission returned an unrecognized broker state; reconciliation is required', { uncertain: true });
  return build('unknown', SAFE_MESSAGES.unknown(operation));
}

/**
 * Normalizes a broker order record. The receipt keeps bounded structured data
 * only (retcode, timestamp); the broker's free-text message is never retained.
 * A ticket that is not a short opaque token is refused as `uncertain` rather
 * than persisted, because a mangled identity could match the wrong order later.
 */
export function normalizeMT5Order(row: MT5OrderSnapshot): ExecutionProviderOrderState {
  // Gate 9 §18/§21 (B9): an unknown, missing, malformed or case-variant broker
  // status used to be folded into `failed` — a definitive failure invented from
  // "we could not read the state". It is now an explicitly uncertain status:
  // `status: null` + `statusUncertain: true`, which reconciliation preserves as
  // an `uncertain_outcome` finding. A non-string status can no longer throw
  // inside the normalizer either (the old `.toLowerCase()` did).
  const status = normalizeProviderOrderStatus(typeof row?.status === 'string' ? row.status : undefined);
  return {
    providerOrderId: requireProviderTicket(row.ticket, 'order'),
    status: status.status,
    ...(status.statusUncertain ? { statusUncertain: true as const } : {}),
    filledQuantity: row.filledVolume ?? 0,
    averagePrice: row.averagePrice ?? null,
    raw: { retcode: boundedInteger(row.retcode, 0, MAX_RETCODE), timestampMs: boundedInteger(row.timestampMs, 0, MAX_EPOCH_MS) },
  };
}

function normalizePosition(row: MT5PositionSnapshot, canonical: string): ExecutionProviderPositionState {
  return {
    providerPositionId: requireProviderTicket(row.ticket, 'position'), assetClass: 'other', symbol: canonical,
    direction: row.side === 'buy' ? 'long' : 'short', quantity: row.volume,
    averageEntryPrice: row.priceOpen, stopLossPrice: row.stopLoss ?? null,
    takeProfitPrice: row.takeProfit ?? null, unrealizedPl: row.profit ?? null,
  };
}

export function createMT5ExecutionProvider(transport: MT5Transport, config: MT5ProviderConfig, options: MT5ProviderOptions = {}): ExecutionProvider {
  const capabilities: ExecutionProviderCapabilities = { modes: ['demo'], orderTypes: ['market', 'limit', 'stop'] };
  const now = config.now ?? Date.now;
  // B2 remediation (F1): a barrier presented to this provider instance
  // authorizes exactly one submit. The set is in-process presentation state —
  // it authorizes nothing by itself; the durable single-use guarantee remains
  // the Gate 9 ledger's CAS. A barrier already presented here (same mutation
  // identity + request hash) is refused, so a consumed barrier can never
  // authorize a second mutation through this boundary.
  const presentedBarriers = new Set<string>();
  const canonicalFor = (providerSymbol: string) => [...config.symbols].find(([, value]) => value === providerSymbol)?.[0] ?? providerSymbol;
  const policy = { maxQuoteAgeMs: config.maxQuoteAgeMs, clockSkewMs: config.clockSkewMs };
  const requireAvailable = async (): Promise<void> => {
    if (config.environment === 'live') throw new ExecutionProviderError('validation', 'Live MT5 execution is prohibited in M8.4');
    if (!config.enabled) throw new ExecutionProviderError('unavailable', 'MT5 provider is disabled');
    const health = await transport.health().catch((e) => { throw normalizeMT5Error(e, 'health check'); });
    // Gate 9 §7/§26 (B5, R7.4.4): the execution path asks the SAME resolver as
    // the health path instead of re-deriving readiness from truthiness. A
    // missing, malformed, provider-string or merely truthy flag is not ready,
    // and an uncertain health state refuses before anything is sent.
    const refusal = bridgeReadinessError(health, 'transportHealth');
    if (refusal) throw refusal;
  };
  /**
   * Projects a broker symbol row onto the protocol instrument contract and
   * validates it (§9, B7). An instrument whose contract cannot be validated is
   * never usable as execution input — including one whose `volumeStep` is zero,
   * which previously survived an `Infinity` step-count comparison untouched.
   */
  const instrumentContract = (canonical: string, row: MT5SymbolSnapshot) =>
    validateBridgeInstrument(
      {
        assetClass: row.assetClass, canonicalSymbol: canonical, providerSymbol: row.symbol,
        contractSize: row.contractSize, tickSize: row.tickSize, priceDigits: row.digits,
        minVolume: row.volumeMin, maxVolume: row.volumeMax, volumeStep: row.volumeStep,
        orderTypes: row.orderTypes, tradingStatus: row.tradeMode,
        quote: row.bid !== undefined && row.ask !== undefined && row.quoteTimestampMs !== undefined
          ? { symbol: row.symbol, bid: row.bid, ask: row.ask, timestampMs: row.quoteTimestampMs }
          : null,
      },
      { canonicalSymbol: canonical, providerSymbol: row.symbol, assetClass: row.assetClass },
    );
  const metadata = (canonical: string, contract: NonNullable<ReturnType<typeof instrumentContract>['contract']>): ExecutionInstrumentMetadata => {
    const quote = contract.quote ? {
      bid: contract.quote.bid, ask: contract.quote.ask, spread: contract.quote.ask - contract.quote.bid, timestampMs: contract.quote.timestampMs,
    } : null;
    return {
      assetClass: contract.assetClass, canonicalSymbol: contract.canonicalSymbol, providerSymbol: contract.providerSymbol,
      contractSize: contract.contractSize, minVolume: contract.minVolume, maxVolume: contract.maxVolume,
      volumeStep: contract.volumeStep, priceDigits: contract.priceDigits, tickSize: contract.tickSize,
      orderTypes: contract.orderTypes, tradingStatus: contract.tradingStatus, quote,
    };
  };
  return {
    id: MT5_EXECUTION_PROVIDER_ID,
    name: 'MetaTrader 5',
    capabilities,
    configured: transport.configured && Boolean(config.server && config.accountRef),
    describe: () => ({ id: MT5_EXECUTION_PROVIDER_ID, configured: transport.configured && Boolean(config.server && config.accountRef), enabled: config.enabled, environment: config.environment, broker: config.broker, server: config.server, accountRef: config.accountRef, transportPolicy: 'external-management-required', liveExecutionAvailable: false }),
    async health(): Promise<ExecutionProviderHealth> {
      const checkedAt = new Date(now()).toISOString();
      if (!config.enabled) return { configured: transport.configured && Boolean(config.server && config.accountRef), authenticated: false, connected: false, available: false, healthy: false, state: 'disabled', reason: transport.configured ? 'mt5_provider_disabled' : 'mt5_transport_unconfigured', checkedAt };
      if (config.environment === 'live') return { configured: transport.configured, authenticated: false, connected: false, available: false, healthy: false, state: 'disabled', reason: 'live_execution_prohibited_m8_4', checkedAt };
      try {
        const h = await transport.health();
        // Gate 9 §26 (R7.4.4): the flags below come from the same strict reader
        // the execution path uses, so the health answer and the execution
        // decision can never disagree. `available` stays derived — a transport
        // cannot claim availability it has not established — and a transport's
        // free-text `reason` (or an extra property such as `detail`) still never
        // reaches the health record.
        const flags = explicitHealthFlags(h);
        const configured = flags.configured, authenticated = flags.authenticated, connected = flags.connected;
        const available = configured && authenticated && connected;
        const readiness = resolveExecutionReadiness(h, 'transportHealth').decision;
        const healthy = available && readiness.ready;
        const reason = healthy ? undefined : typeof h.reason === 'string' && SAFE_TRANSPORT_HEALTH_REASONS.has(h.reason) ? h.reason : MT5_TRANSPORT_UNHEALTHY_REASON;
        return { configured, authenticated, connected, available, healthy, state: healthy ? 'healthy' : available ? 'degraded' : 'unavailable', ...(reason ? { reason } : {}), checkedAt };
      } catch (e) {
        const err = normalizeMT5Error(e, 'health check');
        return { configured: transport.configured, authenticated: false, connected: false, available: false, healthy: false, state: 'unavailable', reason: err.category, checkedAt };
      }
    },
    async getTrustedAccountBinding() {
      if (!config.accountRef || !config.server || !config.broker) throw new ExecutionProviderError('unavailable', 'MT5 account identity is not configured');
      try {
        const actual = await transport.account();
        return { accountRef: config.accountRef, broker: actual.broker, server: actual.server, environment: 'demo' as const };
      } catch (e) { throw normalizeMT5Error(e, 'trusted account binding lookup'); }
    },
    async getAccountInfo(): Promise<ExecutionAccountInfo | null> {
      await requireAvailable();
      // Public account projections retain only operator-configured broker/server
      // identifiers; raw provider-controlled names never escape this surface.
      if (!config.accountRef || !config.server) throw new ExecutionProviderError('unavailable', 'MT5 account reference is not configured');
      try {
        const a = await transport.account();
        return {
          accountRef: config.accountRef, broker: config.broker ?? config.server, server: config.server, environment: 'demo',
          currency: typeof a.currency === 'string' && CURRENCY_PATTERN.test(a.currency) ? a.currency : null,
          balance: finiteOrNull(a.balance), equity: finiteOrNull(a.equity), marginFree: finiteOrNull(a.marginFree),
        };
      } catch (e) { throw normalizeMT5Error(e, 'account lookup'); }
    },
    async getInstrument(canonical: string) {
      await requireAvailable();
      const mapped = config.symbols.get(canonical);
      if (!mapped) throw new ExecutionProviderError('invalid_symbol', `No explicit MT5 symbol mapping exists for ${canonical}`);
      try {
        const row = await transport.symbol(mapped);
        if (!row) return null;
        const outcome = instrumentContract(canonical, row);
        if (outcome.error) throw outcome.error;
        return metadata(canonical, outcome.contract!);
      } catch (e) {
        if (e instanceof ExecutionProviderError) throw e;
        throw normalizeMT5Error(e, 'instrument lookup');
      }
    },
    async listInstruments() {
      const rows: ExecutionInstrumentMetadata[] = [];
      for (const canonical of config.symbols.keys()) { const item = await this.getInstrument(canonical); if (item) rows.push(item); }
      return rows;
    },
    async submitOrder(request: ExecutionSubmitOrderRequest): Promise<ExecutionSubmitOrderOutcome> {
      let consumedGate9Barrier: SubmitBarrier | null = null;
      let b1AuthorizationConsumed = false;
      // 0. B2 — Gate 9 barrier precondition. When the production composition
      //    has supplied a `gate9.consumeAuthorization` predicate, the legacy
      //    direct boundary refuses every request that has not produced a
      //    freshly-consumed Gate 9 `SubmitBarrier`. The check is intentionally
      //    the FIRST thing in this method — before identity, before readiness,
      //    before the symbol lookup, before the idempotency lookup, and before
      //    `transport.submitOrder`. Without a barrier, no transport call is
      //    reachable through this entry point.
      //
      //    The predicate is the canonical dispatcher's adapter over
      //    `ProviderMutationLedger.executeSubmit(barrier, …)`. The barrier it
      //    returns has already been consumed by the ledger's M2 single-use CAS
      //    and cannot authorize a second provider call (Gate 9 barrier
      //    semantics; see `m10-gate9-barrier-consumption.test.ts`). The check
      //    is fail-closed: a thrown predicate refuses the request.
      if (options.gate9) {
        // 0a. Present a barrier: the predicate may return one only if the
        //     canonical dispatcher has durably consumed it (F1).
        let barrier: SubmitBarrier | null = null;
        try {
          barrier = await options.gate9.consumeAuthorization(request);
        } catch {
          throw new ExecutionProviderError(
            'unavailable',
            'MT5 submit requires a Gate 9 submit barrier; none was provided',
          );
        }
        if (!barrier || barrier.providerCallPermitted !== true) {
          throw new ExecutionProviderError(
            'unavailable',
            'MT5 submit requires a Gate 9 submit barrier; none was provided',
          );
        }
        // 0b. B2 remediation (F1): the barrier object is untrusted input.
        //     Re-derive the canonical identity of THIS request and refuse any
        //     barrier that is not for this exact mutation — same client order
        //     identity, same idempotency identity, same exact request hash.
        //     A barrier minted for a different mutation can never pass here.
        const clientId = typeof request?.clientOrderId === 'string' ? request.clientOrderId : null;
        const idemKey = typeof request?.idempotencyKey === 'string' ? request.idempotencyKey : null;
        if (!clientId || !idemKey || barrier.clientOrderId !== clientId || barrier.idempotencyKey !== idemKey) {
          throw new ExecutionProviderError(
            'unavailable',
            'MT5 submit barrier does not match this mutation identity; no provider call is permitted',
          );
        }
        let requestHash: string;
        try {
          requestHash = canonicalMutationRequestHash({
            clientOrderId: clientId,
            idempotencyKey: idemKey,
            canonicalRequest: request,
          });
        } catch {
          throw new ExecutionProviderError(
            'unavailable',
            'MT5 submit barrier could not be verified against this request; no provider call is permitted',
          );
        }
        if (barrier.requestHash !== requestHash) {
          throw new ExecutionProviderError(
            'unavailable',
            'MT5 submit barrier does not match this request; no provider call is permitted',
          );
        }
        // 0c. B2 remediation (F1): single-use per provider instance. Once a
        //     barrier has authorized a submit through this boundary, it can
        //     never authorize another — including a replay of the same
        //     identity. A retry requires a fresh durable barrier through the
        //     canonical dispatcher (and, per Gate 9 M3, a fresh mutation
        //     identity under fresh authorization).
        const presentationKey = `${clientId}\u0000${idemKey}\u0000${requestHash}`;
        if (presentedBarriers.has(presentationKey)) {
          throw new ExecutionProviderError(
            'unavailable',
            'MT5 submit barrier was already presented to this provider; no second mutation is authorized',
          );
        }
        presentedBarriers.add(presentationKey);
        consumedGate9Barrier = barrier;
      }
      // 1. §11 (B2): the durable client order identity is the FIRST check,
      //    ahead of the health call, the symbol lookup and the idempotency
      //    lookup. A malformed identity therefore cannot produce a provider
      //    call, a provider-side mutation, or an uncertain outcome.
      const identityRefusal = bridgeOrderIdentityError(request?.clientOrderId);
      if (identityRefusal) throw identityRefusal;
      // 1b. B1 — authorization verification: when composition wired the
      //     authorization service, consume it now (single-use, exact binding,
      //     TTL). When not wired, only presence is checked (legacy M8.4 tests).
      //     The check is before health/symbol/idempotency/transport, so no
      //     provider call is reachable without a valid authorization.
      if (!request.authorizationId) throw new ExecutionProviderError('validation', 'MT5 orders require a server-issued execution authorization');
      if (options.authorization) {
        try {
          await options.authorization.consumeAuthorization(request.authorizationId, request);
        } catch (e) {
          if (e instanceof ExecutionProviderError) throw e;
          throw new ExecutionProviderError('validation', 'MT5 execution authorization verification failed');
        }
        b1AuthorizationConsumed = true;
      }
      // A deployment-level mutation pin is independent from bridge read access.
      if (config.mutationEnabled === false) throw new ExecutionProviderError('unavailable', 'MT5 bridge submissions are disabled');
      // 2. §7/§26 (B5): explicit readiness, resolved by the shared resolver.
      await requireAvailable();
      const brokerSymbol = config.symbols.get(request.symbol);
      if (!brokerSymbol) throw new ExecutionProviderError('invalid_symbol', `No explicit MT5 symbol mapping exists for ${request.symbol}`);
      const row = await transport.symbol(brokerSymbol).catch((e) => { throw normalizeMT5Error(e, 'instrument lookup'); });
      if (!row || row.assetClass !== request.assetClass) throw new ExecutionProviderError('invalid_symbol', 'Broker instrument metadata does not match the canonical instrument');
      const contract = instrumentContract(request.symbol, row);
      if (contract.error) throw contract.error;
      const validated = contract.contract!;
      if (!validated.orderTypes.includes(request.orderType) || validated.tradingStatus !== 'open') throw new ExecutionProviderError('validation', 'Order type or trading status is not supported');
      // 3. §9 (B7): range AND volume-step alignment against the validated
      //    contract. An invalid/zero step fails closed here instead of turning
      //    the alignment check into a permissive `Infinity` comparison.
      const volumeRefusal = bridgeVolumeError({ volume: request.quantity, contract: validated });
      if (volumeRefusal) throw volumeRefusal;
      if (!(request.stopLossPrice && request.takeProfitPrice)) throw new ExecutionProviderError('invalid_protection', 'Stop loss and take profit are mandatory');
      // 4. §8 (B6): two-sided quote freshness — stale AND materially future.
      if (request.orderType === 'market') {
        const quote: BridgeQuote | null = validated.quote;
        const quoteRefusal = bridgeQuoteError({ quote, nowMs: now(), policy });
        if (quoteRefusal) throw quoteRefusal;
      }
      const expectedIdentity: MT5ExpectedMutationIdentity | undefined = consumedGate9Barrier
        ? { gate9IntentId: consumedGate9Barrier.intentId, gate9RequestHash: consumedGate9Barrier.requestHash,
          idempotencyKey: request.idempotencyKey }
        : undefined;
      const existing = await transport.findOrderByClientId(request.clientOrderId, expectedIdentity)
        .catch((e) => { throw normalizeMT5Error(e, 'idempotency lookup'); });
      if (existing) {
        const prior = normalizeProviderOrderStatus(existing?.status);
        if (prior.statusUncertain) throw new ExecutionProviderError('uncertain', 'Existing broker order has an unknown state; reconciliation is required', { uncertain: true });
        const normalized = normalizeMT5Order(existing);
        return { providerOrderId: normalized.providerOrderId, status: normalized.status === 'rejected' ? 'rejected' : 'accepted', filledQuantity: normalized.filledQuantity, averagePrice: normalized.averagePrice, receipt: normalized.raw };
      }
      try {
        const capabilityContext = consumedGate9Barrier && b1AuthorizationConsumed
          ? { gate9IntentId: consumedGate9Barrier.intentId, gate9RequestHash: consumedGate9Barrier.requestHash, authorizationId: request.authorizationId }
          : undefined;
        const submitted = await transport.submitOrder({ clientOrderId: request.clientOrderId, idempotencyKey: request.idempotencyKey, symbol: brokerSymbol, side: request.side, orderType: request.orderType, volume: request.quantity, price: request.requestedPrice, stopLoss: request.stopLossPrice, takeProfit: request.takeProfitPrice }, capabilityContext);
        const outcome = normalizeProviderOrderStatus(submitted?.status);
        if (outcome.statusUncertain) throw new ExecutionProviderError('uncertain', 'Broker returned an unknown order state; reconciliation is required', { uncertain: true });
        if (outcome.status === 'rejected') {
          const providerOrderId = typeof submitted?.ticket === 'string' && PROVIDER_TICKET_PATTERN.test(submitted.ticket)
            ? submitted.ticket : null;
          return { providerOrderId, status: 'rejected', filledQuantity: submitted?.filledVolume ?? 0,
            averagePrice: submitted?.averagePrice ?? null,
            receipt: { retcode: boundedInteger(submitted?.retcode, 0, MAX_RETCODE), timestampMs: boundedInteger(submitted?.timestampMs, 0, MAX_EPOCH_MS) } };
        }
        const normalized = normalizeMT5Order(submitted);
        return { providerOrderId: normalized.providerOrderId, status: normalized.status === 'rejected' ? 'rejected' : 'accepted', filledQuantity: normalized.filledQuantity, averagePrice: normalized.averagePrice, receipt: normalized.raw };
      } catch (e) { throw normalizeMT5Error(e, 'order submission'); }
    },
    async cancelOrder(id) { await requireAvailable(); try { await transport.cancelOrder(id); } catch (e) { throw normalizeMT5Error(e, 'order cancellation'); } },
    async modifyOrder(id, c) { await requireAvailable(); try { await transport.modifyOrder(id, { stopLoss: c.stopLossPrice, takeProfit: c.takeProfitPrice }); } catch (e) { throw normalizeMT5Error(e, 'order modification'); } },
    async getOrder(id) { await requireAvailable(); try { const row = await transport.order(id); return row ? normalizeMT5Order(row) : null; } catch (e) { throw normalizeMT5Error(e, 'order lookup'); } },
    async listOrders() { await requireAvailable(); try { return (await transport.orders()).map(normalizeMT5Order); } catch (e) { throw normalizeMT5Error(e, 'order listing'); } },
    async getPosition(id) { await requireAvailable(); try { const row = await transport.position(id); return row ? normalizePosition(row, canonicalFor(row.symbol)) : null; } catch (e) { throw normalizeMT5Error(e, 'position lookup'); } },
    async listPositions() { await requireAvailable(); try { return (await transport.positions()).map((p) => normalizePosition(p, canonicalFor(p.symbol))); } catch (e) { throw normalizeMT5Error(e, 'position listing'); } },
    async closePosition(id) { await requireAvailable(); try { await transport.closePosition(id); } catch (e) { throw normalizeMT5Error(e, 'position close'); } },
  };
}
