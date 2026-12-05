import { describeError } from './redact.js';
import type { MessagePayload } from './message-types.js';
import type { NotificationSendResult } from './provider.js';

/**
 * WhatsApp channel adapter — Meta WhatsApp Business Platform, Cloud API.
 *
 * Why the Cloud API: it is Meta's supported HTTP integration for the WhatsApp
 * Business Platform (no on-premise stack), works over HTTPS/443 (Render Free
 * blocks SMTP ports but not 443), and needs exactly three operator-supplied
 * values, all of which stay in environment variables:
 *
 *   WHATSAPP_TOKEN             — permanent System User access token (WACN + WhatsApp business account + phone-number scope)
 *   WHATSAPP_PHONE_NUMBER_ID   — the phone number id of the sender (NOT the display number)
 *   WHATSAPP_API_VERSION       — Graph API version (default v20.0)
 *
 * Messaging rules this adapter encodes (see docs/notifications-and-monitoring.md):
 *  - Business-initiated messages (anything the user did not just reply to)
 *    MUST use a pre-approved **template**. The adapter therefore always sends
 *    `type: "template"` with the configured template name/language and passes
 *    `[title, body]` as the two positional parameters. The operator creates a
 *    Utility-category template named e.g. `veltrixeye_notification` with the
 *    body `{{1}}: {{2}}` (and, for verification codes, an Authentication
 *    template `veltrixeye_verification_code` with body `{{1}}`) and gets it
 *    approved in the Meta Business Manager before enabling the channel.
 *  - `text` messages are only used when the caller explicitly asks
 *    (`whatsapp.kind === 'text'`, e.g. inside the 24-hour customer-service
 *    window in development).
 *  - **`configured` is honest.** Without token + phone number id the adapter
 *    reports `configured: false` and the worker records `unavailable`.
 *  - Errors are bounded and redacted: the upstream error body may echo the
 *    token or the recipient, so only the HTTP status and a fixed string are
 *    ever returned or stored.
 */

export const WHATSAPP_PROVIDER_NAME = 'whatsapp-cloud';

export interface WhatsAppCloudConfig {
  token: string;
  phoneNumberId: string;
  apiVersion: string;
  /** Default approved template for general notifications (body `{{1}}: {{2}}`). */
  templateName: string;
  templateLanguage: string;
  /** Approved Authentication-category template for verification codes (body `{{1}}`). */
  verificationTemplateName: string;
  verificationTemplateLanguage: string;
}

export function isWhatsAppConfigured(config: WhatsAppCloudConfig): boolean {
  return config.token.trim() !== '' && config.phoneNumberId.trim() !== '';
}

/** Graph API host, overridable in tests. Never accepts a non-https URL in production paths. */
export const DEFAULT_WHATSAPP_API_ORIGIN = 'https://graph.facebook.com';

export interface WhatsAppCloudProviderDeps {
  fetchImpl?: typeof fetch;
  origin?: string;
}

export interface WhatsAppTextBody {
  messaging_product: 'whatsapp';
  recipient_type: 'individual';
  to: string;
  type: 'text';
  text: { preview_url: false; body: string };
}

export interface WhatsAppTemplateBody {
  messaging_product: 'whatsapp';
  recipient_type: 'individual';
  to: string;
  type: 'template';
  template: {
    name: string;
    language: { code: string; policy: 'deterministic' };
    components: [{ type: 'body'; parameters: Array<{ type: 'text'; text: string }> }];
  };
}

export type WhatsAppMessageBody = WhatsAppTextBody | WhatsAppTemplateBody;

/** Pure body builder — exported so tests can pin the exact upstream contract. */
export function buildWhatsAppMessageBody(
  config: WhatsAppCloudConfig,
  recipient: string,
  payload: MessagePayload,
): WhatsAppMessageBody {
  const whatsapp = payload.whatsapp;
  if (whatsapp?.kind === 'text') {
    return {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: recipient,
      type: 'text',
      text: { preview_url: false, body: payload.text.slice(0, 4096) },
    };
  }
  const parameters = whatsapp?.parameters ?? [payload.subject, payload.text];
  const verification = whatsapp?.templateRole === 'verification';
  const name = whatsapp?.templateName ?? (verification ? config.verificationTemplateName : config.templateName);
  const language = whatsapp?.templateLanguage ?? (verification ? config.verificationTemplateLanguage : config.templateLanguage);
  const bodyParameters = parameters.slice(0, 10).map((text) => ({ type: 'text' as const, text: String(text).slice(0, 1024) }));
  const components: WhatsAppTemplateBody['template']['components'] = [{ type: 'body', parameters: bodyParameters }];
  return {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: recipient,
    type: 'template',
    template: {
      name,
      language: { code: language, policy: 'deterministic' },
      components,
    },
  };
}

export interface WhatsAppCloudProvider {
  readonly channel: 'whatsapp';
  readonly name: string;
  readonly configured: boolean;
  describe(): Record<string, unknown>;
  send(request: {
    jobId: string;
    recipient: string;
    payload: MessagePayload;
    timeoutMs: number;
  }): Promise<NotificationSendResult>;
}

export function createWhatsAppCloudProvider(config: WhatsAppCloudConfig, deps: WhatsAppCloudProviderDeps = {}): WhatsAppCloudProvider {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const origin = deps.origin ?? DEFAULT_WHATSAPP_API_ORIGIN;
  const configured = isWhatsAppConfigured(config);
  const secrets = [config.token, config.phoneNumberId];

  return {
    channel: 'whatsapp',
    name: WHATSAPP_PROVIDER_NAME,
    configured,

    describe(): Record<string, unknown> {
      // No token, no phone number id: only the shape of the configuration.
      return {
        channel: 'whatsapp',
        provider: WHATSAPP_PROVIDER_NAME,
        configured,
        apiVersion: config.apiVersion,
        templateName: config.templateName,
        templateLanguage: config.templateLanguage,
        transport: 'https',
      };
    },

    async send(request) {
      if (!configured) {
        return { outcome: 'unavailable', failureCategory: 'configuration', error: 'WhatsApp Cloud API is not configured' };
      }
      const recipient = request.recipient.trim();
      if (!/^\+[1-9]\d{6,14}$/.test(recipient)) {
        // Never even attempt an unverified/unknown number shape.
        return { outcome: 'permanent', failureCategory: 'permanent', error: 'recipient is not a valid E.164 number' };
      }
      const needsTemplate =
        request.payload.whatsapp?.kind !== 'text' && !request.payload.whatsapp?.templateName
          ? request.payload.whatsapp?.templateRole === 'verification'
            ? !config.verificationTemplateName.trim()
            : !config.templateName.trim()
          : false;
      if (needsTemplate) {
        return {
          outcome: 'unavailable',
          failureCategory: 'configuration',
          error: 'No approved WhatsApp template configured for business-initiated messages',
        };
      }

      const url = `${origin}/${config.apiVersion.replace(/^\/+|\/+$/g, '')}/${encodeURIComponent(config.phoneNumberId)}/messages`;
      const body = buildWhatsAppMessageBody(config, recipient, request.payload);
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), request.timeoutMs);
      try {
        const response = await fetchImpl(url, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${config.token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        });
        const parsed = (await response.json().catch(() => null)) as
          | { messages?: Array<{ id?: unknown }>; error?: { code?: unknown; type?: unknown; message?: unknown } }
          | null;
        const upstreamId = parsed?.messages?.[0]?.id;
        const providerMessageId = typeof upstreamId === 'string' ? upstreamId.slice(0, 320) : null;
        const code = String(response.status);

        if (response.ok) {
          return { outcome: 'delivered', providerMessageId, providerResponseCode: code };
        }

        // Fixed, bounded error strings. The upstream `error.message` can echo
        // the recipient or token fragments, so it is deliberately not surfaced.
        const error = `WhatsApp Cloud API rejected request (HTTP ${code})`;
        if (response.status === 401 || response.status === 403) {
          // Bad/expired token or missing scope: configuration fault, not transient.
          return { outcome: 'permanent', failureCategory: 'configuration', providerResponseCode: code, error };
        }
        if (response.status === 400 || response.status === 404 || response.status === 422) {
          // Unknown recipient, number not on the account, unapproved template, etc.
          return { outcome: 'permanent', failureCategory: 'permanent', providerResponseCode: code, error };
        }
        if (response.status === 429 || response.status >= 500) {
          return { outcome: 'retryable', failureCategory: 'transient', providerResponseCode: code, error };
        }
        return { outcome: 'retryable', failureCategory: 'unknown', providerResponseCode: code, error };
      } catch (err) {
        const timedOut = controller.signal.aborted || describeError(err, secrets).includes('aborted');
        return {
          outcome: timedOut ? 'timeout' : 'retryable',
          failureCategory: timedOut ? 'timeout' : 'transient',
          error: timedOut ? 'WhatsApp request timed out' : 'WhatsApp request failed',
        };
      } finally {
        clearTimeout(timeout);
      }
    },
  };
}
