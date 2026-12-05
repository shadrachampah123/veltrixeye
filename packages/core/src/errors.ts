import { ERROR_CODES, type ErrorCode } from '@veltrixeye/contracts';

/**
 * Domain error thrown by core services. The API layer maps `code` to an
 * HTTP status. `message` is user-safe; internal detail goes to `cause`.
 */
export class DomainError extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'DomainError';
    this.code = code;
  }
}

export const Errors = {
  invalidInput: (message: string) => new DomainError(ERROR_CODES.INVALID_INPUT, message),
  unauthorized: (message = 'Authentication required') => new DomainError(ERROR_CODES.UNAUTHORIZED, message),
  forbidden: (message = 'Permission denied') => new DomainError(ERROR_CODES.FORBIDDEN, message),
  notFound: (message = 'Resource not found') => new DomainError(ERROR_CODES.NOT_FOUND, message),
  conflict: (message: string) => new DomainError(ERROR_CODES.CONFLICT, message),
  immutable: (message: string) => new DomainError(ERROR_CODES.IMMUTABLE, message),
  rateLimited: (message: string) => new DomainError(ERROR_CODES.RATE_LIMITED, message),
  providerUnavailable: (message: string, cause?: unknown) =>
    new DomainError(ERROR_CODES.PROVIDER_UNAVAILABLE, message, { cause }),
  internal: (message: string, cause?: unknown) => new DomainError(ERROR_CODES.INTERNAL, message, { cause }),
};

export function isDomainError(err: unknown): err is DomainError {
  return err instanceof DomainError;
}

/**
 * PostgreSQL SQLSTATEs for a date/time value the database refuses
 * (`22007` invalid datetime format, `22008` datetime field overflow,
 * `2200E` datetime value out of range). When the value came from a client
 * (e.g. a pagination cursor) this is a client error, never a 500.
 */
const POSTGRES_DATETIME_SQLSTATES: ReadonlySet<string> = new Set(['22007', '22008', '2200E']);

export function isPostgresDateTimeError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' && POSTGRES_DATETIME_SQLSTATES.has(code);
}
