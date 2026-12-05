/**
 * Meta WhatsApp Business Platform inbound webhook (0041, review follow-up).
 *
 * Meta requires businesses to honour user opt-outs (a user replies STOP) and
 * exposes per-message delivery statuses only through webhooks. This module is
 * the dependency-free core of that handler:
 *
 *  - `verifyWhatsAppSignature` checks `X-Hub-Signature-256`, an HMAC-SHA256 of
 *    the RAW request body keyed with the app secret (`WHATSAPP_APP_SECRET`),
 *    in constant time;
 *  - `classifyWhatsAppWebhook` turns the payload into facts: which numbers
 *    asked to opt out, which provider message ids reached which status;
 *  - `WhatsAppWebhookHandler` applies those facts to `user_phone_contacts`
 *    (consent withdrawn, never re-granted) and `message_deliveries`
 *    (delivery status / failure recorded on the outbox row).
 *
 * Security: the signature is the authority; nothing here trusts a payload
 * field for authorisation. Phone numbers are only ever used as lookup keys
 * and are never logged (callers log counts). Delivery statuses can only move
 * a row to `failed` or annotate it — they can never mark a row delivered.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';
import type pg from 'pg';

export const WHATSAPP_SIGNATURE_HEADER = 'x-hub-signature-256';

/** Meta's opt-out words (English locale) plus the obvious variants. */
export const WHATSAPP_OPT_OUT_KEYWORDS: ReadonlySet<string> = new Set([
  'stop',
  'stop all',
  'unsubscribe',
  'cancel',
  'end',
  'quit',
  'opt-out',
  'opt out',
]);

export type WhatsAppDeliveryStatus = 'sent' | 'delivered' | 'read' | 'failed' | 'deleted' | 'unknown';

export interface WhatsAppWebhookFacts {
  /** E.164 numbers that sent an opt-out keyword. */
  optOuts: string[];
  statuses: Array<{ id: string; status: WhatsAppDeliveryStatus; error: string | null }>;
  /** Sender phone-number ids seen in the payload (to reject other numbers' events). */
  phoneNumberIds: string[];
  /** Messages that were neither an opt-out nor a status (ignored, counted). */
  ignored: number;
}

/** Constant-time check of `X-Hub-Signature-256: sha256=<hex hmac>` over the raw body. */
export function verifyWhatsAppSignature(rawBody: Buffer | Uint8Array | string, header: unknown, appSecret: string): boolean {
  if (!appSecret || typeof header !== 'string') return false;
  const trimmed = header.trim();
  if (!/^sha256=[0-9a-f]{64}$/i.test(trimmed)) return false;
  const expected = `sha256=${createHmac('sha256', appSecret).update(rawBody).digest('hex')}`;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(trimmed.toLowerCase(), 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

const E164_RE = /^\+[1-9][0-9]{6,14}$/;

function toE164(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const digits = value.replace(/[^\d]/g, '');
  if (digits.length < 7 || digits.length > 15) return null;
  const candidate = `+${digits}`;
  return E164_RE.test(candidate) ? candidate : null;
}

/** Pure payload → facts. Never throws on unexpected shapes. */
export function classifyWhatsAppWebhook(payload: unknown): WhatsAppWebhookFacts {
  const facts: WhatsAppWebhookFacts = { optOuts: [], statuses: [], phoneNumberIds: [], ignored: 0 };
  const entries = Array.isArray((payload as { entry?: unknown })?.entry) ? ((payload as { entry: unknown[] }).entry) : [];
  for (const entry of entries) {
    const changes = Array.isArray((entry as { changes?: unknown })?.changes) ? (entry as { changes: unknown[] }).changes : [];
    for (const change of changes) {
      const value = (change as { value?: unknown })?.value;
      if (!value || typeof value !== 'object') continue;
      const v = value as {
        metadata?: { phone_number_id?: unknown };
        contacts?: Array<{ wa_id?: unknown }>;
        messages?: unknown[];
        statuses?: unknown[];
      };
      const phoneNumberId = v.metadata?.phone_number_id;
      if (typeof phoneNumberId === 'string' && phoneNumberId && !facts.phoneNumberIds.includes(phoneNumberId)) facts.phoneNumberIds.push(phoneNumberId);
      const waId = toE164((Array.isArray(v.contacts) ? v.contacts[0] : undefined)?.wa_id);
      const messages = Array.isArray(v.messages) ? v.messages : [];
      const statuses = Array.isArray(v.statuses) ? v.statuses : [];
      for (const message of messages) {
        if (!message || typeof message !== 'object') continue;
        const text = (message as { text?: { body?: unknown } }).text;
        const body = typeof text?.body === 'string' ? text.body.trim().toLowerCase() : '';
        const number = waId ?? toE164((message as { from?: unknown }).from);
        if ((message as { type?: unknown }).type === 'text' && body !== '' && WHATSAPP_OPT_OUT_KEYWORDS.has(body) && number) {
          if (!facts.optOuts.includes(number)) facts.optOuts.push(number);
          continue;
        }
        facts.ignored += 1;
      }
      for (const status of statuses) {
        if (!status || typeof status !== 'object') continue;
        const statusId = (status as { id?: unknown }).id;
        const id = typeof statusId === 'string' ? statusId.slice(0, 320) : null;
        if (!id) continue;
        const raw = typeof (status as { status?: unknown }).status === 'string' ? ((status as { status: string }).status) : 'unknown';
        const normalized: WhatsAppDeliveryStatus = (['sent', 'delivered', 'read', 'failed', 'deleted'] as const).includes(raw as never)
          ? (raw as WhatsAppDeliveryStatus)
          : 'unknown';
        const errors = (status as { errors?: unknown }).errors;
        const title = Array.isArray(errors) ? (errors[0] as { title?: unknown } | undefined)?.title : undefined;
        facts.statuses.push({ id, status: normalized, error: typeof title === 'string' ? title.slice(0, 300) : null });
      }
    }
  }
  return facts;
}

export interface WhatsAppWebhookHandlerDeps {
  pool: Pick<pg.Pool, 'query'>;
  /** When set, events for any other sender phone-number id are ignored. */
  phoneNumberId: string | null;
}

export interface WhatsAppWebhookResult {
  accepted: boolean;
  optOuts: number;
  statuses: number;
  ignored: number;
}

export class WhatsAppWebhookHandler {
  constructor(private readonly deps: WhatsAppWebhookHandlerDeps) {}

  async handle(payload: unknown): Promise<WhatsAppWebhookResult> {
    const facts = classifyWhatsAppWebhook(payload);
    // Events for a sender number that is not ours cannot touch our data.
    if (this.deps.phoneNumberId && facts.phoneNumberIds.length > 0 && !facts.phoneNumberIds.includes(this.deps.phoneNumberId)) {
      return { accepted: true, optOuts: 0, statuses: 0, ignored: facts.ignored };
    }
    let optOuts = 0;
    for (const phone of facts.optOuts) optOuts += await this.optOut(phone);
    let statuses = 0;
    for (const status of facts.statuses) statuses += await this.recordStatus(status);
    return { accepted: true, optOuts, statuses, ignored: facts.ignored };
  }

  /** Withdraw WhatsApp + marketing consent and the channel switch for every owner of `phone`. */
  async optOut(phone: string): Promise<number> {
    if (!E164_RE.test(phone)) return 0;
    const { rows } = await this.deps.pool.query<{ user_id: string }>(
      `UPDATE user_phone_contacts
          SET whatsapp_opted_in = false, whatsapp_opted_out_at = now(), marketing_opted_in = false, marketing_opted_in_at = NULL
        WHERE phone_e164 = $1 AND whatsapp_opted_in = true
        RETURNING user_id`,
      [phone],
    );
    for (const row of rows) {
      await this.deps.pool.query(
        `INSERT INTO user_notification_preferences (user_id, whatsapp_enabled) VALUES ($1, false)
          ON CONFLICT (user_id) DO UPDATE SET whatsapp_enabled = false`,
        [row.user_id],
      );
    }
    return rows.length;
  }

  /** Annotate the outbox row; only `failed` changes the status (never to delivered). */
  async recordStatus(status: { id: string; status: WhatsAppDeliveryStatus; error: string | null }): Promise<number> {
    const failed = status.status === 'failed';
    const { rowCount } = await this.deps.pool.query(
      `UPDATE message_deliveries
          SET provider_response_code = $2,
              status = CASE WHEN $3 THEN 'failed' ELSE status END,
              failure_category = CASE WHEN $3 THEN 'permanent' ELSE failure_category END,
              last_error = CASE WHEN $3 THEN $4 ELSE last_error END
        WHERE channel = 'whatsapp' AND provider_message_id = $1 AND status IN ('delivered', 'processing')`,
      [status.id, status.status.slice(0, 32), failed, failed ? `WhatsApp delivery failed${status.error ? `: ${status.error}` : ''}`.slice(0, 600) : null],
    );
    return rowCount ?? 0;
  }
}
