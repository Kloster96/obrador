import { DEFAULT_REQUEST_TIMEOUT_MS } from './login-throttle.js';
import { REFRESH_GRACE_SECONDS } from './session-policy.js';

export interface RateLimitConfig {
  windowMs: number;
  /** Requests allowed per client IP and window. */
  limit: number;
}

export interface AuthConfig {
  jwtAccessSecret: string;
  /** HMAC key for the login throttle (LOGIN_THROTTLE_SECRET). */
  loginThrottleSecret: string;
  /** REQUEST_TIMEOUT_MS: also sizes the login throttle's stuck-slot threshold (2x this value). */
  requestTimeoutMs: number;
  /** Grace period of a just-rotated refresh token, in seconds (overridable in tests). */
  refreshGraceSeconds: number;
  /**
   * Secure flag of the refresh cookie. True in production (HTTPS). Local development over
   * http://localhost relies on it being false when NODE_ENV is not production.
   */
  secureCookies: boolean;
  rateLimits: {
    login: RateLimitConfig;
    refresh: RateLimitConfig;
    /** POST /api/auth/logout: public like the others, and each call does a DB lookup. */
    logout: RateLimitConfig;
    changePassword: RateLimitConfig;
    acceptInvite: RateLimitConfig;
    forgotPassword: RateLimitConfig;
    resetPassword: RateLimitConfig;
    /** POST /api/users, keyed by the authenticated user (not by IP). */
    createUser: RateLimitConfig;
    /** POST of employee and company documents, keyed by the authenticated user. */
    uploadDocument: RateLimitConfig;
  };
}

const FIFTEEN_MINUTES = 15 * 60 * 1000;

/**
 * Defaults. login and refresh are deliberately generous: they are keyed by IP, and a whole plant
 * (or a mobile carrier's CGNAT) can share one. The real account protection is the per-email
 * lockout (auth/lockout.ts), not this limiter. The store is in-memory, so limits are per API instance (documented limitation:
 * behind several instances the effective limit is multiplied; a shared store is a later step).
 */
export const DEFAULT_RATE_LIMITS: AuthConfig['rateLimits'] = {
  login: { windowMs: FIFTEEN_MINUTES, limit: 100 },
  refresh: { windowMs: FIFTEEN_MINUTES, limit: 300 },
  logout: { windowMs: FIFTEEN_MINUTES, limit: 120 },
  changePassword: { windowMs: FIFTEEN_MINUTES, limit: 10 },
  acceptInvite: { windowMs: FIFTEEN_MINUTES, limit: 10 },
  forgotPassword: { windowMs: FIFTEEN_MINUTES, limit: 5 },
  resetPassword: { windowMs: FIFTEEN_MINUTES, limit: 10 },
  // Generous for real onboarding, low enough to make email probing slow and visible.
  createUser: { windowMs: 60 * 60 * 1000, limit: 30 },
  // A supervisor can load a whole crew's papers in one sitting (20 people x 5 documents), so 120 per
  // hour; the real brake is that each upload buffers up to 10 MB in memory.
  uploadDocument: { windowMs: 60 * 60 * 1000, limit: 120 },
};

export function buildAuthConfig(options: {
  jwtAccessSecret: string;
  loginThrottleSecret: string;
  nodeEnv: string;
  refreshGraceSeconds?: number;
  requestTimeoutMs?: number;
  rateLimits?: Partial<AuthConfig['rateLimits']>;
}): AuthConfig {
  return {
    jwtAccessSecret: options.jwtAccessSecret,
    loginThrottleSecret: options.loginThrottleSecret,
    requestTimeoutMs: options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    refreshGraceSeconds: options.refreshGraceSeconds ?? REFRESH_GRACE_SECONDS,
    secureCookies: options.nodeEnv === 'production',
    rateLimits: { ...DEFAULT_RATE_LIMITS, ...options.rateLimits },
  };
}
