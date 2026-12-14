// Database
export { createPool, type DatabaseConfig } from './db/pool.js';
export {
  acquireSessionAdvisoryLock,
  readAdvisoryLockHolder,
  holderLogMeta,
  SessionAdvisoryLock,
  DEFAULT_ADVISORY_LOCK_ORPHAN_IDLE_MS,
  MAX_ADVISORY_LOCK_HEARTBEAT_MS,
  deriveAdvisoryLockTiming,
  advisoryLockErrorCode,
  type AdvisoryLockAcquireResult,
  type AdvisoryLockClient,
  type AdvisoryLockHolder,
  type AdvisoryLockLogger,
  type AdvisoryLockOptions,
  type AdvisoryLockRelease,
  type AdvisoryLockReleaseReason,
  type AdvisoryLockTiming,
  type AdvisoryLockVerification,
} from './db/advisory-lock.js';
export {
  runMigrations,
  migrationStatus,
  listMigrationFiles,
  MIGRATIONS_DIR,
  MIGRATION_LOCK_KEY,
  type MigrationFile,
  type MigrationRecord,
  type MigrationStatus,
  type RunMigrationsResult,
} from './db/migrate.js';

// Errors
export { DomainError, Errors, isDomainError, isPostgresDateTimeError } from './errors.js';

// Auth
export { hashPassword, verifyPassword } from './auth/passwords.js';
export { UserService, type CreateUserData, type LegalConsentRecord } from './auth/users.js';
export {
  AccountTokenService,
  generateAccountToken,
  hashAccountToken,
  PASSWORD_RESET_TTL_MS,
  EMAIL_VERIFICATION_TTL_MS,
  ACCOUNT_TOKEN_RESEND_COOLDOWN_MS,
  ACCOUNT_TOKEN_MAX_PER_HOUR,
  ACCOUNT_TOKEN_RETENTION_MS,
  type AccountTokenPurpose,
  type IssueResult,
  type EmailVerificationStatus,
} from './auth/account-tokens.js';
export { SessionService, MAX_SESSIONS_LISTED, type SessionRecord, type NewSessionMeta } from './auth/sessions.js';
export { OperatorAuthorizationService, OPERATOR_PERMISSIONS, type OperatorPermission, type OperatorAuthorizationRequest } from './auth/operator-authorization.js';
// Batch A (0043): legal consent records and account data requests.
export { LegalConsentService } from './auth/legal-consents.js';
export {
  AccountDataRequestService,
  MAX_DATA_REQUESTS_LISTED,
  type NewDataRequestMeta,
} from './auth/account-data-requests.js';
export { AuditService, readAuditEvents, type AuditEntry } from './audit.js';

// Strategies
export { StrategyService, type StrategyAuditMeta } from './strategies/strategies.js';
export { validatePublishable, type PublishValidationResult } from './strategies/validation.js';

// Deterministic strategy evaluation (M3)
export {
  EvaluationService,
  requiredWindows,
} from './strategies/evaluation/service.js';
export {
  createEvaluationEngine,
  deriveCandidate,
} from './strategies/evaluation/engine.js';
export {
  CONDITION_HANDLERS,
  parseParams,
  type ConditionHandler,
  type HandlerContext,
  type HandlerResult,
} from './strategies/evaluation/handlers.js';
export {
  atrWilder,
  bufferToPrice,
  candleAnatomy,
  countTouches,
  findFvg,
  findOrderBlock,
  findPivots,
  hourInSession,
  isDisplacement,
  isEngulfing,
  lastPivotHighAbove,
  lastPivotLowBelow,
  levelTolerance,
  sma,
  structuralTarget,
  structureBias,
  timeInSession,
  validPipSize,
  SESSION_WINDOWS_UTC,
  LEVEL_TOLERANCE_PCT,
  PIVOT_HALF_WIDTH,
  type Candle as EvaluationCandle,
  type CandleAnatomy,
  type Pivot,
  type Zone,
} from './strategies/evaluation/indicators.js';

// Market data / provider abstraction
export {
  createProviderRegistry,
  ProviderRegistry,
  type RegisteredProviderInfo,
} from './market-data/registry.js';
export { CandleStore, type ResolvedInstrument } from './market-data/candles.js';
export {
  IngestionService,
  mapProviderError,
  missingRanges,
  type BackfillRequest as IngestionBackfillRequest,
  type CandleReadRequest,
} from './market-data/ingestion.js';
export { ProviderBudgetExhaustedError } from './market-data/request-budget.js';
export {
  ScheduledIngestionService,
  SCHEDULED_INGESTION_ADVISORY_LOCK_KEY,
  nextRotationOffset,
  isRateLimitedError,
  DEFAULT_SCHEDULED_TIMEFRAMES,
  DEFAULT_SCHEDULED_LOOKBACK_CANDLES,
  DEFAULT_SCHEDULED_MAX_REQUESTS_PER_CYCLE,
  DEFAULT_SCHEDULED_MIN_INTERVAL_MS,
  MAX_SCHEDULED_INSTRUMENTS,
  type ScheduledIngestionResult,
  type ScheduledIngestionOptions,
  type ScheduledIngestionLogger,
} from './market-data/scheduled.js';

// Setup detection + lifecycle (M4)
export { SetupService } from './setups/service.js';
export { allowedTransitions, assertTransition, isTerminalState } from './setups/machine.js';
export { detectionLevels, mirrorPrice, type DetectionLevels } from './setups/levels.js';

// Deterministic backtesting (M6 Phase 1: pure engine; Phase 2: service + canonical hash)
export { runBacktest } from './backtest/engine.js';
export { BacktestService } from './backtest/service.js';
export {
  computeConfigHash,
  isValidConfigHash,
  CONFIG_HASH_RE as BACKTEST_CONFIG_HASH_RE,
} from './backtest/canonical.js';

// Setup alerts (M6 Phase 1: schema; Phase 2: service; Phase 3: stub sender)
export { AlertService } from './alerts/service.js';
export {
  StubAlertSender,
  NonStubSenderError,
  alertPayloadHash,
  canonicalize as canonicalizeAlertPayload,
  ALERT_PAYLOAD_HASH_RE,
  type AlertSender,
  type AlertSendRequest,
  type AlertSendResult,
} from './alerts/sender.js';

// Notification delivery pipeline (M7.3: outbox + worker + provider adapters)
export {
  NotificationOutbox,
  NOTIFICATION_FAIRNESS_LOCK_KEY,
  toNotificationDto,
  type Queryable,
  type NotificationJobRow,
  type EnqueueAlertNotificationArgs,
  type EnqueueResult,
  type AttemptResult,
  type CleanupPolicy,
  type OutboxDepth,
} from './notifications/outbox.js';
export {
  NotificationProviderRegistry,
  createNotificationProviderRegistry,
  type NotificationProvider,
  type NotificationOutcome,
  type NotificationSendRequest,
  type NotificationSendResult,
  type RegisteredNotificationProviderInfo,
} from './notifications/provider.js';
export {
  renderAlertNotification,
  notificationPayloadHash,
  notificationIdempotencyKey,
  formatPrice as formatNotificationPrice,
  NOTIFICATION_HASH_RE,
  type RenderAlertNotificationArgs,
} from './notifications/render.js';
export {
  DeliveryWorker,
  backoffDelayMs,
  DEFAULT_DELIVERY_RETRY_POLICY,
  type DeliveryRetryPolicy,
  type DeliveryWorkerLogger,
  type DeliveryWorkerOptions,
  type WorkerRunResult,
  type WorkerMaintenanceResult,
} from './notifications/worker.js';
export {
  createResendEmailProvider,
  isResendConfigured,
  RESEND_PROVIDER_NAME,
  RESEND_DEFAULT_BASE_URL,
  type ResendEmailConfig,
} from './notifications/email-resend.js';
export {
  renderPasswordResetEmail,
  renderEmailVerificationEmail,
  resolveAppOrigin,
  accountLinkUrl,
  escapeHtml,
  passwordResetTtlLabel,
  PASSWORD_RESET_TEMPLATE,
  EMAIL_VERIFICATION_TEMPLATE,
  type AccountEmailContent,
} from './notifications/account-emails.js';
export {
  createSmtpEmailProvider,
  isSmtpConfigured,
  classifySmtpError,
  buildMessageId,
  SMTP_PROVIDER_NAME,
  type SmtpEmailConfig,
  type SmtpEmailProvider,
} from './notifications/email.js';
export {
  createWebhookNotificationProvider,
  WEBHOOK_PROVIDER_NAME,
  type WebhookProviderConfig,
  type WebhookNotificationProvider,
} from './notifications/webhook.js';
export {
  createPushNotificationProvider,
  PUSH_PROVIDER_NAME,
  type PushProviderConfig,
  type PushNotificationProvider,
} from './notifications/push.js';
export { resolveWebhookDestination, isUnsafeAddress, type ResolvedWebhookDestination } from './notifications/webhook-security.js';
export {
  NotificationPreferenceService,
  type NotificationDeliveryTarget,
  type PreferenceQueryable,
} from './notifications/preferences.js';
export { redactSecrets, describeError, REDACTED, MAX_ERROR_CHARS } from './notifications/redact.js';
export {
  EnvKeySecretManager,
  NoopSecretManager,
  createSecretManager,
  looksEncrypted,
  SECRET_MANAGER_KEY_VERSION,
  type SecretManager,
  type EncryptedSecret,
  SecretManagerError,
} from './notifications/secret-manager.js';

// Central notification system (0041): user inbox + shared outbox + WhatsApp + admin alerts
export type { MessagePayload, AnyNotificationPayload, MessageSendRequest } from './notifications/message-types.js';
export {
  createWhatsAppCloudProvider,
  isWhatsAppConfigured,
  buildWhatsAppMessageBody,
  WHATSAPP_PROVIDER_NAME,
  DEFAULT_WHATSAPP_API_ORIGIN,
  type WhatsAppCloudConfig,
  type WhatsAppCloudProvider,
  type WhatsAppMessageBody,
} from './notifications/whatsapp.js';
export {
  MessageDispatcher,
  type MessageJobRow,
  type MessagePayloadJson,
  type MessageRunResult,
  type MessageMaintenanceResult,
  type MessageDispatcherOptions,
  type MessageQueryable,
} from './notifications/message-dispatcher.js';
export {
  WhatsAppWebhookHandler,
  classifyWhatsAppWebhook,
  verifyWhatsAppSignature,
  WHATSAPP_OPT_OUT_KEYWORDS,
  WHATSAPP_SIGNATURE_HEADER,
  type WhatsAppDeliveryStatus,
  type WhatsAppWebhookFacts,
  type WhatsAppWebhookResult,
} from './notifications/whatsapp-webhook.js';
export {
  UserNotificationService,
  renderUserNotification,
  type NotifyInput,
  type NotifyResult,
  type UserNotificationServiceOptions,
  type UserNotificationChannels,
  type UserNotificationPool,
  DEFAULT_APP_ORIGIN,
} from './notifications/user-notifications.js';
export {
  PhoneVerificationService,
  UserNotificationSettingsService,
  PhoneVerificationError,
  normalizeToE164,
  PHONE_VERIFICATION_TTL_MS,
  PHONE_VERIFICATION_RESEND_COOLDOWN_MS,
  PHONE_VERIFICATION_MAX_ATTEMPTS,
  PHONE_VERIFICATION_MAX_PER_HOUR,
  PHONE_VERIFICATION_TEMPLATE,
  DEFAULT_PHONE_COUNTRY,
  type PhoneVerificationServiceDeps,
} from './notifications/user-notification-settings.js';
export {
  AdminAlertService,
  recoveryGuidance,
  DEFAULT_ADMIN_ALERT_POLICY,
  type AdminAlertRecipients,
  type AdminAlertChannelAvailability,
  type AdminAlertPolicy,
  type ApplyCheckResult,
  type AdminAlertStateView,
} from './notifications/admin-alerts.js';
export { MonitoringService } from './monitoring/service.js';
export {
  runSubscriptionExpiryReminders,
  subscriptionReminderTier,
  SUBSCRIPTION_EXPIRY_REMINDER_DAYS,
  type SubscriptionExpiryReminderDeps,
  type SubscriptionExpiryReminderResult,
} from './billing/expiry-reminders.js';

// Scoring (foundation re-exports)
export { qualityGrade, QUALITY_GRADE_BANDS } from '@veltrixeye/contracts';

// Deterministic setup quality scoring (M5)
export { ScoringService } from './scoring/service.js';
export {
  createQualityScoringEngine,
  scoreSetupQuality,
  parseScoringContext,
  M5_COMPONENT_WEIGHTS,
  M5_FAILING_DIRECTION_CAP,
  type M5ComponentName,
} from './scoring/engine.js';

// Billing / Entitlements
export * from './billing/index.js';

// Live scanner (M7.5) — production market-data and scanner pipeline
export * from './scanner/index.js';

// Execution architecture (M8.1) — safety boundary only; no provider can trade
export * from './execution/index.js';

// Risk management engine (M8.2) — server-authoritative, fail-closed; does not execute
export * from './risk/index.js';

// M10: isolated non-live transport foundation; not registered with production execution.
export * from './execution/transport/index.js';
