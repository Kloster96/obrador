import { z } from 'zod';
import { normalizeCuil, normalizeDni } from './cuil.js';
import { booleanQuery, paginationQuerySchema, type PageMeta } from './pagination.js';

const nameSchema = z.string().trim().min(1).max(100);

const dniSchema = z.string().transform((value, ctx) => {
  const dni = normalizeDni(value);
  if (dni === null) {
    ctx.addIssue({ code: 'custom', message: 'must be a DNI of 7 or 8 digits' });
    return z.NEVER;
  }
  return dni;
});

const cuilSchema = z.string().transform((value, ctx) => {
  const cuil = normalizeCuil(value);
  if (cuil === null) {
    ctx.addIssue({ code: 'custom', message: 'must be a valid CUIL (e.g. 20-12345678-6)' });
    return z.NEVER;
  }
  return cuil;
});

/** Calendar date without time, `YYYY-MM-DD`. */
const dateOnlySchema = z.iso.date();

/**
 * `category` and `position` are free text on purpose: categories depend on the collective
 * agreement (oficial, medio oficial, ayudante, soldador calificado...) and vary per company.
 * See "Supuestos a validar" in docs/reglas-de-negocio.md.
 */
const employeeFields = {
  fileNumber: z.string().trim().min(1).max(30),
  firstName: nameSchema,
  lastName: nameSchema,
  dni: dniSchema,
  cuil: cuilSchema,
  category: z.string().trim().min(1).max(100),
  position: z.string().trim().min(1).max(100),
  hireDate: dateOnlySchema,
  /** The supervisor must be an active SUPERVISOR of the same organization (checked by the API). */
  supervisorId: z.uuid().nullable().optional(),
};

/** Strict: unknown keys (organizationId, active, id, role...) are rejected, not ignored. */
export const createEmployeeBodySchema = z.object(employeeFields).strict();

/** `active` is not here on purpose: it only changes through /deactivate and /activate. */
export const updateEmployeeBodySchema = z
  .object(employeeFields)
  .partial()
  .strict()
  .refine((body) => Object.keys(body).length > 0, 'at least one field is required');

export const listEmployeesQuerySchema = paginationQuerySchema
  .extend({
    active: booleanQuery.optional(),
    supervisorId: z.uuid().optional(),
    /** Words matched against first name, last name and file number. */
    search: z.string().trim().min(1).max(100).optional(),
  })
  .strict();

export type CreateEmployeeBody = z.infer<typeof createEmployeeBodySchema>;
export type UpdateEmployeeBody = z.infer<typeof updateEmployeeBodySchema>;
export type ListEmployeesQuery = z.infer<typeof listEmployeesQuerySchema>;

export interface EmployeeDto {
  id: string;
  fileNumber: string;
  firstName: string;
  lastName: string;
  /** Full or masked (`****5678`) depending on the viewer's role; see `personalDataMasked`. */
  dni: string;
  /** Full or masked (`20-****5678-6`) depending on the viewer's role. */
  cuil: string;
  /** True when `dni` and `cuil` are masked for this response. */
  personalDataMasked: boolean;
  category: string;
  position: string;
  hireDate: string;
  active: boolean;
  supervisorId: string | null;
  createdAt: string;
}

export interface EmployeeListResponse {
  data: EmployeeDto[];
  meta: PageMeta;
}
