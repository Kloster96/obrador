import type { Logger } from 'pino';
import type { AuditService } from '../audit/audit-service.js';
import { bestEffortAudit, reportBestEffortFailure } from '../audit/best-effort.js';
import type { ScopedPrisma } from '../db/scoped-prisma.js';
import { todayInTimeZone } from '../time/today-in-time-zone.js';

/**
 * Marks documents as EXPIRED once their expiry date has passed.
 *
 * "Valid THROUGH the expiry date": a document expiring on the 9th is alive all of the 9th and
 * expired from 00:00 of the 10th, in the ORGANIZATION's time zone (not the server's, not UTC).
 * Only APPROVED and PENDING_REVIEW documents change; REJECTED and EXPIRED ones are left alone
 * (a rejected document keeps its review trail). Idempotent: a second run finds nothing to do.
 *
 * No unscoped client here (ADR-005): the job has to visit every organization and no request
 * (hence no organization) exists, so the composition root (server.ts, already allowlisted) injects
 * two functions: `listOrganizations()` (only `{ id, timezone }`) and `scopeFor(id)` (the scoped
 * client of one organization). Every document query runs through the latter.
 *
 * One organization failing (a bad time zone, a database error) never stops the others: it is
 * reported with the error name and code only (no organization or document data) and the next run
 * retries it. The audit row (one per organization and run, only when something expired) is
 * best-effort: the expiry already happened, so a failing audit store must not hide or undo it.
 *
 * Scheduling (no scheduler service until Phase 6): `startExpiryScheduler` ticks every 15 minutes
 * and `runIfDue` runs at most once an hour per process, never twice in parallel. Several API
 * instances may both run it; being idempotent, that is harmless. Because a document can stay
 * APPROVED for up to ~1 hour after its date passed, whoever decides eligibility MUST compare the
 * date (`expiryDate >= today`), not trust the status alone.
 */

const RUN_EVERY_MS = 60 * 60 * 1000;
const TICK_EVERY_MS = 15 * 60 * 1000;

export interface ExpiryRunResult {
  organizations: number;
  failedOrganizations: number;
  expiredEmployeeDocuments: number;
  expiredCompanyDocuments: number;
}

export interface ExpiryJob {
  /** One full pass over every organization, as of `now`. Rejects only if organizations cannot be listed. */
  markExpiredDocuments(now: Date): Promise<ExpiryRunResult>;
  /** `markExpiredDocuments` when an hour passed since the last run and none is in progress. Never rejects. */
  runIfDue(): Promise<void>;
}

export interface OrganizationClock {
  id: string;
  timezone: string;
}

export interface ExpiryJobDeps {
  /** Every organization, only its id and time zone (built by the composition root). */
  listOrganizations: () => Promise<OrganizationClock[]>;
  /** The scoped client of one organization (`scopedPrisma(prisma, id)` in the composition root). */
  scopeFor: (organizationId: string) => ScopedPrisma;
  audit: AuditService;
  logger: Logger;
  now?: () => Date;
}

const toDbDate = (value: string): Date => new Date(`${value}T00:00:00.000Z`);

export function createExpiryJob(deps: ExpiryJobDeps): ExpiryJob {
  const clock = deps.now ?? (() => new Date());
  const auditAfterWrite = bestEffortAudit(deps.audit, deps.logger);
  let lastRun = 0;
  let running = false;

  async function expireOrganization(organization: OrganizationClock, at: Date) {
    const today = todayInTimeZone(organization.timezone, at);
    const db = deps.scopeFor(organization.id);
    const where = {
      status: { in: ['APPROVED', 'PENDING_REVIEW'] as ('APPROVED' | 'PENDING_REVIEW')[] },
      expiryDate: { lt: toDbDate(today) },
    };
    const data = { status: 'EXPIRED' as const };
    const employees = await db.employeeDocument.updateMany({ where, data });
    const companies = await db.companyDocument.updateMany({ where, data });
    if (employees.count + companies.count > 0) {
      await auditAfterWrite.record({
        organizationId: organization.id,
        actorUserId: null,
        action: 'DOCUMENTS_EXPIRED',
        entityType: 'Organization',
        entityId: organization.id,
        after: {
          expiredEmployeeDocuments: employees.count,
          expiredCompanyDocuments: companies.count,
          today,
        },
      });
    }
    return { employees: employees.count, companies: companies.count };
  }

  async function markExpiredDocuments(now: Date): Promise<ExpiryRunResult> {
    const organizations = await deps.listOrganizations();
    const result: ExpiryRunResult = {
      organizations: organizations.length,
      failedOrganizations: 0,
      expiredEmployeeDocuments: 0,
      expiredCompanyDocuments: 0,
    };
    for (const organization of organizations) {
      try {
        const done = await expireOrganization(organization, now);
        result.expiredEmployeeDocuments += done.employees;
        result.expiredCompanyDocuments += done.companies;
      } catch (error) {
        result.failedOrganizations += 1;
        reportBestEffortFailure(deps.logger, error, 'Document expiry failed for one organization');
      }
    }
    const expired = result.expiredEmployeeDocuments + result.expiredCompanyDocuments;
    if (expired > 0) deps.logger.info({ expired }, 'Documents marked as expired');
    return result;
  }

  return {
    markExpiredDocuments,
    async runIfDue() {
      const at = clock();
      if (running || at.getTime() - lastRun < RUN_EVERY_MS) return;
      // Set before the work: a failing run is retried next hour, not on every tick.
      lastRun = at.getTime();
      running = true;
      try {
        await markExpiredDocuments(at);
      } catch (error) {
        reportBestEffortFailure(deps.logger, error, 'Document expiry run failed');
      } finally {
        running = false;
      }
    },
  };
}

/** Checks every 15 minutes whether a run is due (and once right away). Returns the stop function. */
export function startExpiryScheduler(job: ExpiryJob): () => void {
  void job.runIfDue();
  const timer = setInterval(() => void job.runIfDue(), TICK_EVERY_MS);
  timer.unref();
  return () => clearInterval(timer);
}
