import { z } from 'zod';
import { ROLE_VALUES } from './roles.js';

export const roleSchema = z.enum(ROLE_VALUES);

/** Shape of the public GET /health response. Must never contain sensitive data. */
export const healthResponseSchema = z.object({
  status: z.literal('ok'),
  uptimeSeconds: z.number().nonnegative(),
});

export type HealthResponse = z.infer<typeof healthResponseSchema>;
