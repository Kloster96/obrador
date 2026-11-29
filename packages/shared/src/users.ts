import { z } from 'zod';
import { paginationQuerySchema, type PageMeta } from './pagination.js';
import type { Role } from './roles.js';

/** Emails are compared lowercase everywhere. */
const emailSchema = z.string().trim().toLowerCase().pipe(z.email().max(254));
const nameSchema = z.string().trim().min(1).max(100);

/** Roles a user can hold. SERVICE (machine accounts) is not assignable to people. */
export const assignableRoleSchema = z.enum(['ADMIN', 'HSE', 'SUPERVISOR', 'VIEWER']);

/** Strict: unknown keys (organizationId, isActive, passwordHash...) are rejected, not ignored. */
export const createUserBodySchema = z
  .object({
    email: emailSchema,
    firstName: nameSchema,
    lastName: nameSchema,
    role: assignableRoleSchema,
  })
  .strict();

export const updateUserBodySchema = z
  .object({
    firstName: nameSchema.optional(),
    lastName: nameSchema.optional(),
    role: assignableRoleSchema.optional(),
  })
  .strict()
  .refine((body) => Object.keys(body).length > 0, 'at least one field is required');

const booleanQuery = z.enum(['true', 'false']).transform((value) => value === 'true');

export const listUsersQuerySchema = paginationQuerySchema
  .extend({
    role: assignableRoleSchema.optional(),
    isActive: booleanQuery.optional(),
  })
  .strict();

export const idParamsSchema = z.object({ id: z.uuid() }).strict();

export const acceptInviteBodySchema = z
  .object({
    token: z.string().min(1).max(256),
    // Length/blocklist rules are checked server-side by the password policy.
    password: z.string().min(1).max(1024),
  })
  .strict();

export const forgotPasswordBodySchema = z.object({ email: emailSchema }).strict();

export const resetPasswordBodySchema = acceptInviteBodySchema;

export type CreateUserBody = z.infer<typeof createUserBodySchema>;
export type UpdateUserBody = z.infer<typeof updateUserBodySchema>;
export type ListUsersQuery = z.infer<typeof listUsersQuerySchema>;
export type AcceptInviteBody = z.infer<typeof acceptInviteBodySchema>;
export type ForgotPasswordBody = z.infer<typeof forgotPasswordBodySchema>;
export type ResetPasswordBody = z.infer<typeof resetPasswordBodySchema>;

/** Public shape of a user in the admin API (no hashes, no counters). */
export interface UserDto {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  role: Role;
  isActive: boolean;
  /** True while the invitation has not been accepted (no password yet). */
  invitationPending: boolean;
  lastLoginAt: string | null;
  createdAt: string;
}

export interface UserListResponse {
  data: UserDto[];
  meta: PageMeta;
}

export interface SessionDto {
  /** Session id = refresh-token family id. */
  id: string;
  device: string;
  ip: string | null;
  createdAt: string;
  lastUsedAt: string;
  current: boolean;
}
