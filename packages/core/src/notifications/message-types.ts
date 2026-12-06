import type { AlertNotificationPayload } from '@veltrixeye/contracts';

/**
 * Provider-neutral content of a message in the shared outbox
 * (`message_deliveries.payload`). Structurally compatible with
 * `AlertNotificationPayload` (same `template`/`subject`/`text`/`data` keys) so
 * the existing email adapters render it without modification.
 */
export interface MessagePayload {
  template: string;
  subject: string;
  text: string;
  /**
   * Optional responsive HTML alternative (Batch 2 account e-mails). Adapters
   * that cannot send HTML ignore it; the text body is always complete on its
   * own. Never persisted for account links (see account-emails.ts).
   */
  html?: string;
  data: Record<string, unknown>;
  /** WhatsApp-specific rendering hint (template parameters or an explicit text message). */
  whatsapp?:
    | {
        kind: 'template';
        templateName?: string;
        templateLanguage?: string;
        /** `verification` selects the deployment's Authentication-category template. */
        templateRole?: 'default' | 'verification';
        parameters?: string[];
        /**
         * Verification codes only: the digest of the code in `parameters`. The
         * send-time consent gate compares it with the user's CURRENT pending
         * code, so a job for a superseded code is never sent.
         */
        codeHash?: string;
      }
    | { kind: 'text' };
}

export type AnyNotificationPayload = AlertNotificationPayload | MessagePayload;

export interface MessageSendRequest {
  jobId: string;
  idempotencyKey: string;
  channel: 'email' | 'whatsapp';
  recipient: string;
  template: string;
  payload: MessagePayload;
  attempt: number;
  timeoutMs: number;
}
