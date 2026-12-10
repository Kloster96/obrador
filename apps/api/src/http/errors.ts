/** Stable, machine-readable error codes (English UPPER_SNAKE). Messages are user-facing Spanish. */
export const ERROR_CODES = [
  'VALIDATION_ERROR',
  'INVALID_JSON',
  'PAYLOAD_TOO_LARGE',
  'UNSUPPORTED_MEDIA_TYPE',
  'BAD_REQUEST',
  'UNAUTHENTICATED',
  'INVALID_CREDENTIALS',
  'ACCOUNT_LOCKED',
  'FORBIDDEN',
  'CSRF_REJECTED',
  'NOT_FOUND',
  'CONFLICT',
  'CLIENT_TAX_ID_TAKEN',
  'EMPLOYEE_FILE_NUMBER_TAKEN',
  'EMPLOYEE_CUIL_TAKEN',
  'INVALID_SUPERVISOR',
  'DOCUMENT_TYPE_NAME_TAKEN',
  'DOCUMENT_TYPE_MEDICAL_REQUIRES_EMPLOYEE_SCOPE',
  'DOCUMENT_TYPE_INACTIVE',
  'CLIENT_REQUIREMENT_ALREADY_EXISTS',
  'FILE_REQUIRED',
  'FILE_EMPTY',
  'FILE_TOO_LARGE',
  'UPLOADS_BUSY',
  'UPLOADS_IN_PROGRESS',
  'UPLOAD_TOO_SLOW',
  'INVALID_IDEMPOTENCY_KEY',
  'IDEMPOTENCY_KEY_REUSED',
  'UNSUPPORTED_FILE_TYPE',
  'FILE_NOT_ALLOWED_FOR_MEDICAL_TYPE',
  'MEDICAL_RESULT_REQUIRED',
  'MEDICAL_RESULT_NOT_ALLOWED',
  'DOCUMENT_TYPE_SCOPE_MISMATCH',
  'EMPLOYEE_INACTIVE',
  'ISSUE_DATE_IN_FUTURE',
  'EXPIRY_BEFORE_ISSUE',
  'EXPIRY_DATE_REQUIRED',
  'DOCUMENT_HAS_NO_FILE',
  'DOCUMENT_NOT_PENDING_REVIEW',
  'DOCUMENT_EXPIRED',
  'ELIGIBILITY_DATE_TOO_OLD',
  'ELIGIBILITY_DATE_IN_FUTURE',
  'ELIGIBILITY_TOO_MANY_CLIENTS',
  'INVALID_TOKEN',
  'INVALID_OR_EXPIRED_TOKEN',
  'RATE_LIMITED',
  'REQUEST_TIMEOUT',
  'INTERNAL_ERROR',
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

/** Error that is safe to show to the client: its status, code, message and details are public. */
export class AppError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: ErrorCode,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export const notFound = (message = 'No encontramos lo que buscás.') =>
  new AppError(404, 'NOT_FOUND', message);
export const forbidden = (message = 'No tenés permiso para hacer esto.') =>
  new AppError(403, 'FORBIDDEN', message);
export const unauthenticated = (message = 'Tenés que iniciar sesión.') =>
  new AppError(401, 'UNAUTHENTICATED', message);

export interface ErrorBody {
  error: { code: ErrorCode; message: string; details?: unknown; requestId: string };
}
