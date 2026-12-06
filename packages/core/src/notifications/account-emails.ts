/**
 * Account e-mails (Batch 2): password reset and e-mail verification.
 *
 * Rendered on the server, sent through the SAME Resend adapter the alert
 * pipeline uses (`createResendEmailProvider`). Differences from alert mail,
 * by design:
 *
 *  - **No outbox.** A reset/verification link is a bearer secret; storing
 *    the rendered message would store the raw token in the database, which
 *    migration 0042 forbids (only digests are stored). The message is
 *    rendered and sent in process, right after the HTTP response, with one
 *    retry for transient provider failures. The user can simply request a
 *    new link if delivery fails.
 *  - **Facts only.** Templates never include the password, personal data
 *    beyond the recipient's display name, or any account detail the recipient
 *    does not already know. The token appears ONLY inside the link URL.
 *  - **Fixed origin.** Links are built from the configured public origin
 *    (`PUBLIC_APPLICATION_ORIGIN`, never from a request), falling back to
 *    the production web origin.
 *
 * Both bodies are plain strings — nothing here performs I/O.
 */

import { DEFAULT_APP_ORIGIN } from './user-notifications.js';

export const PASSWORD_RESET_TEMPLATE = 'account.password_reset.v1';
export const EMAIL_VERIFICATION_TEMPLATE = 'account.email_verification.v1';

export interface AccountEmailContent {
  template: string;
  subject: string;
  text: string;
  /** Responsive HTML body (inline styles only; no external assets). */
  html: string;
}

/** Brand constants mirrored from apps/web (lib/brand.ts, app/globals.css). */
const BRAND = { name: 'VeltrixEye', short: 'VX', tagline: 'Deterministic strategy scanner & alerts' } as const;
const COLORS = { ink: '#0a0e14', inkSoft: '#5c6b82', accent: '#059669', accentSoft: '#10b981', danger: '#b91c1c' } as const;

/**
 * Validate the configured origin with a real URL parse: a bare HTTPS origin
 * only (no credentials, path, query or fragment — so a stray value can never
 * turn a link into a redirect or leak the token to another host). Anything
 * else falls back to the production web origin.
 */
export function resolveAppOrigin(origin: string | null | undefined): string {
  const candidate = (origin ?? '').trim().replace(/\/+$/, '');
  if (candidate === '') return DEFAULT_APP_ORIGIN;
  try {
    const url = new URL(candidate);
    if (
      url.protocol === 'https:' &&
      url.username === '' &&
      url.password === '' &&
      url.hostname !== '' &&
      (url.pathname === '/' || url.pathname === '') &&
      url.search === '' &&
      url.hash === ''
    ) {
      return url.origin;
    }
  } catch {
    // fall through to the default
  }
  return DEFAULT_APP_ORIGIN;
}

/**
 * Build a link. The token travels in the URL FRAGMENT (`#token=…`), never in
 * the query string: fragments are not sent to any server, so the token cannot
 * show up in hosting access logs, in the `Referer` header of the page's
 * same-origin `/api/*` calls (proxied to the API host), in analytics, or in
 * link-scanner fetches. The browser keeps the fragment client-side only;
 * the page reads it once and scrubs it from the address bar.
 */
export function accountLinkUrl(appOrigin: string, path: '/reset-password' | '/verify-email', token: string): string {
  return `${resolveAppOrigin(appOrigin)}${path}#token=${encodeURIComponent(token)}`;
}

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);
}

export function passwordResetTtlLabel(ttlMs: number): string {
  const minutes = Math.max(1, Math.round(ttlMs / 60_000));
  return minutes >= 60 ? `${Math.round(minutes / 60)} hours` : `${minutes} minutes`;
}

export function renderPasswordResetEmail(input: { appOrigin: string; token: string; ttlMs: number; displayName?: string | null }): AccountEmailContent {
  const url = accountLinkUrl(input.appOrigin, '/reset-password', input.token);
  const ttl = passwordResetTtlLabel(input.ttlMs);
  const greeting = input.displayName?.trim() ? `Hi ${input.displayName.trim()},` : 'Hello,';
  return {
    template: PASSWORD_RESET_TEMPLATE,
    subject: 'Reset your VeltrixEye password',
    text: [
      'Reset your VeltrixEye password',
      '',
      `${greeting}`,
      '',
      `Use the link below to choose a new password. It expires in ${ttl} and can be used once.`,
      '',
      url,
      '',
      'If you did not request a password reset, ignore this email — your password stays unchanged. For your security, all other devices are signed out when a reset completes.',
      '',
      `— ${BRAND.name} · ${BRAND.tagline}`,
    ].join('\n'),
    html: layout({
      heading: 'Reset your password',
      intro: `<p style="${p()}">${escapeHtml(greeting)}</p><p style="${p()}">We received a request to reset your ${BRAND.name} password. Choose a new one with the button below — the link expires in <strong>${escapeHtml(ttl)}</strong> and works once.</p>`,
      url,
      cta: 'Choose a new password',
      note: `If you did not request this, you can ignore this email: your password stays unchanged. When a reset completes, every other device is signed out.`,
      tone: 'accent',
    }),
  };
}

export function renderEmailVerificationEmail(input: { appOrigin: string; token: string; ttlMs: number; kind: 'verify' | 'resend'; displayName?: string | null }): AccountEmailContent {
  const url = accountLinkUrl(input.appOrigin, '/verify-email', input.token);
  const ttl = passwordResetTtlLabel(input.ttlMs);
  const greeting = input.displayName?.trim() ? `Hi ${input.displayName.trim()},` : 'Hello,';
  const isResend = input.kind === 'resend';
  return {
    template: EMAIL_VERIFICATION_TEMPLATE,
    subject: isResend ? 'Verify your email — new link' : 'Verify your email',
    text: [
      isResend ? 'Your new VeltrixEye verification link' : 'Verify your email for VeltrixEye',
      '',
      `${greeting}`,
      '',
      isResend
        ? `Here is a new link to confirm this email address. It expires in ${ttl} and can be used once; the previous link no longer works.`
        : `Confirm that this address belongs to you so we can keep your account secure and deliver alerts and receipts. The link expires in ${ttl} and can be used once.`,
      '',
      url,
      '',
      'If you did not create a VeltrixEye account with this address, ignore this email.',
      '',
      `— ${BRAND.name} · ${BRAND.tagline}`,
    ].join('\n'),
    html: layout({
      heading: 'Verify your email',
      intro: `<p style="${p()}">${escapeHtml(greeting)}</p><p style="${p()}">${
        isResend
          ? `Here is a new link to confirm this email address for your ${BRAND.name} account. The previous link no longer works; this one expires in <strong>${escapeHtml(ttl)}</strong> and works once.`
          : `Confirm that this address belongs to you so your ${BRAND.name} account stays secure and alerts, receipts and security notices reach you. The link expires in <strong>${escapeHtml(ttl)}</strong> and works once.`
      }</p>`,
      url,
      cta: 'Verify email address',
      note: 'If you did not create a VeltrixEye account with this address, you can safely ignore this email.',
      tone: 'accent',
    }),
  };
}

/* ---------- shared, table-based layout with inline styles ---------- */

function p(): string {
  return 'margin:0 0 14px;font-size:15px;line-height:1.6;color:#1f2937;';
}

function layout(parts: { heading: string; intro: string; url: string; cta: string; note: string; tone: 'accent' | 'danger' }): string {
  const buttonBg = parts.tone === 'danger' ? COLORS.danger : COLORS.accent;
  return `<!doctype html>
<html lang="en" xmlns="http://www.w3.org/1999/xhtml">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="color-scheme" content="light" />
<meta name="supported-color-schemes" content="light" />
<title>${escapeHtml(parts.heading)}</title>
</head>
<body style="margin:0;padding:0;background-color:#f3f5f9;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;">${escapeHtml(parts.heading)} — ${escapeHtml(BRAND.name)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f3f5f9;padding:24px 12px;">
  <tr>
    <td align="center">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;background-color:#ffffff;border-radius:12px;border:1px solid #e3e8f0;overflow:hidden;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
        <tr>
          <td style="background-color:${COLORS.ink};padding:22px 28px;">
            <table role="presentation" cellpadding="0" cellspacing="0"><tr>
              <td style="width:36px;height:36px;background-color:${COLORS.accent};border-radius:8px;color:#ffffff;font-weight:700;font-size:15px;text-align:center;vertical-align:middle;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;">${BRAND.short}</td>
              <td style="padding-left:12px;color:#ffffff;font-size:17px;font-weight:600;vertical-align:middle;">${BRAND.name}</td>
            </tr></table>
          </td>
        </tr>
        <tr>
          <td style="padding:28px 28px 8px 28px;">
            <h1 style="margin:0 0 14px;font-size:20px;line-height:1.3;color:${COLORS.ink};">${escapeHtml(parts.heading)}</h1>
            ${parts.intro}
          </td>
        </tr>
        <tr>
          <td align="center" style="padding:8px 28px 8px 28px;">
            <table role="presentation" cellpadding="0" cellspacing="0"><tr>
              <td style="border-radius:8px;background-color:${buttonBg};">
                <a href="${escapeHtml(parts.url)}" style="display:inline-block;padding:12px 22px;color:#ffffff;font-size:15px;font-weight:600;text-decoration:none;border-radius:8px;">${escapeHtml(parts.cta)}</a>
              </td>
            </tr></table>
          </td>
        </tr>
        <tr>
          <td style="padding:8px 28px 4px 28px;">
            <p style="margin:0 0 10px;font-size:12px;line-height:1.5;color:${COLORS.inkSoft};word-break:break-all;">Or paste this link into your browser:<br /><a href="${escapeHtml(parts.url)}" style="color:${COLORS.accentSoft};">${escapeHtml(parts.url)}</a></p>
          </td>
        </tr>
        <tr>
          <td style="padding:12px 28px 28px 28px;">
            <p style="margin:0;font-size:13px;line-height:1.6;color:${COLORS.inkSoft};">${escapeHtml(parts.note)}</p>
            <p style="margin:16px 0 0;font-size:12px;line-height:1.5;color:#8a97ab;">You are receiving this because a ${BRAND.name} account action was requested for this address. ${escapeHtml(BRAND.tagline)}.</p>
          </td>
        </tr>
      </table>
    </td>
  </tr>
</table>
</body>
</html>`;
}
