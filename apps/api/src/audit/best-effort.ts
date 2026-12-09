import type { Logger } from 'pino';
import type { AuditService } from './audit-service.js';

/**
 * Best-effort audit: for audit writes that happen AFTER the audited change is already persisted.
 *
 * If such a write fails and the error propagated, the client would get a 500 for a change that
 * did commit and might retry a non-idempotent operation (or, after a committed refresh grace,
 * trip reuse detection). So the failure is logged (error name and code only, never the event, the
 * message or any token) and swallowed. Consequence: that audit row can be missing.
 *
 * Do NOT wrap audit writes that run inside the same transaction as their change when audit and
 * change must commit together. This wrapper only exists for post-commit writes.
 */

export type BestEffortLogger = Pick<Logger, 'error'>;

/**
 * Logs a swallowed failure without any secret: only the error name and code. `message` defaults to
 * the post-commit wording; work that is not tied to a committed change (the refresh-token purge)
 * passes its own, so operators can tell the two apart.
 */
export function reportBestEffortFailure(
  logger: BestEffortLogger | undefined,
  error: unknown,
  message = 'Best-effort job failed after the change was committed',
): void {
  try {
    const { name, code } = (error ?? {}) as { name?: unknown; code?: unknown };
    logger?.error(
      {
        errName: typeof name === 'string' ? name : undefined,
        errCode: typeof code === 'string' ? code : undefined,
      },
      message,
    );
  } catch {
    // A broken logger must not change the outcome either.
  }
}

/** An AuditService whose `record` never rejects: a failure is reported and swallowed. */
export function bestEffortAudit(audit: AuditService, logger?: BestEffortLogger): AuditService {
  return {
    async record(event) {
      try {
        await audit.record(event);
      } catch (error) {
        reportBestEffortFailure(logger, error);
      }
    },
  };
}
