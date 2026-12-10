import { randomUUID } from 'node:crypto';
import { CreateBucketCommand, S3Client } from '@aws-sdk/client-s3';
import { beforeAll, describe, expect, it } from 'vitest';
import { createS3Storage, type S3StorageConfig } from '../../src/storage/s3-storage.js';

/**
 * Integration test against a REAL S3-compatible server (RustFS locally via infra/docker-compose.yml,
 * a service container in CI). It FAILS, it does not skip, when the S3_* variables are missing or
 * the storage is unreachable: a storage layer nobody exercised is not covered.
 */

function configFromEnv(): S3StorageConfig {
  const names = ['S3_ENDPOINT', 'S3_ACCESS_KEY', 'S3_SECRET_KEY', 'S3_BUCKET'] as const;
  const missing = names.filter((name) => !process.env[name]);
  if (missing.length > 0) {
    throw new Error(
      `Missing ${missing.join(', ')}: this test needs a running S3-compatible server.`,
    );
  }
  return {
    endpoint: process.env.S3_ENDPOINT as string,
    region: process.env.S3_REGION ?? 'us-east-1',
    forcePathStyle: process.env.S3_FORCE_PATH_STYLE !== 'false',
    accessKey: process.env.S3_ACCESS_KEY as string,
    secretKey: process.env.S3_SECRET_KEY as string,
    bucket: process.env.S3_BUCKET as string,
  };
}

/** Creates the bucket when missing (CI starts with an empty server). Idempotent. */
async function ensureBucket(config: S3StorageConfig): Promise<void> {
  const client = new S3Client({
    endpoint: config.endpoint,
    region: config.region,
    forcePathStyle: config.forcePathStyle,
    credentials: { accessKeyId: config.accessKey, secretAccessKey: config.secretKey },
  });
  try {
    await client.send(new CreateBucketCommand({ Bucket: config.bucket }));
  } catch (error) {
    const name = (error as { name?: string }).name;
    if (name !== 'BucketAlreadyOwnedByYou' && name !== 'BucketAlreadyExists') throw error;
  }
}

describe('S3 object storage (real server)', () => {
  const config = configFromEnv();
  const storage = createS3Storage(config);

  beforeAll(() => ensureBucket(config));

  it('puts an object, serves it through a presigned URL as a download, and deletes it', async () => {
    const key = `integration-test/${randomUUID()}`;
    const body = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 250, 251]);

    await storage.put(key, body, 'image/png');
    try {
      const url = await storage.presignGet(key, {
        expiresInSeconds: 300,
        downloadFileName: 'seguro-art-l-0042.png',
        contentType: 'image/png',
      });
      expect(new URL(url).searchParams.get('X-Amz-Expires')).toBe('300');

      const response = await fetch(url);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('image/png');
      expect(response.headers.get('content-disposition')).toBe(
        'attachment; filename="seguro-art-l-0042.png"',
      );
      expect(Buffer.from(await response.arrayBuffer()).equals(body)).toBe(true);
    } finally {
      await storage.delete(key);
    }

    const url = await storage.presignGet(key, {
      expiresInSeconds: 60,
      downloadFileName: 'x.png',
      contentType: 'image/png',
    });
    expect((await fetch(url)).status).toBe(404);
  });

  it('keeps the bucket private: an unsigned GET of a stored object is denied', async () => {
    const key = `integration-test/${randomUUID()}`;
    await storage.put(key, Buffer.from('%PDF-1.7 private'), 'application/pdf');
    try {
      const plain = new URL(`${config.bucket}/${key}`, `${config.endpoint.replace(/\/$/, '')}/`);
      const response = await fetch(plain);
      expect(response.status).toBe(403);
      expect(await response.text()).not.toContain('private');
    } finally {
      await storage.delete(key);
    }
  });

  it('writes and deletes through the internal endpoint and signs downloads for the public one', async () => {
    // The public host does not even resolve: put and delete must not use it.
    const split = createS3Storage({ ...config, publicEndpoint: 'http://files.obrador.invalid' });
    const key = `integration-test/${randomUUID()}`;
    await split.put(key, Buffer.from('%PDF-1.7'), 'application/pdf');
    const url = await split.presignGet(key, {
      expiresInSeconds: 60,
      downloadFileName: 'x.pdf',
      contentType: 'application/pdf',
    });
    expect(new URL(url).host).toBe('files.obrador.invalid');
    await expect(split.delete(key)).resolves.toBeUndefined();
  });

  it('does not fail when deleting a key that does not exist', async () => {
    await expect(storage.delete(`integration-test/${randomUUID()}`)).resolves.toBeUndefined();
  });
});
