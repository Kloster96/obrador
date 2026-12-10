import type { PrismaClient } from '../db/client.js';
import { Prisma } from '../generated/prisma/client.js';
import { AppError } from '../http/errors.js';

/**
 * DELIBERATE, DOCUMENTED EXCEPTION to the scoped-client rule (ADR-005).
 *
 * The rule "an organization must keep at least one active ADMIN" cannot be enforced by a plain
 * count-then-update: two concurrent requests (two ADMINs deactivating or demoting each other) can
 * both see "another ADMIN exists" and leave the organization with none. The fix is a transaction
 * that locks the organization's active ADMIN rows (SELECT ... FOR UPDATE), re-checks, and only then
 * writes. The scoped client refuses raw queries (FOR UPDATE needs one) on purpose, so this
 * ONE small module uses the unscoped client. It stays safe under three mandatory conditions:
 *
 *  1. The raw query is `$queryRaw` with the `Prisma.sql` tagged template (parameters only).
 *     `$queryRawUnsafe` / `$executeRawUnsafe` must not appear anywhere in src (test enforces it).
 *  2. The raw query carries an EXPLICIT `"organizationId" = ${organizationId}` condition, because
 *     the scoped client's automatic filter does not apply to raw queries. Every other statement in
 *     the transaction also carries an explicit organization condition.
 *  3. An isolation test with ADMINs in two organizations proves that a guard never sees nor locks
 *     another organization's ADMINs.
 *
 * The writer handed to `apply` also unassigns the employees of a user who stops being a SUPERVISOR
 * (deactivation or role change), so that happens in the SAME transaction as the change itself.
 * It is a plain Prisma `updateManyAndReturn`, not raw SQL, with the explicit organization condition.
 *
 * Tests: test/accounts/last-admin-guard.test.ts and test/users/supervisor-lifecycle.test.ts.
 * Do not add other RAW queries to this module.
 */

export type RoleName = 'ADMIN' | 'HSE' | 'SUPERVISOR' | 'VIEWER';

export interface TargetUpdate {
  role?: RoleName;
  isActive?: boolean;
  firstName?: string;
  lastName?: string;
}

export interface GuardedWriter {
  /** Writes to the target user inside the locked transaction (explicit organization condition). */
  updateTarget(data: TargetUpdate): Promise<{ id: string; role: RoleName; isActive: boolean }>;
  /**
   * Sets `supervisorId = null` on every employee supervised by the target user (explicit
   * organization condition) and returns their ids, for the audit trail.
   */
  unassignSupervisedEmployees(): Promise<string[]>;
}

export interface LastAdminGuard {
  /**
   * Locks the organization's active ADMIN rows, throws 409 CONFLICT when `apply` would leave the
   * organization without an active ADMIN, then runs `apply` in the same transaction.
   * Use it for every change that can reduce the number of active ADMINs (deactivation, role
   * change away from ADMIN).
   */
  run<T>(
    organizationId: string,
    targetUserId: string,
    apply: (tx: GuardedWriter) => Promise<T>,
  ): Promise<T>;
}

const LAST_ADMIN_MESSAGE =
  'No podés dejar a la organización sin un ADMIN activo. Primero designá a otra persona como ADMIN.';

export function createLastAdminGuard(prisma: PrismaClient): LastAdminGuard {
  return {
    run(organizationId, targetUserId, apply) {
      return prisma.$transaction(async (tx) => {
        // Condition 2: the scoped client does not apply to raw queries, so the organization is an
        // explicit condition here. ORDER BY id gives every transaction the same lock order
        // (no deadlocks between two guards of the same organization).
        const admins = await tx.$queryRaw<{ id: string }[]>(
          Prisma.sql`
            SELECT "id" FROM "User"
            WHERE "organizationId" = ${organizationId}
              AND "role" = 'ADMIN'
              AND "isActive" = true
            ORDER BY "id"
            FOR UPDATE
          `,
        );

        const targetIsActiveAdmin = admins.some((row) => row.id === targetUserId);
        const otherAdmins = admins.filter((row) => row.id !== targetUserId).length;
        if (targetIsActiveAdmin && otherAdmins === 0) {
          throw new AppError(409, 'CONFLICT', LAST_ADMIN_MESSAGE);
        }

        return apply({
          async updateTarget(data) {
            const { count } = await tx.user.updateMany({
              where: { id: targetUserId, organizationId },
              data,
            });
            if (count !== 1) throw new AppError(404, 'NOT_FOUND', 'No encontramos al usuario.');
            return tx.user.findFirstOrThrow({
              where: { id: targetUserId, organizationId },
              select: { id: true, role: true, isActive: true },
            });
          },
          async unassignSupervisedEmployees() {
            const rows = await tx.employee.updateManyAndReturn({
              where: { supervisorId: targetUserId, organizationId },
              data: { supervisorId: null },
              select: { id: true },
            });
            return rows.map((row) => row.id);
          },
        });
      });
    },
  };
}
