/**
 * CUIL (Argentine employee tax id) and DNI helpers.
 *
 * A CUIL is validated with its check digit (same algorithm as a CUIT, see cuit.ts): employees are
 * real people and a typo here would silently attach a document to the wrong person. Test and demo
 * data therefore use fictitious numbers with a valid check digit.
 */
import { cuitCheckDigit } from './cuit.js';

const CUIL_PATTERN = /^(?:(\d{2})-(\d{8})-(\d)|(\d{2})(\d{8})(\d))$/;
/** Prefixes assigned to people (30 and 33 are companies). */
const PERSON_PREFIXES = new Set(['20', '23', '24', '27']);

/**
 * Returns the canonical `NN-NNNNNNNN-N` form, or null when the input is not a valid CUIL
 * (shape, person prefix or check digit).
 */
export function normalizeCuil(input: string): string | null {
  const match = CUIL_PATTERN.exec(input.trim());
  if (!match) return null;
  const [prefix, body, check] =
    match[1] !== undefined ? [match[1], match[2]!, match[3]!] : [match[4]!, match[5]!, match[6]!];
  if (!PERSON_PREFIXES.has(prefix!)) return null;
  if (cuitCheckDigit(`${prefix}${body}`) !== Number(check)) return null;
  return `${prefix}-${body}-${check}`;
}

/**
 * The CUIL embeds the DNI: its 8 middle digits are the DNI zero-padded to 8. Both arguments must be
 * in canonical form (normalizeDni / normalizeCuil).
 */
export function dniMatchesCuil(dni: string, cuil: string): boolean {
  return dni.padStart(8, '0') === cuil.slice(3, 11);
}

/** Fixed issue message: it never repeats the DNI or the CUIL. */
export const DNI_CUIL_MISMATCH_MESSAGE = 'must be the DNI contained in the CUIL';

/** DNI stored as digits only (7 or 8), accepting the `12.345.678` spelling. */
export function normalizeDni(input: string): string | null {
  const trimmed = input.trim();
  const digits = /^\d{1,3}(?:\.\d{3}){1,2}$/.test(trimmed) ? trimmed.replaceAll('.', '') : trimmed;
  return /^\d{7,8}$/.test(digits) ? digits : null;
}

/**
 * `20-12345678-6` -> `**-****5678-*`: only the last four digits of the number. The prefix and the
 * check digit are hidden too: with them, the last four digits narrow the full CUIL down a lot.
 */
export function maskCuil(cuil: string): string {
  const match = /^\d{2}-\d{4}(\d{4})-\d$/.exec(cuil);
  // Fail closed: a value that is not canonical is hidden entirely rather than echoed back.
  return match ? `**-****${match[1]}-*` : '****';
}

/** `12345678` -> `****5678`: only the last four digits. */
export function maskDni(dni: string): string {
  return `****${dni.slice(-4)}`;
}
