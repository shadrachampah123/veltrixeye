/**
 * Batch 2 — account e-mail rendering and transport (no database, no network).
 *
 * Pins:
 *  - links are built ONLY from the configured public origin (bare HTTPS
 *    origin) and fall back to the production web origin when the configuration
 *    is missing or malformed — never from anything request-derived;
 *  - the token appears exactly inside the link (text + HTML) and nowhere else;
 *    display names are HTML-escaped; the HTML is a self-contained responsive
 *    document (viewport meta, inline styles, no external assets);
 *  - TTL labels match the policy constants;
 *  - the Resend adapter sends the HTML alternative only when one exists, posts
 *    to the configured base URL (default = the real Resend endpoint) and keeps
 *    its idempotency header.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  renderPasswordResetEmail,
  renderEmailVerificationEmail,
  resolveAppOrigin,
  accountLinkUrl,
  escapeHtml,
  passwordResetTtlLabel,
  createResendEmailProvider,
  RESEND_DEFAULT_BASE_URL,
  PASSWORD_RESET_TEMPLATE,
  EMAIL_VERIFICATION_TEMPLATE,
  PASSWORD_RESET_TTL_MS,
  EMAIL_VERIFICATION_TTL_MS,
} from '../src/index.js';

const ORIGIN = 'https://app.example.com';
const TOKEN = 'A'.repeat(42) + 'b'; // 43 chars, base64url alphabet
const HTML_ESCAPED_TOKEN = TOKEN; // no escapable characters

describe('resolveAppOrigin / accountLinkUrl', () => {
  test('accepts a bare HTTPS origin, strips trailing slashes, rejects everything else', () => {
    assert.equal(resolveAppOrigin(ORIGIN), ORIGIN);
    assert.equal(resolveAppOrigin(`${ORIGIN}/`), ORIGIN);
    assert.equal(resolveAppOrigin(`  ${ORIGIN}///  `), ORIGIN);
    assert.equal(resolveAppOrigin(''), 'https://www.veltrixeye.com');
    assert.equal(resolveAppOrigin(null), 'https://www.veltrixeye.com');
    assert.equal(resolveAppOrigin(undefined), 'https://www.veltrixeye.com');
    assert.equal(resolveAppOrigin('http://127.0.0.1:3000'), 'https://www.veltrixeye.com', 'plain http is never trusted for links');
    assert.equal(resolveAppOrigin('https://evil.example/path'), 'https://www.veltrixeye.com', 'no paths');
    assert.equal(resolveAppOrigin('https://user@evil.example'), 'https://www.veltrixeye.com', 'no credentials');
    assert.equal(resolveAppOrigin('javascript:alert(1)'), 'https://www.veltrixeye.com');
  });

  test('the token travels in the URL FRAGMENT on the fixed route — never in the query string', () => {
    assert.equal(accountLinkUrl(ORIGIN, '/reset-password', TOKEN), `${ORIGIN}/reset-password#token=${TOKEN}`);
    assert.equal(accountLinkUrl(ORIGIN, '/verify-email', 'a-b_c'), `${ORIGIN}/verify-email#token=a-b_c`);
    assert.equal(accountLinkUrl('', '/reset-password', TOKEN), `https://www.veltrixeye.com/reset-password#token=${TOKEN}`);
    assert.equal(accountLinkUrl(ORIGIN, '/reset-password', 'x y'), `${ORIGIN}/reset-password#token=x%20y`, 'encoded, never concatenated raw');
    for (const link of [accountLinkUrl(ORIGIN, '/reset-password', TOKEN), accountLinkUrl(ORIGIN, '/verify-email', TOKEN)]) {
      const url = new URL(link);
      assert.equal(url.search, '', 'nothing in the query string: fragments are never sent to a server, never appear in Referer or access logs');
      assert.equal(url.hash, `#token=${TOKEN}`);
    }
  });
});

describe('renderPasswordResetEmail', () => {
  const content = renderPasswordResetEmail({ appOrigin: ORIGIN, token: TOKEN, ttlMs: PASSWORD_RESET_TTL_MS, displayName: 'Ada <Lovelace>' });

  test('produces the template id, subject, text and HTML', () => {
    assert.equal(content.template, PASSWORD_RESET_TEMPLATE);
    assert.equal(content.subject, 'Reset your VeltrixEye password');
    assert.ok(content.text.length > 100);
    assert.ok(content.html.startsWith('<!doctype html>'));
    assert.ok(content.html.trimEnd().endsWith('</html>'));
  });

  test('the link (and only the link) carries the token; the TTL is stated', () => {
    const link = `${ORIGIN}/reset-password#token=${TOKEN}`;
    assert.ok(content.text.includes(link));
    assert.equal(content.text.split(TOKEN).length - 1, 1, 'text mentions the token once (inside the link)');
    assert.ok(content.html.includes(link));
    // button href, paste-alternative href, paste-alternative visible text
    assert.equal(content.html.split(HTML_ESCAPED_TOKEN).length - 1, 3, 'html mentions the token only inside the link (button href, fallback href, fallback text)');
    assert.ok(content.text.includes('30 minutes'));
    assert.ok(content.html.includes('30 minutes'));
    assert.ok(passwordResetTtlLabel(EMAIL_VERIFICATION_TTL_MS) === '24 hours');
  });

  test('names are escaped in HTML and the HTML is self-contained and responsive', () => {
    assert.ok(content.html.includes('Hi Ada &lt;Lovelace&gt;,'), 'display name escaped');
    assert.ok(!content.html.includes('Ada <Lovelace>'));
    assert.ok(content.text.includes('Hi Ada <Lovelace>,'), 'text keeps the raw name');
    assert.match(content.html, /<meta name="viewport" content="width=device-width, initial-scale=1" \/>/);
    assert.match(content.html, /max-width:560px/);
    assert.doesNotMatch(content.html, /<script|<img|<link|@import|url\(|https?:\/\/(?!app\.example\.com|www\.w3\.org)/i, 'no scripts, no remote assets, no foreign origins (the XHTML namespace is the only exception)');
    assert.match(content.html, /<a href="https:\/\/app\.example\.com\/reset-password#token=[A-Za-z0-9_-]{43}" style=/);
    assert.doesNotMatch(content.html, /reset-password\?token=/, 'no query-string variant of the link');
    assert.equal(escapeHtml(`<&>"'`), '&lt;&amp;&gt;&quot;&#39;');
  });

  test('never contains a password, the words "password is", or account internals', () => {
    assert.doesNotMatch(content.text + content.html, /password is|your password:|password=/i);
    assert.equal(content.text.toLowerCase().includes('correct-horse'), false);
  });

  test('works without a display name', () => {
    const anon = renderPasswordResetEmail({ appOrigin: ORIGIN, token: TOKEN, ttlMs: PASSWORD_RESET_TTL_MS });
    assert.ok(anon.text.includes('Hello,'));
    assert.ok(!anon.text.includes('Hi '));
  });
});

describe('renderEmailVerificationEmail', () => {
  test('first send vs resend differ in wording but share the route, origin and token discipline', () => {
    const first = renderEmailVerificationEmail({ appOrigin: ORIGIN, token: TOKEN, ttlMs: EMAIL_VERIFICATION_TTL_MS, kind: 'verify', displayName: 'Ada' });
    const resend = renderEmailVerificationEmail({ appOrigin: ORIGIN, token: TOKEN, ttlMs: EMAIL_VERIFICATION_TTL_MS, kind: 'resend' });
    for (const content of [first, resend]) {
      assert.equal(content.template, EMAIL_VERIFICATION_TEMPLATE);
      const link = `${ORIGIN}/verify-email#token=${TOKEN}`;
      assert.ok(content.text.includes(link));
      assert.equal(content.text.split(TOKEN).length - 1, 1);
      assert.equal(content.html.split(HTML_ESCAPED_TOKEN).length - 1, 3);
      assert.ok(content.text.includes('24 hours'));
      assert.ok(content.text.includes('can be used once'));
      assert.ok(content.text.includes('ignore this email'));
    }
    assert.equal(first.subject, 'Verify your email');
    assert.equal(resend.subject, 'Verify your email — new link');
    assert.ok(resend.text.includes('previous link no longer works'));
    assert.ok(!first.text.includes('previous link no longer works'));
  });
});

describe('Resend adapter — HTML alternative and base URL (Batch 2)', () => {
  const payload = (withHtml: boolean) => ({
    template: 'account.password_reset.v1',
    subject: 'Reset your VeltrixEye password',
    text: 'Reset: https://app.example.com/reset-password?token=abc',
    ...(withHtml ? { html: '<!doctype html><html><body><p>Reset</p></body></html>' } : {}),
    data: {},
  });
  const request = (withHtml: boolean) => ({
    jobId: 'job-1',
    idempotencyKey: 'job-1',
    channel: 'email' as const,
    recipient: 'owner@example.com',
    template: 'account.password_reset.v1',
    payload: payload(withHtml),
    attempt: 1,
    timeoutMs: 5_000,
  });

  test('sends `html` only when the payload has one; the text body is always present', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const urls: string[] = [];
    const fetchImpl = async (url: string | URL | Request, init?: RequestInit) => {
      urls.push(String(url));
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(JSON.stringify({ id: 're_123' }), { status: 200 });
    };
    const provider = createResendEmailProvider({ apiKey: 're_test_key', from: 'VeltrixEye <no-reply@example.com>' }, fetchImpl as never);
    assert.equal(provider.configured, true);
    const withHtml = await provider.send(request(true));
    const textOnly = await provider.send(request(false));
    assert.equal(withHtml.outcome, 'delivered');
    assert.equal(textOnly.outcome, 'delivered');
    assert.deepEqual(urls, [`${RESEND_DEFAULT_BASE_URL}/emails`, `${RESEND_DEFAULT_BASE_URL}/emails`], 'default endpoint is the real Resend API');
    const [withHtmlBody, textOnlyBody] = bodies;
    assert.equal(typeof withHtmlBody?.html, 'string');
    assert.equal(typeof withHtmlBody?.text, 'string');
    assert.equal(typeof textOnlyBody?.text, 'string');
    assert.equal(textOnlyBody !== undefined && 'html' in textOnlyBody, false, 'no HTML key when the renderer produced none');
    assert.deepEqual(withHtmlBody?.to, ['owner@example.com']);
  });

  test('posts to the configured base URL (local stub only) and keeps the idempotency header', async () => {
    const captured: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
    const fetchImpl = async (url: string | URL | Request, init?: RequestInit) => {
      captured.push({ url: String(url), headers: init?.headers as Record<string, string>, body: JSON.parse(String(init?.body)) });
      return new Response(JSON.stringify({ id: 're_stub' }), { status: 200 });
    };
    const provider = createResendEmailProvider({ apiKey: 're_test_key', from: 'VeltrixEye <no-reply@example.com>', baseUrl: 'http://127.0.0.1:4102/' }, fetchImpl as never);
    const result = await provider.send(request(true));
    assert.equal(result.outcome, 'delivered');
    assert.equal(captured.length, 1);
    const [call] = captured;
    assert.ok(call);
    assert.equal(call.url, 'http://127.0.0.1:4102/emails', 'trailing slash normalised, path appended');
    assert.equal(call.headers['Idempotency-Key'], 'job-1');
    assert.equal(call.headers['Authorization'], 'Bearer re_test_key');
    assert.equal(call.body.html, payload(true).html);
  });

  test('an unconfigured adapter reports unavailable without calling any endpoint', async () => {
    let calls = 0;
    const provider = createResendEmailProvider({ apiKey: '', from: '' }, async () => {
      calls += 1;
      return new Response('{}', { status: 200 });
    });
    assert.equal(provider.configured, false);
    const result = await provider.send(request(true));
    assert.equal(result.outcome, 'unavailable');
    assert.equal(calls, 0);
  });
});
