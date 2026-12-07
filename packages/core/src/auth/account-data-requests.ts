import type pg from 'pg';
import type {
  DataRequestDto,
  DataRequestKind,
  CreateDataRequestInput,
} from '@veltrixeye/contracts';
import { Errors } from '../errors.js';

interface RequestRow {
  id: string;
  kind: DataRequestKind;
  status: DataRequestDto['status'];
  requested_at: Date;
  decided_at: Date | null;
  decision_note: string | null;
  completed_at: Date | null;
}

/** Never return an unbounded history to the browser. */
export const MAX_DATA_REQUESTS_LISTED = 50;

export interface NewDataRequestMeta {
  ip?: string | null;
  userAgent?: string | null;
}

function toDto(row: RequestRow): DataRequestDto {
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    requestedAt: row.requested_at.toISOString(),
    decidedAt: row.decided_at ? row.decided_at.toISOString() : null,
    decisionNote: row.decision_note,
    completedAt: row.completed_at ? row.completed_at.toISOString() : null,
  };
}

/**
 * Account data requests (Batch A, migration 0043): a signed-in person asks
 * for an export of their personal data or for deletion of their account.
 *
 * What this service does NOT do, on purpose: it never exports anything, never
 * deletes anything, and has no operator-side methods. A request is a record
 * that an operator acts on out of band; until then it stays `pending`. The
 * only state change a user can make is to cancel their OWN request while it is
 * still pending. Every query is scoped by `userId`, so one account can never
 * see or touch another's requests (a foreign id is reported as not found, the
 * same existence-hiding rule the rest of the API uses for ownership).
 */
export class AccountDataRequestService {
  constructor(private readonly pool: pg.Pool) {}

  /**
   * Record a request. At most one open (pending/approved) request per user and
   * kind; a second one is a conflict. The partial unique index makes the check
   * race-safe — two concurrent clicks cannot both succeed.
   */
  async create(
    userId: string,
    input: CreateDataRequestInput,
    meta: NewDataRequestMeta = {},
  ): Promise<DataRequestDto> {
    const res = await this.pool.query<RequestRow>(
      `INSERT INTO account_data_requests (user_id, kind, requested_ip, user_agent)
       VALUES ($1, $2, $3::inet, $4)
       ON CONFLICT (user_id, kind) WHERE status IN ('pending', 'approved') DO NOTHING
       RETURNING id, kind, status, requested_at, decided_at, decision_note, completed_at`,
      [userId, input.kind, meta.ip ?? null, meta.userAgent ?? null],
    );
    const row = res.rows[0];
    if (!row) {
      throw Errors.conflict(
        input.kind === 'deletion'
          ? 'You already have an open account-deletion request.'
          : 'You already have an open data-export request.',
      );
    }
    return toDto(row);
  }

  /** The user's own requests, newest first (bounded). */
  async listForUser(userId: string): Promise<DataRequestDto[]> {
    const res = await this.pool.query<RequestRow>(
      `SELECT id, kind, status, requested_at, decided_at, decision_note, completed_at
         FROM account_data_requests
        WHERE user_id = $1
        ORDER BY requested_at DESC
        LIMIT $2`,
      [userId, MAX_DATA_REQUESTS_LISTED],
    );
    return res.rows.map(toDto);
  }

  /**
   * Cancel the user's OWN request while it is still pending. A foreign or
   * unknown id is "not found"; a request that already has a decision is a
   * conflict (it can no longer be withdrawn by the person).
   */
  async cancel(userId: string, id: string): Promise<DataRequestDto> {
    const res = await this.pool.query<RequestRow>(
      `UPDATE account_data_requests
          SET status = 'cancelled'
        WHERE id = $1 AND user_id = $2 AND status = 'pending'
        RETURNING id, kind, status, requested_at, decided_at, decision_note, completed_at`,
      [id, userId],
    );
    const row = res.rows[0];
    if (row) return toDto(row);
    const existing = await this.pool.query<RequestRow>(
      `SELECT id, kind, status, requested_at, decided_at, decision_note, completed_at
         FROM account_data_requests WHERE id = $1 AND user_id = $2`,
      [id, userId],
    );
    if (!existing.rows[0]) throw Errors.notFound('Request not found');
    throw Errors.conflict('Only a pending request can be cancelled.');
  }
}
