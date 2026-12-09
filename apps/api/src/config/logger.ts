import { pino, type DestinationStream, type Logger } from 'pino';

/** Field names that must never reach the logs, at the top level or one level deep. */
const SENSITIVE_KEYS = [
  'password',
  'newPassword',
  'currentPassword',
  'passwordHash',
  'token',
  'accessToken',
  'refreshToken',
  'refresh_token',
  'tokenHash',
  'cookie',
  'set-cookie',
  'authorization',
  // SMTP relay credentials (env var and the nodemailer `auth.pass` option).
  'SMTP_PASS',
  'pass',
];

/**
 * Personal data of employees (Ley 25.326): never logged in full. Also redacted two levels deep
 * (`req.body.dni`, `data[0].cuil`), where employee records and request bodies end up.
 */
const PERSONAL_DATA_KEYS = ['dni', 'cuil'];

export const REDACT_PATHS = [
  ...SENSITIVE_KEYS,
  ...SENSITIVE_KEYS.map((key) => `*.${key}`),
  ...PERSONAL_DATA_KEYS.flatMap((key) => [key, `*.${key}`, `*.*.${key}`]),
  // Header objects of requests and responses, one and two levels deep.
  ...['req', 'res', '*.req', '*.res'].flatMap((root) =>
    ['authorization', 'cookie', 'set-cookie', 'x-refresh-token'].map(
      (header) => `${root}.headers["${header}"]`,
    ),
  ),
  ...['authorization', 'cookie', 'set-cookie'].map((header) => `headers["${header}"]`),
];

export function createLogger(level: string = 'info', destination?: DestinationStream): Logger {
  return pino(
    {
      level,
      redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
    },
    destination,
  );
}
