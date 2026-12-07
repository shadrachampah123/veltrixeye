import { z } from 'zod';

/**
 * Batch A — legal consent and account data requests.
 *
 * LEGAL CONSENT
 * -------------
 * Every new account records WHICH version of the Terms of Use and the
 * Privacy Notice the person accepted, when, and from which request. The
 * server refuses to create an account unless the request names exactly the
 * current versions, so a stale sign-up page (one that loaded before the
 * documents changed) cannot record an acceptance of a text the person never
 * saw.
 *
 * The version identifiers below are PLACEHOLDERS. The documents themselves
 * are drafts (`apps/web/lib/legal-copy.ts` → `LEGAL_COPY_STATUS.approved` is
 * `false` and every legal page shows the DRAFT banner). The `DRAFT-` prefix is
 * part of the identifier on purpose: a stored acceptance can never be mistaken
 * for the acceptance of an approved text. When counsel approves a document,
 * replace its identifier (dropping the prefix, e.g. `2027-01-15`) in the same
 * change that publishes the text. Rows that name an older identifier keep it —
 * that is the evidence — and the uniqueness rule (one row per user, document
 * and version) means a re-acceptance after a change is a NEW row, never an
 * overwrite.
 */
export const LEGAL_DOCUMENT_VERSIONS = {
  terms: 'DRAFT-2026-12-07.1',
  privacy: 'DRAFT-2026-12-07.1',
} as const;

export type LegalDocumentId = keyof typeof LEGAL_DOCUMENT_VERSIONS;

export const LEGAL_DOCUMENT_IDS: readonly LegalDocumentId[] = ['terms', 'privacy'];

/** Version identifiers are short, printable and URL-safe. */
export const LEGAL_VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * What the client sends with a registration: the identifiers of the documents
 * it displayed and the person accepted. Strings rather than literals so the
 * server can tell "missing" (schema → 400 `invalid_input`) apart from
 * "out of date" (route → 400 `invalid_input` with a message that asks the
 * person to review the current documents).
 */
export const legalAcceptanceSchema = z
  .object({
    terms: z.string().trim().regex(LEGAL_VERSION_PATTERN, 'Unknown Terms of Use version'),
    privacy: z.string().trim().regex(LEGAL_VERSION_PATTERN, 'Unknown Privacy Notice version'),
  })
  .strict();
export type LegalAcceptanceInput = z.infer<typeof legalAcceptanceSchema>;

/** Server → client: one stored acceptance. */
export interface LegalConsentDto {
  document: LegalDocumentId;
  /** The exact identifier the person accepted (see `LEGAL_DOCUMENT_VERSIONS`). */
  version: string;
  /** ISO-8601 UTC. */
  acceptedAt: string;
}

/**
 * ACCOUNT DATA REQUESTS
 * ---------------------
 * A signed-in person can ask for a copy of their personal data (an export) or
 * for their account to be deleted. Both are REQUESTS: nothing is exported or
 * deleted automatically. An operator reviews each one out of band and only an
 * operator action moves it forward; this build has no operator endpoints and
 * runs no deletion job.
 */
export const DATA_REQUEST_KINDS = ['export', 'deletion'] as const;
export type DataRequestKind = (typeof DATA_REQUEST_KINDS)[number];

/**
 * `pending`        submitted, awaiting operator review
 * `approved`       operator accepted it; work is scheduled out of band
 * `rejected`       operator declined it (reason in `decisionNote`)
 * `completed`      the export was delivered / the deletion was carried out
 * `cancelled`      the person withdrew it while it was still `pending`
 */
export const DATA_REQUEST_STATUSES = ['pending', 'approved', 'rejected', 'completed', 'cancelled'] as const;
export type DataRequestStatus = (typeof DATA_REQUEST_STATUSES)[number];

export const createDataRequestSchema = z
  .object({
    kind: z.enum(DATA_REQUEST_KINDS),
  })
  .strict();
export type CreateDataRequestInput = z.infer<typeof createDataRequestSchema>;

export const dataRequestIdSchema = z.string().trim().uuid();

export interface DataRequestDto {
  id: string;
  kind: DataRequestKind;
  status: DataRequestStatus;
  /** ISO-8601 UTC. */
  requestedAt: string;
  /** ISO-8601 UTC or null while no operator decision has been recorded. */
  decidedAt: string | null;
  /** Operator's note (shown to the person for rejections); null otherwise. */
  decisionNote: string | null;
  /** ISO-8601 UTC or null. */
  completedAt: string | null;
}

/**
 * Human-facing explanation shared by every surface that shows a request, so
 * the Settings page, the API docs and the help centre cannot drift apart on
 * what "pending" means. Factual only: it describes this build, not a policy.
 */
export const DATA_REQUEST_EXPLANATION = {
  export:
    'Asks for a copy of the personal data held about you. Nothing is sent automatically: the request is recorded and stays pending until an operator is authorised to act on it.',
  deletion:
    'Asks for your account and data to be deleted. Nothing is deleted automatically: the request is recorded and stays pending until an operator is authorised to act on it.',
  pending: 'Waiting for operator review. You can withdraw the request while it is pending.',
  approved: 'Accepted by the operator. Nothing has been carried out yet.',
  rejected: 'Declined by the operator. The note explains why.',
  completed: 'Finished. For exports the copy was delivered out of band; for deletions the account and data were removed.',
  cancelled: 'Withdrawn by you before review. No action was taken.',
} as const;
