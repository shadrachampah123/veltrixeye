import type pg from 'pg';
import type { LegalConsentDto, LegalDocumentId } from '@veltrixeye/contracts';

interface ConsentRow {
  document: LegalDocumentId;
  version: string;
  accepted_at: Date;
}

/**
 * Read side of the legal consent record (Batch A, migration 0043).
 *
 * Rows are written only by `UserService.create()` (registration). The
 * database refuses UPDATE on the table and this service deliberately has no
 * write or delete method (DELETE itself is not blocked by the database — see
 * migration 0043 and docs/legal-consent-and-data-requests.md §6). The list is
 * shown to the person on Settings so they can see exactly which document
 * versions they accepted and when.
 */
export class LegalConsentService {
  constructor(private readonly pool: pg.Pool) {}

  /** Every acceptance on record for the user, most recent first. */
  async listForUser(userId: string): Promise<LegalConsentDto[]> {
    const res = await this.pool.query<ConsentRow>(
      `SELECT document, version, accepted_at
         FROM legal_document_consents
        WHERE user_id = $1
        ORDER BY accepted_at DESC, document`,
      [userId],
    );
    return res.rows.map((row) => ({
      document: row.document,
      version: row.version,
      acceptedAt: row.accepted_at.toISOString(),
    }));
  }
}
