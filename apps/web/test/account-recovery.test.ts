/**
 * Batch 2 — account recovery & e-mail verification UI.
 *
 * Pure helpers are tested directly; the screens are rendered with
 * `renderToStaticMarkup` (their initial, pre-interaction markup) to pin the
 * accessible contract: labelled inputs, correct input types and autocomplete
 * tokens, visible-password toggles that expose their state, live regions for
 * async outcomes, honest copy (generic confirmation, no enumeration), and —
 * above all — the link token NEVER appears in rendered markup.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  EmailVerificationBanner,
  EmailVerificationControl,
  ForgotPasswordForm,
  ResetPasswordForm,
  VerifyEmailPanel,
} from '../components/account-recovery';
import {
  FORGOT_PASSWORD_HINT,
  formatCountdown,
  newPasswordProblems,
  passwordProblem,
  retryAfterMsFromMessage,
  tokenFromSearchParams,
} from '../lib/account-recovery';

const TOKEN = 'A'.repeat(42) + 'b';
const render = (element: React.ReactElement) => renderToStaticMarkup(element);

test('tokenFromSearchParams — accepts exactly one well-formed 43-char base64url token', () => {
  assert.equal(tokenFromSearchParams(new URLSearchParams(`?token=${TOKEN}`)), TOKEN);
  assert.equal(tokenFromSearchParams(new URLSearchParams('?token=abc')), null, 'too short');
  assert.equal(tokenFromSearchParams(new URLSearchParams('?token=')), null, 'empty');
  assert.equal(tokenFromSearchParams(new URLSearchParams('')), null, 'missing');
  assert.equal(tokenFromSearchParams(new URLSearchParams('?code=xyz')), null, 'other parameter');
  assert.equal(tokenFromSearchParams(new URLSearchParams(`?token=${'a'.repeat(44)}`)), null, 'too long');
  assert.equal(tokenFromSearchParams(new URLSearchParams(`?token=${'a'.repeat(42)}+`)), null, 'wrong alphabet (+)');
  assert.equal(tokenFromSearchParams(new URLSearchParams(`?token=${'a'.repeat(42)}/`)), null, 'wrong alphabet (/)');
  assert.equal(tokenFromSearchParams(new URLSearchParams(`?token=${TOKEN}&token=${TOKEN}`)), null, 'duplicated parameter');
  assert.equal(tokenFromSearchParams(new URLSearchParams('?token=%3Cscript%3Ealert(1)%3C%2Fscript%3E')), null, 'markup is not a token');
  assert.equal(tokenFromSearchParams(new URLSearchParams('?token=javascript%3Aalert(1)')), null);
});

test('password policy helper mirrors the API policy and adds the confirmation check', () => {
  assert.equal(passwordProblem('Str0ng-pass'), null);
  assert.match(passwordProblem('short1') ?? '', /at least 8/);
  assert.match(passwordProblem('allletters') ?? '', /digit/);
  assert.match(passwordProblem('12345678') ?? '', /letter/);
  assert.match(passwordProblem('a1'.repeat(70)) ?? '', /at most 128/);
  assert.deepEqual(newPasswordProblems('Str0ng-pass', 'Str0ng-pass'), {});
  assert.deepEqual(newPasswordProblems('Str0ng-pass', 'Different-1'), { confirm: 'Passwords do not match' });
  assert.ok(newPasswordProblems('short', 'short').password, 'policy wins over confirmation');
  assert.equal(newPasswordProblems('short', 'short').confirm, undefined);
});

test('retryAfterMsFromMessage / formatCountdown', () => {
  assert.equal(retryAfterMsFromMessage('Please wait 60s before requesting another verification email.'), 60_000);
  assert.equal(retryAfterMsFromMessage('Rate limit exceeded. Try again in 42s.'), 42_000);
  assert.equal(retryAfterMsFromMessage('Rate limit exceeded'), null);
  assert.equal(formatCountdown(65_000), '1:05');
  assert.equal(formatCountdown(5_000), '0:05');
  assert.equal(formatCountdown(0), '0:00');
  assert.equal(formatCountdown(-3_000), '0:00');
  assert.match(FORGOT_PASSWORD_HINT, /If an account exists/);
});

test('ForgotPasswordForm — labelled email input, honest submit, no enumeration copy, no token', () => {
  const html = render(React.createElement(ForgotPasswordForm));
  assert.match(html, /<label[^>]*>.*?<span[^>]*>Email<\/span>/s);
  assert.match(html, /type="email"/);
  assert.match(html, /autoComplete="email"/);
  assert.match(html, /required=""/);
  assert.match(html, /Send reset link/);
  assert.match(html, /href="\/login"/);
  assert.doesNotMatch(html, /token=/);
  assert.doesNotMatch(html, /we (?:will|'ll) (?:send|email) (?:you )?(?:a )?link/i, 'never promises a link for an arbitrary address');
});

test('ResetPasswordForm — two masked inputs with autocomplete, visible-state toggles, policy hint, token never rendered', () => {
  const html = render(React.createElement(ResetPasswordForm, { token: TOKEN }));
  assert.equal((html.match(/type="password"/g) ?? []).length, 2);
  assert.equal((html.match(/autoComplete="new-password"/g) ?? []).length, 2);
  assert.match(html, /id="new-password"/);
  assert.match(html, /id="confirm-password"/);
  assert.match(html, /aria-label="Show new password"/);
  assert.match(html, /aria-label="Show password confirmation"/);
  assert.equal((html.match(/aria-pressed="false"/g) ?? []).length, 2, 'toggles expose their state');
  assert.equal((html.match(/type="text"/g) ?? []).length, 0, 'passwords start masked');
  assert.match(html, /At least 8 characters, including a letter and a number\./);
  assert.match(html, /Reset password/);
  assert.match(html, /role="status"/);
  assert.ok(!html.includes(TOKEN), 'the token is never rendered');
  assert.doesNotMatch(html, /token=/);
});

test('VerifyEmailPanel — invalid link: alert with a way forward; valid token: named spinner; no token in markup', () => {
  const invalid = render(React.createElement(VerifyEmailPanel, { token: null }));
  assert.match(invalid, /role="alert"/);
  assert.match(invalid, /not valid/);
  assert.match(invalid, /href="\/login"/);
  const verifying = render(React.createElement(VerifyEmailPanel, { token: TOKEN }));
  assert.match(verifying, /Verifying your email address/);
  assert.match(verifying, /role="status"/);
  assert.ok(!verifying.includes(TOKEN));
  assert.doesNotMatch(verifying, /token=/);
});

test('EmailVerificationControl — verified shows a badge and no action; unverified offers a resend', () => {
  const verified = render(React.createElement(EmailVerificationControl, { verified: true }));
  assert.match(verified, /Verified/);
  assert.doesNotMatch(verified, /<button/);
  const unverified = render(React.createElement(EmailVerificationControl, { verified: false }));
  assert.match(unverified, /Unverified/);
  assert.match(unverified, /Resend verification link/);
  assert.doesNotMatch(unverified, /<button[^>]*\sdisabled(?:\s|>|=)/, 'the resend button is enabled before the cooldown is known');
  assert.match(unverified, /role="status"/);
});

test('EmailVerificationBanner — nothing for verified users, a compact prompt otherwise', () => {
  assert.equal(render(React.createElement(EmailVerificationBanner, { verified: true })), '');
  const banner = render(React.createElement(EmailVerificationBanner, { verified: false }));
  assert.match(banner, /Verify your email address/);
  assert.match(banner, /Resend verification link/);
  assert.match(banner, /data-testid="email-verification-banner"/);
});
