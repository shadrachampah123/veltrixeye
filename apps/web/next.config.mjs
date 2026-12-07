/**
 * Resolve the server-side API base URL for the same-origin `/api/*` rewrite.
 *
 * The browser only ever calls same-origin `/api/...`; this URL is used by the
 * Next.js server (at build time, when the rewrite is compiled in) and is never
 * sent to the client — do not rename it to `NEXT_PUBLIC_*`.
 *
 *  - local development: `apps/web/.env.local` (created by `npm run setup`)
 *    points at the dev API on http://127.0.0.1:4000.
 *  - production (Vercel): set `API_INTERNAL_BASE` to the deployed API's HTTPS
 *    origin, e.g. `https://<your-api-host>`. See docs/deployment.md.
 *
 * Failing fast matters here: the rewrite destination is baked into the build,
 * so a production build without this variable would silently proxy to
 * localhost and every API call in production would fail. Vercel keeps serving
 * the previous deployment when a build fails, so throwing is the safe failure.
 */
function resolveApiBase() {
  const configured = (process.env.API_INTERNAL_BASE ?? '').trim().replace(/\/+$/, '');
  const onVercelProduction = process.env.VERCEL_ENV === 'production';

  if (configured !== '') {
    if (!/^https?:\/\//i.test(configured)) {
      throw new Error(
        `API_INTERNAL_BASE must be an absolute URL (got "${configured}"). ` +
          'Example: https://your-api-host. See docs/environment.md.',
      );
    }
    if (onVercelProduction && !configured.startsWith('https://')) {
      throw new Error(
        `API_INTERNAL_BASE must use https:// in production (got "${configured}"). ` +
          'Session cookies and credentials must never cross the network in plaintext. ' +
          'See docs/deployment.md.',
      );
    }
    return configured;
  }

  if (onVercelProduction) {
    throw new Error(
      'API_INTERNAL_BASE is not set for this production build.\n' +
        'Set it to the deployed API origin (https://<your-api-host>) in the Vercel ' +
        'project, then redeploy. See docs/deployment.md.',
    );
  }

  console.warn(
    '[veltrixeye] API_INTERNAL_BASE is not set — proxying /api/* to http://127.0.0.1:4000 ' +
      '(local development only). See docs/environment.md.',
  );
  return 'http://127.0.0.1:4000';
}

const apiBase = resolveApiBase();

/**
 * Stage C (B3-4) — web security headers. Served by `headers()` below for every
 * non-API response (Next does not apply `headers()` to the external `/api/*`
 * rewrite — the API sets its own helmet headers there, see docs/security.md).
 *
 * Content-Security-Policy is delivered as TWO headers generated from ONE list:
 *
 *  - `Content-Security-Policy` (enforcing) holds every directive that is safe
 *    with the current static-prerendered architecture: no plugins, no <base>
 *    hijacking, no cross-origin form posts, no framing (defence in depth with
 *    `X-Frame-Options: DENY`), no cross-origin fetch/XHR/WebSocket/worker
 *    traffic, images/fonts/frames only from this origin.
 *  - `Content-Security-Policy-Report-Only` holds the full policy including
 *    `default-src` and `script-src`. Those two are report-only on purpose:
 *    the App Router streams 11–25 inline <script> tags per page (the RSC
 *    payload), which only a per-request nonce can allow — and a nonce forces
 *    every page to be dynamically rendered (no static/ISR/CDN caching; Next.js
 *    docs, "How nonces work"). That is an architecture decision for the owner,
 *    not a header change, so until it is taken the script directives report
 *    instead of block. See docs/security.md → "Web security headers".
 *
 * No wildcards, no 'unsafe-eval', no third-party origins. `'unsafe-inline'`
 * appears ONLY in `style-src`: React `style` props carry data-driven values
 * (e.g. `flex` in components/scanner-observability.tsx) that can neither carry
 * a nonce nor be hashed; CSS injection cannot execute script.
 *
 * To change the policy: edit the directive list below, extend
 * apps/web/test/security-headers.test.ts (it pins every directive), redeploy,
 * and read the browser console for `Content-Security-Policy-Report-Only`
 * violations on the page types you touched before promoting anything from the
 * report-only list to the enforcing list.
 */
const isDev = process.env.NODE_ENV === 'development';

/** Full policy (the `Content-Security-Policy-Report-Only` header). */
const CSP_DIRECTIVES = [
  "default-src 'self'",
  // Report-only until nonce-based CSP (dynamic rendering) is approved.
  "script-src 'self'",
  // Justified above: React inline style props with data-driven values.
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "worker-src 'self'",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  // Browsers ignore this on loopback; it upgrades http:// subresources on the
  // HTTPS production origin. Omitted in development to keep the dev server
  // and its HMR websocket untouched.
  ...(isDev ? [] : ['upgrade-insecure-requests']),
];

/** Directives that must stay report-only while pages are statically prerendered. */
const REPORT_ONLY_ONLY = new Set(['default-src', 'script-src']);

const directiveName = (directive) => directive.split(' ')[0];
const contentSecurityPolicy = CSP_DIRECTIVES.filter((d) => !REPORT_ONLY_ONLY.has(directiveName(d))).join('; ');
const contentSecurityPolicyReportOnly = CSP_DIRECTIVES.join('; ');

/**
 * Every powerful web feature the app does not use is denied outright. Web Push
 * (lib/push.ts) needs none of these: notifications are a permission prompt,
 * not a Permissions-Policy feature. To allow one, add `feature=(self)` here and
 * say why in the test.
 */
const permissionsPolicy = [
  'accelerometer=()',
  'autoplay=()',
  'browsing-topics=()',
  'camera=()',
  'clipboard-read=()',
  'clipboard-write=()',
  'display-capture=()',
  'encrypted-media=()',
  'fullscreen=()',
  'geolocation=()',
  'gyroscope=()',
  'magnetometer=()',
  'microphone=()',
  'payment=()',
  'picture-in-picture=()',
  'usb=()',
].join(', ');

/**
 * HSTS: Vercel already sends `max-age=63072000` for custom domains and an
 * application-set header replaces it, so the SAME value is used — never a
 * shorter one. No `includeSubDomains` (api./other subdomains are not verified
 * for it) and no `preload` (irreversible in practice). Sent only when the
 * request arrived over HTTPS (`x-forwarded-proto`, set by Vercel / any
 * TLS-terminating proxy) — RFC 6797 §7.2 forbids the header over plain HTTP.
 */
const strictTransportSecurity = 'max-age=63072000';

/** @type {import('next').NextConfig} */
const config = {
  reactStrictMode: true,
  // Stage C: no framework fingerprint in responses.
  poweredByHeader: false,
  // Compile workspace TS source directly.
  transpilePackages: ['@veltrixeye/contracts'],
  webpack: (webpackConfig) => {
    // Workspace packages use NodeNext-style `.js` import specifiers that
    // point at `.ts` sources; tell webpack to try `.ts` first.
    webpackConfig.resolve.extensionAlias = {
      ...webpackConfig.resolve.extensionAlias,
      '.js': ['.ts', '.js'],
      '.jsx': ['.tsx', '.jsx'],
    };
    return webpackConfig;
  },
  async rewrites() {
    // Same-origin /api proxy → the API service (server-side; the browser
    // never talks to another host, so no CORS and cookies work normally).
    return [
      {
        source: '/api/:path*',
        destination: `${apiBase}/api/:path*`,
      },
    ];
  },
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'Content-Security-Policy', value: contentSecurityPolicy },
          { key: 'Content-Security-Policy-Report-Only', value: contentSecurityPolicyReportOnly },
          { key: 'Permissions-Policy', value: permissionsPolicy },
        ],
      },
      {
        source: '/:path*',
        has: [{ type: 'header', key: 'x-forwarded-proto', value: 'https' }],
        headers: [{ key: 'Strict-Transport-Security', value: strictTransportSecurity }],
      },
    ];
  },
};

export default config;
