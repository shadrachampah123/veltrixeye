import type { FastifyInstance } from 'fastify';
import {
  forgotPasswordSchema,
  resetPasswordSchema,
  verifyEmailSchema,
  FORGOT_PASSWORD_MESSAGE,
} from '@veltrixeye/contracts';
import { hashPassword, ACCOUNT_TOKEN_RESEND_COOLDOWN_MS } from '@veltrixeye/core';
import type { AppContext } from '../app.js';
import type { AppConfig } from '../config.js';
import { sendZodError } from '../errors.js';
import { createSessionAuth, setSessionCookie, clearSessionCookie, type AuthenticatedRequest } from '../session-auth.js';

/**
 * Account recovery + e-mail verification routes (Batch 2, migration 0042).
 *
 * Threat model and the control for each route:
 *
 *  POST /api/auth/forgot-password        (anonymous)
 *    - Account enumeration: the response is byte-for-byte identical whether or
 *      not the address exists, and whether or not the per-account throttle
 *      refused a new link. Timing parity is STRUCTURAL: the generic response
 *      is sent before any account-specific work starts, so its latency cannot
 *      depend on a lookup, a transaction or a provider. The lookup, the token
 *      mint, the audit row and the mail run afterwards as tracked background
 *      work (drained on shutdown — see BackgroundTasks).
 *    - E-mail bombing: per-IP 5 / 15 min (plugin) AND per-account 1 / 60 s,
 *      5 / hour (AccountTokenService, serialised by an advisory lock).
 *    - The link is single-use, 30 min, stored only as a SHA-256 digest.
 *
 *  POST /api/auth/reset-password          (anonymous)
 *    - Token guessing: 256-bit CSPRNG; a wrong token costs one indexed lookup
 *      (cheap pre-check) and never reaches Argon2. Per-IP 10 / 15 min.
 *    - Race: consumption, password replacement and session revocation are ONE
 *      transaction gated on `consumed_at IS NULL` — exactly one concurrent
 *      presenter wins; every other attempt sees the generic error.
 *    - Password policy: the existing `passwordSchema`; Argon2id via the
 *      existing `hashPassword`.
 *    - After success every session is revoked and the requester is signed in
 *      on this device with a fresh session (same as the change-password route).
 *
 *  POST /api/auth/verify-email            (anonymous)
 *    - Replay/concurrency: row lock + `consumed_at` gate; a replayed used link
 *      answers `already_verified` and changes nothing. A link only verifies the
 *      address it was mailed to.
 *
 *  GET  /api/auth/email-verification      (session)
 *  POST /api/auth/verify-email/resend     (session)
 *    - Resend is per-IP 5 / 15 min and per-account cooldown 60 s / 5 per hour;
 *      the cooldown is reported to the (authenticated) owner only.
 *
 * E-mail sending happens AFTER the response, failure-isolated: the provider's
 * answer never changes the HTTP result and a failed send never leaves a
 * half-written account state (the token row is valid either way).
 */

const INVALID_LINK = { code: 'invalid_input', message: 'Invalid or expired link' } as const;

export async function accountRecoveryRoutes(app: FastifyInstance, ctx: AppContext, config: AppConfig): Promise<void> {
  const requireAuth = createSessionAuth(config, ctx);
  const userAgentOf = (req: { headers: Record<string, unknown> }) => (req.headers['user-agent'] as string | undefined) ?? null;

  app.post(
    '/api/auth/forgot-password',
    { config: { rateLimit: { max: 5, timeWindow: '15 minutes' } } },
    async (req, reply) => {
      const parsed = forgotPasswordSchema.safeParse(req.body);
      if (!parsed.success) {
        sendZodError(reply, parsed.error, 'body');
        return;
      }
      const { email } = parsed.data;
      const ip = req.ip;
      const userAgent = userAgentOf(req);

      // Structural timing parity: the answer goes out BEFORE anything that
      // could depend on the account — no lookup, no transaction, no provider
      // call is observable from the client, for existing and non-existing
      // addresses alike.
      void reply.code(200).send({ ok: true, message: FORGOT_PASSWORD_MESSAGE });

      void ctx.background
        .track(
          (async () => {
            const user = await ctx.users.findByEmail(email);
            if (!user) {
              await ctx.audit.log({ action: 'auth.password_reset_requested', ip, userAgent, metadata: { account: 'unknown' } });
              return;
            }
            const result = await ctx.accountTokens.issue({ userId: user.id, purpose: 'password_reset', recipient: user.email, ip });
            await ctx.audit.log({
              userId: user.id,
              action: 'auth.password_reset_requested',
              ip,
              userAgent,
              // No address, no token: just whether a link was minted or throttled.
              metadata: { link: result.issued ? 'issued' : 'throttled' },
            });
            if (result.issued) {
              // A provider failure must not fail (or delay) the request.
              await ctx.accountEmails
                .sendPasswordReset({ userId: user.id, recipient: user.email, token: result.token, displayName: user.name })
                .catch(() => console.error('[account-email] password reset send failed'));
            }
          })(),
        )
        .catch(() => console.error('[account-recovery] forgot-password background processing failed'));
    },
  );

  app.post(
    '/api/auth/reset-password',
    { config: { rateLimit: { max: 10, timeWindow: '15 minutes' } } },
    async (req, reply) => {
      const parsed = resetPasswordSchema.safeParse(req.body);
      if (!parsed.success) {
        sendZodError(reply, parsed.error, 'body');
        return;
      }
      const { token, password } = parsed.data;

      // Cheap gate: an unknown/used/expired/revoked digest never reaches Argon2.
      if (!(await ctx.accountTokens.isValid(token, 'password_reset'))) {
        await ctx.audit.log({ action: 'auth.password_reset_failed', ip: req.ip, userAgent: userAgentOf(req), metadata: { reason: 'invalid_token' } });
        return reply.code(400).send({ error: INVALID_LINK });
      }
      const passwordHash = await hashPassword(password);
      const reset = await ctx.accountTokens.consumePasswordReset(token, passwordHash);
      if (!reset) {
        // Lost the race to a concurrent presentation of the same link.
        await ctx.audit.log({ action: 'auth.password_reset_failed', ip: req.ip, userAgent: userAgentOf(req), metadata: { reason: 'invalid_token' } });
        return reply.code(400).send({ error: INVALID_LINK });
      }

      const user = await ctx.users.findById(reset.userId);
      if (!user) {
        return reply.code(400).send({ error: INVALID_LINK });
      }
      // Every session was revoked inside the reset transaction; sign the
      // requester in on this device with a fresh one (same as change-password).
      const { token: sessionToken } = await ctx.sessions.create(user.id, { ip: req.ip, userAgent: userAgentOf(req) });
      clearSessionCookie(reply, config);
      setSessionCookie(reply, config, sessionToken, config.SESSION_TTL_DAYS);
      await ctx.audit.log({
        userId: user.id,
        action: 'auth.password_reset',
        ip: req.ip,
        userAgent: userAgentOf(req),
        metadata: { sessionsRevoked: true },
      });
      // 0041: essential security notification (in-app + e-mail; never switchable
      // off). No IP or user agent in the message — only what the user needs.
      await ctx.userNotifications
        .notify({ userId: user.id, eventType: 'password_changed', data: { link: '/settings' }, dedupeKey: `password_reset:${user.id}:${Date.now()}` })
        .catch(() => console.error('[user-notifications] password-reset notification failed'));
      return reply.code(200).send({ ok: true });
    },
  );

  app.post(
    '/api/auth/verify-email',
    { config: { rateLimit: { max: 20, timeWindow: '15 minutes' } } },
    async (req, reply) => {
      const parsed = verifyEmailSchema.safeParse(req.body);
      if (!parsed.success) {
        sendZodError(reply, parsed.error, 'body');
        return;
      }
      const result = await ctx.accountTokens.consumeEmailVerification(parsed.data.token);
      if (result.status === 'invalid') {
        await ctx.audit.log({ action: 'auth.email_verification_failed', ip: req.ip, userAgent: userAgentOf(req), metadata: { reason: 'invalid_token' } });
        return reply.code(400).send({
          error: { code: 'invalid_input', message: 'This verification link is invalid, has expired or has already been used.' },
        });
      }
      if (result.status === 'already_verified') {
        await ctx.audit.log({ userId: result.userId, action: 'auth.email_verification_replayed', ip: req.ip, userAgent: userAgentOf(req) });
        return reply.code(200).send({ verified: true, status: 'already_verified' });
      }
      await ctx.audit.log({
        userId: result.userId,
        action: 'auth.email_verified',
        ip: req.ip,
        userAgent: userAgentOf(req),
        metadata: { firstTime: result.firstTime },
      });
      if (result.firstTime) {
        // 0041 `account_verified` event (in-app + e-mail copy). Failure-isolated.
        await ctx.userNotifications
          .notify({ userId: result.userId, eventType: 'account_verified', data: { link: '/settings' }, dedupeKey: `account_verified:${result.userId}:${Date.now()}` })
          .catch(() => console.error('[user-notifications] account-verified notification failed'));
      }
      return reply.code(200).send({ verified: true, status: 'verified' });
    },
  );

  app.get('/api/auth/email-verification', async (req, reply) => {
    const ok = await requireAuth(req, reply);
    if (!ok) return;
    const { user } = req as AuthenticatedRequest;
    const status = await ctx.accountTokens.verificationStatus(user.id, user.email);
    // The owner (authenticated) is told whether this server can send mail at
    // all, so the UI never promises a link that cannot leave the process.
    return reply.code(200).send({ ...status, emailConfigured: ctx.accountEmails.configured });
  });

  app.post(
    '/api/auth/verify-email/resend',
    { config: { rateLimit: { max: 5, timeWindow: '15 minutes' } } },
    async (req, reply) => {
      const ok = await requireAuth(req, reply);
      if (!ok) return;
      const { user } = req as AuthenticatedRequest;
      const status = await ctx.accountTokens.verificationStatus(user.id, user.email);
      if (status.verified) {
        return reply.code(200).send({ status: 'already_verified', resendAfterMs: 0 });
      }
      if (!ctx.accountEmails.configured) {
        // Honest answer for the authenticated owner: no adapter can send the
        // link, so do not mint a token and do not claim one was sent.
        return reply.code(503).send({
          error: { code: 'provider_unavailable', message: 'Email delivery is not configured on this server yet. Please try again later.' },
        });
      }
      const issued = await ctx.accountTokens.issue({
        userId: user.id,
        purpose: 'email_verification',
        recipient: user.email,
        ip: req.ip,
      });
      if (!issued.issued) {
        // The owner is authenticated, so the throttle is not an oracle here.
        await ctx.audit.log({ userId: user.id, action: 'auth.email_verification_resent', ip: req.ip, userAgent: userAgentOf(req), metadata: { link: 'throttled' } });
        return reply.code(429).send({
          error: {
            code: 'rate_limited',
            message: `Please wait ${Math.ceil(issued.retryAfterMs / 1000)}s before requesting another verification email.`,
            retryAfterMs: issued.retryAfterMs,
          },
        });
      }
      await ctx.audit.log({ userId: user.id, action: 'auth.email_verification_resent', ip: req.ip, userAgent: userAgentOf(req), metadata: { link: 'issued' } });
      void reply.code(200).send({ status: 'sent', resendAfterMs: ACCOUNT_TOKEN_RESEND_COOLDOWN_MS });
      void ctx.background
        .track(ctx.accountEmails.sendEmailVerification({ userId: user.id, recipient: user.email, token: issued.token, kind: 'resend', displayName: user.name }))
        .catch(() => console.error('[account-email] verification resend failed'));
    },
  );
}
