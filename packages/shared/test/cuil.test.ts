import { describe, expect, it } from 'vitest';
import { maskCuil, maskDni, normalizeCuil, normalizeDni } from '../src/index.js';

describe('normalizeCuil', () => {
  it('accepts both spellings and returns the canonical NN-NNNNNNNN-N form', () => {
    expect(normalizeCuil('20-12345678-6')).toBe('20-12345678-6');
    expect(normalizeCuil('20123456786')).toBe('20-12345678-6');
    expect(normalizeCuil(' 27234567891\n')).toBe('27-23456789-1');
  });

  it('accepts a check digit of 0', () => {
    expect(normalizeCuil('20-30111222-0')).toBe('20-30111222-0');
    expect(normalizeCuil('23-99887766-0')).toBe('23-99887766-0');
  });

  it('rejects a wrong check digit', () => {
    expect(normalizeCuil('20-12345678-5')).toBeNull();
    expect(normalizeCuil('27-23456789-0')).toBeNull();
  });

  it('rejects a prefix that is not a person (30 is a company CUIT)', () => {
    expect(normalizeCuil('30-12345678-9')).toBeNull();
  });

  it.each(['', '123', '20-12345678', '20-123456789', '20.12345678.6', '2012345678-6', 'abc'])(
    'rejects the malformed input %j',
    (input) => {
      expect(normalizeCuil(input)).toBeNull();
    },
  );
});

describe('normalizeDni', () => {
  it('stores digits only, with or without thousands dots', () => {
    expect(normalizeDni('12345678')).toBe('12345678');
    expect(normalizeDni('12.345.678')).toBe('12345678');
    expect(normalizeDni(' 7654321 ')).toBe('7654321');
  });

  it.each(['', '123456', '123456789', '12-345-678', '1234567a', '12.34.5678'])(
    'rejects %j',
    (input) => {
      expect(normalizeDni(input)).toBeNull();
    },
  );
});

describe('maskCuil / maskDni', () => {
  it('keeps only the last four digits of the number: prefix and check digit are hidden', () => {
    expect(maskCuil('20-12345678-6')).toBe('**-****5678-*');
    expect(maskCuil('27-23456789-1')).toBe('**-****6789-*');
  });

  it('keeps only the last four digits of a DNI', () => {
    expect(maskDni('12345678')).toBe('****5678');
    expect(maskDni('7654321')).toBe('****4321');
  });

  it('fails closed on a value that is not in canonical form', () => {
    expect(maskCuil('20123456786')).toBe('****');
    expect(maskCuil('')).toBe('****');
  });

  it('never leaks the hidden digits', () => {
    expect(maskCuil('20-12345678-6')).not.toContain('1234');
    expect(maskDni('12345678')).not.toContain('1234');
  });
});
