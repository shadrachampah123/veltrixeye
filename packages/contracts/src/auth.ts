import { z } from 'zod';
import { legalAcceptanceSchema } from './legal.js';

/**
 * Authentication payload contracts.
 * Password policy baseline (M1): 8–128 chars, at least one letter and one
 * digit. Enforced at the API boundary; hashing (Argon2id) happens in core.
 */

/** The one password policy (register, change, reset). Exported for client-side pre-validation. */
export const passwordSchema = z
  .string()
  .min(8, 'Password must be at least 8 characters')
  .max(128, 'Password must be at most 128 characters')
  .regex(/[A-Za-z]/, 'Password must contain at least one letter')
  .regex(/[0-9]/, 'Password must contain at least one digit');

/**
 * Registration requires the identifiers of the legal documents the person
 * accepted (`legal.ts`). The field is mandatory: an account cannot be created
 * without it, and the API additionally checks that the identifiers are the
 * CURRENT ones — a checkbox in the browser is a convenience, not the control.
 */
export const registerSchema = z
  .object({
    email: z.string().trim().toLowerCase().email().max(254),
    password: passwordSchema,
    name: z.string().trim().min(1).max(80).optional(),
    acceptedLegalVersions: legalAcceptanceSchema,
  })
  .strict();
export type RegisterInput = z.infer<typeof registerSchema>;

export const loginSchema = z
  .object({
    email: z.string().trim().toLowerCase().email().max(254),
    password: z.string().min(1).max(128),
  })
  .strict();
export type LoginInput = z.infer<typeof loginSchema>;

export const changePasswordSchema = z
  .object({
    currentPassword: z.string().min(1).max(128),
    newPassword: passwordSchema,
  })
  .strict()
  .refine((v) => v.currentPassword !== v.newPassword, {
    message: 'New password must differ from the current password',
    path: ['newPassword'],
  });
export type ChangePasswordInput = z.infer<typeof changePasswordSchema>;

export const updateProfileSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
  })
  .strict();
export type UpdateProfileInput = z.infer<typeof updateProfileSchema>;

/*
 * Batch 2 — account recovery and e-mail verification.
 *
 * Tokens travel only inside e-mail links (`/reset-password?token=…`,
 * `/verify-email?token=…`) and are posted back verbatim. They are opaque to
 * the client: 32 bytes of CSPRNG randomness, base64url-encoded (43 chars),
 * so the accepted shape is pinned tightly to make garbage fail cheaply.
 */
export const ACCOUNT_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const accountTokenSchema = z
  .string()
  .trim()
  .regex(ACCOUNT_TOKEN_PATTERN, 'Invalid or expired link');

const emailField = z.string().trim().toLowerCase().email().max(254);

export const forgotPasswordSchema = z.object({ email: emailField }).strict();
export type ForgotPasswordInput = z.infer<typeof forgotPasswordSchema>;

/** The one response for every forgot-password request — known address or not. */
export const FORGOT_PASSWORD_MESSAGE =
  'If an account exists for that email address, a password reset link is on its way. The link expires in 30 minutes.';
export interface ForgotPasswordResponse {
  ok: true;
  message: string;
}

export const resetPasswordSchema = z
  .object({
    token: accountTokenSchema,
    password: passwordSchema,
  })
  .strict();
export type ResetPasswordInput = z.infer<typeof resetPasswordSchema>;
export interface ResetPasswordResponse {
  ok: true;
}

export const verifyEmailSchema = z.object({ token: accountTokenSchema }).strict();
export type VerifyEmailInput = z.infer<typeof verifyEmailSchema>;
export interface VerifyEmailResponse {
  verified: true;
  /** `verified` = this call confirmed the address; `already_verified` = the account is verified (idempotent replay of a used link). */
  status: 'verified' | 'already_verified';
}

export interface EmailVerificationResendResponse {
  /** `sent` = a new link was queued for delivery; `already_verified` = nothing to do. */
  status: 'sent' | 'already_verified';
  /** Minimum wait before another resend is accepted (ms). */
  resendAfterMs: number;
}
