/**
 * Batch 2 — pure helpers shared by the account-recovery pages
 * (forgot password / reset password / verify email) and the settings card.
 *
 * Nothing here performs I/O. The token from an e-mail link is validated
 * against the same tight shape the API enforces BEFORE any request is made,
 * so a mangled link fails locally (and is never sent anywhere) and a garbage
 * value is never echoed back into the UI.
 */
import { ACCOUNT_TOKEN_PATTERN, passwordSchema } from '@veltrixeye/contracts';
import { ApiError } from './api';

export const PASSWORD_POLICY_HINT = 'At least 8 characters, including a letter and a number.';

/** The one message every forgot-password request shows — known address or not. */
export const FORGOT_PASSWORD_HINT =
  'If an account exists for that email address, a password reset link is on its way. The link expires in 30 minutes.';

/**
 * Extract the token from a link's query string. Returns `null` for anything
 * that is not exactly a 43-character base64url token (missing, empty, wrong
 * length, wrong alphabet, repeated parameter).
 */
export function tokenFromSearchParams(params: URLSearchParams): string | null {
  const all = params.getAll('token');
  if (all.length !== 1) return null;
  const value = all[0];
  return ACCOUNT_TOKEN_PATTERN.test(value) ? value : null;
}

/** The policy problem with `password`, or null when it is acceptable. */
export function passwordProblem(password: string): string | null {
  const parsed = passwordSchema.safeParse(password);
  if (parsed.success) return null;
  return parsed.error.issues[0]?.message ?? PASSWORD_POLICY_HINT;
}

/** Policy + confirmation check for the reset form. */
export function newPasswordProblems(password: string, confirm: string): { password?: string; confirm?: string } {
  const problems: { password?: string; confirm?: string } = {};
  const policy = passwordProblem(password);
  if (policy) problems.password = policy;
  if (!problems.password && confirm !== password) problems.confirm = 'Passwords do not match';
  return problems;
}

/** Human-readable message for a failed request; never includes a token. */
export function describeError(err: unknown, fallback: string): string {
  if (err instanceof ApiError) return err.message;
  return fallback;
}

/**
 * Wait time a 429 asks for, taken from its message ("Please wait 60s …" from
 * the per-account throttle, "Try again in 42s." from the per-IP limiter), or
 * null when the message carries no figure.
 */
export function retryAfterMsFromMessage(message: string): number | null {
  const match = /(?:wait|again in)\s+(\d+)s/i.exec(message);
  return match ? Number(match[1]) * 1000 : null;
}

/** Seconds → "mm:ss" for the resend countdown. */
export function formatCountdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${seconds.toString().padStart(2, '0')}`;
}
