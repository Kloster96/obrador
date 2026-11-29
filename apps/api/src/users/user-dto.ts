import type { Role, UserDto } from '@obrador/shared';

interface UserRow {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  role: string;
  isActive: boolean;
  passwordHash: string | null;
  lastLoginAt: Date | null;
  createdAt: Date;
}

/** Explicit mapper: the DB row is never spread into a response (no hashes, no counters). */
export function toUserDto(row: UserRow): UserDto {
  return {
    id: row.id,
    email: row.email,
    firstName: row.firstName,
    lastName: row.lastName,
    role: row.role as Role,
    isActive: row.isActive,
    invitationPending: row.passwordHash === null,
    lastLoginAt: row.lastLoginAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}
