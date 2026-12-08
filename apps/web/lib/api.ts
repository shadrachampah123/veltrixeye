import type {
  StrategyDetailDto,
  StrategySummaryDto,
  StrategyVersionDetailDto,
  UserDto,
  SessionDto,
  RegisterInput,
  LoginInput,
  ChangePasswordInput,
  UpdateProfileInput,
  ForgotPasswordInput,
  ResetPasswordInput,
  LegalConsentDto,
  DataRequestDto,
  DataRequestKind,
  VerifyEmailInput,
  ForgotPasswordResponse,
  ResetPasswordResponse,
  VerifyEmailResponse,
  EmailVerificationResendResponse,
  StrategyCreateInput,
  StrategyUpdateInput,
  StrategyVersionCreateInput,
  StrategyVersionUpdateInput,
  CandlesResponseDto,
  CoverageResponseDto,
  BackfillRequest,
  BackfillResponseDto,
  ProviderCapabilities,
  // 0041 — central notification system
  UserNotificationListResponse,
  UserNotificationSettings,
  UserNotificationSettingsRequest,
  PhoneVerificationResponse,
  WhatsappConsentResponse,
  // M6 Phase 4 — backtest + alert surfaces
  AlertDetailDto,
  AlertDto,
  AlertGenerateResponse,
  AlertStatus,
  AlertTriggerState,
  BacktestCostPolicyInput,
  BacktestDirection,
  BacktestExitPolicyInput,
  BacktestRunDetailDto,
  BacktestRunDto,
  BacktestTrade,
  SetupDto,
  // M7.1 — core browser workflow (evaluate → detect → score → transition)
  DetectionRequestInput,
  DetectionResponseDto,
  EvaluationRequestInput,
  EvaluationResultDto,
  SetupDetailDto,
  SetupScoreHistoryResponseDto,
  SetupScoreRequestInput,
  SetupScoreResponseDto,
  SetupTransitionRequest,
  SetupTransitionResponseDto,
  BillingStateDto,
  // Billing Step 9 — the sandbox checkout surface
  BillingCheckoutRequestDto,
  BillingCheckoutSessionDto,
  BillingCustomerProvisioningResult,
  BillingPaymentVerificationResult,
  // Billing Portal v1 — the read-only billing overview
  BillingCancellationResultDto,
  BillingPortalSummaryDto,
  // Billing Step 9b-R1 — the bounded verified-payment records view
  BillingVerifiedPaymentRecordsDto,
  // M7.5 — live scanner
  ScannerHealthDto,
  ScannerRunDto,
  ScannerRunScope,
  ScannerTriggerRequestInput,
  ScannerTriggerResponse,
  // M8.1 — execution architecture (read/status surface only)
  AutomationStatusDto,
  ExecutionStatusDto,
  ExecutionProfileDto,
  ExecutionOrderDto,
  ExecutionPositionDto,
  ExecutionAuditEventDto,
  // M8.2 — risk policy (read + bounded update; no execution)
  RiskPolicyStatusDto,
  RiskDecisionDto,
  RiskPolicyUpdateInput,

  PaperFillDto,
  PaperOrderDto,
  PaperPositionDto,
  PaperPositionOutcomeDto,
  PaperSimulationResultDto,
  PaperStatusDto,
  ReconciliationDto,
  ReconciliationFindingDto,
  ReconciliationRunDetailDto,
  ReconciliationRunDto,
  ReconciliationStatusDto,
  ReconciliationTriggerResponse,
  // M8.6 — kill-switch & safety controls
  KillSwitchStatusDto,
  KillSwitchEventDto,
  KillSwitchMutationResultDto,
  EmergencyStopResultDto,
  KillSwitchActivateInput,
  KillSwitchClearInput,
  // M9.1/M9.2 — notification preferences + push
  NotificationPreferencesResponse,
  NotificationPreference,
  StrategyNotificationPreference,
  StrategyNotificationPreferenceRequest,
  PushSubscriptionRequest,
  VapidPublicKeyResponse,
  QuietHours,
} from '@veltrixeye/contracts';
import {
  LEGAL_DOCUMENT_VERSIONS,
  billingCheckoutRequestDtoSchema,
  billingCheckoutSessionDtoSchema,
  billingCancellationResultDtoSchema,
  billingPortalSummaryDtoSchema,
  billingVerifiedPaymentRecordsDtoSchema,
  MAX_ALERTS_LIMIT,
  MAX_BACKTESTS_LIMIT,
  MAX_BACKTEST_TRADES,
  MAX_SCORE_HISTORY_LIMIT,
  MAX_SETUPS_LIMIT,
} from '@veltrixeye/contracts';

/** Registered provider row from GET /api/market-data/providers. */
export interface RegisteredProvider {
  id: string;
  name: string;
  capabilities: ProviderCapabilities;
}

/** Normalized instrument row from GET /api/markets/instruments. */
export interface MarketInstrument {
  assetClass: string;
  symbol: string;
  displayName: string | null;
}

/**
 * Vocabulary for the strategy editor from GET /api/strategies/meta (auth-gated).
 * Mirrors the fields the route returns; the editor reads the ones it renders.
 */
export interface StrategyMetaDto {
  timeframes: string[];
  timeframeRoles: { role: string; label: string }[];
  assetClasses: { value: string; label: string }[];
  sessions: string[];
  conditionTypes: {
    type: string;
    label: string;
    description: string;
    categories: string[];
    defaultTimeframeRole: string;
  }[];
  conditionClassifications: string[];
  ruleGroupLogics: string[];
  risk: {
    defaultMinRr: number;
    defaultMinQualityScore: number;
    stopLossMethods: { value: string; label: string }[];
    takeProfitMethods: { value: string; label: string }[];
    bufferUnits: string[];
  };
  qualityGrades: unknown;
  strategyStatuses: string[];
  versionStatuses: string[];
}

/** Query-string params for GET /api/market-data/candles (all strings over HTTP). */
export interface CandleQueryParams {
  assetClass: string;
  symbol: string;
  timeframe: string;
  from: string;
  to: string;
  limit?: string;
}

// ---------------------------------------------------------------------------
// M6 Phase 4 — backtests, setups (read-only) and alerts
// ---------------------------------------------------------------------------

/** Body for POST /api/backtests (mirrors the route's strict body schema). */
export interface BacktestCreateInput {
  strategyId: string;
  versionId: string;
  instrument: { assetClass: string; symbol: string };
  direction?: BacktestDirection;
  /** Epoch-ms, UTC; inclusive. */
  from: number;
  /** Epoch-ms, UTC; exclusive. Must not be in the future. */
  to: number;
  exitPolicy?: BacktestExitPolicyInput;
  costPolicy?: BacktestCostPolicyInput;
}

/** POST /api/backtests response: the run detail plus the replay indicator. */
export interface BacktestCreateResponseDto extends BacktestRunDetailDto {
  /** False when an identical run already existed (deterministic replay). */
  created: boolean;
}

/** GET /api/backtests response. */
export interface BacktestListResponseDto {
  runs: BacktestRunDto[];
}

/** GET /api/backtests/:id/trades response. */
export interface BacktestTradesResponseDto {
  runId: string;
  trades: BacktestTrade[];
  truncated: boolean;
}

/** Query params for GET /api/backtests (all optional). */
export interface BacktestListParams {
  strategyId?: string;
  versionId?: string;
  limit?: number;
}

/** Query params for GET /api/setups (all optional). */
export interface SetupListParams {
  strategyId?: string;
  versionId?: string;
  state?: string;
  direction?: string;
  limit?: number;
}

/** GET /api/setups response. */
export interface SetupListResponseDto {
  setups: SetupDto[];
}

/** Query params for GET /api/alerts (all optional). */
export interface AlertListParams {
  strategyId?: string;
  status?: AlertStatus;
  limit?: number;
}

/** GET /api/alerts response. */
export interface AlertListResponseDto {
  alerts: AlertDto[];
}

/** Clamp a caller-supplied page size to the contract's maximum. */
function clampLimit(limit: number | undefined, max: number): number | undefined {
  if (limit === undefined) return undefined;
  return Math.min(Math.max(1, Math.trunc(limit)), max);
}

/** Build a query string from defined params only (stable insertion order). */
function toQueryString(params: Record<string, string | number | undefined>): string {
  const qs = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') qs.set(key, String(value));
  }
  const s = qs.toString();
  return s === '' ? '' : `?${s}`;
}

/**
 * Billing Step 9 — the request body for the two billing calls whose subject is
 * ALWAYS the session user: customer provisioning (`POST /api/billing/customer`)
 * and payment verification (`POST /api/billing/verify`). Both routes refuse any
 * non-empty body, so the client sends exactly `{}` — never `undefined` (which
 * would omit the JSON content-type) and never a client-chosen reference, user
 * id, amount or confirmation.
 */
const EMPTY_JSON_BODY = '{}';

/**
 * An API failure as the browser sees it.
 *
 * `unavailable` is true when NO API answer arrived: a network failure, a
 * client-side timeout, or a proxy/hosting-layer 502/503/504/500 without the
 * API's own JSON error body (the shape the Vercel `/api` rewrite produces when
 * the Render Free instance is asleep or waking up). Those are transient
 * infrastructure states, never form or permission problems, so the UI words
 * them differently ("the service is waking up") and safe reads are retried.
 */
export class ApiError extends Error {
  readonly code: string;
  readonly status: number;
  readonly fields?: Record<string, string[]>;
  readonly unavailable: boolean;
  constructor(status: number, code: string, message: string, fields?: Record<string, string[]>, unavailable = false) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.fields = fields;
    this.unavailable = unavailable;
  }
}

/** Infrastructure statuses a proxy emits when the upstream is asleep/waking. */
const UNAVAILABLE_STATUSES = new Set([500, 502, 503, 504]);
/**
 * Per-attempt budget: long enough for a cold-start wake-up to answer, short
 * enough that a hung request never holds a page indefinitely.
 */
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
/** Bounded backoff for SAFE (GET) reads only; never for mutations. */
const DEFAULT_RETRY_DELAYS_MS = [1_500, 4_000] as const;
/** Endpoints whose 401 means "wrong credentials", not "your session ended". */
const CREDENTIAL_ENDPOINTS = new Set(['/auth/login', '/auth/register']);

interface ApiClientOptions {
  requestTimeoutMs: number;
  retryDelaysMs: readonly number[];
  sleep: (ms: number) => Promise<void>;
}

const clientOptions: ApiClientOptions = {
  requestTimeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
  retryDelaysMs: DEFAULT_RETRY_DELAYS_MS,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/** Test seam: shrink the timeout/backoff so failure paths run in milliseconds. */
export function configureApiClient(options: Partial<ApiClientOptions>): void {
  if (options.requestTimeoutMs !== undefined) clientOptions.requestTimeoutMs = options.requestTimeoutMs;
  if (options.retryDelaysMs !== undefined) clientOptions.retryDelaysMs = options.retryDelaysMs;
  if (options.sleep !== undefined) clientOptions.sleep = options.sleep;
}

export function resetApiClientDefaults(): void {
  clientOptions.requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS;
  clientOptions.retryDelaysMs = DEFAULT_RETRY_DELAYS_MS;
  clientOptions.sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Session-ended signal. `request()` notifies these listeners on every 401 that
 * is not a login/registration attempt, so the auth context can drop its cached
 * user immediately (instead of on the next full page load) and `RequireAuth`
 * can send the browser back to sign-in.
 */
const unauthorizedListeners = new Set<() => void>();
export function onUnauthorized(listener: () => void): () => void {
  unauthorizedListeners.add(listener);
  return () => {
    unauthorizedListeners.delete(listener);
  };
}

type ErrorBody = { error?: { code?: string; message?: string; fields?: Record<string, string[]> } };

function unavailableError(status: number, message: string): ApiError {
  return new ApiError(status, 'unavailable', message, undefined, true);
}

function isIdempotentRead(init: RequestInit): boolean {
  const method = (init.method ?? 'GET').toUpperCase();
  return method === 'GET';
}

/**
 * One attempt: bounded by the per-attempt timeout. Returns either the parsed
 * state or an `ApiError` to throw; `retryable` marks an infrastructure
 * failure that a SAFE read may retry.
 */
async function attempt<T>(path: string, init: RequestInit): Promise<{ value: T } | { error: ApiError; retryable: boolean }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), clientOptions.requestTimeoutMs);
  try {
    const res = await fetch(`/api${path}`, {
      ...init,
      signal: controller.signal,
      credentials: 'same-origin',
      headers: {
        // Only declare a JSON body when we actually send one: Fastify rejects
        // an empty body with `Content-Type: application/json` (400,
        // FST_ERR_CTP_EMPTY_JSON_BODY), which silently broke the body-less
        // logout and session-revoke calls. See test/api-client.test.ts.
        ...(init.body != null ? { 'Content-Type': 'application/json' } : {}),
        ...(init.headers ?? {}),
      },
    });
    if (res.status === 204) return { value: undefined as T };
    const body = (await res.json().catch(() => null)) as (T & ErrorBody) | null;
    if (!res.ok) {
      const err = body?.error;
      if (res.status === 401 && !CREDENTIAL_ENDPOINTS.has(path)) {
        for (const listener of unauthorizedListeners) listener();
      }
      // A proxy/hosting-layer failure has no API JSON body; an API-authored
      // error always does (central error handler) and must surface verbatim.
      if (UNAVAILABLE_STATUSES.has(res.status) && !(err && typeof err.code === 'string')) {
        return { error: unavailableError(res.status, 'The service is waking up or temporarily unreachable. Try again in a moment.'), retryable: true };
      }
      return { error: new ApiError(res.status, err?.code ?? 'internal', err?.message ?? `Request failed (${res.status})`, err?.fields), retryable: false };
    }
    return { value: body as T };
  } catch (err) {
    // `fetch` rejects with a DOMException named 'AbortError' when the signal fires (browsers and Node/undici alike).
    const aborted = (err instanceof Error ? err.name : (err as { name?: unknown } | null)?.name) === 'AbortError';
    return {
      error: unavailableError(
        0,
        aborted
          ? 'The server took too long to answer. It may be waking up — try again in a moment.'
          : 'Could not reach the server. Check your connection and try again.',
      ),
      retryable: true,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const safeRead = isIdempotentRead(init);
  const delays = safeRead ? clientOptions.retryDelaysMs : [];
  for (let attemptIndex = 0; ; attemptIndex += 1) {
    const result = await attempt<T>(path, init);
    if ('value' in result) return result.value;
    const delay = delays[attemptIndex];
    if (!result.retryable || delay === undefined) throw result.error;
    await clientOptions.sleep(delay);
  }
}

export const api = {
  // auth
  // Batch A: the server accepts a registration only when it names the CURRENT
  // legal document versions. The register page gates its submit on the
  // consent checkbox; this is the one place the identifiers are attached, so
  // every caller sends exactly what the legal pages render.
  register: (input: Omit<RegisterInput, 'acceptedLegalVersions'>) =>
    request<{ user: UserDto }>('/auth/register', {
      method: 'POST',
      body: JSON.stringify({ ...input, acceptedLegalVersions: LEGAL_DOCUMENT_VERSIONS }),
    }),
  login: (input: LoginInput) => request<{ user: UserDto }>('/auth/login', { method: 'POST', body: JSON.stringify(input) }),
  logout: () => request<{ ok: boolean }>('/auth/logout', { method: 'POST' }),
  // Batch 2 — account recovery + e-mail verification. The reset/verify calls
  // post the token from the e-mail link verbatim; the token is never stored
  // client-side (no localStorage, no cookie) and never logged.
  forgotPassword: (input: ForgotPasswordInput) =>
    request<ForgotPasswordResponse>('/auth/forgot-password', { method: 'POST', body: JSON.stringify(input) }),
  resetPassword: (input: ResetPasswordInput) =>
    request<ResetPasswordResponse>('/auth/reset-password', { method: 'POST', body: JSON.stringify(input) }),
  verifyEmail: (input: VerifyEmailInput) =>
    request<VerifyEmailResponse>('/auth/verify-email', { method: 'POST', body: JSON.stringify(input) }),
  emailVerificationStatus: () =>
    request<{ verified: boolean; verifiedAt: string | null; pending: boolean; expiresAt: string | null; resendAfterMs: number; emailConfigured: boolean }>(
      '/auth/email-verification',
    ),
  resendEmailVerification: () =>
    request<EmailVerificationResendResponse>('/auth/verify-email/resend', { method: 'POST' }),
  me: () => request<{ user: UserDto; sessions: SessionDto[] }>('/users/me'),
  getBillingState: () => request<BillingStateDto>('/billing/me'),

  // profile
  updateProfile: (input: UpdateProfileInput) =>
    request<{ user: UserDto }>('/users/me', { method: 'PATCH', body: JSON.stringify(input) }),
  changePassword: (input: ChangePasswordInput) =>
    request<{ ok: boolean }>('/users/me/password', { method: 'POST', body: JSON.stringify(input) }),
  deleteSession: (sessionId: string) => request<{ ok: boolean }>(`/users/me/sessions/${sessionId}`, { method: 'DELETE' }),
  // Batch A: legal consent read-back + export/deletion requests (records only).
  legalConsents: () => request<{ consents: LegalConsentDto[] }>('/users/me/legal-consents'),
  listDataRequests: () => request<{ requests: DataRequestDto[] }>('/users/me/data-requests'),
  createDataRequest: (kind: DataRequestKind) =>
    request<{ request: DataRequestDto }>('/users/me/data-requests', { method: 'POST', body: JSON.stringify({ kind }) }),
  cancelDataRequest: (requestId: string) =>
    request<{ request: DataRequestDto }>(`/users/me/data-requests/${encodeURIComponent(requestId)}/cancel`, { method: 'POST' }),

  // strategies
  listStrategies: () => request<{ strategies: StrategySummary[] }>('/strategies'),
  getStrategyMeta: () => request<StrategyMetaDto>('/strategies/meta'),
  createStrategy: (input: StrategyCreateInput) => request<{ strategy: StrategyDetailDto }>('/strategies', { method: 'POST', body: JSON.stringify(input) }),
  getStrategy: (id: string) => request<{ strategy: StrategyDetailDto }>(`/strategies/${id}`),
  updateStrategy: (id: string, input: StrategyUpdateInput) =>
    request<{ strategy: StrategyDetailDto }>(`/strategies/${id}`, { method: 'PATCH', body: JSON.stringify(input) }),
  deleteStrategy: (id: string) => request<void>(`/strategies/${id}`, { method: 'DELETE' }),

  createVersion: (strategyId: string, input: StrategyVersionCreateInput) =>
    request<{ version: StrategyVersionDetailDto }>(`/strategies/${strategyId}/versions`, { method: 'POST', body: JSON.stringify(input) }),
  getVersion: (strategyId: string, versionId: string) =>
    request<{ version: StrategyVersionDetailDto }>(`/strategies/${strategyId}/versions/${versionId}`),
  updateVersion: (strategyId: string, versionId: string, input: StrategyVersionUpdateInput) =>
    request<{ version: StrategyVersionDetailDto }>(`/strategies/${strategyId}/versions/${versionId}`, { method: 'PATCH', body: JSON.stringify(input) }),
  publishVersion: (strategyId: string, versionId: string) =>
    request<{ version: StrategyVersionDetailDto }>(`/strategies/${strategyId}/versions/${versionId}/publish`, { method: 'POST' }),
  deprecateVersion: (strategyId: string, versionId: string) =>
    request<{ version: StrategyVersionDetailDto }>(`/strategies/${strategyId}/versions/${versionId}/deprecate`, { method: 'POST' }),

  // market data (M2: historical ingestion over the shared candle store)
  listProviders: () => request<{ providers: RegisteredProvider[]; note?: string }>('/market-data/providers'),
  listInstruments: () => request<{ instruments: MarketInstrument[] }>('/markets/instruments'),
  getCandles: (params: CandleQueryParams) => {
    const qs = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined) qs.set(key, value);
    }
    return request<CandlesResponseDto>(`/market-data/candles?${qs.toString()}`);
  },
  getCoverage: () => request<CoverageResponseDto>('/market-data/coverage'),
  backfill: (input: BackfillRequest) =>
    request<BackfillResponseDto>('/market-data/backfill', { method: 'POST', body: JSON.stringify(input) }),

  // -------------------------------------------------------------------------
  // Backtests (M6 Phase 2 API, Phase 4 UI)
  // -------------------------------------------------------------------------

  /** GET /api/backtests — the caller's runs, newest first (owner-scoped). */
  listBacktests: (params: BacktestListParams = {}) =>
    request<BacktestListResponseDto>(
      `/backtests${toQueryString({
        strategyId: params.strategyId,
        versionId: params.versionId,
        limit: clampLimit(params.limit, MAX_BACKTESTS_LIMIT),
      })}`,
    ),

  /** POST /api/backtests — create a run, or replay an identical existing one. */
  createBacktest: (input: BacktestCreateInput) =>
    request<BacktestCreateResponseDto>('/backtests', { method: 'POST', body: JSON.stringify(input) }),

  /** GET /api/backtests/:id — one owned run with its stored trades. */
  getBacktest: (id: string) => request<BacktestRunDetailDto>(`/backtests/${encodeURIComponent(id)}`),

  /** GET /api/backtests/:id/trades — paginated trades for one owned run. */
  getBacktestTrades: (id: string, limit?: number) =>
    request<BacktestTradesResponseDto>(
      `/backtests/${encodeURIComponent(id)}/trades${toQueryString({ limit: clampLimit(limit, MAX_BACKTEST_TRADES) })}`,
    ),

  // -------------------------------------------------------------------------
  // Setups (M4 API — read + lifecycle)
  // -------------------------------------------------------------------------

  /** GET /api/setups — the caller's setups, newest first (owner-scoped). */
  listSetups: (params: SetupListParams = {}) =>
    request<SetupListResponseDto>(
      `/setups${toQueryString({
        strategyId: params.strategyId,
        versionId: params.versionId,
        state: params.state,
        direction: params.direction,
        limit: clampLimit(params.limit, MAX_SETUPS_LIMIT),
      })}`,
    ),

  /** GET /api/setups/:id — one owned setup plus its lifecycle event history. */
  getSetup: (id: string) => request<SetupDetailDto>(`/setups/${encodeURIComponent(id)}`),

  // -------------------------------------------------------------------------
  // M7.1 — deterministic evaluation (M3), detection (M4) and scoring (M5)
  // -------------------------------------------------------------------------

  /**
   * POST /api/strategies/:strategyId/versions/:versionId/evaluate — run the
   * deterministic M3 engine over stored candles at an explicit anchor.
   *
   * The body is exactly the contract's `{ asOf? }`: the evaluated instruments
   * come from the version's own market scope, so the client never sends an
   * instrument. The UI always supplies `asOf` so the anchor — and therefore the
   * result — is reproducible; omitting it would pin the API to the wall clock.
   * Store-only: this can never trigger a provider fetch.
   */
  evaluateVersion: (strategyId: string, versionId: string, input: EvaluationRequestInput = {}) =>
    request<EvaluationResultDto>(
      `/strategies/${encodeURIComponent(strategyId)}/versions/${encodeURIComponent(versionId)}/evaluate`,
      { method: 'POST', body: JSON.stringify(input) },
    ),

  /**
   * POST /api/strategies/:strategyId/versions/:versionId/detect — persist one
   * setup per qualifying direction at the explicit anchor.
   *
   * `created: false` means the (version, instrument, direction, anchor) setup
   * already existed and was returned unchanged — a replay, never a second setup.
   */
  detectSetup: (strategyId: string, versionId: string, input: DetectionRequestInput) =>
    request<DetectionResponseDto>(
      `/strategies/${encodeURIComponent(strategyId)}/versions/${encodeURIComponent(versionId)}/detect`,
      { method: 'POST', body: JSON.stringify(input) },
    ),

  /**
   * POST /api/setups/:setupId/score — score one owned setup with the M5 engine.
   *
   * `asOf` omitted means "the setup's own detection anchor"; `created: false`
   * is an idempotent replay of an existing (setup, engine, anchor) score.
   * Scoring never changes the setup's lifecycle and never edits the strategy.
   */
  scoreSetup: (setupId: string, input: SetupScoreRequestInput = {}) =>
    request<SetupScoreResponseDto>(`/setups/${encodeURIComponent(setupId)}/score`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),

  /** GET /api/setups/:setupId/scores — the append-only score history, newest anchor first. */
  listSetupScores: (setupId: string, limit?: number) =>
    request<SetupScoreHistoryResponseDto>(
      `/setups/${encodeURIComponent(setupId)}/scores${toQueryString({
        limit: clampLimit(limit, MAX_SCORE_HISTORY_LIMIT),
      })}`,
    ),

  /**
   * POST /api/setups/:setupId/transitions — request one M4 lifecycle
   * transition. `asOf` is required and becomes the event timestamp; a repeat
   * of the current state is an idempotent no-op (`transitioned: false`).
   */
  transitionSetup: (setupId: string, input: SetupTransitionRequest) =>
    request<SetupTransitionResponseDto>(`/setups/${encodeURIComponent(setupId)}/transitions`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),

  // -------------------------------------------------------------------------
  // Alerts (M6 Phase 2–3 API, Phase 4 UI)
  // -------------------------------------------------------------------------

  /** GET /api/alerts — the caller's alerts, newest first (owner-scoped). */
  listAlerts: (params: AlertListParams = {}) =>
    request<AlertListResponseDto>(
      `/alerts${toQueryString({
        strategyId: params.strategyId,
        status: params.status,
        limit: clampLimit(params.limit, MAX_ALERTS_LIMIT),
      })}`,
    ),

  /** GET /api/alerts/:id — one owned alert plus its stub delivery ledger. */
  getAlert: (id: string) => request<AlertDetailDto>(`/alerts/${encodeURIComponent(id)}`),

  /**
   * POST /api/alerts/:id/acknowledge — idempotent acknowledgement.
   *
   * The body is an explicit empty JSON object: the route parses the body with
   * a strict empty schema, and Fastify rejects a body-less request that
   * declares `Content-Type: application/json` — so the client always sends
   * `{}` (see test/api-client.test.ts for the body-less counterpart).
   */
  acknowledgeAlert: (id: string) =>
    request<AlertDetailDto>(`/alerts/${encodeURIComponent(id)}/acknowledge`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),

  /**
   * POST /api/setups/:setupId/alerts — generate an alert from an owned setup.
   * `created: false` with an alert is a dedup replay; `alert: null` means the
   * quality gate skipped generation (never an error).
   */
  generateAlert: (setupId: string, triggerState?: AlertTriggerState) =>
    request<AlertGenerateResponse>(`/setups/${encodeURIComponent(setupId)}/alerts`, {
      method: 'POST',
      body: JSON.stringify(triggerState ? { triggerState } : {}),
    }),

  // -------------------------------------------------------------------------
  // M9.1/M9.2 — notification preferences + push
  // -------------------------------------------------------------------------

  /** GET /api/notifications/preferences — owner-scoped preferences + quiet hours */
  getNotificationPreferences: () => request<NotificationPreferencesResponse>('/notifications/preferences'),

  /** PUT /api/notifications/preferences — update preferences */
  updateNotificationPreferences: (input: { preferences: { channel: string; enabled: boolean; endpointUrl?: string; signingSecret?: string }[]; quietHours?: QuietHours | null }) =>
    request<NotificationPreferencesResponse>('/notifications/preferences', {
      method: 'PUT',
      body: JSON.stringify(input),
    }),

  // 0041 — central notification system (inbox, settings, WhatsApp verification & consent)
  listNotifications: (query: { unread?: boolean; limit?: number; before?: string; category?: string } = {}) => {
    const params = new URLSearchParams();
    if (query.unread) params.set('unread', 'true');
    if (query.limit) params.set('limit', String(query.limit));
    if (query.before) params.set('before', query.before);
    if (query.category) params.set('category', query.category);
    const suffix = params.toString() ? `?${params.toString()}` : '';
    return request<UserNotificationListResponse>(`/notifications${suffix}`);
  },
  unreadNotificationCount: () => request<{ unreadCount: number }>('/notifications/unread-count'),
  markNotificationRead: (id: string) => request<{ updated: boolean }>(`/notifications/${encodeURIComponent(id)}/read`, { method: 'POST' }),
  markAllNotificationsRead: () => request<{ updated: number }>('/notifications/read-all', { method: 'POST' }),
  getNotificationSettings: () => request<UserNotificationSettings>('/notifications/settings'),
  updateNotificationSettings: (input: UserNotificationSettingsRequest) =>
    request<UserNotificationSettings>('/notifications/settings', { method: 'PUT', body: JSON.stringify(input) }),
  requestPhoneVerification: (phone: string) =>
    request<PhoneVerificationResponse>('/notifications/phone', { method: 'POST', body: JSON.stringify({ phone }) }),
  verifyPhone: (code: string) =>
    request<{ verified: boolean; maskedPhone: string | null; whatsappOptedIn: boolean }>('/notifications/phone/verify', {
      method: 'POST',
      body: JSON.stringify({ code }),
    }),
  removePhone: () => request<{ removed: boolean }>('/notifications/phone', { method: 'DELETE' }),
  whatsappOptIn: () => request<WhatsappConsentResponse>('/notifications/whatsapp/opt-in', { method: 'POST' }),
  whatsappOptOut: () => request<WhatsappConsentResponse>('/notifications/whatsapp/opt-out', { method: 'POST' }),
  whatsappMarketingOptIn: () => request<WhatsappConsentResponse>('/notifications/whatsapp/marketing/opt-in', { method: 'POST' }),
  whatsappMarketingOptOut: () => request<WhatsappConsentResponse>('/notifications/whatsapp/marketing/opt-out', { method: 'POST' }),

  /** GET /api/notifications/preferences/strategies — per-strategy routing */
  listStrategyNotificationPreferences: () => request<{ preferences: StrategyNotificationPreference[] }>('/notifications/preferences/strategies'),

  /** GET /api/notifications/preferences/strategies/:id */
  getStrategyNotificationPreference: (strategyId: string) =>
    request<{ preference: StrategyNotificationPreference | null }>(
      `/notifications/preferences/strategies/${encodeURIComponent(strategyId)}`,
    ),

  /** PUT /api/notifications/preferences/strategies/:id */
  updateStrategyNotificationPreference: (strategyId: string, input: StrategyNotificationPreferenceRequest) =>
    request<{ preference: StrategyNotificationPreference }>(
      `/notifications/preferences/strategies/${encodeURIComponent(strategyId)}`,
      { method: 'PUT', body: JSON.stringify(input) },
    ),

  /** GET /api/notifications/push/vapid-public-key */
  getVapidPublicKey: () => request<VapidPublicKeyResponse>('/notifications/push/vapid-public-key'),

  /** POST /api/notifications/push/subscriptions */
  subscribePush: (input: PushSubscriptionRequest) =>
    request<{ preference: NotificationPreference }>('/notifications/push/subscriptions', {
      method: 'POST',
      body: JSON.stringify(input),
    }),

  /** DELETE /api/notifications/preferences/:channel */
  deleteNotificationPreference: (channel: string) =>
    request<{ ok: boolean }>(`/notifications/preferences/${encodeURIComponent(channel)}`, { method: 'DELETE' }),

  // -------------------------------------------------------------------------
  // Scanner (M7.5 — live scanner / production market flow)
  // -------------------------------------------------------------------------

  /** GET /api/scanner/health — real production scanner health/status. */
  getScannerHealth: () => request<ScannerHealthDto>('/scanner/health'),

  /**
   * GET /api/scanner/runs — recent scanner runs.
   *
   * `scope` is omitted unless asked for, so the request URL (and the response)
   * is byte-identical to the pre-scope client:
   *  - `mine`   — the caller's own runs (server default);
   *  - `system` — the automatic scan cycle's runs (no tenant identifiers);
   *  - `all`    — own runs plus system runs, never another tenant's.
   */
  listScannerRuns: (params: { status?: string; limit?: number; scope?: ScannerRunScope } = {}) =>
    request<{ runs: ScannerRunDto[] }>(
      `/scanner/runs${toQueryString({
        status: params.status,
        limit: params.limit,
        scope: params.scope,
      })}`,
    ),

  /** POST /api/scanner/trigger — manual scan trigger. */
  triggerScanner: (input: ScannerTriggerRequestInput = {}) =>
    request<ScannerTriggerResponse>('/scanner/trigger', {
      method: 'POST',
      body: JSON.stringify(input),
    }),

  // -------------------------------------------------------------------------
  // M8.1 — execution architecture (read/status surface only; no order
  // submission exists or is exposed)
  // -------------------------------------------------------------------------

  /** GET /api/execution/automation — server-authoritative automation state. */
  getAutomationStatus: () => request<AutomationStatusDto>('/execution/automation'),

  /** GET /api/execution/status — execution readiness snapshot. */
  getExecutionStatus: () => request<ExecutionStatusDto>('/execution/status'),

  /** GET /api/execution/profiles — the caller's execution profiles. */
  listExecutionProfiles: () => request<{ profiles: ExecutionProfileDto[] }>('/execution/profiles'),

  /** GET /api/execution/orders — owner-scoped orders (empty in M8.1). */
  listExecutionOrders: (params: { limit?: number } = {}) =>
    request<{ orders: ExecutionOrderDto[] }>(`/execution/orders${toQueryString({ limit: params.limit })}`),

  /** GET /api/execution/positions — owner-scoped positions (empty in M8.1). */
  listExecutionPositions: (params: { limit?: number } = {}) =>
    request<{ positions: ExecutionPositionDto[] }>(`/execution/positions${toQueryString({ limit: params.limit })}`),

  /** GET /api/execution/events — owner-scoped execution audit trail. */
  listExecutionEvents: (params: { limit?: number } = {}) =>
    request<{ events: ExecutionAuditEventDto[] }>(`/execution/events${toQueryString({ limit: params.limit })}`),

  // -------------------------------------------------------------------------
  // M8.2 — risk policy (read + bounded update; no order submission)
  // -------------------------------------------------------------------------

  /** GET /api/risk/policy — owner-scoped policy + platform ceilings. */
  getRiskPolicy: () => request<RiskPolicyStatusDto>('/risk/policy'),

  /** PATCH /api/risk/policy — user settings, rejected if they exceed ceilings. */
  updateRiskPolicy: (input: RiskPolicyUpdateInput) =>
    request<RiskPolicyStatusDto>('/risk/policy', { method: 'PATCH', body: JSON.stringify(input) }),

  /** GET /api/risk/decisions — owner-scoped risk-decision audit trail. */
  listRiskDecisions: (params: { limit?: number } = {}) =>
    request<{ decisions: RiskDecisionDto[] }>(`/risk/decisions${toQueryString({ limit: params.limit })}`),

  // -------------------------------------------------------------------------
  // M8.3 — paper execution simulator (INTERNAL simulation only)
  //
  // These calls can only ever produce simulated orders/positions against the
  // platform's own candle store. There is no broker, demo account or live
  // endpoint on this client, and none of them accepts a price, size, approval
  // or P&L — identifiers only.
  // -------------------------------------------------------------------------

  /** GET /api/execution/paper/status — simulator readiness + simulated P&L. */
  getPaperStatus: () => request<PaperStatusDto>('/execution/paper/status'),

  /**
   * POST /api/execution/paper/simulate — simulate execution of the server's
   * decision for one owned setup. Body carries identifiers only.
   */
  simulatePaperExecution: (input: { setupId: string; executionProfileId: string; riskDecisionId?: string }) =>
    request<PaperSimulationResultDto>('/execution/paper/simulate', {
      method: 'POST',
      body: JSON.stringify(input),
    }),

  /** GET /api/execution/paper/orders — owner-scoped simulated orders. */
  listPaperOrders: (params: { limit?: number } = {}) =>
    request<{ orders: PaperOrderDto[] }>(`/execution/paper/orders${toQueryString({ limit: params.limit })}`),

  /** GET /api/execution/paper/positions — owner-scoped simulated positions. */
  listPaperPositions: (params: { limit?: number } = {}) =>
    request<{ positions: PaperPositionDto[] }>(
      `/execution/paper/positions${toQueryString({ limit: params.limit })}`,
    ),

  /** GET /api/execution/paper/fills — the append-only simulated fill ledger. */
  listPaperFills: (params: { limit?: number } = {}) =>
    request<{ fills: PaperFillDto[] }>(`/execution/paper/fills${toQueryString({ limit: params.limit })}`),

  /** GET /api/execution/paper/reconciliations — reconciliation trail. */
  listPaperReconciliations: (params: { limit?: number } = {}) =>
    request<{ reconciliations: ReconciliationDto[] }>(
      `/execution/paper/reconciliations${toQueryString({ limit: params.limit })}`,
    ),

  /** POST /api/execution/paper/evaluate — apply SL/TP to open simulated positions. */
  evaluatePaperPositions: () =>
    request<{ evaluated: number; closed: number; outcomes: PaperPositionOutcomeDto[] }>(
      '/execution/paper/evaluate',
      { method: 'POST', body: JSON.stringify({}) },
    ),

  /** POST /api/execution/paper/positions/:id/close — close at the server price. */
  closePaperPosition: (positionId: string) =>
    request<PaperPositionOutcomeDto>(`/execution/paper/positions/${positionId}/close`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),

  /** POST /api/execution/paper/reconcile — run the read-only consistency sweep. */
  reconcilePaperExecution: () =>
    request<{ ok: boolean; findings: string[]; reconciliations: ReconciliationDto[] }>(
      '/execution/paper/reconcile',
      { method: 'POST', body: JSON.stringify({}) },
    ),

  // -------------------------------------------------------------------------
  // M8.5 — provider-neutral reconciliation
  //
  // Read-only with respect to provider state. Triggering a run records a
  // snapshot + findings; resolving a finding updates bookkeeping only — no
  // cancel/resubmit/close. Automation remains OFF.
  // -------------------------------------------------------------------------

  /** GET /api/execution/reconciliation/status — aggregate reconciliation status. */
  getReconciliationStatus: () =>
    request<ReconciliationStatusDto>('/execution/reconciliation/status'),

  /** GET /api/execution/reconciliation/runs — owner-scoped runs. */
  listReconciliationRuns: (
    params: { limit?: number; executionProfileId?: string } = {},
  ) =>
    request<{ runs: ReconciliationRunDto[] }>(
      `/execution/reconciliation/runs${toQueryString({
        limit: clampLimit(params.limit, 200),
        executionProfileId: params.executionProfileId,
      })}`,
    ),

  /** GET /api/execution/reconciliation/runs/:id — one run with findings. */
  getReconciliationRun: (runId: string) =>
    request<ReconciliationRunDetailDto>(
      `/execution/reconciliation/runs/${encodeURIComponent(runId)}`,
    ),

  /** GET /api/execution/reconciliation/findings — owner-scoped findings. */
  listReconciliationFindings: (
    params: {
      limit?: number;
      executionProfileId?: string;
      state?: 'open' | 'acknowledged' | 'resolved' | 'ignored';
    } = {},
  ) =>
    request<{ findings: ReconciliationFindingDto[] }>(
      `/execution/reconciliation/findings${toQueryString({
        limit: clampLimit(params.limit, 200),
        executionProfileId: params.executionProfileId,
        state: params.state,
      })}`,
    ),

  /** POST /api/execution/reconciliation/runs — trigger an idempotent run. */
  triggerReconciliationRun: (input: {
    executionProfileId: string;
    trigger?: 'manual' | 'startup' | 'scheduled' | 'post_submit';
  }) =>
    request<ReconciliationTriggerResponse>('/execution/reconciliation/runs', {
      method: 'POST',
      body: JSON.stringify({
        executionProfileId: input.executionProfileId,
        trigger: input.trigger ?? 'manual',
      }),
    }),

  /** POST /api/execution/reconciliation/findings/:id/resolve — local resolution only. */
  resolveReconciliationFinding: (
    findingId: string,
    input: { action: 'acknowledge' | 'mark_resolved' | 'ignore'; note?: string },
  ) =>
    request<ReconciliationFindingDto>(
      `/execution/reconciliation/findings/${encodeURIComponent(findingId)}/resolve`,
      { method: 'POST', body: JSON.stringify(input) },
    ),

  // -------------------------------------------------------------------------
  // M8.6 — kill-switch & safety controls.
  // These calls can ONLY make the platform more stopped: arm/disarm your own
  // switches and emergency-stop. No live-trading control, no resume
  // shortcut, no global mutation.
  // -------------------------------------------------------------------------

  /** GET /api/execution/safety — owner-scoped switch status. */
  getSafetyStatus: () => request<KillSwitchStatusDto>('/execution/safety'),

  /** GET /api/execution/safety/events — append-only switch history. */
  listSafetyEvents: (params: { limit?: number } = {}) =>
    request<{ events: KillSwitchEventDto[] }>(
      `/execution/safety/events${toQueryString({ limit: params.limit })}`,
    ),

  /** POST /api/execution/safety/kill-switch/activate — arm a switch (reason required). */
  activateSafetyKillSwitch: (input: KillSwitchActivateInput) =>
    request<KillSwitchMutationResultDto>('/execution/safety/kill-switch/activate', {
      method: 'POST',
      body: JSON.stringify(input),
    }),

  /** POST /api/execution/safety/kill-switch/clear — disarm a switch you own. */
  clearSafetyKillSwitch: (input: KillSwitchClearInput) =>
    request<KillSwitchMutationResultDto>('/execution/safety/kill-switch/clear', {
      method: 'POST',
      body: JSON.stringify(input),
    }),

  /** POST /api/execution/safety/emergency-stop — panic button (always available). */
  emergencyStop: (reason?: string) =>
    request<EmergencyStopResultDto>('/execution/safety/emergency-stop', {
      method: 'POST',
      body: JSON.stringify(reason ? { reason } : {}),
    }),

  // -------------------------------------------------------------------------
  // Billing Step 9 — the sandbox checkout surface (/settings).
  //
  // Three calls, each sending only what the server accepts:
  //   - `ensureBillingCustomer` and `verifyBillingPayment` send the EMPTY `{}`
  //     body — the subject is the session user, so there is nothing to supply;
  //   - `checkoutBilling` sends exactly `{ cataloguePlan, interval }`, validated
  //     against the shared strict DTO before it leaves the browser, so no
  //     price, amount, currency, provider plan, callback URL, reference or
  //     idempotency key can be added by a caller of this client.
  //
  // The checkout answer is parsed through `billingCheckoutSessionDtoSchema`: a
  // response carrying a checkout reference, a provider identifier, an
  // idempotency key or the internal pricing snapshot is a client-side failure,
  // not something to render. Nothing here confirms a payment — the DTO pins
  // `paymentConfirmed`, `grantsExecution` and `canAccessAutomation` to false.
  // -------------------------------------------------------------------------

  /** POST /api/billing/customer — provision/use the caller's own billing customer (idempotent). */
  ensureBillingCustomer: () =>
    request<BillingCustomerProvisioningResult>('/billing/customer', {
      method: 'POST',
      body: EMPTY_JSON_BODY,
    }),

  /** POST /api/billing/checkout — initialize a sandbox checkout for one plan + interval. */
  checkoutBilling: async (input: BillingCheckoutRequestDto): Promise<BillingCheckoutSessionDto> =>
    billingCheckoutSessionDtoSchema.parse(
      await request<BillingCheckoutSessionDto>('/billing/checkout', {
        method: 'POST',
        body: JSON.stringify(billingCheckoutRequestDtoSchema.parse(input)),
      }),
    ),

  /** POST /api/billing/verify — verify the caller's own checkout and record evidence. */
  verifyBillingPayment: () =>
    request<BillingPaymentVerificationResult>('/billing/verify', {
      method: 'POST',
      body: EMPTY_JSON_BODY,
    }),

  /**
   * Billing Portal v1 — `GET /api/billing/portal`, the read-only overview.
   *
   * A body-less GET: there is nothing to send, because the subject is the
   * session user and every fact is server-derived. The answer is parsed through
   * `billingPortalSummaryDtoSchema`, so a response carrying an internal id, a
   * provider identifier, a reference, a hash or a pricing snapshot is a
   * client-side failure — never something to render. The overview grants
   * nothing: `canAccessAutomation` and `grantsExecution` are pinned `false` in
   * the DTO.
   */
  getBillingPortalSummary: async (): Promise<BillingPortalSummaryDto> =>
    billingPortalSummaryDtoSchema.parse(
      await request<BillingPortalSummaryDto>('/billing/portal'),
    ),

  /**
   * POST /api/billing/cancel — stop future renewals for the caller's OWN
   * provider-backed subscription. Nothing to send: the subject is the session
   * user. The answer is parsed through `billingCancellationResultDtoSchema`, so
   * a response smuggling provider identity is a client-side failure, never
   * something to render. Cancellation NEVER ends access to the period already
   * paid for.
   */
  cancelBillingSubscription: async (): Promise<BillingCancellationResultDto> =>
    billingCancellationResultDtoSchema.parse(
      await request<BillingCancellationResultDto>('/billing/cancel', {
        method: 'POST',
        body: EMPTY_JSON_BODY,
      }),
    ),

  /**
   * Billing Step 9b-R1 — bounded, session-scoped verified payment evidence.
   * The strict response contains only stored minor-unit amounts and persisted
   * instants; identifiers, provider references and pricing data cannot render.
   */
  getBillingVerifiedPaymentRecords: async (): Promise<BillingVerifiedPaymentRecordsDto> =>
    billingVerifiedPaymentRecordsDtoSchema.parse(
      await request<BillingVerifiedPaymentRecordsDto>('/billing/verified-payment-records'),
    ),
};

/** Summary row shape from the API list endpoint. */
export type StrategySummary = StrategySummaryDto;
