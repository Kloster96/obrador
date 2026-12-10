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

/**
 * Express `trust proxy` as a number of trusted hops. "false" (default) ignores X-Forwarded-For;
 * "1" trusts exactly one proxy (Caddy). "true" is deliberately NOT accepted: it trusts every hop
 * of X-Forwarded-For, which any client can spoof to dodge rate limits and forge audit IPs.
 */
const trustProxySchema = z
  .string()
  .default('false')
  .refine(
    (value) => /^(false|[1-9]\d{0,2})$/.test(value),
    'must be "false" or a positive integer (number of trusted proxy hops, e.g. 1 behind Caddy); "true" is not accepted because it trusts every X-Forwarded-For hop',
  )
  .transform((value): false | number => (value === 'false' ? false : Number(value)));

const booleanFlag = z
  .enum(['true', 'false'])
  .default('false')
  .transform((v) => v === 'true');

const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),

    /** Browser origin allowed by CORS (the web app). */
    WEB_ORIGIN: originSchema.default('http://localhost:5173'),
    /** Base URL used to build links inside emails (invitations, password recovery). */
    WEB_BASE_URL: originSchema.default('http://localhost:5173'),
    /** Number of reverse proxies in front of the API (see trustProxySchema). */
    TRUST_PROXY: trustProxySchema,
    /** Requests running longer than this are aborted with 503. */
    REQUEST_TIMEOUT_MS: z.coerce.number().int().min(1000).max(300_000).default(30_000),

    SMTP_HOST: z.string().min(1).default('localhost'),
    SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(1025),
    MAIL_FROM: z.string().min(3).default('Obrador <no-reply@obrador.local>'),
    /** Implicit TLS from the first byte (usually port 465). */
    SMTP_SECURE: booleanFlag,
    /** Refuse to send unless the server upgrades with STARTTLS (usually port 587). */
    SMTP_REQUIRE_TLS: booleanFlag,
    /** Relay credentials: optional, but both or none. SMTP_PASS is a secret (redacted in logs). */
    SMTP_USER: z.string().min(1).optional(),
    SMTP_PASS: z.string().min(1).optional(),

    DATABASE_URL: z
      .string()
      .min(1)
      .regex(/^postgres(ql)?:\/\//, 'must start with postgresql://'),

    /** Internal S3 API (put/delete with write credentials). Never exposed to the internet. */
    S3_ENDPOINT: z.string().url(),
    /**
     * Host presigned download URLs point to (the browser fetches from it). Optional: defaults to
     * S3_ENDPOINT, which is right in development. In production, the public download host behind
     * Caddy that only forwards signed GETs.
     */
    S3_PUBLIC_ENDPOINT: z.string().url().optional(),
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

    /**
     * Signs access tokens (HS256). There is no refresh signing secret: refresh tokens are opaque
     * random values stored as SHA-256 hashes.
     */
    JWT_ACCESS_SECRET: z.string().min(32, 'must be at least 32 characters'),

    /** Key of the HMAC that identifies an email in the login throttle table. Required, no default. */
    LOGIN_THROTTLE_SECRET: z.string().min(32, 'must be at least 32 characters'),
  })
  .superRefine((env, ctx) => {
    // Invitation and reset emails carry bearer links: they must not cross the network in clear.
    // Development uses Mailpit on localhost without TLS; production must enable one of the two.
    if (env.NODE_ENV === 'production' && !env.SMTP_SECURE && !env.SMTP_REQUIRE_TLS) {
      ctx.addIssue({
        code: 'custom',
        path: ['SMTP_SECURE'],
        message:
          'production requires TLS for SMTP: set SMTP_SECURE=true or SMTP_REQUIRE_TLS=true (email links are bearer tokens)',
      });
    }
    if ((env.SMTP_USER === undefined) !== (env.SMTP_PASS === undefined)) {
      ctx.addIssue({
        code: 'custom',
        path: [env.SMTP_USER === undefined ? 'SMTP_USER' : 'SMTP_PASS'],
        message: 'SMTP_USER and SMTP_PASS must be set together',
      });
    }
  })
  .transform((env) => ({ ...env, S3_PUBLIC_ENDPOINT: env.S3_PUBLIC_ENDPOINT ?? env.S3_ENDPOINT }));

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
    // Cross-field rules (custom issues) explain themselves even when the variable is unset.
    const missing = source[name] === undefined && issue.code !== 'custom';
    return missing ? `${name}: missing` : `${name}: ${issue.message}`;
  });
  throw new EnvValidationError(problems);
}
