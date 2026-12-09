import type { ClientInfo } from '../auth/auth-service.js';

/**
 * Client info for the audit trail. `req.ip` is the real client only when Express `trust proxy`
 * is configured for the reverse proxy in front of the API (Caddy in production); otherwise it
 * is the proxy address. Rate limiting keys on the same value.
 */
export const clientInfo = (req: {
  ip?: string;
  get(name: string): string | undefined;
}): ClientInfo => ({
  ip: req.ip ?? null,
  userAgent: req.get('user-agent') ?? null,
});
