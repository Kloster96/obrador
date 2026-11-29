import { z } from 'zod';

/**
 * Environment contract of the API. Validated once at startup (fail fast).
 * JWT / n8n values are only validated for now; they are used in later phases.
 */
const originSchema = z
  .string()
  .url()
  .refine(
    (value) => new URL(value).origin === value,
    'must be an origin (scheme://host[:port], no path)',
  );

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

  /** Browser origin allowed by CORS (the web app). */
  WEB_ORIGIN: originSchema.default('http://localhost:5173'),
  /** Base URL used to build links inside emails (invitations, password recovery). */
  WEB_BASE_URL: originSchema.default('http://localhost:5173'),
  /** Requests running longer than this are aborted with 503. */
  REQUEST_TIMEOUT_MS: z.coerce.number().int().min(1000).max(300_000).default(30_000),

  SMTP_HOST: z.string().min(1).default('localhost'),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(1025),
  MAIL_FROM: z.string().min(3).default('Obrador <no-reply@obrador.local>'),

  DATABASE_URL: z
    .string()
    .min(1)
    .regex(/^postgres(ql)?:\/\//, 'must start with postgresql://'),

  S3_ENDPOINT: z.string().url(),
  S3_REGION: z.string().min(1).default('us-east-1'),
  S3_FORCE_PATH_STYLE: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  S3_ACCESS_KEY: z.string().min(3),
  S3_SECRET_KEY: z.string().min(8),
  S3_BUCKET: z.string().min(3),

  N8N_WEBHOOK_BASE_URL: z.string().url(),
  N8N_WEBHOOK_HMAC_SECRET: z.string().min(32, 'must be at least 32 characters'),

  JWT_ACCESS_SECRET: z.string().min(32, 'must be at least 32 characters'),
  JWT_REFRESH_SECRET: z.string().min(32, 'must be at least 32 characters'),

  /** Key of the HMAC that identifies an email in the login throttle table. Required, no default. */
  LOGIN_THROTTLE_SECRET: z.string().min(32, 'must be at least 32 characters'),
});

export type Env = z.infer<typeof envSchema>;

export class EnvValidationError extends Error {
  constructor(public readonly problems: string[]) {
    super(
      `Invalid environment configuration:\n${problems.map((p) => `  - ${p}`).join('\n')}\n` +
        'Check your .env file against .env.example.',
    );
    this.name = 'EnvValidationError';
  }
}

/** Parses and validates env vars. Messages list variable names only, never their values. */
export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const result = envSchema.safeParse(source);
  if (result.success) return result.data;

  const problems = result.error.issues.map((issue) => {
    const name = issue.path.join('.') || '(root)';
    const missing = source[name] === undefined;
    return missing ? `${name}: missing` : `${name}: ${issue.message}`;
  });
  throw new EnvValidationError(problems);
}
