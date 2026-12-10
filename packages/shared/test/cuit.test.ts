import { describe, expect, it } from 'vitest';
import { normalizeCuit, normalizeCuitShape } from '../src/index.js';

describe('normalizeCuit', () => {
  it('stores ONE canonical form (NN-NNNNNNNN-N) for both accepted spellings', () => {
    expect(normalizeCuit('30-12345678-1')).toBe('30-12345678-1');
    expect(normalizeCuit('30123456781')).toBe('30-12345678-1');
  });

  it('trims surrounding whitespace', () => {
    expect(normalizeCuit('  30-12345678-1 ')).toBe('30-12345678-1');
    expect(normalizeCuit('\t30123456781\n')).toBe('30-12345678-1');
  });

  it('accepts a valid check digit, including the remainder-11 case (digit 0)', () => {
    expect(normalizeCuit('30-00000000-7')).toBe('30-00000000-7');
    expect(normalizeCuit('20111111112')).toBe('20-11111111-2');
    expect(normalizeCuit('30-00000009-0')).toBe('30-00000009-0');
  });

  it('rejects a wrong check digit', () => {
    expect(normalizeCuit('30-12345678-9')).toBeNull();
    expect(normalizeCuit('30-00000000-0')).toBeNull();
    expect(normalizeCuit('20111111111')).toBeNull();
  });

  it('rejects a number whose check digit would be 10 (no digit exists for it)', () => {
    for (let check = 0; check <= 9; check++) {
      expect(normalizeCuit(`30-00000102-${check}`)).toBeNull();
    }
  });

  it.each([
    '',
    '123',
    '30-12345678', // missing check digit
    '30-12345678-11', // too long
    '301234567810', // 12 digits
    '3012345678', // 10 digits
    '30-123456781', // mixed dashes
    '3012345678-1', // mixed dashes
    '30.12345678.1', // other separators
    '30 12345678 1',
    '30-1234567a-1', // letters
    '３０１２３４５６７８１', // full-width digits
  ])('rejects %j', (input) => {
    expect(normalizeCuit(input)).toBeNull();
  });
});

describe('normalizeCuitShape', () => {
  it('canonicalizes both spellings WITHOUT checking the digit', () => {
    expect(normalizeCuitShape('30-12345678-9')).toBe('30-12345678-9');
    expect(normalizeCuitShape(' 30123456789 ')).toBe('30-12345678-9');
    expect(normalizeCuitShape('30-12345678-1')).toBe('30-12345678-1');
  });

  it('still rejects anything that is not a CUIT shape', () => {
    expect(normalizeCuitShape('30-123456781')).toBeNull();
    expect(normalizeCuitShape('123')).toBeNull();
    expect(normalizeCuitShape('')).toBeNull();
  });

  it('normalizeCuit stays strict: it keeps rejecting the wrong digit', () => {
    expect(normalizeCuit('30-12345678-9')).toBeNull();
  });
});
