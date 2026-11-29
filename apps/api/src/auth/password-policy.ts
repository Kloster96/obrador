import { COMMON_PASSWORDS } from './common-passwords.js';

export const MIN_PASSWORD_LENGTH = 10;
export const MAX_PASSWORD_LENGTH = 128;

export type PasswordRejection = 'TOO_SHORT' | 'TOO_LONG' | 'COMMON' | 'SAME_AS_EMAIL';

export type PasswordCheck =
  { ok: true } | { ok: false; reason: PasswordRejection; message: string };

const MESSAGES: Record<PasswordRejection, string> = {
  TOO_SHORT: `La contraseña tiene que tener al menos ${MIN_PASSWORD_LENGTH} caracteres.`,
  TOO_LONG: `La contraseña no puede superar los ${MAX_PASSWORD_LENGTH} caracteres.`,
  COMMON: 'Esa contraseña es demasiado común. Elegí otra más difícil de adivinar.',
  SAME_AS_EMAIL: 'La contraseña no puede ser igual a tu email.',
};

const reject = (reason: PasswordRejection): PasswordCheck => ({
  ok: false,
  reason,
  message: MESSAGES[reason],
});

/**
 * Length and blocklist rules, no composition rules (NIST 800-63B style): a long passphrase is
 * better than "Aa1!aaaa". Rejects the common-passwords list and the email local part.
 */
export function validatePassword(password: string, context: { email: string }): PasswordCheck {
  if (password.length < MIN_PASSWORD_LENGTH) return reject('TOO_SHORT');
  if (password.length > MAX_PASSWORD_LENGTH) return reject('TOO_LONG');

  const lowered = password.toLowerCase();
  if (COMMON_PASSWORDS.has(lowered)) return reject('COMMON');

  const localPart = context.email.toLowerCase().split('@')[0] ?? '';
  if (localPart.length > 0 && lowered === localPart) return reject('SAME_AS_EMAIL');

  return { ok: true };
}
