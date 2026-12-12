import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import type pg from 'pg';
import type { AssetClass } from '@veltrixeye/contracts';
import type { AppConfig } from './config.js';
import { isProduction } from './config.js';
import { errorHandler } from './errors.js';
import { configuredSecrets } from './safe-error-log.js';
import { createClientIdentityResolver } from './client-identity.js';
import {
  redactSecrets,
  UserService,
  SessionService,
  OperatorAuthorizationService,
  LegalConsentService,
  AccountDataRequestService,
  StrategyService,
  AuditService,
  createProviderRegistry,
  CandleStore,
  IngestionService,
  ScheduledIngestionService,
  EvaluationService,
  SetupService,
  ScoringService,
  BacktestService,
  AlertService,
  StubAlertSender,
  ScannerService,
  // M7.3 delivery pipeline
  createNotificationProviderRegistry,
  createSmtpEmailProvider,
  createResendEmailProvider,
  createWebhookNotificationProvider,
  createPushNotificationProvider,
  createSecretManager,
  NotificationOutbox,
  NotificationPreferenceService,
  DeliveryWorker,
  // 0041 central notification system
  createWhatsAppCloudProvider,
  MessageDispatcher,
  UserNotificationService,
  PhoneVerificationService,
  // Batch 2 account recovery + e-mail verification
  AccountTokenService,
  UserNotificationSettingsService,
  AdminAlertService,
  MonitoringService,
  // M8.1 execution architecture (safety boundary only — no provider can trade)
  createExecutionProviderRegistry,
  createPaperExecutionProvider,
  createMT5ExecutionProvider,
  MT5BridgeCapabilitySigner,
  MT5BridgeHttpTransport,
  type MT5BridgeCapabilityIssued,
  type MT5BridgeSubmitReceiptLookup,
  DisabledMT5Transport,
  ProviderMutationLedger,
  createSubmitBarrierHandoff,
  type SubmitBarrierHandoff,
  PaperExecutionService,
  CandleStoreMarketPriceSource,
  KillSwitchService,
  SafetyControlsService,
  ExecutionProfileService,
  AutomationService,
  ExecutionIntakeService,
  ExecutionQueryService,
  ReconciliationService,
  PaperReconciliationSnapshotProvider,
  ProviderReconciliationSnapshotProvider,
  RiskEngineService,
  ExecutionAuthorizationService,
  createAuthorizationContextHandoff,
  ExecutionCompositionService,
  type ProviderRegistry,
  type NotificationProviderRegistry,
  type NotificationProvider,
  type BillingProviderRegistry,
  type BillingWebhookReceiver,
  type DeliveryRetryPolicy,
  type ExecutionProviderRegistry,
} from '@veltrixeye/core';
import { healthRoutes } from './routes/health.js';
import { recordRetentionSweep } from './retention-liveness.js';
import { consoleDeliveryLogger } from './delivery-worker.js';
import type { PaystackFetchFn } from '@veltrixeye/provider-paystack';
import { authRoutes } from './routes/auth.js';
import { accountRecoveryRoutes } from './routes/account-recovery.js';
import { AccountEmailSender } from './account-emails.js';
import { BackgroundTasks, shutdownDrainBudgetMs } from './background-tasks.js';
import { userRoutes } from './routes/users.js';
import { strategyRoutes } from './routes/strategies.js';
import { marketDataRoutes } from './routes/market-data.js';
import { setupRoutes } from './routes/setups.js';
import { backtestRoutes } from './routes/backtests.js';
import { alertRoutes } from './routes/alerts.js';
import { notificationRoutes } from './routes/notifications.js';
import { userNotificationRoutes } from './routes/user-notifications.js';
import { registerWhatsAppWebhookRoutes } from './routes/whatsapp-webhook.js';
import { billingRoutes } from './routes/billing.js';
import {
  composeBillingProvider,
  composeBillingWebhookReceiver,
  type BillingCompositionStatus,
} from './billing-composition.js';
import type { FxSourceObservationService } from '@veltrixeye/core';
import { scannerRoutes } from './routes/scanner.js';
import { fxSourceRoutes } from './routes/fx-source.js';
import { consoleFxSourceLogger, createFxSourceObservationService } from './fx-source-runner.js';
import {
  executionRoutes,
  paperExecutionRoutes,
  reconciliationRoutes,
  safetyRoutes,
} from './routes/execution.js';
import { riskRoutes } from './routes/risk.js';

export interface AppContext {
  pool: pg.Pool;
  users: UserService;
  sessions: SessionService;
  /** DBA-provisioned per-user operator permission checks; no permissions cached in the API. */
  operatorAuthorization: OperatorAuthorizationService;
  strategies: StrategyService;
  audit: AuditService;
  providerRegistry: ProviderRegistry;
  candles: CandleStore;
  ingestion: IngestionService;
  /** P1: scheduled/pre-emptive candle ingestion (cache warming before scans). */
  scheduledIngestion: ScheduledIngestionService;
  evaluation: EvaluationService;
  setups: SetupService;
  scoring: ScoringService;
  backtests: BacktestService;
  alerts: AlertService;
  scanner: ScannerService;
  /**
   * Billing FX source observations (read-only): reads the APPROVED publisher's
   * page, validates and records what it published, and reports staleness. It
   * holds no rate-version store and has no publication path — an observation
   * never prices a payment and never bypasses the `need_source` approval
   * boundary. Unconfigured transport is a normal state: the check reports
   * `unavailable` instead of inventing a rate.
   */
  fxSource: FxSourceObservationService;
  /**
   * Billing PR3: the billing-provider registry (the only billing-provider-aware
   * object). It is EMPTY unless a sandbox Paystack key is configured — see
   * `composeBillingProvider` — so a caller that reaches for a billing provider
   * gets a loud failure instead of a half-configured integration. `status`
   * records why, without secrets, for boot logs and operators.
   */
  billingProviders: BillingProviderRegistry;
  billingComposition: BillingCompositionStatus;
  /**
   * Billing Step 5.2: the secure webhook receiver (signature verification,
   * seam normalization, local subject resolution and the ledger write).
   * `null` when no sandbox key is configured — the webhook route then simply
   * does not exist (404), the same fail-closed posture as the registry.
   */
  billingWebhook: BillingWebhookReceiver | null;
  /** M7.3: channel → provider adapter registry (the only provider-aware object). */
  notificationProviders: NotificationProviderRegistry;
  /** Direct SMTP adapter handle used only by the separately gated diagnostic route. */
  smtpTestProvider: NotificationProvider | null;
  /** M7.3: durable outbox — writes/reads `notification_deliveries`. */
  notifications: NotificationOutbox;
  preferences: NotificationPreferenceService;
  /** M7.3: the delivery worker (run in-process, by cron, or manually). */
  deliveryWorker: DeliveryWorker;
  /** M7.3: the retry/lease policy derived from the environment. */
  deliveryPolicy: DeliveryRetryPolicy;
  /** 0041: user inbox + outbound copies (`notifications`, `message_deliveries`). */
  userNotifications: UserNotificationService;
  /** 0041: shared outbox dispatcher for user and administrative messages. */
  messageDispatcher: MessageDispatcher;
  /** 0041: phone verification + WhatsApp/marketing consent. */
  phoneVerification: PhoneVerificationService;
  /** Batch 2: password-reset + e-mail verification tokens (hashed at rest, single-use). */
  accountTokens: AccountTokenService;
  /** Batch A (0043): read-back of the legal documents a user accepted (append-only rows written at registration). */
  legalConsents: LegalConsentService;
  /** Batch A (0043): export/deletion REQUESTS — records only; nothing is exported or deleted automatically. */
  dataRequests: AccountDataRequestService;
  /** Batch 2: sends account links through the registered e-mail adapter (no outbox). */
  accountEmails: AccountEmailSender;
  /** Batch 2: post-response work (account recovery / verification mail) drained on shutdown. */
  background: BackgroundTasks;
  /** 0041: per-user channel/category switches (essential categories locked). */
  notificationSettings: UserNotificationSettingsService;
  /** 0041: administrative alert state (dedupe/cooldown/escalation) — never user-facing. */
  adminAlerts: AdminAlertService;
  /** 0041: applies prober reports to alert state. */
  monitoring: MonitoringService;
  /**
   * M8.1: execution architecture bundle. Safety boundary only — the single
   * registered provider (paper) reports not-ready and refuses every trading
   * operation, and no route exposes order submission.
   */
  execution: {
    providers: ExecutionProviderRegistry;
    closeMT5Bridge(): void;
    killSwitches: KillSwitchService;
    profiles: ExecutionProfileService;
    automation: AutomationService;
    intake: ExecutionIntakeService;
    queries: ExecutionQueryService;
    risk: RiskEngineService;
    /**
     * B2: the existing Gate 9 durable provider-mutation ledger. The canonical
     * provider-submit boundary (`submitOrderThroughGate9`) is the only path
     * that may authorize a provider mutation; B1 will invoke it from the
     * execution composition layer. No production route invokes it today.
     */
    providerMutations: ProviderMutationLedger;
    /** Trusted mTLS bridge receipt lookup; null means no durable bridge record. */
    lookupMT5SubmitReceipt(clientOrderId: string): Promise<MT5BridgeSubmitReceiptLookup | null>;
    /**
     * B2: the one-shot barrier handoff wired into the production MT5
     * provider's `gate9` predicate. With no dispatcher invocation it stays
     * empty, so the legacy MT5 boundary refuses every submit — the
     * fail-closed posture is preserved.
     */
    submitHandoff: SubmitBarrierHandoff;
    /**
     * B1: server-issued, one-shot, TTL-bound execution authorization.
     * After gates pass, composition mints an authorization here and hands
     * its opaque id to the provider boundary, which consumes it exactly once.
     */
    authorization: ExecutionAuthorizationService;
    /**
     * B1: the single authoritative execution composition layer unifying
     * intake → gates → risk → readiness → broker/account server-resolved →
     * server-issued one-shot auth → Gate 9 prepareSubmit → submitOrderThroughGate9.
     * No second submit path exists.
     */
    composition: ExecutionCompositionService;
    /**
     * M8.3: internal deterministic paper simulator. No broker, no credential,
     * no external trading call — every order it writes is simulated.
     */
    paper: PaperExecutionService;
    /**
     * M8.5: provider-neutral order & position reconciliation. Fail-closed,
     * idempotent, concurrency-safe. Destructive corrective actions are gated
     * OFF; mismatches produce findings for manual resolution.
     */
    reconciliation: ReconciliationService;
    /**
     * M8.6: safety controls — kill-switch status/history for every scope the
     * account owns, the emergency stop (arm switch + automation OFF + profiles
     * disabled, one transaction), and the loss-limit circuit-breaker wiring.
     * Stopping is always allowed; nothing here can arm execution.
     */
    safety: SafetyControlsService;
  };
}

export function createAppContext(
  pool: pg.Pool,
  config: AppConfig,
  options?: {
    /**
     * TEST-ONLY transport injection for the billing adapter. Production never
     * passes this: the adapter then uses global fetch. Tests inject a stub so
     * an end-to-end composition can exercise live mode without any network.
     */
    billingFetchFn?: PaystackFetchFn;
  },
): AppContext {
  const audit = new AuditService(pool);
  const providerRegistry = createProviderRegistry();
  const candles = new CandleStore(pool);
  const strategies = new StrategyService(pool, audit);
  // M3: reads the shared candle store ONLY (never the ingestion fetch-through),
  // so evaluation never triggers a provider call.
  const evaluation = new EvaluationService(pool, strategies, candles);
  const setups = new SetupService(pool, evaluation, candles);

  // M7.3 — notification delivery. The registry is the ONLY place a channel is
  // bound to an adapter; an unconfigured email adapter is still registered
  // when its credentials exist, and simply omitted when they do not, so the
  // worker records `unavailable` instead of faking a delivery.
  // M9.2 — secret manager for webhook/push secrets at rest (AES-256-GCM)
  // Production fails closed if WEBHOOK_SECRET_ENCRYPTION_KEY missing.
  const secretManager = createSecretManager(config.notification.secret.encryptionKey, config.NODE_ENV);

  const notificationProviders = createNotificationProviderRegistry();
  const emailProvider = createSmtpEmailProvider(config.notification.email);
  const resendEmailProvider = createResendEmailProvider(config.notification.resend);
  // Prefer Resend's HTTPS API on hosted platforms (Render Free blocks SMTP).
  // Retain SMTP as a compatibility fallback when no Resend key is configured.
  if (resendEmailProvider.configured) notificationProviders.register(resendEmailProvider);
  else if (emailProvider.configured) notificationProviders.register(emailProvider);
  // M9.1 — webhook is endpoint-configured per notification preference.
  notificationProviders.register(createWebhookNotificationProvider({ timeoutMs: config.notification.retry.timeoutMs }));
  // M9.2 — push provider (Web Push with VAPID)
  if (config.notification.push.enabled) {
    const pushProvider = createPushNotificationProvider({
      vapidPublicKey: config.notification.push.publicKey,
      vapidPrivateKey: config.notification.push.privateKey,
      subject: config.notification.push.subject,
      timeoutMs: config.notification.push.timeoutMs,
    });
    // Register push even if not fully configured? M7.3 pattern: email only if configured, webhook always.
    // For push, we register always so worker can record unavailable vs delivered honestly,
    // but only if enabled flag true. The provider itself reports configured:false when keys missing.
    notificationProviders.register(pushProvider);
  }

  // 0041 — WhatsApp Business Platform (Cloud API). Registered whenever the
  // switch is on; the adapter itself reports `configured: false` without the
  // token/phone-number id, so jobs are recorded `unavailable`, never faked.
  if (config.notification.whatsapp.enabled) {
    notificationProviders.register(createWhatsAppCloudProvider(config.notification.whatsapp));
  }
  const whatsappProvider = notificationProviders.get('whatsapp');
  const emailProviderRegistered = notificationProviders.get('email');

  // User-facing WhatsApp requires BOTH the Cloud API credentials and the
  // inbound webhook secret: Meta requires STOP opt-outs to be honoured, which
  // is only possible with the verified webhook. Until then no WhatsApp copy is
  // queued for users and phone verification answers 503 (the UI says why).
  const userWhatsappReady = () => Boolean(whatsappProvider?.configured) && Boolean(config.notification.whatsapp.appSecret);
  const userNotifications = new UserNotificationService(pool, {
    channels: {
      email: { enabled: true, configured: Boolean(emailProviderRegistered?.configured) },
      whatsapp: { enabled: config.notification.whatsapp.enabled, configured: userWhatsappReady() },
    },
    appOrigin: config.PUBLIC_APPLICATION_ORIGIN || undefined,
  });
  const phoneVerification = new PhoneVerificationService({
    pool,
    pepper: config.notification.phoneVerification.pepper,
    notifications: userNotifications,
    whatsappConfigured: userWhatsappReady,
    emailConfigured: () => Boolean(emailProviderRegistered?.configured),
    exposeCodesInDev: config.notification.phoneVerification.exposeCodesInDev,
  });
  const notificationSettings = new UserNotificationSettingsService(
    pool,
    phoneVerification,
    {
      whatsapp: userWhatsappReady,
      email: () => Boolean(emailProviderRegistered?.configured),
    },
  );
  const messageDispatcher = new MessageDispatcher(pool, notificationProviders, {
    policy: config.notification.retry,
    // Consent is re-checked at SEND time, not just at enqueue time: a user who
    // opts out (or whose number is no longer verified) between the two never
    // receives the queued message. Lookup failures fail closed.
    maySendUserWhatsApp: async (job) =>
      job.user_id !== null &&
      // The code digest travels with the job so a superseded verification code
      // is refused at send time (L6).
      (await phoneVerification.maySendWhatsApp(
        job.user_id,
        job.template,
        job.recipient,
        job.payload.whatsapp?.kind === 'template' ? job.payload.whatsapp.codeHash ?? null : null,
      )),
    redact: (text) =>
      redactSecrets(text, [
        config.notification.email.pass,
        config.notification.resend.apiKey,
        config.notification.push.privateKey,
        config.notification.secret.encryptionKey,
        config.notification.whatsapp.token,
        config.notification.whatsapp.phoneNumberId,
        config.notification.phoneVerification.pepper,
      ]),
    logger: consoleDeliveryLogger('[messages]'),
  });
  const adminAlerts = new AdminAlertService(pool, {
    notifications: userNotifications,
    recipients: { email: config.notification.adminAlerts.email || null, whatsapp: config.notification.adminAlerts.whatsapp || null },
    availability: {
      email: Boolean(emailProviderRegistered?.configured),
      whatsapp: Boolean(whatsappProvider?.configured),
    },
    policy: {
      reminderMs: config.notification.adminAlerts.reminderMs,
      escalationThreshold: config.notification.adminAlerts.escalationThreshold,
    },
  });
  const monitoring = new MonitoringService({ pool, alerts: adminAlerts });

  const notifications = new NotificationOutbox(
    pool,
    {
      maxAttempts: config.notification.retry.maxAttempts,
    },
    secretManager,
  );
  const preferences = new NotificationPreferenceService(pool, secretManager);
  const deliveryWorker = new DeliveryWorker(pool, notificationProviders, config.notification.retry, {
    retention: config.notification.retention,
    secretManager,
    // Defence in depth: adapters redact their own secrets, and the worker also
    // scrubs the credentials THIS deployment configured out of any provider
    // error before it is stored in `last_error` or written to a log line.
    redact: (text) =>
      redactSecrets(text, [
        config.notification.email.pass,
        config.notification.resend.apiKey,
        config.notification.push.privateKey,
        config.notification.secret.encryptionKey,
      ]),
    logger: consoleDeliveryLogger('[notification-delivery]'),
  });

  const ingestion = new IngestionService(pool, providerRegistry, candles);
  // P1 — scheduled/pre-emptive candle ingestion (cache warming).
  const scheduledIngestion = new ScheduledIngestionService(pool, ingestion, {
    lookbackCandles: config.scheduledIngestion.lookbackCandles,
    maxRequestsPerCycle: config.scheduledIngestion.maxRequestsPerCycle,
    minIntervalMs: config.scheduledIngestion.minIntervalMs,
    logger: {
      info: (msg, meta) => {
        if (config.NODE_ENV === 'production') {
          console.info(`[scheduled-ingestion] ${msg}`, meta ? JSON.stringify(meta) : '');
        }
      },
      warn: (msg, meta) => console.warn(`[scheduled-ingestion] ${msg}`, meta ? JSON.stringify(meta) : ''),
      error: (msg, meta) => console.error(`[scheduled-ingestion] ${msg}`, meta ? JSON.stringify(meta) : ''),
    },
  });
  // Billing FX source observations (read-only). The transport is the pinned
  // Bank of Ghana reader (one host, one URL, ONE attempt, no retry, redirects
  // refused); everything else — validation, dedup, the append-only record and
  // staleness — is the core service. Nothing here publishes or approves.
  const fxSource = createFxSourceObservationService(pool, {
    timeoutMs: config.fxSource.timeoutMs,
    logger: consoleFxSourceLogger('[fx-source]'),
  });

  const backtests = new BacktestService(pool, strategies, candles);
  const alerts = new AlertService(pool, strategies, new StubAlertSender(), notifications, preferences, {
    // "View setup" deep link in the alert e-mail — the same public origin the
    // Notification Centre uses for its links; never inferred per request.
    appOrigin: config.PUBLIC_APPLICATION_ORIGIN || undefined,
  });
  const scoring = new ScoringService(pool, strategies, evaluation);

  // M8.1/M8.3 — execution architecture + the internal paper simulator.
  // Exactly ONE provider registers (paper), bound to the in-process simulator:
  // there is no broker connectivity anywhere, and the provider refuses every
  // order that does not carry a server-issued authorization.
  const executionProviders = createExecutionProviderRegistry();
  // M8.6: the deployment-level global kill switch (EXECUTION_GLOBAL_KILL_SWITCH)
  // pins the platform stop ON regardless of DB state; no API can clear it.
  const killSwitches = new KillSwitchService(pool, {
    globalForced: config.EXECUTION_GLOBAL_KILL_SWITCH,
  });
  const automation = new AutomationService(pool, killSwitches, audit);
  const risk = new RiskEngineService(
    pool,
    { killSwitches, audit },
    {
      logger: {
        info: (msg, meta) => {
          if (config.NODE_ENV === 'production') {
            console.info(`[risk] ${msg}`, meta ? JSON.stringify(meta) : '');
          }
        },
        warn: (msg, meta) => console.warn(`[risk] ${msg}`, meta ? JSON.stringify(meta) : ''),
      },
    },
  );
  // M8.3 — the paper simulator is created BEFORE the provider so the provider
  // can be bound to it; the service resolves the provider lazily (below) so
  // there is no construction cycle.
  const paperMarket = new CandleStoreMarketPriceSource(pool);
  // Assigned after `createPaperExecutionProvider` so the provider can close
  // over the simulator without a construction cycle. `const` would be a TDZ
  // error at `paperService.submitAuthorizedOrder` below.
  // eslint-disable-next-line prefer-const
  let paperService: PaperExecutionService;
  const paperProvider = createPaperExecutionProvider({
    simulator: {
      submitAuthorizedOrder: (args) => paperService.submitAuthorizedOrder(args),
    },
  });
  executionProviders.register(paperProvider);
  // B1/B2 — canonical provider-submit boundary (Gate 9) + authorization/composition.
  //
  // Production MT5 posture: disconnected by default; explicit server-only
  // demo bridge opt-in is possible, while independent bridge-submit and
  // automation pins remain off unless deliberately configured. Live remains
  // hard-stopped, and the bridge has no route to bypass the existing gates.
  // In the default configuration `DisabledMT5Transport` means no endpoint,
  // credentials, terminal, or network path exists.
  //   - the `gate9` predicate (from the handoff) — a submit may only reach
  //     the provider's pre-flight if the canonical dispatcher has durably
  //     consumed a single-use Gate 9 barrier for the exact mutation.
  //   - the `authorization` predicate — B1 server-issued, one-shot, TTL-bound
  //     authorization that must exactly match the request AND the complete
  //     immutable execution context (H1), armed one-shot by the composition
  //     immediately before the submit; replay, different mutation, different
  //     context, or expired auth is refused before any transport call.
  //   - No production route bypasses this: all broker submits go through
  //     ExecutionCompositionService → submitOrderThroughGate9 → MT5 provider.
  //     No direct transport.submitOrder call exists in apps/.
  //
  // This adds no live MT5 execution, no broker credentials, no network
  // integration, and no schema change — Gate 9 ledger remains durable authority.
  const providerMutationLedger = new ProviderMutationLedger(pool);
  const mt5SubmitHandoff = createSubmitBarrierHandoff();
  const executionAuthorization = new ExecutionAuthorizationService();
  const executionAuthHandoff = createAuthorizationContextHandoff(executionAuthorization);
  let mt5BridgeTransport: InstanceType<typeof MT5BridgeHttpTransport> | null = null;
  let mt5Symbols = new Map<string, string>();
  if (config.MT5_BRIDGE_ENABLED) {
    const rawSymbols = JSON.parse(config.MT5_BRIDGE_SYMBOLS_JSON) as Record<string, { brokerSymbol: string; assetClass: AssetClass }>;
    mt5Symbols = new Map(Object.entries(rawSymbols).map(([canonical, entry]) => [canonical, entry.brokerSymbol]));
    const symbolMetadata = new Map(Object.entries(rawSymbols).map(([canonical, entry]) => [canonical, entry]));
    const capabilitySigner = new MT5BridgeCapabilitySigner({ secret: config.MT5_BRIDGE_HMAC_KEY,
      accountRef: config.MT5_BRIDGE_ACCOUNT_REF, broker: config.MT5_BRIDGE_BROKER, server: config.MT5_BRIDGE_SERVER });
    mt5BridgeTransport = new MT5BridgeHttpTransport({
      baseUrl: config.MT5_BRIDGE_URL, ca: config.MT5_BRIDGE_CA_PEM,
      cert: config.MT5_BRIDGE_CLIENT_CERT_PEM, key: config.MT5_BRIDGE_CLIENT_KEY_PEM,
      accountRef: config.MT5_BRIDGE_ACCOUNT_REF, broker: config.MT5_BRIDGE_BROKER,
      server: config.MT5_BRIDGE_SERVER, timeoutMs: config.MT5_BRIDGE_TIMEOUT_MS,
      mutationsEnabled: config.MT5_BRIDGE_SUBMIT_ENABLED, capabilitySigner, symbols: symbolMetadata,
      onCapabilityIssued: (binding: MT5BridgeCapabilityIssued) => providerMutationLedger.recordMT5BridgeCapabilityIssued(binding),
      verifySubmitReceipt: (lookup) => providerMutationLedger.verifyMT5BridgeSubmitReceipt(lookup),
    });
  }
  executionProviders.register(createMT5ExecutionProvider(mt5BridgeTransport ?? new DisabledMT5Transport(), {
    enabled: config.MT5_BRIDGE_ENABLED,
    mutationEnabled: config.MT5_BRIDGE_SUBMIT_ENABLED,
    environment: 'demo',
    broker: config.MT5_BRIDGE_ENABLED ? config.MT5_BRIDGE_BROKER : null,
    server: config.MT5_BRIDGE_ENABLED ? config.MT5_BRIDGE_SERVER : null,
    accountRef: config.MT5_BRIDGE_ENABLED ? config.MT5_BRIDGE_ACCOUNT_REF : null,
    symbols: mt5Symbols,
  }, { gate9: mt5SubmitHandoff.gate9, authorization: executionAuthHandoff.authorization }));
  const executionProfilesService = new ExecutionProfileService(pool, executionProviders, audit);
  // M8.3 paper simulator — created BEFORE the composition so the composed
  // paper path (M6) can hand operations to it. The B1 authorization service
  // is injected for the composed entry only; the direct simulate() flow is
  // unchanged and never touches it.
  paperService = new PaperExecutionService(
    pool,
    {
      market: paperMarket,
      risk,
      killSwitches,
      automation,
      audit,
      provider: () => executionProviders.get(paperProvider.id),
      b1Authorization: executionAuthorization,
    },
    {
      logger: {
        info: (msg, meta) => {
          if (config.NODE_ENV === 'production') {
            console.info(`[paper] ${msg}`, meta ? JSON.stringify(meta) : '');
          }
        },
        warn: (msg, meta) => console.warn(`[paper] ${msg}`, meta ? JSON.stringify(meta) : ''),
      },
    },
  );
  // B1 composition service — created after providers, killSwitches, risk, audit, ledger,
  // handoffs, authorization, and the paper simulator so it can compose all of them.
  // The service itself does not register a provider; the broker path invokes
  // submitOrderThroughGate9 and the paper path hands to PaperExecutionService.
  const executionComposition = new ExecutionCompositionService(
    pool,
    {
      automation,
      killSwitches,
      providers: executionProviders,
      risk,
      audit,
      providerMutations: providerMutationLedger,
      submitHandoff: mt5SubmitHandoff,
      authorization: executionAuthorization,
      authHandoff: executionAuthHandoff,
      paper: paperService,
    },
  );

  const execution = {
    providers: executionProviders,
    closeMT5Bridge: () => mt5BridgeTransport?.close(),
    killSwitches,
    providerMutations: providerMutationLedger,
    lookupMT5SubmitReceipt: (clientOrderId: string) => {
      if (!mt5BridgeTransport) throw new Error('MT5 bridge receipt lookup is unavailable');
      return mt5BridgeTransport.lookupSubmitReceipt(clientOrderId);
    },
    submitHandoff: mt5SubmitHandoff,
    authorization: executionAuthorization,
    authHandoff: executionAuthHandoff,
    composition: executionComposition,
    profiles: executionProfilesService,
    automation,
    intake: new ExecutionIntakeService(
      pool,
      { automation, killSwitches, providers: executionProviders, audit, risk },
      {
        logger: {
          info: (msg, meta) => {
            if (config.NODE_ENV === 'production') {
              console.info(`[execution] ${msg}`, meta ? JSON.stringify(meta) : '');
            }
          },
          warn: (msg, meta) => console.warn(`[execution] ${msg}`, meta ? JSON.stringify(meta) : ''),
        },
      },
    ),
    queries: new ExecutionQueryService(pool),
    risk,
    paper: paperService,
    safety: new SafetyControlsService(pool, { killSwitches, automation, audit }),
    reconciliation: new ReconciliationService(
      pool,
      {
        getProvider: (id) => executionProviders.get(id),
        snapshots: {
          // M8.5: composition root dispatches to the owner-scoped paper
          // snapshot provider for paper profiles, and the generic provider
          // adapter for anything else (which in M8.5 returns unavailable
          // for the disabled MT5 transport — fail-closed).
          async getSnapshot(args) {
            if (args.providerId === 'paper') {
              return new PaperReconciliationSnapshotProvider(pool).getSnapshot(args);
            }
            return new ProviderReconciliationSnapshotProvider((id) =>
              executionProviders.get(id),
            ).getSnapshot(args);
          },
        },
        audit,
      },
    ),
  };

  // M7.5 — live scanner (production market-data and scanner pipeline)
  const scanner = new ScannerService(pool, providerRegistry, candles, ingestion, evaluation, setups, scoring, alerts, {
    providerTimeoutMs: config.scanner.providerTimeoutMs,
    maxRetries: config.scanner.maxRetries,
    retryBaseMs: config.scanner.retryBaseMs,
    retryMaxMs: config.scanner.retryMaxMs,
    expectedIntervalMs: config.scanner.intervalMs,
    leaseMs: config.scanner.leaseMs,
    runRetentionDays: config.scanner.runRetentionDays,
    // F15 observability: every sweep attempt (including one that deletes
    // nothing) is recorded in-process so `GET /api/health` can prove the
    // maintenance path executes without a worker token, a log search or a
    // production SQL session. Counts and timings only — see retention-liveness.ts.
    onRetentionSweep: (observation) => recordRetentionSweep(observation),
    redact: (text) =>
      redactSecrets(text, [
        config.TWELVE_DATA_API_KEY,
        config.scanner.workerToken,
        config.notification.worker.token,
        config.notification.email.pass,
        config.notification.push.privateKey,
        config.notification.secret.encryptionKey,
        config.PAYSTACK_SECRET_KEY,
      ]),
    logger: {
      info: (msg, meta) => {
        if (config.NODE_ENV === 'production') {
          console.info(`[scanner] ${msg}`, meta ? JSON.stringify(meta) : '');
        }
      },
      warn: (msg, meta) => console.warn(`[scanner] ${msg}`, meta ? JSON.stringify(meta) : ''),
      error: (msg, meta) => console.error(`[scanner] ${msg}`, meta ? JSON.stringify(meta) : ''),
    },
  });

  // Billing PR3 — Paystack SANDBOX composition. Registered only when the
  // configuration carries a usable test key; transient data (a fresh FX rate,
  // an active plan epoch) deliberately does not gate registration, because a
  // rate that ages out must never unregister a provider. Data-dependent
  // decisions fail closed per call instead (stale rate → refuse to price,
  // epoch mismatch → refuse to charge).
  const billing = composeBillingProvider(
    pool,
    config,
    options?.billingFetchFn !== undefined ? { fetchFn: options.billingFetchFn } : undefined,
  );
  // Billing Step 5.2 — the secure webhook receiver. Exists only when the
  // provider is registered (a sandbox key is configured); with no key the
  // route does not exist, so nothing half-configured is reachable.
  const billingWebhook = composeBillingWebhookReceiver(pool, billing.registry, config);

  return {
    pool,
    users: new UserService(pool),
    sessions: new SessionService(pool, config.SESSION_TTL_DAYS),
    operatorAuthorization: new OperatorAuthorizationService(pool),
    strategies,
    audit,
    providerRegistry,
    candles,
    ingestion,
    scheduledIngestion,
    evaluation,
    // M4: consumes the M3 evaluation service; writes setups + state events,
    // never scores, never providers.
    setups,
    // M5: consumes the M3 evaluation service to rebuild the scoring context;
    // writes append-only setup_scores + refreshes setups.quality_score,
    // never transitions setups, never providers.
    scoring,
    // M6 Phase 2: backtest service (pure engine + store-only reads + idempotent persistence)
    backtests,
    // M6 Phase 2 / M7.3: alert service (eligible states, M5 gate, dedup, stub
    // ledger) + the durable outbox hand-off. Alert generation still performs
    // NO external I/O: it enqueues a job, the worker delivers it.
    alerts,
    // M7.5: live scanner
    scanner,
    // Billing: read-only FX source observations (never the pricing authority)
    fxSource,
    billingProviders: billing.registry,
    billingComposition: billing.status,
    billingWebhook,
    notificationProviders,
    smtpTestProvider: emailProvider.configured ? emailProvider : null,
    notifications,
    preferences,
    deliveryWorker,
    userNotifications,
    messageDispatcher,
    phoneVerification,
    accountTokens: new AccountTokenService(pool),
    legalConsents: new LegalConsentService(pool),
    dataRequests: new AccountDataRequestService(pool),
    background: new BackgroundTasks(),
    accountEmails: new AccountEmailSender({
      provider: emailProviderRegistered ?? null,
      appOrigin: config.PUBLIC_APPLICATION_ORIGIN,
      timeoutMs: config.notification.email.timeoutMs,
    }),
    notificationSettings,
    adminAlerts,
    monitoring,
    deliveryPolicy: config.notification.retry,
    // M8.1: execution architecture (safety boundary; no provider can trade)
    execution,
  };
}

/**
 * One-shot startup housekeeping (M7.2): remove sessions that have passed
 * their TTL. Sessions are created on every successful login and otherwise
 * linger until their expiry — the platform runs no scheduler by design, so
 * boot is the only place this cleanup can happen. Removing expired rows
 * bounds `sessions` growth and keeps the per-user session list small.
 * Returns the number of rows removed.
 */
export async function runStartupHousekeeping(ctx: AppContext): Promise<number> {
  const sessions = await ctx.sessions.deleteExpired();
  // Batch 2: the same boot-only sweep bounds `account_tokens` (rows a week
  // past expiry/consumption/revocation). Independent of the session sweep so
  // a failure in one never hides the other's result; the token sweep is
  // best-effort and must not block boot.
  const tokens = await ctx.accountTokens.deleteExpired().catch(() => 0);
  return sessions + tokens;
}

/**
 * One-shot delivery recovery (M7.3): return outbox jobs that a previous
 * process claimed but never finished — a crash, a deploy or an instance that
 * was stopped mid-delivery — to `pending` (or dead-letter them when their
 * retry budget is gone). Two bounded UPDATEs, no provider I/O, never throws:
 * a recovery failure must not block boot (the next worker run retries it).
 */
export async function runStartupDeliveryRecovery(
  ctx: AppContext,
): Promise<{ recovered: number; deadLettered: number }> {
  return ctx.deliveryWorker.recoverStale();
}

/**
 * One-shot scanner recovery (M7.5 / F3): mark stale running scanner runs as failed
 * after a crash/restart. Cheap: one bounded UPDATE, no provider I/O.
 */
export async function runStartupScannerRecovery(
  ctx: AppContext,
  leaseMs?: number,
): Promise<{ recovered: number }> {
  return ctx.scanner.recoverStaleRuns(leaseMs);
}

/**
 * Optional overrides for {@link buildApp}.
 *
 * `logger` exists so tests can capture what the API actually writes to a log
 * sink (a pino destination) and assert on it — without it, logging is off
 * outside production and a logging regression is invisible. Production never
 * passes it and keeps deriving the level from configuration.
 */
export interface BuildAppOptions {
  logger?: FastifyServerOptions['logger'];
}

/**
 * Pino-level redaction: last line of defence for anything that reaches a log
 * sink. Every handler is expected to build its own safe, allow-listed payload
 * (see `safe-error-log.ts`), but a future `req.log.error({ err })` must not be
 * able to write a stack trace, an `Authorization`/`Cookie` header or a field
 * named like a credential. Censoring is structural, so the field survives with
 * `[redacted]` and the line stays useful.
 *
 * Exported so tests can drive a capture sink with the EXACT production
 * configuration instead of a lookalike.
 */
export const LOGGER_REDACT_PATHS = [
  // A serialized exception: the stack is never worth the risk it carries.
  'err.stack', '*.err.stack', 'error.stack', '*.error.stack',
  // The message is the highest-risk part of a serialized exception: a driver
  // error quotes the connection string (password included) and a provider
  // error echoes the submitted key. Any call site that still passes a raw
  // exception under `err` therefore loses the message too — the type and the
  // code stay, and the routes that need a readable reason use `logErrorSafely`
  // (which writes a *scrubbed, truncated* message under `error`, untouched by
  // these paths). This is the backstop, not the primary control.
  'err.message', '*.err.message',
  'err.headers.authorization', '*.err.headers.authorization',
  'req.headers.authorization', '*.req.headers.authorization',
  'req.headers.cookie', '*.req.headers.cookie',
  'req.headers["set-cookie"]', '*.req.headers["set-cookie"]',
  // Fields named like a credential, at the top level and one level down.
  ...['password', 'passwd', 'secret', 'token', 'authorization', 'apiKey', 'api_key',
    'accessToken', 'refreshToken', 'connectionString', 'databaseUrl', 'DATABASE_URL']
    .flatMap((field) => [field, `*.${field}`]),
];

/**
 * Build the Fastify app WITHOUT listening.
 * Tests use `app.inject()` against this factory.
 */
export async function buildApp(
  config: AppConfig,
  ctx: AppContext,
  options: BuildAppOptions = {},
): Promise<FastifyInstance> {
  const app = Fastify({
    logger:
      options.logger ??
      (config.NODE_ENV === 'production'
        ? { level: config.LOG_LEVEL, redact: { paths: LOGGER_REDACT_PATHS, censor: '[redacted]' } }
        : false),
    /**
     * Client-IP resolution — pinned to the proxies that actually front this
     * service, never `true`.
     *
     * `req.ip` keys every rate limit and is what `audit_events.ip` /
     * `sessions.ip` record, so the trust list is a security boundary:
     * proxy-addr walks `X-Forwarded-For` from the socket outward and returns
     * the first address NOT in the list.
     *
     *  - `true` (the previous value) trusted every hop ⇒ `req.ip` was the
     *    LEFTMOST header value, which any client can set. This API is publicly
     *    reachable on *.onrender.com, so a caller could rotate that header and
     *    mint a fresh bucket per request (300/min global, 10/min login,
     *    60/min candles, 5/min backfill) — defeating all of them.
     *  - a NUMBER such as `1` does not mean "one hop" in Fastify 5: hop-count
     *    trust cannot validate the immediate peer, so Fastify fails closed and
     *    trusts nothing. Every request would then key on Render's load
     *    balancer address, collapsing all users into a single bucket.
     *  - the explicit list in `config.trustedProxies` (Cloudflare's published
     *    edge ranges + Render's internal hops, overridable via
     *    TRUSTED_PROXY_CIDRS) is the narrowest correct setting: spoofed
     *    entries sit to the LEFT of the address Cloudflare appended, so the
     *    walk stops at the real client and never reads them.
     *
     * Trade-off (documented in trust-proxy.ts and docs/deployment.md): traffic
     * proxied by the Vercel web app resolves to Vercel's egress address,
     * because Vercel publishes no egress range to pin. Coarser buckets, never
     * a client-chosen key. That path is attributed per browser WITHOUT a
     * pinned range by the signed client-identity header verified below
     * (client-identity.ts); TRUSTED_PROXY_CIDRS stays untouched.
     */
    trustProxy: config.trustedProxies,
    bodyLimit: 256 * 1024, // 256 KB — strategy configs are small; reject fat payloads
  });

  // The central handler logs unhandled exceptions, so it needs the deployment
  // credentials to substitute before writing them. Computed once per app, not
  // per error.
  const errorLogSecrets = configuredSecrets(config);
  app.setErrorHandler((err, req, reply) => {
    // Fastify hands the handler an unknown thrown value; a non-Error is still
    // answered generically, so normalising here keeps the contract honest.
    const asError = err instanceof Error ? err : new Error(String(err));
    errorHandler(asError, req, reply, errorLogSecrets);
  });
  app.setNotFoundHandler((_req, reply) => {
    void reply.code(404).send({
      error: { code: 'not_found', message: 'Route not found' },
    });
  });

  await app.register(cookie);
  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] },
    },
    crossOriginResourcePolicy: { policy: 'same-origin' },
    referrerPolicy: { policy: 'no-referrer' },
    xFrameOptions: { action: 'deny' }, // the API serves no framable content
    hsts: isProduction(config)
      ? { maxAge: 31536000, includeSubDomains: true, preload: false }
      : false,
  });

  // Global API rate limit (per client); credential endpoints get stricter
  // per-route overrides (see routes/auth.ts via route config).
  // Note: the plugin THROWS the builder's result, so we return an Error
  // tagged with statusCode 429 and let the central error handler send it.
  //
  // The key is the VERIFIED client identity (apps/api/src/client-identity.ts):
  // a valid `X-VeltrixEye-Client` token — HMAC-signed by the web app, which is
  // the only holder of the secret and sees the browser address in Vercel's
  // overwritten headers — contributes the signed address, so browser traffic
  // proxied by Vercel gets one bucket per browser instead of one for the
  // whole site. Every other request (direct API traffic, health checks,
  // webhooks, internal calls, a forged or expired token) keys on `req.ip`,
  // which is only a safe key because `trustProxy` above is pinned to the real
  // infrastructure hops: the first address in the X-Forwarded-For chain that
  // is NOT Cloudflare/Render-internal, so a caller cannot pick it by setting
  // the header (regression tests in apps/api/test/api.test.ts → "rate limits
  // cannot be bypassed …" and apps/api/test/client-identity.test.ts).
  const clientIdentity = createClientIdentityResolver({
    secrets: [config.CLIENT_IP_SIGNING_SECRET, config.CLIENT_IP_SIGNING_SECRET_PREVIOUS],
    warn: (message) => app.log.warn(message),
  });
  const signedForwardingEnabled = config.CLIENT_IP_SIGNING_SECRET !== '' || config.CLIENT_IP_SIGNING_SECRET_PREVIOUS !== '';
  app.log.info(
    signedForwardingEnabled
      ? '[client-identity] signed client-IP forwarding: enabled — rate limits key on the verified address when a valid token is present'
      : '[client-identity] signed client-IP forwarding: disabled (CLIENT_IP_SIGNING_SECRET unset) — web-proxied traffic shares the egress bucket',
  );
  await app.register(rateLimit, {
    global: true,
    max: 300,
    timeWindow: '1 minute',
    keyGenerator: (req) => clientIdentity.rateLimitKey(req),
    errorResponseBuilder: (_req, context) => {
      const err = new Error(
        `Rate limit exceeded. Try again in ${Math.ceil((context.ttl ?? 0) / 1000)}s.`,
      ) as Error & { statusCode: number; rateLimited: boolean };
      err.statusCode = 429;
      err.rateLimited = true;
      return err;
    },
  });

  await healthRoutes(app, ctx);
  await authRoutes(app, ctx, config);
  await accountRecoveryRoutes(app, ctx, config);
  await userRoutes(app, ctx, config);
  await strategyRoutes(app, ctx, config);
  await marketDataRoutes(app, ctx, config);
  await setupRoutes(app, ctx, config);
  await backtestRoutes(app, ctx, config);
  await alertRoutes(app, ctx, config);
  await notificationRoutes(app, ctx, config);
  await userNotificationRoutes(app, ctx, config);
  await registerWhatsAppWebhookRoutes(app, ctx, config);
  await billingRoutes(app, ctx, config);
  await scannerRoutes(app, ctx, config);
  await fxSourceRoutes(app, ctx, config);
  await executionRoutes(app, ctx, config);
  await paperExecutionRoutes(app, ctx, config);
  await reconciliationRoutes(app, ctx, config);
  await safetyRoutes(app, ctx, config);
  await riskRoutes(app, ctx, config);

  app.addHook('onClose', async () => {
    ctx.execution.closeMT5Bridge();
    await ctx.scanner.waitForInFlight().catch(() => {});
    // Batch 2: let a mail that was promised just before the shutdown leave the
    // process (bounded by the provider budget; never hangs on a stuck provider).
    const drainBudgetMs = shutdownDrainBudgetMs(config.notification.email.timeoutMs);
    const drained = await ctx.background.waitForInFlight(drainBudgetMs).catch(() => null);
    if (drained?.timedOut) {
      // Static text only: how much post-response work had to be abandoned.
      console.error(`[background] shutdown drain timed out after ${drainBudgetMs} ms, ${drained.pending} task(s) abandoned`);
    }
  });

  return app;
}
