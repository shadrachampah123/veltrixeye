import { NextResponse, type NextRequest } from 'next/server';

import {
  CLIENT_IDENTITY_HEADER,
  CLIENT_IP_SIGNING_SECRET_ENV,
  pickClientIp,
  signingSecret,
  signClientIdentity,
} from '@/lib/client-ip-signing';

/**
 * Signed client-IP forwarding for the same-origin `/api/*` rewrite (Stage A,
 * PR 2). Runs for API paths only, before `next.config.mjs` rewrites them to
 * the API service. Rationale, format and threat model:
 * `apps/api/src/client-identity.ts`; the signer lives in
 * `@/lib/client-ip-signing` so it is unit-testable without Next.
 *
 * Invariants:
 *  1. A browser-supplied `X-VeltrixEye-Client` header NEVER reaches the API —
 *     it is deleted first and only replaced by a token this process minted.
 *  2. The client address comes only from headers Vercel's edge overwrites
 *     (`pickClientIp`); nothing is derived from `x-forwarded-for`.
 *  3. No secret, no token, and no address is ever written to a response or a
 *     log line; the token is a REQUEST header visible only to the API.
 *  4. Any failure here forwards the request untouched — the API then keys its
 *     limiter on `req.ip`, exactly the pre-feature behaviour.
 *
 * The secret is read from `process.env.CLIENT_IP_SIGNING_SECRET` (server-side
 * only; it is not `NEXT_PUBLIC_*` and must never become so). See
 * docs/environment.md for generation, rollout and rotation.
 */
export const config = {
  matcher: '/api/:path*',
};

let warnedNotBehindVercel = false;

export async function middleware(request: NextRequest): Promise<NextResponse> {
  const headers = new Headers(request.headers);
  headers.delete(CLIENT_IDENTITY_HEADER);

  const secret = signingSecret(process.env.CLIENT_IP_SIGNING_SECRET);
  if (secret !== null) {
    const ip = pickClientIp(request.headers);
    if (ip !== null) {
      try {
        headers.set(CLIENT_IDENTITY_HEADER, await signClientIdentity(ip, secret));
      } catch {
        // Fail safe: forward without a token rather than block the request.
      }
    } else if (!warnedNotBehindVercel && request.headers.get('x-vercel-id') === null) {
      // Signing is configured but this request carries no Vercel address
      // headers and no x-vercel-id: the deployment is probably not behind
      // Vercel. Say so once — on such a host the only "client address"
      // available would be client-controlled, so the right thing is to sign
      // nothing, which is what happens.
      warnedNotBehindVercel = true;
      console.warn(
        `[client-ip] ${CLIENT_IP_SIGNING_SECRET_ENV} is set but this deployment does not look like Vercel ` +
          '(no x-vercel-id / x-vercel-forwarded-for headers): no client identity is being signed. ' +
          'Only enable signing where the edge in front of the web app overwrites the address headers.',
      );
    }
  }

  return NextResponse.next({ request: { headers } });
}
