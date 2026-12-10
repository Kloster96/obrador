import { createHash } from 'node:crypto';
import { AppError } from '../http/errors.js';

/**
 * Upload validation by CONTENT. The filename and the mimetype the client declares are never read:
 * both are chosen by whoever sends the request. Only the first bytes (magic bytes) decide, and the
 * type we store is the one we detected. Signatures are written by hand on purpose: three formats
 * do not justify a dependency.
 */

export interface DetectedFileType {
  mimeType: 'application/pdf' | 'image/png' | 'image/jpeg';
  /** Used to build the download name; never taken from the client. */
  extension: 'pdf' | 'png' | 'jpg';
}

export interface ValidatedFile extends DetectedFileType {
  sizeBytes: number;
  /** Lowercase hex SHA-256 of the bytes, computed here (never trusted from the client). */
  sha256: string;
}

const PDF_MAGIC = Buffer.from('%PDF-');
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);

/** Major brands of HEIC/HEIF files (iPhone photos): ISO media `ftyp` box at offset 4. */
const HEIC_BRANDS = new Set(['heic', 'heix', 'hevc', 'heim', 'heis', 'mif1']);

const startsWith = (buffer: Buffer, magic: Buffer): boolean =>
  buffer.length >= magic.length && buffer.subarray(0, magic.length).equals(magic);

/** The allowed type the bytes say the file is, or null when they match none of them. */
export function detectFileType(buffer: Buffer): DetectedFileType | null {
  if (startsWith(buffer, PDF_MAGIC)) return { mimeType: 'application/pdf', extension: 'pdf' };
  if (startsWith(buffer, PNG_MAGIC)) return { mimeType: 'image/png', extension: 'png' };
  if (startsWith(buffer, JPEG_MAGIC)) return { mimeType: 'image/jpeg', extension: 'jpg' };
  return null;
}

/** True for HEIC/HEIF (the default iPhone camera format): not accepted, but worth a specific hint. */
export function isHeic(buffer: Buffer): boolean {
  if (buffer.length < 12 || buffer.toString('latin1', 4, 8) !== 'ftyp') return false;
  return HEIC_BRANDS.has(buffer.toString('latin1', 8, 12));
}

const UNSUPPORTED_MESSAGE = 'El archivo tiene que ser una foto JPG o PNG, o un PDF.';
const HEIC_MESSAGE =
  'Esa foto está en formato HEIC (el de la cámara del iPhone) y no la podemos usar. ' +
  `${UNSUPPORTED_MESSAGE} Subila de nuevo desde la galería o configurá la cámara en "Más compatible".`;

/** Validates the content of an uploaded file and returns what the service stores about it. */
export function validateUploadedFile(buffer: Buffer): ValidatedFile {
  if (buffer.length === 0) {
    throw new AppError(400, 'FILE_EMPTY', 'El archivo está vacío. Elegí otro e intentá de nuevo.');
  }
  const detected = detectFileType(buffer);
  if (!detected) {
    throw new AppError(
      415,
      'UNSUPPORTED_FILE_TYPE',
      isHeic(buffer) ? HEIC_MESSAGE : UNSUPPORTED_MESSAGE,
    );
  }
  return {
    ...detected,
    sizeBytes: buffer.length,
    sha256: createHash('sha256').update(buffer).digest('hex'),
  };
}
