import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { UPLOAD_REQUEST_TIMEOUT_MS } from '../../src/http/request-timeout.js';
import {
  createS3Storage,
  DEFAULT_S3_TIMEOUTS,
  S3_CONNECTION_TIMEOUT_MS,
  S3_MAX_ATTEMPTS,
  type S3StorageConfig,
} from '../../src/storage/s3-storage.js';

/** Unit-level checks of how the S3 clients are configured. No storage server needed. */

const base: S3StorageConfig = {
  endpoint: 'http://s3.internal:9000',
  region: 'us-east-1',
  forcePathStyle: true,
  accessKey: 'access-key',
  secretKey: 'secret-key-123',
  bucket: 'obrador',
};
const options = {
  expiresInSeconds: 300,
  downloadFileName: 'a.pdf',
  contentType: 'application/pdf',
};

describe('presigned download URLs', () => {
  it('are signed for the public endpoint when one is configured', async () => {
    const storage = createS3Storage({ ...base, publicEndpoint: 'https://files.obrador.example' });
    const url = new URL(await storage.presignGet('org-1/key-1', options));
    expect(url.origin).toBe('https://files.obrador.example');
    expect(url.pathname).toBe('/obrador/org-1/key-1');
  });

  it('use the internal endpoint when there is no public one', async () => {
    const url = new URL(await createS3Storage(base).presignGet('org-1/key-1', options));
    expect(url.origin).toBe('http://s3.internal:9000');
  });
});

describe('timeouts of the S3 clients', () => {
  let server: Server | undefined;
  afterEach(() => {
    server?.closeAllConnections();
    server?.close();
    server = undefined;
  });

  it('gives up on a storage that accepts the connection and never answers', async () => {
    // Accepts the request and never responds: without a request timeout the put hangs forever.
    server = createServer(() => undefined);
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const storage = createS3Storage(
      { ...base, endpoint: `http://127.0.0.1:${port}` },
      { connectionTimeoutMs: 1_000, requestTimeoutMs: 200, maxAttempts: 1 },
    );

    const started = Date.now();
    await expect(
      storage.put('org-1/key', Buffer.from('%PDF-'), 'application/pdf'),
    ).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(4_000);
  });

  /** A storage that accepts every request and never answers; counts how many it received. */
  async function hungStorage() {
    let requests = 0;
    server = createServer(() => {
      requests += 1;
    });
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    return { endpoint: `http://127.0.0.1:${port}`, requests: () => requests };
  }

  it('does not retry by default: one hung put is one request', async () => {
    const hung = await hungStorage();
    const storage = createS3Storage(
      { ...base, endpoint: hung.endpoint },
      { ...DEFAULT_S3_TIMEOUTS, requestTimeoutMs: 200 },
    );
    const started = Date.now();
    await expect(
      storage.put('org-1/key', Buffer.from('%PDF-'), 'application/pdf'),
    ).rejects.toThrow();
    expect(hung.requests()).toBe(1);
    expect(Date.now() - started).toBeLessThan(1_500);
  });

  it('bounds the total time of retries: attempts x request timeout plus backoff', async () => {
    const hung = await hungStorage();
    const storage = createS3Storage(
      { ...base, endpoint: hung.endpoint },
      { connectionTimeoutMs: 1_000, requestTimeoutMs: 300, maxAttempts: 2 },
    );
    const started = Date.now();
    await expect(storage.delete('org-1/key')).rejects.toThrow();
    const elapsed = Date.now() - started;
    expect(hung.requests()).toBe(2);
    expect(elapsed).toBeGreaterThanOrEqual(2 * 300 - 50);
    // Backoff between attempts is at most a few hundred ms; far from a third 300 ms attempt.
    expect(elapsed).toBeLessThan(2 * 300 + 900);
  });

  it('keeps a put and its compensating delete inside the upload route limit', () => {
    const { requestTimeoutMs, connectionTimeoutMs, maxAttempts } = DEFAULT_S3_TIMEOUTS;
    expect(maxAttempts).toBe(S3_MAX_ATTEMPTS);
    expect(maxAttempts).toBe(1);
    const worstCaseOneCall = maxAttempts * (connectionTimeoutMs + requestTimeoutMs);
    expect(connectionTimeoutMs).toBe(S3_CONNECTION_TIMEOUT_MS);
    expect(2 * worstCaseOneCall).toBeLessThan(UPLOAD_REQUEST_TIMEOUT_MS);
  });
});
