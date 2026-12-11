import type pg from 'pg';

/** Closed permission vocabulary. Add a permission only with a reviewed migration. */
export const OPERATOR_PERMISSIONS = [
  'execution.reconciliation.read',
  'execution.reconciliation.resolve',
] as const;
export type OperatorPermission = (typeof OPERATOR_PERMISSIONS)[number];

export interface OperatorAuthorizationRequest {
  /** Raw cookie token copied only from the server-validated session middleware. */
  readonly sessionToken: string;
  readonly permission: OperatorPermission;
  /** Static route metadata; never copied from caller-supplied actor/evidence fields. */
  readonly resourceType: string;
  readonly resourceId?: string | null;
  readonly requestId?: string | null;
  readonly ip?: string | null;
}

/**
 * Database-backed, fail-closed operator authorization.
 *
 * No roles are cached in process memory. PostgreSQL hashes the validated cookie
 * token to derive the session and subject user itself (there is no caller-supplied
 * actor/user ID), rechecks expiry/revocation and the latest append-only
 * grant/revocation event on every call, then writes an immutable access-decision
 * event in the same statement. If the migration has not been DBA-provisioned,
 * callers must refuse the privileged action.
 */
export class OperatorAuthorizationService {
  constructor(private readonly pool: pg.Pool) {}

  async authorize(input: OperatorAuthorizationRequest, executor: pg.Pool | pg.PoolClient = this.pool): Promise<boolean> {
    if (!OPERATOR_PERMISSIONS.includes(input.permission)
      || !/^[a-f0-9]{64}$/.test(input.sessionToken)
      || !/^[a-z][a-z0-9_.-]{0,63}$/.test(input.resourceType)
      || (input.resourceId != null && (input.resourceId.length < 1 || input.resourceId.length > 128))
      || (input.requestId != null && (input.requestId.length < 1 || input.requestId.length > 128))) {
      throw new Error('Operator authorization request refused');
    }
    const { rows } = await executor.query<{ allowed: boolean }>(
      `SELECT operator_authorize_request(
         $1::text, $2::text, $3::text, $4::text, $5::inet, $6::text
       ) AS allowed`,
      [input.sessionToken, input.permission, input.resourceType,
        input.resourceId ?? null, input.ip ?? null, input.requestId ?? null],
    );
    if (typeof rows[0]?.allowed !== 'boolean') {
      throw new Error('Operator authorization decision was unavailable');
    }
    return rows[0].allowed;
  }
}
