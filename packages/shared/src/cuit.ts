/**
 * CUIT (Argentine tax id) normalizer. Accepts the two usual spellings, `30-12345678-9` and
 * `30123456789`, and returns the ONE canonical form stored in the database (`NN-NNNNNNNN-N`), or
 * null when the input is not a CUIT. Mixed spellings (`30-123456789`) are rejected on purpose.
 *
 * It does NOT validate the check digit: the fictitious CUITs used in tests and docs would fail.
 * Real check-digit validation can be added later without changing the stored format.
 */
const CUIT_PATTERN = /^(?:(\d{2})-(\d{8})-(\d)|(\d{2})(\d{8})(\d))$/;

export function normalizeCuit(input: string): string | null {
  const match = CUIT_PATTERN.exec(input.trim());
  if (!match) return null;
  const [prefix, body, check] =
    match[1] !== undefined ? [match[1], match[2], match[3]] : [match[4], match[5], match[6]];
  return `${prefix}-${body}-${check}`;
}
