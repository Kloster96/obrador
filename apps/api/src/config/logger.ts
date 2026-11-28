import { pino, type DestinationStream, type Logger } from 'pino';

/** Field names that must never reach the logs, at the top level or one level deep. */
const SENSITIVE_KEYS = ['password', 'passwordHash', 'token', 'accessToken', 'refreshToken'];

export const REDACT_PATHS = [
  ...SENSITIVE_KEYS,
  ...SENSITIVE_KEYS.map((key) => `*.${key}`),
  'authorization',
  'cookie',
  'req.headers.authorization',
  'req.headers.cookie',
  'headers.authorization',
  'headers.cookie',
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
