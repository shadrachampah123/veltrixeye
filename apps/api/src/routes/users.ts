import type { FastifyInstance } from 'fastify';
import {
  changePasswordSchema,
  updateProfileSchema,
  createDataRequestSchema,
  dataRequestIdSchema,
} from '@veltrixeye/contracts';
import type { AppContext } from '../app.js';
import type { AppConfig } from '../config.js';
import { sendZodError } from '../errors.js';
import {
  createSessionAuth,
  setSessionCookie,
  clearSessionCookie,
  type AuthenticatedRequest,
} from '../session-auth.js';
import { hashPassword, verifyPassword, Errors } from '@veltrixeye/core';

export async function userRoutes(app: FastifyInstance, ctx: AppContext, config: AppConfig): Promise<void> {
  const requireAuth = createSessionAuth(config, ctx);

  app.get('/api/users/me', async (req, reply) => {
    const ok = await requireAuth(req, reply);
    if (!ok) return;
    const { user, sessionToken } = req as AuthenticatedRequest;
    const sessions = await ctx.sessions.listForUser(user.id, sessionToken);
    return { user, sessions };
  });

  app.patch('/api/users/me', async (req, reply) => {
    const ok = await requireAuth(req, reply);
    if (!ok) return;
    const parsed = updateProfileSchema.safeParse(req.body);
    if (!parsed.success) {
      sendZodError(reply, parsed.error, 'body');
      return;
    }
    const { user } = req as AuthenticatedRequest;
    await ctx.users.updateName(user.id, parsed.data.name);
    const updated = await ctx.users.findById(user.id);
    if (!updated) throw Errors.notFound('User not found');
    return { user: ctx.users.toDto(updated) };
  });

  // Credential endpoint (verifies the current password): strictly limited
  // per IP like login/register so an abuser holding one session cannot
  // brute-force a password change. 5/min is far above any legitimate use.
  app.post(
    '/api/users/me/password',
    { config: { rateLimit: { max: 5, timeWindow: '1 minute' } } },
    async (req, reply) => {
    const ok = await requireAuth(req, reply);
    if (!ok) return;
    const parsed = changePasswordSchema.safeParse(req.body);
    if (!parsed.success) {
      sendZodError(reply, parsed.error, 'body');
      return;
    }
    const { user } = req as AuthenticatedRequest;
    const row = await ctx.users.findById(user.id);
    if (!row) throw Errors.notFound('User not found');
    const valid = await verifyPassword(row.password_hash, parsed.data.currentPassword);
    if (!valid) {
      await ctx.audit.log({
        userId: user.id,
        action: 'auth.password_change_failed',
        ip: req.ip,
        userAgent: req.headers['user-agent'] ?? null,
      });
      return reply.code(401).send({
        error: { code: 'unauthorized', message: 'Current password is incorrect' },
      });
    }

    const newHash = await hashPassword(parsed.data.newPassword);
    // Security: replace the hash and invalidate EVERY session in ONE
    // transaction — two separate writes could leave other devices signed in
    // if the process died between them — then rotate the current one.
    await ctx.users.replacePasswordAndRevokeSessions(user.id, newHash);
    const { token } = await ctx.sessions.create(user.id, {
      ip: req.ip,
      userAgent: req.headers['user-agent'] ?? null,
    });
    clearSessionCookie(reply, config);
    setSessionCookie(reply, config, token, config.SESSION_TTL_DAYS);
    await ctx.audit.log({
      userId: user.id,
      action: 'auth.password_changed',
      ip: req.ip,
      userAgent: req.headers['user-agent'] ?? null,
    });
    // 0041: essential security notification (in-app + e-mail; never switchable
    // off). No IP or user agent in the message — only what the user needs.
    await ctx.userNotifications
      .notify({
        userId: user.id,
        eventType: 'password_changed',
        data: { link: '/settings' },
        dedupeKey: `password_changed:${user.id}:${Date.now()}`,
      })
      .catch(() => console.error('[user-notifications] password-changed notification failed'));
    return { ok: true };
  });

  app.delete('/api/users/me/sessions/:sessionId', async (req, reply) => {
    const ok = await requireAuth(req, reply);
    if (!ok) return;
    const { user, sessionToken } = req as AuthenticatedRequest;
    const { sessionId } = req.params as { sessionId: string };
    const sessions = await ctx.sessions.listForUser(user.id, sessionToken);
    const target = sessions.find((s) => s.id === sessionId);
    if (!target) throw Errors.notFound('Session not found');
    if (target.current) {
      await ctx.sessions.revoke(sessionToken);
      clearSessionCookie(reply, config);
    } else {
      await ctx.pool.query('UPDATE sessions SET revoked_at = now() WHERE id = $1 AND user_id = $2', [
        sessionId,
        user.id,
      ]);
    }
    await ctx.audit.log({
      userId: user.id,
      action: 'auth.session_revoked',
      ip: req.ip,
      userAgent: req.headers['user-agent'] ?? null,
      metadata: { sessionId },
    });
    return { ok: true };
  });
  /* ------------------------------------------------------------------------ */
  /* Batch A (migration 0043): legal consent read-back and data requests      */
  /* ------------------------------------------------------------------------ */

  /** The legal documents this account accepted, newest first (UPDATE refused by the database; no edit or delete path in the app). */
  app.get('/api/users/me/legal-consents', async (req, reply) => {
    const ok = await requireAuth(req, reply);
    if (!ok) return;
    const { user } = req as AuthenticatedRequest;
    return { consents: await ctx.legalConsents.listForUser(user.id) };
  });

  /** The signed-in user's own export/deletion requests, newest first. */
  app.get('/api/users/me/data-requests', async (req, reply) => {
    const ok = await requireAuth(req, reply);
    if (!ok) return;
    const { user } = req as AuthenticatedRequest;
    return { requests: await ctx.dataRequests.listForUser(user.id) };
  });

  // A REQUEST only: nothing is exported or deleted by this call. An operator
  // acts on it out of band; until then it stays `pending`. One open request
  // per kind is enforced by the database (409 on a second). The limit slows
  // down request spam without troubling anyone acting in good faith.
  app.post(
    '/api/users/me/data-requests',
    { config: { rateLimit: { max: 5, timeWindow: '1 hour' } } },
    async (req, reply) => {
      const ok = await requireAuth(req, reply);
      if (!ok) return;
      const parsed = createDataRequestSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        sendZodError(reply, parsed.error, 'body');
        return;
      }
      const { user } = req as AuthenticatedRequest;
      const request = await ctx.dataRequests.create(user.id, parsed.data, {
        ip: req.ip,
        userAgent: req.headers['user-agent'] ?? null,
      });
      await ctx.audit.log({
        userId: user.id,
        action: parsed.data.kind === 'deletion' ? 'account.deletion_requested' : 'account.export_requested',
        ip: req.ip,
        userAgent: req.headers['user-agent'] ?? null,
        metadata: { requestId: request.id },
      });
      return reply.code(201).send({ request });
    },
  );

  // Withdraw a request that is still pending. Own requests only: a foreign id
  // is reported as not found, exactly like every other ownership check.
  app.post(
    '/api/users/me/data-requests/:requestId/cancel',
    { config: { rateLimit: { max: 10, timeWindow: '1 hour' } } },
    async (req, reply) => {
      const ok = await requireAuth(req, reply);
      if (!ok) return;
      const id = dataRequestIdSchema.safeParse((req.params as { requestId: string }).requestId);
      if (!id.success) throw Errors.invalidInput('Invalid request id');
      const { user } = req as AuthenticatedRequest;
      const request = await ctx.dataRequests.cancel(user.id, id.data);
      await ctx.audit.log({
        userId: user.id,
        action: 'account.data_request_cancelled',
        ip: req.ip,
        userAgent: req.headers['user-agent'] ?? null,
        metadata: { requestId: request.id, kind: request.kind },
      });
      return { request };
    },
  );
}
