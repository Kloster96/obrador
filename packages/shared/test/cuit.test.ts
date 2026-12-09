import { describe, expect, it } from 'vitest';
import { normalizeCuit } from '../src/index.js';

describe('normalizeCuit', () => {
  it('stores ONE canonical form (NN-NNNNNNNN-N) for both accepted spellings', () => {
    expect(normalizeCuit('30-12345678-9')).toBe('30-12345678-9');
    expect(normalizeCuit('30123456789')).toBe('30-12345678-9');
  });

  it('trims surrounding whitespace', () => {
    expect(normalizeCuit('  30-12345678-9 ')).toBe('30-12345678-9');
    expect(normalizeCuit('\t30123456789\n')).toBe('30-12345678-9');
  });

  it('does not validate the check digit (fictitious CUITs are used in tests and docs)', () => {
    expect(normalizeCuit('30-00000000-0')).toBe('30-00000000-0');
    expect(normalizeCuit('20111111111')).toBe('20-11111111-1');
  });

  it.each([
    '',
    '123',
    '30-12345678', // missing check digit
    '30-12345678-99', // too long
    '301234567890', // 12 digits
    '3012345678', // 10 digits
    '30-123456789', // mixed dashes
    '3012345678-9', // mixed dashes
    '30.12345678.9', // other separators
    '30 12345678 9',
    '30-1234567a-9', // letters
    '３０１２３４５６７８９', // full-width digits
  ])('rejects %j', (input) => {
    expect(normalizeCuit(input)).toBeNull();
  });
});
