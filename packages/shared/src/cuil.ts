/**
 * CUIL (Argentine employee tax id) and DNI helpers.
 *
 * Unlike CUIT (see cuit.ts, which accepts fictitious values), a CUIL IS validated with its check
 * digit: employees are real people and a typo here would silently attach a document to the wrong
 * person. Test and demo data therefore use fictitious numbers with a valid check digit.
 */
const CUIL_PATTERN = /^(?:(\d{2})-(\d{8})-(\d)|(\d{2})(\d{8})(\d))$/;
/** Prefixes assigned to people (30 and 33 are companies). */
const PERSON_PREFIXES = new Set(['20', '23', '24', '27']);
const CHECK_WEIGHTS = [5, 4, 3, 2, 7, 6, 5, 4, 3, 2];

function checkDigit(first10: string): number | null {
  const sum = [...first10].reduce((acc, digit, i) => acc + Number(digit) * CHECK_WEIGHTS[i]!, 0);
  const remainder = 11 - (sum % 11);
  if (remainder === 11) return 0;
  // 10 has no digit: such numbers are issued with another prefix, so this one is not valid.
  return remainder === 10 ? null : remainder;
}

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
  if (checkDigit(`${prefix}${body}`) !== Number(check)) return null;
  return `${prefix}-${body}-${check}`;
}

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
