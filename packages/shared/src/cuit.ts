/**
 * CUIT (Argentine tax id) normalizer. Accepts the two usual spellings, `30-12345678-1` and
 * `30123456781`, and returns the ONE canonical form stored in the database (`NN-NNNNNNNN-N`), or
 * null when the input is not a valid CUIT. Mixed spellings (`30-123456781`) are rejected on purpose.
 *
 * The check digit IS validated (standard AFIP algorithm, see `cuitCheckDigit`), so a typo is caught
 * when a CUIT is typed in (client creation, create-admin). Test and demo data use fictitious CUITs
 * with a valid check digit. This is INPUT validation only: CUITs already stored are never
 * re-validated when they are read (an organization created before this rule keeps working).
 */
const CUIT_PATTERN = /^(?:(\d{2})-(\d{8})-(\d)|(\d{2})(\d{8})(\d))$/;
const CHECK_WEIGHTS = [5, 4, 3, 2, 7, 6, 5, 4, 3, 2];

/**
 * Check digit of a CUIT or CUIL from its first 10 digits: weights 5,4,3,2,7,6,5,4,3,2, then
 * 11 - (sum mod 11); 11 means 0 and 10 has no digit (null: such numbers are issued with another
 * prefix, so this one is not valid).
 */
export function cuitCheckDigit(first10: string): number | null {
  const sum = [...first10].reduce((acc, digit, i) => acc + Number(digit) * CHECK_WEIGHTS[i]!, 0);
  const remainder = 11 - (sum % 11);
  if (remainder === 11) return 0;
  return remainder === 10 ? null : remainder;
}

/**
 * Shape only: returns the canonical form (`NN-NNNNNNNN-N`) WITHOUT checking the digit, or null when
 * the input is not a CUIT shape. For the one case where a stored CUIT may predate the digit rule
 * (create-admin finding an existing organization). Anything a user types in to CREATE a record must
 * go through `normalizeCuit`.
 */
export function normalizeCuitShape(input: string): string | null {
  const match = CUIT_PATTERN.exec(input.trim());
  if (!match) return null;
  const [prefix, body, check] =
    match[1] !== undefined ? [match[1], match[2], match[3]] : [match[4], match[5], match[6]];
  return `${prefix}-${body}-${check}`;
}

/** Canonical form like `normalizeCuitShape`, but null unless the check digit is valid too. */
export function normalizeCuit(input: string): string | null {
  const shape = normalizeCuitShape(input);
  if (shape === null) return null;
  const digits = shape.replaceAll('-', '');
  return cuitCheckDigit(digits.slice(0, 10)) === Number(digits[10]) ? shape : null;
}
