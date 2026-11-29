import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/** Opaque random token: 32 bytes of CSPRNG output, base64url (43 chars). Used for refresh, invite and reset. */
export const generateToken = (): string => randomBytes(32).toString('base64url');

/** SHA-256 hex. Only the hash is stored; high-entropy tokens do not need a slow hash. */
export const hashToken = (token: string): string =>
  createHash('sha256').update(token).digest('hex');

/** Constant-time string comparison (length differences are not secret here: hashes have fixed size). */
export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
