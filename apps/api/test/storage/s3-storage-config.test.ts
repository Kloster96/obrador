import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createS3Storage, type S3StorageConfig } from '../../src/storage/s3-storage.js';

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
      { connectionTimeoutMs: 1_000, requestTimeoutMs: 200 },
    );

    const started = Date.now();
    await expect(
      storage.put('org-1/key', Buffer.from('%PDF-'), 'application/pdf'),
    ).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(4_000);
  });
});
