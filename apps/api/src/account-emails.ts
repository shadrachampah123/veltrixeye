import { randomUUID } from 'node:crypto';
import {
  EMAIL_VERIFICATION_TTL_MS,
  PASSWORD_RESET_TTL_MS,
  renderEmailVerificationEmail,
  renderPasswordResetEmail,
  resolveAppOrigin,
  type EmailVerificationStatus,
  type NotificationProvider,
  type AccountTokenService,
} from '@veltrixeye/core';

/**
 * Account e-mail sender (Batch 2).
 *
 * Sends password-reset and e-mail-verification links through the SAME
 * registered e-mail adapter as every other VeltrixEye mail (the Resend HTTPS
 * API when `RESEND_API_KEY` is configured, SMTP otherwise — never a second
 * provider). Unlike alert mail it does NOT go through the outbox: the link is
 * a bearer secret and the outbox persists rendered bodies, which would store
 * a raw token in the database. The message is rendered and sent in process
 * right after the HTTP response, with one retry for transient failures.
 *
 * Honesty rules:
 *  - `unavailable` when no e-mail adapter is configured — never "delivered";
 *  - a provider rejection (permanent/retryable after retry/timeout) is
 *    reported as `failed`, never as delivered;
 *  - a failed send leaves the token row in place: the account state is
 *    consistent (one live link) and the user can request another after the
 *    cooldown. Nothing is rolled back, because nothing was promised.
 *
 * Logging: outcome + template + internal user id only. Never the recipient,
 * never the token, never the provider error text.
 */

export type AccountEmailOutcome =
  | { outcome: 'delivered' }
  | { outcome: 'unavailable' }
  | { outcome: 'failed'; category: 'retryable' | 'timeout' | 'permanent' };

export interface AccountEmailSenderDeps {
  provider: NotificationProvider | null;
  /** `PUBLIC_APPLICATION_ORIGIN`; resolved to a bare HTTPS origin or the production default. */
  appOrigin: string;
  timeoutMs: number;
  log?: (message: string) => void;
  /** Test seam: a short pause between the first attempt and the single retry. */
  retryDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export type PasswordResetEmailInput = { userId: string; recipient: string; token: string; displayName?: string | null };
export type EmailVerificationEmailInput = PasswordResetEmailInput & { kind: 'verify' | 'resend' };

export class AccountEmailSender {
  private readonly appOrigin: string;
  private readonly log: (message: string) => void;
  private readonly retryDelayMs: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly deps: AccountEmailSenderDeps) {
    this.appOrigin = resolveAppOrigin(deps.appOrigin);
    this.log = deps.log ?? ((message) => console.info(message));
    this.retryDelayMs = deps.retryDelayMs ?? 250;
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  /** True when mail can actually leave the process (drives operational health, not user responses). */
  get configured(): boolean {
    return Boolean(this.deps.provider?.configured);
  }

  sendPasswordReset(input: PasswordResetEmailInput): Promise<AccountEmailOutcome> {
    const content = renderPasswordResetEmail({
      appOrigin: this.appOrigin,
      token: input.token,
      ttlMs: PASSWORD_RESET_TTL_MS,
      displayName: input.displayName,
    });
    return this.send({ userId: input.userId, recipient: input.recipient, content });
  }

  sendEmailVerification(input: EmailVerificationEmailInput): Promise<AccountEmailOutcome> {
    const content = renderEmailVerificationEmail({
      appOrigin: this.appOrigin,
      token: input.token,
      ttlMs: EMAIL_VERIFICATION_TTL_MS,
      kind: input.kind,
      displayName: input.displayName,
    });
    return this.send({ userId: input.userId, recipient: input.recipient, content });
  }

  private async send(input: {
    userId: string;
    recipient: string;
    content: { template: string; subject: string; text: string; html: string };
  }): Promise<AccountEmailOutcome> {
    const provider = this.deps.provider;
    if (!provider || !provider.configured) {
      this.log(`[account-email] unavailable template=${input.content.template} user=${input.userId}`);
      return { outcome: 'unavailable' };
    }
    const jobId = randomUUID();
    const base = {
      jobId,
      idempotencyKey: jobId,
      channel: 'email' as const,
      recipient: input.recipient,
      template: input.content.template,
      attempt: 1,
      timeoutMs: this.deps.timeoutMs,
    };
    try {
      let result = await provider.send({
        ...base,
        payload: { template: input.content.template, subject: input.content.subject, text: input.content.text, html: input.content.html, data: { kind: 'account' } },
      });
      if (result.outcome === 'retryable' || result.outcome === 'timeout') {
        await this.sleep(this.retryDelayMs);
        result = await provider.send({
          ...base,
          attempt: 2,
          payload: { template: input.content.template, subject: input.content.subject, text: input.content.text, html: input.content.html, data: { kind: 'account' } },
        });
      }
      if (result.outcome === 'delivered') {
        this.log(`[account-email] delivered template=${input.content.template} user=${input.userId}`);
        return { outcome: 'delivered' };
      }
      const category = result.outcome === 'unavailable' ? 'permanent' : result.outcome;
      this.log(`[account-email] failed category=${result.outcome} template=${input.content.template} user=${input.userId}`);
      return { outcome: 'failed', category };
    } catch (err) {
      this.log(`[account-email] failed category=error template=${input.content.template} user=${input.userId} type=${(err as { name?: string }).name ?? 'Error'}`);
      return { outcome: 'failed', category: 'retryable' };
    }
  }
}

/** Shape the routes need from the token service (keeps the route file import-light). */
export type AccountTokens = Pick<
  AccountTokenService,
  'issue' | 'isValid' | 'consumePasswordReset' | 'consumeEmailVerification' | 'verificationStatus'
>;
export type { EmailVerificationStatus };
