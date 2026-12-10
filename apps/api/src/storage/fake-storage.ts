import type { ObjectStorage } from './object-storage.js';

export interface FakeObject {
  body: Buffer;
  contentType: string;
}

export interface PresignCall {
  key: string;
  expiresInSeconds: number;
  downloadFileName: string;
  contentType: string;
}

export interface FakeStorage extends ObjectStorage {
  readonly objects: Map<string, FakeObject>;
  readonly presigned: PresignCall[];
  readonly deleted: string[];
  /** Makes the next `put` reject, to test what the caller does when storage is down. */
  failNextPut(): void;
  /** Makes every `delete` reject, to test best-effort cleanup. */
  failDeletes(): void;
}

/** In-memory storage for tests: records every call so tests can assert on them. */
export function createFakeStorage(): FakeStorage {
  const objects = new Map<string, FakeObject>();
  const presigned: PresignCall[] = [];
  const deleted: string[] = [];
  let putShouldFail = false;
  let deleteShouldFail = false;

  return {
    objects,
    presigned,
    deleted,
    failNextPut: () => {
      putShouldFail = true;
    },
    failDeletes: () => {
      deleteShouldFail = true;
    },
    async put(key, body, contentType) {
      if (putShouldFail) {
        putShouldFail = false;
        throw new Error('fake storage: put failed');
      }
      objects.set(key, { body, contentType });
    },
    async presignGet(key, options) {
      presigned.push({ key, ...options });
      return `https://storage.test/${key}?expires=${options.expiresInSeconds}`;
    },
    async delete(key) {
      if (deleteShouldFail) throw new Error('fake storage: delete failed');
      deleted.push(key);
      objects.delete(key);
    },
  };
}
