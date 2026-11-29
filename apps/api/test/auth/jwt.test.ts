import jwt from 'jsonwebtoken';
import { describe, expect, it } from 'vitest';
import {
  ACCESS_TOKEN_TTL_SECONDS,
  signAccessToken,
  verifyAccessToken,
} from '../../src/auth/jwt.js';

const SECRET = 'a'.repeat(32);
const CLAIMS = {
  sub: '3f2b6d0e-0000-4000-8000-000000000001',
  org: '3f2b6d0e-0000-4000-8000-000000000002',
  role: 'ADMIN' as const,
  sid: '3f2b6d0e-0000-4000-8000-000000000003',
};

describe('access token (JWT HS256)', () => {
  it('round-trips the claims and lasts 15 minutes', () => {
    const now = Date.now();
    const token = signAccessToken(CLAIMS, SECRET, now);
    const decoded = verifyAccessToken(token, SECRET, now);
    expect(decoded).toMatchObject(CLAIMS);
    expect(ACCESS_TOKEN_TTL_SECONDS).toBe(900);
    const payload = jwt.decode(token) as { iat: number; exp: number };
    expect(payload.exp - payload.iat).toBe(900);
  });

  it('signs with HS256', () => {
    const header = jwt.decode(signAccessToken(CLAIMS, SECRET), { complete: true })?.header;
    expect(header?.alg).toBe('HS256');
  });

  it('rejects an expired token', () => {
    const issuedAt = Date.now() - 16 * 60 * 1000;
    const token = signAccessToken(CLAIMS, SECRET, issuedAt);
    expect(() => verifyAccessToken(token, SECRET)).toThrow();
  });

  it('rejects a token signed with another secret', () => {
    const token = signAccessToken(CLAIMS, 'b'.repeat(32));
    expect(() => verifyAccessToken(token, SECRET)).toThrow();
  });

  it('rejects alg none', () => {
    const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const body = Buffer.from(
      JSON.stringify({ ...CLAIMS, iat: Math.floor(Date.now() / 1000), exp: 9999999999 }),
    ).toString('base64url');
    expect(() => verifyAccessToken(`${header}.${body}.`, SECRET)).toThrow();
  });

  it('rejects another HMAC algorithm (algorithm is pinned)', () => {
    const token = jwt.sign(CLAIMS, SECRET, { algorithm: 'HS512', expiresIn: 60 });
    expect(() => verifyAccessToken(token, SECRET)).toThrow();
  });

  it('rejects tokens with missing or malformed claims', () => {
    const token = jwt.sign({ sub: CLAIMS.sub }, SECRET, { algorithm: 'HS256', expiresIn: 60 });
    expect(() => verifyAccessToken(token, SECRET)).toThrow();
    const badRole = jwt.sign({ ...CLAIMS, role: 'ROOT' }, SECRET, {
      algorithm: 'HS256',
      expiresIn: 60,
    });
    expect(() => verifyAccessToken(badRole, SECRET)).toThrow();
  });
});
