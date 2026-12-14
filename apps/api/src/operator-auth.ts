import type { FastifyReply, FastifyRequest } from 'fastify';
import type { OperatorPermission } from '@veltrixeye/core';
import { Errors } from '@veltrixeye/core';
import type { AppConfig } from './config.js';
import type { AppContext } from './app.js';
import { sendDomainError } from './errors.js';
import { createSessionAuth, type AuthenticatedRequest } from './session-auth.js';

/** Identity attached only after session validation AND a live DB permission check. */
export interface OperatorAuthenticatedRequest extends AuthenticatedRequest {
  operatorAuthorization: {
    readonly userId: string;
    readonly permission: OperatorPermission;
  };
}

/**
 * Fail-closed pre-handler for future operator-only endpoints.
 *
 * The permission and route type are captured by server code. Actor identity and
 * session id come from createSessionAuth's database lookup; request bodies,
 * query strings, headers and caller-selected roles are never used as authority.
 */
export function createOperatorAuth(
  config: AppConfig,
  ctx: AppContext,
  permission: OperatorPermission,
): (request: FastifyRequest, reply: FastifyReply) => Promise<boolean> {
  const requireSession = createSessionAuth(config, ctx);
  return async (request, reply) => {
    if (!await requireSession(request, reply)) return false;
    const authenticated = request as AuthenticatedRequest;
    let allowed: boolean;
    try {
      const routeId = (request.routeOptions.url ?? 'unknown_route')
        .replace(/^\/+/, '')
        .replace(/[^A-Za-z0-9_.-]/g, '.')
        .toLowerCase()
        .slice(0, 64) || 'unknown_route';
      allowed = await ctx.operatorAuthorization.authorize({
        sessionToken: authenticated.sessionToken,
        permission,
        resourceType: routeId,
        requestId: request.id,
        ip: request.ip,
      });
    } catch {
      // Do not leak database/provider errors. Missing or mis-provisioned authz
      // infrastructure is unavailable, never an implicit allow.
      console.error('[operator-auth] authorization infrastructure unavailable; privileged request refused');
      void reply.code(503).send({ error: { code: 'operator_authorization_unavailable', message: 'Operator authorization is unavailable' } });
      return false;
    }
    if (!allowed) {
      sendDomainError(reply, Errors.forbidden('Operator permission required'));
      return false;
    }
    (request as OperatorAuthenticatedRequest).operatorAuthorization = Object.freeze({
      userId: authenticated.user.id,
      permission,
    });
    return true;
  };
}
