import { z } from 'zod';
import { roleSchema } from './schemas.js';

/** Emails are compared lowercase everywhere. */
const emailSchema = z.string().trim().toLowerCase().pipe(z.email().max(254));

export const loginBodySchema = z
  .object({
    email: emailSchema,
    // Any non-empty string: the real password rules are enforced when a password is SET.
    password: z.string().min(1).max(128),
  })
  .strict();

export const changePasswordBodySchema = z
  .object({
    currentPassword: z.string().min(1).max(128),
    // Length/blocklist rules are checked server-side by the password policy (needs the email).
    newPassword: z.string().min(1).max(1024),
  })
  .strict();

export type LoginBody = z.infer<typeof loginBodySchema>;
export type ChangePasswordBody = z.infer<typeof changePasswordBodySchema>;

/** Public shape of the authenticated user (never includes hashes or counters). */
export const authUserSchema = z.object({
  id: z.uuid(),
  organizationId: z.uuid(),
  email: z.string(),
  firstName: z.string(),
  lastName: z.string(),
  role: roleSchema,
});

export type AuthUser = z.infer<typeof authUserSchema>;

export interface LoginResponse {
  accessToken: string;
  /** Seconds until the access token expires. */
  expiresIn: number;
  user: AuthUser;
}

export interface RefreshResponse {
  accessToken: string;
  expiresIn: number;
}
