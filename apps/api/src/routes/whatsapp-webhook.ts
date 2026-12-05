import type { FastifyInstance } from 'fastify';
import { verifyWhatsAppSignature, WhatsAppWebhookHandler, WHATSAPP_SIGNATURE_HEADER } from '@veltrixeye/core';
import type { AppContext } from '../app.js';
import type { AppConfig } from '../config.js';

/**
 * Meta WhatsApp Business Platform webhook (0041 review follow-up).
 *
 * | Route | Auth | Notes |
 * |---|---|---|
 * | `GET /api/webhooks/whatsapp` | `hub.verify_token` must equal `WHATSAPP_WEBHOOK_VERIFY_TOKEN` | Meta's subscription handshake: echoes `hub.challenge` as text/plain. |
 * | `POST /api/webhooks/whatsapp` | `X-Hub-Signature-256` = HMAC-SHA256(raw body, `WHATSAPP_APP_SECRET`), constant-time | STOP/opt-out keywords withdraw WhatsApp + marketing consent and switch the channel off; delivery statuses annotate the outbox row (only `failed` changes the status). |
 *
 * Both routes are registered ONLY when `WHATSAPP_APP_SECRET` is configured —
 * otherwise they do not exist (404), nothing to probe or half-configure. The
 * signature is the authority: no payload field is trusted for authorisation,
 * events for another sender phone-number id are ignored, and no phone number is
 * ever written to a log or the audit trail (counts only).
 */

export const WHATSAPP_WEBHOOK_ROUTE = '/api/webhooks/whatsapp';

function rawBytes(body: unknown): Buffer {
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body);
  return Buffer.alloc(0);
}

function challengeOf(query: unknown): { mode: string; token: string; challenge: string } {
  const q = (query ?? {}) as Record<string, unknown>;
  const pick = (key: string): string => {
    const value = q[key];
    if (typeof value === 'string') return value;
    if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
    return '';
  };
  return { mode: pick('hub.mode'), token: pick('hub.verify_token'), challenge: pick('hub.challenge') };
}

export async function registerWhatsAppWebhookRoutes(app: FastifyInstance, ctx: AppContext, config: AppConfig): Promise<boolean> {
  const appSecret = config.notification.whatsapp.appSecret;
  const verifyToken = config.notification.whatsapp.webhookVerifyToken;
  if (!appSecret) return false;
  const handler = new WhatsAppWebhookHandler({ pool: ctx.pool, phoneNumberId: config.notification.whatsapp.phoneNumberId || null });

  await app.register(async (scope) => {
    // Raw-body capture, scoped to this route only (same pattern as the billing
    // webhook): the HMAC must run over the exact received bytes.
    scope.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body, done) => {
      done(null, body);
    });

    scope.get(WHATSAPP_WEBHOOK_ROUTE, async (req, reply) => {
      const { mode, token, challenge } = challengeOf(req.query);
      if (!verifyToken || mode !== 'subscribe' || token !== verifyToken || challenge === '') {
        return reply.code(403).send({ error: { code: 'forbidden', message: 'Webhook verification failed' } });
      }
      return reply.code(200).type('text/plain; charset=utf-8').send(challenge);
    });

    scope.post(
      WHATSAPP_WEBHOOK_ROUTE,
      // Meta retries on non-2xx and can burst after an outage; the global
      // per-IP limit still applies on top of this.
      { config: { rateLimit: { max: 300, timeWindow: '1 minute' } }, bodyLimit: 256 * 1024 },
      async (req, reply) => {
        const raw = rawBytes(req.body);
        if (!verifyWhatsAppSignature(raw, req.headers[WHATSAPP_SIGNATURE_HEADER], appSecret)) {
          return reply.code(401).send({ error: { code: 'unauthorized', message: 'The webhook signature could not be verified' } });
        }
        let payload: unknown;
        try {
          payload = JSON.parse(raw.toString('utf8'));
        } catch {
          return reply.code(400).send({ error: { code: 'bad_request', message: 'The webhook body is not valid JSON' } });
        }
        const result = await handler.handle(payload);
        await ctx.audit.log({ action: 'whatsapp.webhook', ip: req.ip, metadata: { optOuts: result.optOuts, statuses: result.statuses, ignored: result.ignored } });
        return reply.code(200).send('OK');
      },
    );
  });
  return true;
}
