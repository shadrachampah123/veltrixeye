import type { FastifyInstance } from 'fastify';
import {
  monitoringReportSchema,
  notificationReplayRequestSchema,
  notificationRunRequestSchema,
  phoneVerificationRequestSchema,
  phoneVerificationVerifyRequestSchema,
  platformBroadcastRequestSchema,
  userNotificationListQuerySchema,
  userNotificationSettingsRequestSchema,
  type WhatsappStatus,
} from '@veltrixeye/contracts';
import { Errors, PhoneVerificationError, isPostgresDateTimeError, runSubscriptionExpiryReminders } from '@veltrixeye/core';
import type { AppContext } from '../app.js';
import type { AppConfig } from '../config.js';
import { sendZodError } from '../errors.js';
import { createSessionAuth, type AuthenticatedRequest } from '../session-auth.js';
import { hasWorkerToken, tokenMatches } from './notifications.js';
import { recordWorkerFailure, recordWorkerStart, recordWorkerSuccess } from '../worker-liveness.js';

/**
 * Central notification system — routes (migration 0041).
 *
 * | Route | Auth | Notes |
 * |---|---|---|
 * | `GET /api/notifications` | session | Own inbox only (`?unread=true&limit=&before=&category=`); foreign ids are unreachable because every query is scoped by the session user. |
 * | `GET /api/notifications/unread-count` | session | Badge count. |
 * | `POST /api/notifications/:id/read` · `POST /api/notifications/read-all` | session | Owner-scoped; foreign/unknown ids are masked as 404. |
 * | `GET/PUT /api/notifications/settings` | session | Channel + category switches. Essential categories are rejected by the request schema, not silently ignored. |
 * | `POST /api/notifications/phone` | session, 5/15 min | Sends a WhatsApp code to the typed number. 503 when no WhatsApp provider / pepper is configured. Never returns the code (dev flag aside). |
 * | `POST /api/notifications/phone/verify` | session, 10/15 min | Proves possession; constant-time digest compare; attempt cap. |
 * | `DELETE /api/notifications/phone` | session | Removes the number and all consent bound to it. |
 * | `POST /api/notifications/whatsapp/opt-in` · `opt-out` · `marketing/opt-in` · `marketing/opt-out` | session | Explicit consent. Opt-in requires a verified number. |
 * | `POST /api/internal/notifications/messages/run` · `…/maintenance` | worker token | Drains the shared outbox (user + admin) alongside the in-process ticker. |
 * | `POST /api/internal/notifications/messages/replay` | worker token | Operator replay of dead-lettered rows with a recoverable failure (never `permanent`); bounded, filterable by scope/channel, audited. |
 * | `POST /api/internal/monitoring/report` | worker token | Applies a prober report (website/API/backup) to alert state. |
 * | `GET /api/internal/monitoring/status` | worker token | Alert states + recent checks (no recipients, no secrets). |
 * | `POST /api/internal/notifications/broadcast` | worker token | Operator announcements / service status to all users. |
 *
 * Security:
 *  - every user route derives `userId` from the session cookie; no route
 *    accepts a user id parameter, so there is nothing to forge;
 *  - phone numbers are only ever returned masked (`+233••••••123`);
 *  - internal routes are not registered unless `NOTIFICATION_WORKER_TOKEN` is
 *    set (404 otherwise) and the token is compared in constant time;
 *  - nothing here lets a client synthesize a billing/subscription event.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function phoneErrorStatus(err: unknown): { status: number; code: string; message: string } | null {
  if (err instanceof PhoneVerificationError) return { status: err.status, code: err.code, message: err.message };
  return null;
}

export async function userNotificationRoutes(
  app: FastifyInstance,
  ctx: AppContext,
  config: AppConfig,
): Promise<void> {
  const requireAuth = createSessionAuth(config, ctx);
  const writeRateLimit = { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } };
  const phoneRateLimit = { config: { rateLimit: { max: 5, timeWindow: '15 minutes' } } };
  const verifyRateLimit = { config: { rateLimit: { max: 10, timeWindow: '15 minutes' } } };
  const adminRateLimit = { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } };

  const audit = (req: AuthenticatedRequest, action: string, metadata: Record<string, unknown> = {}) =>
    ctx.audit.log({
      userId: req.user.id,
      action,
      ip: req.ip,
      userAgent: req.headers['user-agent'] ?? null,
      metadata,
    });

  /* ------------------------------ inbox ------------------------------ */

  app.get('/api/notifications', async (req, reply) => {
    const ok = await requireAuth(req, reply);
    if (!ok) return;
    const parsed = userNotificationListQuerySchema.safeParse(req.query ?? {});
    if (!parsed.success) { sendZodError(reply, parsed.error, 'query'); return; }
    try {
      return await ctx.userNotifications.list((req as AuthenticatedRequest).user.id, parsed.data);
    } catch (err) {
      // Defence in depth: a cursor that passed the contract but not
      // PostgreSQL's own calendar rules is a client error, never a 500.
      if (isPostgresDateTimeError(err)) throw Errors.invalidInput('Invalid query: before');
      throw err;
    }
  });

  app.get('/api/notifications/unread-count', async (req, reply) => {
    const ok = await requireAuth(req, reply);
    if (!ok) return;
    return { unreadCount: await ctx.userNotifications.unreadCount((req as AuthenticatedRequest).user.id) };
  });

  app.post('/api/notifications/read-all', writeRateLimit, async (req, reply) => {
    const ok = await requireAuth(req, reply);
    if (!ok) return;
    const result = await ctx.userNotifications.markAllRead((req as AuthenticatedRequest).user.id);
    await audit(req as AuthenticatedRequest, 'notification.read_all', { updated: result.updated });
    return result;
  });

  app.post('/api/notifications/:id/read', writeRateLimit, async (req, reply) => {
    const ok = await requireAuth(req, reply);
    if (!ok) return;
    const { id } = req.params as { id: string };
    if (!UUID_RE.test(id)) throw Errors.notFound('Notification not found');
    const result = await ctx.userNotifications.markRead((req as AuthenticatedRequest).user.id, id);
    if (!result.updated) throw Errors.notFound('Notification not found');
    return result;
  });

  /* ----------------------------- settings ----------------------------- */

  app.get('/api/notifications/settings', async (req, reply) => {
    const ok = await requireAuth(req, reply);
    if (!ok) return;
    return ctx.notificationSettings.get((req as AuthenticatedRequest).user.id);
  });

  app.put('/api/notifications/settings', writeRateLimit, async (req, reply) => {
    const ok = await requireAuth(req, reply);
    if (!ok) return;
    const parsed = userNotificationSettingsRequestSchema.safeParse(req.body);
    if (!parsed.success) { sendZodError(reply, parsed.error, 'body'); return; }
    try {
      const settings = await ctx.notificationSettings.update((req as AuthenticatedRequest).user.id, parsed.data);
      await audit(req as AuthenticatedRequest, 'notification.settings_updated', {
        channels: parsed.data.channels ?? null,
        categories: parsed.data.categories ?? null,
      });
      return settings;
    } catch (err) {
      const mapped = phoneErrorStatus(err);
      if (!mapped) throw err;
      return reply.code(mapped.status).send({ error: { code: mapped.code, message: mapped.message } });
    }
  });

  /* ---------------------- phone + WhatsApp consent ---------------------- */

  app.post('/api/notifications/phone', phoneRateLimit, async (req, reply) => {
    const ok = await requireAuth(req, reply);
    if (!ok) return;
    const parsed = phoneVerificationRequestSchema.safeParse(req.body);
    if (!parsed.success) { sendZodError(reply, parsed.error, 'body'); return; }
    const user = (req as AuthenticatedRequest).user;
    if (!config.notification.phoneVerification.pepper) {
      return reply.code(503).send({ error: { code: 'unavailable', message: 'Phone verification is not configured on this deployment' } });
    }
    try {
      const { debugCode: _debugCode, ...result } = await ctx.phoneVerification.requestCode(user.id, parsed.data.phone);
      await audit(req as AuthenticatedRequest, 'notification.phone_code_requested', { maskedPhone: result.maskedPhone });
      return result;
    } catch (err) {
      const mapped = phoneErrorStatus(err);
      if (!mapped) throw err;
      await audit(req as AuthenticatedRequest, 'notification.phone_code_rejected', { reason: mapped.code });
      return reply.code(mapped.status).send({ error: { code: mapped.code, message: mapped.message } });
    }
  });

  app.post('/api/notifications/phone/verify', verifyRateLimit, async (req, reply) => {
    const ok = await requireAuth(req, reply);
    if (!ok) return;
    const parsed = phoneVerificationVerifyRequestSchema.safeParse(req.body);
    if (!parsed.success) { sendZodError(reply, parsed.error, 'body'); return; }
    try {
      const result = await ctx.phoneVerification.verify((req as AuthenticatedRequest).user.id, parsed.data.code);
      await audit(req as AuthenticatedRequest, 'notification.phone_verified', { maskedPhone: result.maskedPhone });
      return { verified: true, maskedPhone: result.maskedPhone, whatsappOptedIn: false };
    } catch (err) {
      const mapped = phoneErrorStatus(err);
      if (!mapped) throw err;
      await audit(req as AuthenticatedRequest, 'notification.phone_verify_rejected', { reason: mapped.code });
      return reply.code(mapped.status).send({ error: { code: mapped.code, message: mapped.message } });
    }
  });

  app.delete('/api/notifications/phone', phoneRateLimit, async (req, reply) => {
    const ok = await requireAuth(req, reply);
    if (!ok) return;
    const result = await ctx.phoneVerification.remove((req as AuthenticatedRequest).user.id);
    await audit(req as AuthenticatedRequest, 'notification.phone_removed', { removed: result.removed });
    return result;
  });

  const consentRoute = (path: string, action: 'notification.whatsapp_opt_in' | 'notification.whatsapp_opt_out' | 'notification.whatsapp_marketing_opt_in' | 'notification.whatsapp_marketing_opt_out', run: (userId: string) => Promise<WhatsappStatus>) =>
    app.post(path, writeRateLimit, async (req, reply) => {
      const ok = await requireAuth(req, reply);
      if (!ok) return;
      try {
        const status = await run((req as AuthenticatedRequest).user.id);
        await audit(req as AuthenticatedRequest, action);
        return { optedIn: status.optedIn, marketingOptedIn: status.marketingOptedIn, maskedPhone: status.maskedPhone, verified: status.verified };
      } catch (err) {
        const mapped = phoneErrorStatus(err);
        if (!mapped) throw err;
        return reply.code(mapped.status).send({ error: { code: mapped.code, message: mapped.message } });
      }
    });

  consentRoute('/api/notifications/whatsapp/opt-in', 'notification.whatsapp_opt_in', (userId) => ctx.phoneVerification.setWhatsAppConsent(userId, true));
  consentRoute('/api/notifications/whatsapp/opt-out', 'notification.whatsapp_opt_out', (userId) => ctx.phoneVerification.setWhatsAppConsent(userId, false));
  consentRoute('/api/notifications/whatsapp/marketing/opt-in', 'notification.whatsapp_marketing_opt_in', (userId) => ctx.phoneVerification.setMarketingConsent(userId, true));
  consentRoute('/api/notifications/whatsapp/marketing/opt-out', 'notification.whatsapp_marketing_opt_out', (userId) => ctx.phoneVerification.setMarketingConsent(userId, false));

  /* ------------------------ internal (worker token) ------------------------ */

  app.post('/api/internal/notifications/messages/run', adminRateLimit, async (req, reply) => {
    if (!hasWorkerToken(config)) return notFound(reply);
    if (!tokenMatches(req, config)) return unauthorized(reply);
    const parsed = notificationRunRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) { sendZodError(reply, parsed.error, 'body'); return; }
    recordWorkerStart('messages');
    try {
      const result = await ctx.messageDispatcher.runOnce(parsed.data.batchSize);
      recordWorkerSuccess('messages');
      return result;
    } catch (err) {
      recordWorkerFailure('messages', err);
      throw err;
    }
  });

  app.post('/api/internal/notifications/messages/maintenance', adminRateLimit, async (req, reply) => {
    if (!hasWorkerToken(config)) return notFound(reply);
    if (!tokenMatches(req, config)) return unauthorized(reply);
    recordWorkerStart('messages');
    try {
      const result = await ctx.messageDispatcher.runMaintenance({
        retentionDays: config.notification.messageRetentionDays,
        monitoringRetentionDays: config.notification.monitoringRetentionDays,
      });
      const capped = await ctx.userNotifications.enforceHistoryCap();
      // Billing expiry reminders ride the same maintenance cadence (daily
      // dedupe per subscription keeps a pass-per-hour harmless).
      const reminders = await runSubscriptionExpiryReminders({ pool: ctx.pool, notifications: ctx.userNotifications });
      recordWorkerSuccess('messages');
      return { ...result, historyCapped: capped, reminders };
    } catch (err) {
      recordWorkerFailure('messages', err);
      throw err;
    }
  });

  app.post('/api/internal/notifications/messages/replay', adminRateLimit, async (req, reply) => {
    if (!hasWorkerToken(config)) return notFound(reply);
    if (!tokenMatches(req, config)) return unauthorized(reply);
    const parsed = notificationReplayRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) { sendZodError(reply, parsed.error, 'body'); return; }
    const { scope, channel, limit } = parsed.data;
    const result = await ctx.messageDispatcher.replayFailed({ scope, channel, limit });
    await ctx.audit.log({ action: 'notification.replay', metadata: { scope: scope ?? null, channel: channel ?? null, limit: limit ?? null, replayed: result.replayed } });
    return result;
  });

  app.post('/api/internal/monitoring/report', adminRateLimit, async (req, reply) => {
    if (!hasWorkerToken(config)) return notFound(reply);
    if (!tokenMatches(req, config)) return unauthorized(reply);
    const parsed = monitoringReportSchema.safeParse(req.body);
    if (!parsed.success) { sendZodError(reply, parsed.error, 'body'); return; }
    return ctx.monitoring.record(parsed.data);
  });

  app.get('/api/internal/monitoring/status', adminRateLimit, async (req, reply) => {
    if (!hasWorkerToken(config)) return notFound(reply);
    if (!tokenMatches(req, config)) return unauthorized(reply);
    return ctx.monitoring.status();
  });

  app.post('/api/internal/notifications/broadcast', adminRateLimit, async (req, reply) => {
    if (!hasWorkerToken(config)) return notFound(reply);
    if (!tokenMatches(req, config)) return unauthorized(reply);
    const parsed = platformBroadcastRequestSchema.safeParse(req.body);
    if (!parsed.success) { sendZodError(reply, parsed.error, 'body'); return; }
    const { eventType, title, body, severity, link, dedupeKey, dryRun } = parsed.data;
    await ctx.audit.log({ action: 'notification.broadcast', metadata: { eventType, dedupeKey, dryRun: dryRun === true } });
    if (dryRun) {
      const recipients = await ctx.pool.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM users u
           LEFT JOIN user_notification_preferences p ON p.user_id = u.id
          WHERE u.deleted_at IS NULL AND COALESCE(p.platform_enabled, true) = true`,
      );
      return { recipients: Number(recipients.rows[0]?.n ?? 0), created: 0, deduplicated: 0, dryRun: true };
    }
    const created = await ctx.userNotifications.notifyAll({ eventType, title, body, severity, data: link ? { link } : null, dedupeSuffix: dedupeKey });
    return { recipients: created, created, deduplicated: 0, dryRun: false };
  });
}

function notFound(reply: { code: (status: number) => { send: (body: unknown) => unknown } }): unknown {
  return reply.code(404).send({ error: { code: 'not_found', message: 'Route not found' } });
}

function unauthorized(reply: { code: (status: number) => { send: (body: unknown) => unknown } }): unknown {
  return reply.code(401).send({ error: { code: 'unauthorized', message: 'Authentication required' } });
}
