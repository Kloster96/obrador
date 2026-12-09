import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { roleSchema, type Role } from '@obrador/shared';

export const ACCESS_TOKEN_TTL_SECONDS = 15 * 60;

export interface AccessClaims {
  /** User id. */
  sub: string;
  /** Organization id. */
  org: string;
  role: Role;
  /** Session id: the refresh token family. */
  sid: string;
}

const claimsSchema = z.object({
  sub: z.uuid(),
  org: z.uuid(),
  role: roleSchema,
  sid: z.uuid(),
});

/** `nowMs` is injectable so tests can mint expired tokens without sleeping. */
export function signAccessToken(
  claims: AccessClaims,
  secret: string,
  nowMs: number = Date.now(),
): string {
  const iat = Math.floor(nowMs / 1000);
  return jwt.sign({ ...claims, iat, exp: iat + ACCESS_TOKEN_TTL_SECONDS }, secret, {
    algorithm: 'HS256',
  });
}

/** Throws on a bad signature, expiry, another algorithm (including `none`) or malformed claims. */
export function verifyAccessToken(
  token: string,
  secret: string,
  nowMs: number = Date.now(),
): AccessClaims {
  const payload = jwt.verify(token, secret, {
    algorithms: ['HS256'], // pinned: prevents alg=none and algorithm confusion
    clockTimestamp: Math.floor(nowMs / 1000),
  });
  const claims = claimsSchema.parse(payload);
  return { sub: claims.sub, org: claims.org, role: claims.role, sid: claims.sid };
}
