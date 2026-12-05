import { z } from 'zod';

/**
 * Central notification system — contracts.
 *
 * Two audiences share ONE delivery engine but are otherwise kept apart:
 *
 *   user scope   — every registered user: in-app history + email + WhatsApp,
 *                  driven by per-category/channel preferences and, for
 *                  WhatsApp, a verified phone number and explicit consent.
 *   admin scope  — operational alerts for the operator (website/API/backup
 *                  monitoring). Never visible through user endpoints; has its
 *                  own recipients, dedupe state and delivery rows.
 *
 * Event categories map onto the product's eleven notification types:
 *   account   — welcome & verification (1)
 *   security  — security alerts, password/important account changes (2, 3)
 *   strategy  — scan completion, strategy alerts & signal updates, important
 *               strategy notices (4, 5, 6)
 *   billing   — subscription activation/status, payment receipts, expiry
 *               reminders (7, 8, 9)
 *   platform  — announcements, service interruptions & maintenance (10, 11)
 *
 * Rules encoded here (and enforced again in the service and the dispatcher):
 *   - `security` and `account` are ESSENTIAL for in-app and email: a user can
 *     never switch them off. WhatsApp always needs consent regardless.
 *   - Strategy/billing/platform are user-controlled per category.
 *   - Billing and subscription events originate only from trusted server-side
 *     code paths (activation CLI, verified-payment confirmation); no endpoint
 *     lets a client synthesize one.
 */

export const USER_NOTIFICATION_CATEGORIES = ['account', 'security', 'strategy', 'billing', 'platform'] as const;
export type UserNotificationCategory = (typeof USER_NOTIFICATION_CATEGORIES)[number];

/** Categories a user may switch off. Everything else is essential. */
export const USER_CONTROLLED_CATEGORIES = ['strategy', 'billing', 'platform'] as const;
export type UserControlledCategory = (typeof USER_CONTROLLED_CATEGORIES)[number];

export const ESSENTIAL_NOTIFICATION_CATEGORIES = ['account', 'security'] as const;

export const USER_NOTIFICATION_CHANNELS = ['in_app', 'email', 'whatsapp'] as const;
export type UserNotificationChannel = (typeof USER_NOTIFICATION_CHANNELS)[number];

/** Channels that leave the process through a provider adapter. */
export const DELIVERABLE_USER_NOTIFICATION_CHANNELS = ['email', 'whatsapp'] as const;
export type DeliverableUserNotificationChannel = (typeof DELIVERABLE_USER_NOTIFICATION_CHANNELS)[number];

/**
 * Every event the platform can notify a user about. Server-side only.
 *
 * There is deliberately NO scan-completion event: a finished market scan is
 * internal telemetry, not a user-facing fact. Users are notified about
 * trading setups (the alert outbox e-mail, and `strategy_alert`) only.
 */
export const USER_NOTIFICATION_EVENT_TYPES = [
  'welcome',
  'account_verified',
  'security_alert',
  'password_changed',
  'phone_changed',
  'strategy_alert',
  'strategy_update',
  'strategy_notice',
  'subscription_activated',
  'subscription_status_changed',
  'payment_receipt',
  'subscription_expiring',
  'announcement',
  'service_status',
] as const;
export type UserNotificationEventType = (typeof USER_NOTIFICATION_EVENT_TYPES)[number];

export const USER_NOTIFICATION_SEVERITIES = ['info', 'warning', 'critical'] as const;
export type UserNotificationSeverity = (typeof USER_NOTIFICATION_SEVERITIES)[number];

/** Category + default severity for every event type (single source of truth). */
export const USER_NOTIFICATION_EVENT_CATALOGUE = {
  welcome: { category: 'account', severity: 'info' },
  account_verified: { category: 'account', severity: 'info' },
  security_alert: { category: 'security', severity: 'warning' },
  password_changed: { category: 'security', severity: 'warning' },
  phone_changed: { category: 'security', severity: 'warning' },
  strategy_alert: { category: 'strategy', severity: 'warning' },
  strategy_update: { category: 'strategy', severity: 'info' },
  strategy_notice: { category: 'strategy', severity: 'info' },
  subscription_activated: { category: 'billing', severity: 'info' },
  subscription_status_changed: { category: 'billing', severity: 'warning' },
  payment_receipt: { category: 'billing', severity: 'info' },
  subscription_expiring: { category: 'billing', severity: 'warning' },
  announcement: { category: 'platform', severity: 'info' },
  service_status: { category: 'platform', severity: 'warning' },
} as const satisfies Record<UserNotificationEventType, { category: UserNotificationCategory; severity: UserNotificationSeverity }>;

export function userNotificationCategoryOf(eventType: UserNotificationEventType): UserNotificationCategory {
  return USER_NOTIFICATION_EVENT_CATALOGUE[eventType].category;
}

export function userNotificationSeverityOf(eventType: UserNotificationEventType): UserNotificationSeverity {
  return USER_NOTIFICATION_EVENT_CATALOGUE[eventType].severity;
}

export function isEssentialUserNotificationCategory(category: UserNotificationCategory): boolean {
  return (ESSENTIAL_NOTIFICATION_CATEGORIES as readonly string[]).includes(category);
}

export const userNotificationEventTypeSchema = z.enum(USER_NOTIFICATION_EVENT_TYPES);
export const userNotificationCategorySchema = z.enum(USER_NOTIFICATION_CATEGORIES);
export const userNotificationSeveritySchema = z.enum(USER_NOTIFICATION_SEVERITIES);

export const MAX_USER_NOTIFICATION_DATA_BYTES = 4096;
export const MAX_USER_NOTIFICATION_TITLE = 160;
export const MAX_USER_NOTIFICATION_BODY = 2000;
export const DEFAULT_USER_NOTIFICATION_PAGE_SIZE = 25;
export const MAX_USER_NOTIFICATION_PAGE_SIZE = 100;
export const MAX_USER_NOTIFICATION_HISTORY_PER_USER = 500;

/**
 * Structured, non-sensitive facts attached to a notification (e.g. a run id,
 * a plan code, a strategy id). Rendered text is ALWAYS produced server-side
 * from these; clients never supply title/body for events they trigger.
 */
export const userNotificationDataSchema = z
  .object({
    strategyId: z.string().uuid().optional(),
    alertId: z.string().uuid().optional(),
    runId: z.string().uuid().optional(),
    scanRunId: z.string().uuid().optional(),
    /** Aggregated, non-identifying scan facts. */
    setupsDetected: z.number().int().min(0).optional(),
    plan: z.string().min(1).max(32).optional(),
    interval: z.string().min(1).max(32).optional(),
    amountMinor: z.number().int().min(0).optional(),
    currency: z.string().min(3).max(3).optional(),
    expiresAt: z.string().datetime().optional(),
    /** Deep link inside the web app (`/alerts/…`, `/settings`). Relative only. */
    link: z.string().min(1).max(300).refine((value) => value.startsWith('/') && !value.startsWith('//'), 'link must be an in-app path').optional(),
  })
  .strict();
export type UserNotificationData = z.infer<typeof userNotificationDataSchema>;

export const userNotificationItemSchema = z
  .object({
    id: z.string().uuid(),
    category: userNotificationCategorySchema,
    eventType: userNotificationEventTypeSchema,
    severity: userNotificationSeveritySchema,
    title: z.string().min(1).max(MAX_USER_NOTIFICATION_TITLE),
    body: z.string().min(1).max(MAX_USER_NOTIFICATION_BODY),
    data: userNotificationDataSchema.nullable(),
    readAt: z.string().datetime().nullable(),
    createdAt: z.string().datetime(),
    /** Per-channel delivery state for this item (never the recipient). */
    deliveries: z.array(
      z
        .object({
          channel: z.enum(DELIVERABLE_USER_NOTIFICATION_CHANNELS),
          status: z.enum(['pending', 'processing', 'delivered', 'failed', 'unavailable', 'skipped']),
          failureCategory: z.enum(['none', 'configuration', 'transient', 'permanent', 'timeout', 'stale', 'unknown', 'consent']),
          lastAttemptAt: z.string().datetime().nullable(),
        })
        .strict(),
    ),
  })
  .strict();
export type UserNotificationItem = z.infer<typeof userNotificationItemSchema>;

export const USER_NOTIFICATION_CURSOR_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z\|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * True for a REAL calendar date-time in the cursor's fixed shape. The regex
 * only checks digit classes, so `9999-99-99T99:99:99.999999Z` or February 30
 * would pass it and PostgreSQL would reject the cast — that must be a client
 * error (400), never a 500. Server-issued cursors come from `to_char` of a
 * real timestamp and always satisfy this.
 */
export function isValidNotificationCursorTimestamp(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.\d{6}Z$/.exec(value);
  if (!match) return false;
  // Six captures are guaranteed by the regex; the defaults only satisfy the
  // compiler's unchecked-index access.
  const [year = 0, month = 0, day = 0, hour = 0, minute = 0, second = 0] = match.slice(1, 7).map(Number);
  if (year < 1 || month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 59) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] ?? 0;
  return day <= daysInMonth;
}

export const userNotificationCursorSchema = z
  .string()
  .regex(USER_NOTIFICATION_CURSOR_RE, 'invalid notification cursor')
  .refine((value) => isValidNotificationCursorTimestamp(value.split('|')[0] ?? ''), { message: 'invalid notification cursor' });
export const userNotificationListQuerySchema = z
  .object({
    unread: z
      .enum(['true', 'false'])
      .optional()
      .transform((value) => value === 'true'),
    limit: z.coerce.number().int().min(1).max(MAX_USER_NOTIFICATION_PAGE_SIZE).default(DEFAULT_USER_NOTIFICATION_PAGE_SIZE),
    /**
     * Opaque keyset cursor returned as `nextBefore`: `<created_at with
     * microseconds>Z|<id>`. Millisecond precision would skip or repeat rows
     * created within the same millisecond, so clients must pass it back verbatim.
     */
    before: userNotificationCursorSchema.optional(),
    category: userNotificationCategorySchema.optional(),
  })
  .strict();
export type UserNotificationListQuery = z.infer<typeof userNotificationListQuerySchema>;

export const userNotificationListResponseSchema = z
  .object({
    notifications: z.array(userNotificationItemSchema),
    unreadCount: z.number().int().min(0),
    nextBefore: userNotificationCursorSchema.nullable(),
  })
  .strict();
export type UserNotificationListResponse = z.infer<typeof userNotificationListResponseSchema>;

export const userNotificationUnreadCountResponseSchema = z.object({ unreadCount: z.number().int().min(0) }).strict();

/** User-facing settings view. The phone is masked; consent state is explicit. */
export const whatsappStatusSchema = z
  .object({
    /** Whether a verified phone number is on file. */
    verified: z.boolean(),
    /** Masked E.164 (`+233••••••123`) — the full number is never returned. */
    maskedPhone: z.string().min(8).max(20).nullable(),
    /** A verification is in flight (code issued, not yet confirmed). */
    verificationPending: z.boolean(),
    verificationExpiresAt: z.string().datetime().nullable(),
    /** Resend cooldown: epoch ms until another code may be requested. */
    resendAfterMs: z.number().int().min(0),
    /** Explicit WhatsApp opt-in (requires a verified number). */
    optedIn: z.boolean(),
    optedInAt: z.string().datetime().nullable(),
    optedOutAt: z.string().datetime().nullable(),
    /** Separate consent for marketing/promotional messages. */
    marketingOptedIn: z.boolean(),
    marketingOptedInAt: z.string().datetime().nullable(),
    verifiedAt: z.string().datetime().nullable(),
  })
  .strict();
export type WhatsappStatus = z.infer<typeof whatsappStatusSchema>;

export const userNotificationSettingsSchema = z
  .object({
    channels: z.object({
      inApp: z.boolean(),
      email: z.boolean(),
      whatsapp: z.boolean(),
    }).strict(),
    categories: z.object({
      account: z.literal(true),
      security: z.literal(true),
      strategy: z.boolean(),
      billing: z.boolean(),
      platform: z.boolean(),
    }).strict(),
    /** Categories the user cannot switch off (informational, for the UI). */
    lockedCategories: z.array(userNotificationCategorySchema),
    whatsapp: whatsappStatusSchema,
    /** True when the deployment has a configured WhatsApp provider. */
    whatsappAvailable: z.boolean(),
    emailAvailable: z.boolean(),
  })
  .strict();
export type UserNotificationSettings = z.infer<typeof userNotificationSettingsSchema>;

/**
 * Settings update. Essential categories are rejected outright rather than
 * silently ignored, so a client cannot believe it changed something it did not.
 */
export const userNotificationSettingsRequestSchema = z
  .object({
    channels: z
      .object({
        inApp: z.boolean().optional(),
        email: z.boolean().optional(),
        whatsapp: z.boolean().optional(),
      })
      .strict()
      .optional(),
    categories: z
      .object({
        strategy: z.boolean().optional(),
        billing: z.boolean().optional(),
        platform: z.boolean().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type UserNotificationSettingsRequest = z.infer<typeof userNotificationSettingsRequestSchema>;

export const PHONE_VERIFICATION_CODE_LENGTH = 6;

export const phoneVerificationRequestSchema = z
  .object({
    /** Free-form as typed by the user; normalized to E.164 server-side. */
    phone: z.string().min(6).max(24),
  })
  .strict();
export type PhoneVerificationRequest = z.infer<typeof phoneVerificationRequestSchema>;

export const phoneVerificationVerifyRequestSchema = z
  .object({
    code: z.string().regex(/^\d{6}$/, 'code must be the 6 digits you received'),
  })
  .strict();
export type PhoneVerificationVerifyRequest = z.infer<typeof phoneVerificationVerifyRequestSchema>;

export const phoneVerificationResponseSchema = z
  .object({
    verificationPending: z.boolean(),
    maskedPhone: z.string().min(8).max(20).nullable(),
    verificationExpiresAt: z.string().datetime().nullable(),
    resendAfterMs: z.number().int().min(0),
    /** Provider outcome of the code message — a code is NEVER returned. */
    codeDelivery: z.enum(['sent', 'pending', 'unavailable', 'failed']).optional(),
  })
  .strict();
export type PhoneVerificationResponse = z.infer<typeof phoneVerificationResponseSchema>;

export const phoneVerificationVerifyResponseSchema = z
  .object({
    verified: z.boolean(),
    maskedPhone: z.string().min(8).max(20).nullable(),
    /** Verification never implies WhatsApp consent; this is always false here. */
    whatsappOptedIn: z.boolean(),
  })
  .strict();

export const whatsappConsentResponseSchema = z
  .object({
    optedIn: z.boolean(),
    marketingOptedIn: z.boolean(),
    maskedPhone: z.string().min(8).max(20).nullable(),
    verified: z.boolean(),
  })
  .strict();
export type WhatsappConsentResponse = z.infer<typeof whatsappConsentResponseSchema>;

/* ------------------------------------------------------------------ */
/* Administrative monitoring                                            */
/* ------------------------------------------------------------------ */

export const MONITORING_CHECK_KEYS = [
  'website',
  'api_ready',
  'backup_workflow',
  'backup_r2_upload',
  'backup_rehearsal',
  'backup_schedule',
] as const;
export type MonitoringCheckKey = (typeof MONITORING_CHECK_KEYS)[number];

export const MONITORING_CHECK_STATUSES = ['ok', 'fail', 'missed', 'pending', 'unknown'] as const;
export type MonitoringCheckStatus = (typeof MONITORING_CHECK_STATUSES)[number];

/**
 * One evaluated check as produced by the stateless prober (GitHub Actions).
 * `pending` = the schedule window has not been reached yet (NOT a failure);
 * `missed` = a scheduled run should have started by now and none did.
 */
export const monitoringCheckSchema = z
  .object({
    key: z.enum(MONITORING_CHECK_KEYS),
    service: z.string().min(1).max(80),
    status: z.enum(MONITORING_CHECK_STATUSES),
    severity: userNotificationSeveritySchema,
    title: z.string().min(1).max(160),
    detail: z.string().max(1000),
    /** Dashboard/run link (https or GitHub URL). Never contains secrets. */
    link: z.string().url().max(600).nullable(),
    latencyMs: z.number().int().min(0).nullable(),
    /** Free-form public facts (run id, HTTP status). No secrets, no PII. */
    evidence: z.record(z.string(), z.union([z.string().max(200), z.number(), z.boolean(), z.null()])).nullable(),
  })
  .strict();
export type MonitoringCheck = z.infer<typeof monitoringCheckSchema>;

export const monitoringReportSchema = z
  .object({
    source: z.literal('github-actions'),
    checkedAt: z.string().datetime(),
    /** The monitoring workflow run that produced this report. */
    runUrl: z.string().url().max(600).nullable(),
    checks: z.array(monitoringCheckSchema).min(1).max(20),
  })
  .strict();
export type MonitoringReport = z.infer<typeof monitoringReportSchema>;

export const monitoringReportResponseSchema = z
  .object({
    recorded: z.number().int().min(0),
    /** Alerts newly fired by this report (dedupe suppressed the rest). */
    fired: z.array(z.object({ key: z.string(), severity: userNotificationSeveritySchema, deliveries: z.number().int().min(0) }).strict()),
    resolved: z.array(z.string()),
    /** Alerts already firing that were suppressed by the cooldown. */
    suppressed: z.array(z.string()),
  })
  .strict();
export type MonitoringReportResponse = z.infer<typeof monitoringReportResponseSchema>;

export const monitoringStatusResponseSchema = z
  .object({
    states: z.array(
      z
        .object({
          key: z.string(),
          status: z.enum(['ok', 'firing']),
          severity: userNotificationSeveritySchema,
          since: z.string().datetime().nullable(),
          lastNotifiedAt: z.string().datetime().nullable(),
          consecutiveFailures: z.number().int().min(0),
          lastDetail: z.string().max(1000),
        })
        .strict(),
    ),
    recentChecks: z.array(
      z
        .object({
          key: z.string(),
          status: z.enum(MONITORING_CHECK_STATUSES),
          checkedAt: z.string().datetime(),
          latencyMs: z.number().int().min(0).nullable(),
        })
        .strict(),
    ),
  })
  .strict();
export type MonitoringStatusResponse = z.infer<typeof monitoringStatusResponseSchema>;

/** Operator broadcast (announcements / service status). Worker-token only. */
export const platformBroadcastRequestSchema = z
  .object({
    eventType: z.enum(['announcement', 'service_status']),
    title: z.string().min(3).max(MAX_USER_NOTIFICATION_TITLE),
    body: z.string().min(3).max(MAX_USER_NOTIFICATION_BODY),
    severity: userNotificationSeveritySchema.optional(),
    link: z.string().min(1).max(300).refine((value) => value.startsWith('/') && !value.startsWith('//')).optional(),
    /** Idempotency: the same key never produces a second broadcast. */
    dedupeKey: z.string().min(8).max(120),
    /** Dry run: render and count recipients, persist nothing. */
    dryRun: z.boolean().optional(),
  })
  .strict();
export type PlatformBroadcastRequest = z.infer<typeof platformBroadcastRequestSchema>;

export const platformBroadcastResponseSchema = z
  .object({
    recipients: z.number().int().min(0),
    created: z.number().int().min(0),
    deduplicated: z.number().int().min(0),
    dryRun: z.boolean(),
  })
  .strict();

/** E.164 helper shared by API validation and the web form preview. */
export const E164_PHONE_PATTERN = /^\+[1-9]\d{6,14}$/;

/** Masks `+233545836409` → `+233••••••123` (never reveals the middle). */
export function maskE164(phone: string): string {
  if (!E164_PHONE_PATTERN.test(phone)) return '••••';
  const country = phone.slice(0, Math.min(4, phone.length - 4));
  return `${country}••••••${phone.slice(-3)}`;
}
