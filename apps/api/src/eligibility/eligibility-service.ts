import {
  buildPageMeta,
  ELIGIBILITY_MATRIX_MAX_CLIENTS,
  ELIGIBILITY_MAX_DAYS_BACK,
  type AuthUser,
  type EligibilityMatrixQuery,
  type EligibilityMatrixResponse,
  type EligibilityMatrixRowDto,
  type EmployeeEligibilityDto,
  type EmployeeEligibilityQuery,
} from '@obrador/shared';
import type { ScopedPrisma } from '../db/scoped-prisma.js';
import { AppError, notFound } from '../http/errors.js';
import { addDays, endOfDayInTimeZone, todayInTimeZone } from '../time/today-in-time-zone.js';
import {
  evaluateRequirements,
  requiredTypes,
  summarizeEligibility,
  type EligibilityDocument,
  type EligibilityType,
} from './eligibility.js';

/**
 * Eligibility reads. Every query goes through the scoped client in `ctx.db`, one model per call
 * (no `include`, no relation filters): the rules themselves are pure (eligibility.ts). Reads are
 * not audited. A SUPERVISOR only reaches their own crew (404 otherwise, like employees).
 */

export interface EligibilityContext {
  db: ScopedPrisma;
  actor: AuthUser;
}

export interface EligibilityServiceDeps {
  now: () => Date;
}

export interface EligibilityService {
  forEmployee(
    ctx: EligibilityContext,
    employeeId: string,
    query: EmployeeEligibilityQuery,
  ): Promise<EmployeeEligibilityDto>;
  /** Employees (one page) x clients, with a FIXED number of queries whatever the page size. */
  matrix(
    ctx: EligibilityContext,
    query: EligibilityMatrixQuery,
  ): Promise<EligibilityMatrixResponse>;
}

const isoDate = (date: Date): string => date.toISOString().slice(0, 10);

/**
 * Shared by the endpoints: the date to evaluate (default today) and its end-of-day instant, both
 * in the ORGANIZATION's time zone. The window is `today - 31 .. today`: older answers would need
 * history we do not promise, and the future cannot be known.
 */
export async function resolveEvaluationDate(
  { db, actor }: EligibilityContext,
  now: Date,
  requested: string | undefined,
): Promise<{ date: string; endOfDay: Date }> {
  const organization = await db.organization.findUniqueOrThrow({
    where: { id: actor.organizationId },
  });
  const today = todayInTimeZone(organization.timezone, now);
  const date = requested ?? today;
  if (date > today) {
    throw new AppError(
      422,
      'ELIGIBILITY_DATE_IN_FUTURE',
      'La fecha no puede ser posterior a hoy: no se puede saber qué documentos van a estar vigentes.',
    );
  }
  if (date < addDays(today, -ELIGIBILITY_MAX_DAYS_BACK)) {
    throw new AppError(
      422,
      'ELIGIBILITY_DATE_TOO_OLD',
      `La fecha no puede ser anterior a ${ELIGIBILITY_MAX_DAYS_BACK} días atrás.`,
    );
  }
  return { date, endOfDay: endOfDayInTimeZone(date, organization.timezone) };
}

/** What a requirement needs from the database for one client: its types, as pure-rule inputs. */
export async function loadRequiredTypes(db: ScopedPrisma, clientIds: string[]) {
  const links = await db.clientRequirement.findMany({
    where: { clientId: { in: clientIds } },
    select: { clientId: true, documentTypeId: true },
  });
  const linkedIds = [...new Set(links.map((l) => l.documentTypeId))];
  // The client's types (even deactivated ones) plus every active mandatory-for-all type.
  const types: EligibilityType[] = await db.documentType.findMany({
    where: { OR: [{ id: { in: linkedIds } }, { active: true, mandatoryForAll: true }] },
    select: {
      id: true,
      name: true,
      scope: true,
      isMedical: true,
      active: true,
      mandatoryForAll: true,
    },
  });
  const byClient = new Map<string, string[]>(clientIds.map((id) => [id, []]));
  for (const link of links) byClient.get(link.clientId)?.push(link.documentTypeId);
  return { types, typeIdsOf: (clientId: string) => byClient.get(clientId) ?? [] };
}

type DocRow = {
  documentTypeId: string;
  status: EligibilityDocument['status'];
  issueDate: Date;
  expiryDate: Date;
  approvedAt: Date | null;
};
export const toEligibilityDocument = (
  row: DocRow & { medicalResult?: EligibilityDocument['medicalResult'] },
): EligibilityDocument => ({
  documentTypeId: row.documentTypeId,
  status: row.status,
  issueDate: isoDate(row.issueDate),
  expiryDate: isoDate(row.expiryDate),
  approvedAt: row.approvedAt,
  medicalResult: row.medicalResult ?? null,
});

const DOC_SELECT = {
  documentTypeId: true,
  status: true,
  issueDate: true,
  expiryDate: true,
  approvedAt: true,
} as const;

export function createEligibilityService({ now }: EligibilityServiceDeps): EligibilityService {
  return {
    async forEmployee(ctx, employeeId, query) {
      const { db, actor } = ctx;
      const when = await resolveEvaluationDate(ctx, now(), query.date);
      const employee = await db.employee.findFirst({
        where: {
          id: employeeId,
          ...(actor.role === 'SUPERVISOR' ? { supervisorId: actor.id } : {}),
        },
        select: { id: true, active: true },
      });
      if (!employee) throw notFound('No encontramos al empleado.');
      const client = await db.client.findFirst({
        where: { id: query.clientId },
        select: { id: true, active: true },
      });
      if (!client) throw notFound('No encontramos al cliente.');

      const { types, typeIdsOf } = await loadRequiredTypes(db, [client.id]);
      const required = requiredTypes({ clientTypeIds: typeIdsOf(client.id), types });
      const idsOf = (scope: 'EMPLOYEE' | 'COMPANY') =>
        required.filter((r) => r.type.scope === scope).map((r) => r.type.id);
      const employeeTypeIds = idsOf('EMPLOYEE');
      const companyTypeIds = idsOf('COMPANY');
      const [employeeDocs, companyDocs] = await Promise.all([
        employeeTypeIds.length === 0
          ? []
          : db.employeeDocument.findMany({
              where: { employeeId: employee.id, documentTypeId: { in: employeeTypeIds } },
              select: { ...DOC_SELECT, medicalResult: true },
            }),
        companyTypeIds.length === 0
          ? []
          : db.companyDocument.findMany({
              where: { documentTypeId: { in: companyTypeIds } },
              select: DOC_SELECT,
            }),
      ]);

      const summary = summarizeEligibility({
        employeeActive: employee.active,
        clientActive: client.active,
        employeeResults: evaluateRequirements(
          required.filter((r) => r.type.scope === 'EMPLOYEE'),
          employeeDocs.map(toEligibilityDocument),
          when,
        ),
        companyResults: evaluateRequirements(
          required.filter((r) => r.type.scope === 'COMPANY'),
          companyDocs.map(toEligibilityDocument),
          when,
        ),
      });
      return {
        employeeId: employee.id,
        clientId: client.id,
        date: when.date,
        eligible: summary.eligible,
        status: summary.status,
        reason: summary.reason,
        blockedByCompany: summary.blockedByCompany,
        requirements: summary.requirements,
      };
    },

    async matrix(ctx, query) {
      const { db, actor } = ctx;
      const when = await resolveEvaluationDate(ctx, now(), query.date);

      // Columns: one client (any state) or the active ones, capped.
      let clients: { id: string; name: string; active: boolean }[];
      if (query.clientId !== undefined) {
        const one = await db.client.findFirst({
          where: { id: query.clientId },
          select: { id: true, name: true, active: true },
        });
        if (!one) throw notFound('No encontramos al cliente.');
        clients = [one];
      } else {
        clients = await db.client.findMany({
          where: { active: true },
          orderBy: [{ name: 'asc' }, { id: 'asc' }],
          take: ELIGIBILITY_MATRIX_MAX_CLIENTS + 1,
          select: { id: true, name: true, active: true },
        });
        if (clients.length > ELIGIBILITY_MATRIX_MAX_CLIENTS) {
          throw new AppError(
            422,
            'ELIGIBILITY_TOO_MANY_CLIENTS',
            `Hay más de ${ELIGIBILITY_MATRIX_MAX_CLIENTS} clientes activos: filtrá por un cliente para ver la matriz.`,
          );
        }
      }

      // Rows: one page of employees (a SUPERVISOR only sees their own crew).
      const where = {
        ...(query.includeInactive ? {} : { active: true }),
        ...(actor.role === 'SUPERVISOR' ? { supervisorId: actor.id } : {}),
      };
      const [employees, total] = await Promise.all([
        db.employee.findMany({
          where,
          orderBy: [{ lastName: 'asc' }, { firstName: 'asc' }, { id: 'asc' }],
          skip: (query.page - 1) * query.limit,
          take: query.limit,
          select: { id: true, fileNumber: true, firstName: true, lastName: true, active: true },
        }),
        db.employee.count({ where }),
      ]);

      // Everything else in bulk, by id lists: types, then the documents of the page.
      const { types, typeIdsOf } = await loadRequiredTypes(
        db,
        clients.map((c) => c.id),
      );
      const requiredByClient = new Map(
        clients.map((c) => [c.id, requiredTypes({ clientTypeIds: typeIdsOf(c.id), types })]),
      );
      const typeIdsOfScope = (scope: 'EMPLOYEE' | 'COMPANY') => [
        ...new Set(
          [...requiredByClient.values()].flatMap((required) =>
            required.filter((r) => r.type.scope === scope).map((r) => r.type.id),
          ),
        ),
      ];
      const employeeTypeIds = typeIdsOfScope('EMPLOYEE');
      const companyTypeIds = typeIdsOfScope('COMPANY');
      const [employeeDocs, companyDocs] = await Promise.all([
        employees.length === 0 || employeeTypeIds.length === 0
          ? []
          : db.employeeDocument.findMany({
              where: {
                employeeId: { in: employees.map((e) => e.id) },
                documentTypeId: { in: employeeTypeIds },
              },
              select: { ...DOC_SELECT, employeeId: true, medicalResult: true },
            }),
        employees.length === 0 || companyTypeIds.length === 0
          ? []
          : db.companyDocument.findMany({
              where: { documentTypeId: { in: companyTypeIds } },
              select: DOC_SELECT,
            }),
      ]);
      const docsOfEmployee = new Map<string, EligibilityDocument[]>();
      for (const row of employeeDocs) {
        const list = docsOfEmployee.get(row.employeeId) ?? [];
        list.push(toEligibilityDocument(row));
        docsOfEmployee.set(row.employeeId, list);
      }
      const company = companyDocs.map(toEligibilityDocument);

      // The company side is the same for every employee: once per client.
      const companyResultsOf = new Map(
        clients.map((c) => [
          c.id,
          evaluateRequirements(
            (requiredByClient.get(c.id) ?? []).filter((r) => r.type.scope === 'COMPANY'),
            company,
            when,
          ),
        ]),
      );

      const data: EligibilityMatrixRowDto[] = employees.map((employee) => {
        const docs = docsOfEmployee.get(employee.id) ?? [];
        const cells: EligibilityMatrixRowDto['cells'] = {};
        for (const client of clients) {
          const summary = summarizeEligibility({
            employeeActive: employee.active,
            clientActive: client.active,
            employeeResults: evaluateRequirements(
              (requiredByClient.get(client.id) ?? []).filter((r) => r.type.scope === 'EMPLOYEE'),
              docs,
              when,
            ),
            companyResults: companyResultsOf.get(client.id) ?? [],
          });
          cells[client.id] = {
            eligible: summary.eligible,
            blockingCount: summary.blockingCount,
            reason: summary.reason,
          };
        }
        return {
          employeeId: employee.id,
          fileNumber: employee.fileNumber,
          firstName: employee.firstName,
          lastName: employee.lastName,
          active: employee.active,
          cells,
        };
      });

      return {
        date: when.date,
        clients: clients.map(({ id, name }) => ({ id, name })),
        data,
        meta: buildPageMeta(query, total),
      };
    },
  };
}
