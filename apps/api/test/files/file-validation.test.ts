import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { AppError } from '../../src/http/errors.js';
import { detectFileType, isHeic, validateUploadedFile } from '../../src/files/file-validation.js';

const PDF = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.from('rest of the file')]);
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('more png bytes'),
]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('jfif data')]);
const heic = (brand: string) =>
  Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from(`ftyp${brand}`), Buffer.alloc(16)]);

const rejection = (buffer: Buffer): AppError => {
  try {
    validateUploadedFile(buffer);
  } catch (err) {
    return err as AppError;
  }
  throw new Error('expected the file to be rejected');
};

describe('detectFileType (magic bytes written by hand)', () => {
  it('recognizes a PDF, a PNG and a JPEG by their signature', () => {
    expect(detectFileType(PDF)).toEqual({ mimeType: 'application/pdf', extension: 'pdf' });
    expect(detectFileType(PNG)).toEqual({ mimeType: 'image/png', extension: 'png' });
    expect(detectFileType(JPEG)).toEqual({ mimeType: 'image/jpeg', extension: 'jpg' });
  });

  it('answers null for unknown, empty and truncated content', () => {
    expect(detectFileType(Buffer.from('MZ\x90\x00 an executable'))).toBeNull();
    expect(detectFileType(Buffer.alloc(0))).toBeNull();
    // A truncated signature is not a signature.
    expect(detectFileType(Buffer.from('%PDF'))).toBeNull();
    expect(detectFileType(PNG.subarray(0, 7))).toBeNull();
    expect(detectFileType(JPEG.subarray(0, 2))).toBeNull();
  });

  it('does not accept a signature that is not at offset 0', () => {
    expect(detectFileType(Buffer.concat([Buffer.from(' '), PDF]))).toBeNull();
  });
});

describe('isHeic (ftyp brand at offset 4)', () => {
  it.each(['heic', 'heix', 'hevc', 'heim', 'heis', 'mif1'])('detects the %s brand', (brand) => {
    expect(isHeic(heic(brand))).toBe(true);
  });

  it('is false for other ISO media brands, other formats and short buffers', () => {
    expect(isHeic(heic('mp42'))).toBe(false);
    expect(isHeic(PNG)).toBe(false);
    expect(isHeic(Buffer.from('....ftyp'))).toBe(false);
  });
});

describe('validateUploadedFile', () => {
  it('returns the DETECTED type, the size and the SHA-256 of the bytes', () => {
    const result = validateUploadedFile(PNG);
    expect(result).toEqual({
      mimeType: 'image/png',
      extension: 'png',
      sizeBytes: PNG.length,
      sha256: createHash('sha256').update(PNG).digest('hex'),
    });
    expect(validateUploadedFile(PDF).sha256).not.toBe(result.sha256);
  });

  it('trusts the bytes, not a name: a PNG saved as .pdf is stored as image/png', () => {
    // The validator never sees a filename or a declared mimetype: only content decides.
    expect(validateUploadedFile(PNG).mimeType).toBe('image/png');
  });

  it('rejects an unknown format with 415 UNSUPPORTED_FILE_TYPE and the generic hint', () => {
    const err = rejection(Buffer.from('MZ\x90\x00 an executable'));
    expect(err.status).toBe(415);
    expect(err.code).toBe('UNSUPPORTED_FILE_TYPE');
    expect(err.message).toContain('JPG o PNG, o un PDF');
    expect(err.message).not.toContain('iPhone');
  });

  it('rejects a HEIC photo with 415 and the iPhone hint', () => {
    const err = rejection(heic('heic'));
    expect(err.status).toBe(415);
    expect(err.code).toBe('UNSUPPORTED_FILE_TYPE');
    expect(err.message).toContain('iPhone');
    expect(err.message).toContain('Más compatible');
  });

  it('rejects an empty file with 400 FILE_EMPTY', () => {
    const err = rejection(Buffer.alloc(0));
    expect(err.status).toBe(400);
    expect(err.code).toBe('FILE_EMPTY');
  });
});
