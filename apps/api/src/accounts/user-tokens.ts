import type { ScopedPrisma } from '../db/scoped-prisma.js';
import { generateToken, hashToken } from '../auth/tokens.js';

export const INVITE_TTL_MS = 72 * 60 * 60 * 1000;
export const RESET_TTL_MS = 30 * 60 * 1000;

export type UserTokenKind = 'INVITE' | 'PASSWORD_RESET';

/**
 * Creates a single-use token for a user and returns the RAW value (only its SHA-256 is stored).
 * Previous unused tokens of the same type for that user are invalidated, so only the latest
 * link works.
 */
export async function issueUserToken(
  db: ScopedPrisma,
  input: {
    organizationId: string;
    userId: string;
    type: UserTokenKind;
    createdById?: string | null;
    now: Date;
  },
): Promise<{ raw: string; expiresAt: Date }> {
  await db.userToken.updateMany({
    where: { userId: input.userId, type: input.type, usedAt: null },
    data: { usedAt: input.now },
  });
  const raw = generateToken();
  const expiresAt = new Date(
    input.now.getTime() + (input.type === 'INVITE' ? INVITE_TTL_MS : RESET_TTL_MS),
  );
  await db.userToken.create({
    data: {
      organizationId: input.organizationId,
      userId: input.userId,
      type: input.type,
      tokenHash: hashToken(raw),
      expiresAt,
      createdById: input.createdById ?? null,
    },
  });
  return { raw, expiresAt };
}

/** Revokes every active session (refresh-token family) of a user; returns how many tokens. */
export async function revokeAllSessions(
  db: ScopedPrisma,
  userId: string,
  now: Date,
): Promise<number> {
  const result = await db.refreshToken.updateMany({
    where: { userId, revokedAt: null },
    data: { revokedAt: now },
  });
  return result.count;
}
