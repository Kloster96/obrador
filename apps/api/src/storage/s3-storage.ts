import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { ObjectStorage } from './object-storage.js';

export interface S3StorageConfig {
  /** Internal S3 API (with write credentials): put and delete. Never exposed to the internet. */
  endpoint: string;
  /**
   * Host the browser downloads from (S3_PUBLIC_ENDPOINT, behind Caddy in production). Used ONLY to
   * sign GET URLs; signing is offline, so this client never talks to it. Defaults to `endpoint`.
   */
  publicEndpoint?: string;
  region: string;
  /** Path-style addressing (`endpoint/bucket/key`): what RustFS and MinIO need. */
  forcePathStyle: boolean;
  accessKey: string;
  secretKey: string;
  bucket: string;
}

export interface S3Timeouts {
  /** Time allowed to open the TCP connection. */
  connectionTimeoutMs: number;
  /** Maximum time of one request and its response; past it the SDK throws a TimeoutError. */
  requestTimeoutMs: number;
  /**
   * Total tries of one call (1 = no retry). `requestTimeoutMs` is PER ATTEMPT, so the worst case of
   * a call is about `maxAttempts x (connection + request timeout)` plus the retry backoff.
   */
  maxAttempts: number;
}

/** A storage on the same network connects in milliseconds: 5 s means it is down. */
export const S3_CONNECTION_TIMEOUT_MS = 5_000;
/**
 * Limit of one S3 request. A 10 MB put on the internal network takes well under a second, so
 * 30 s only cuts a hung storage. It must stay below the upload route timeout, so a hung storage
 * becomes a clean error (and the compensation runs) before the client's request is cut.
 */
export const S3_REQUEST_TIMEOUT_MS = 30_000;
/**
 * No SDK retries: the SDK default is 3 attempts, which turns 30 s into ~90 s plus backoff for a hung
 * put, and the compensating delete (after a failed row) would take as long again, past the 120 s
 * upload limit. With one attempt a put and its delete take at most 2 x 35 s. Retrying is the
 * client's job (same Idempotency-Key), and an orphan object is harmless garbage.
 */
export const S3_MAX_ATTEMPTS = 1;

export const DEFAULT_S3_TIMEOUTS: S3Timeouts = {
  connectionTimeoutMs: S3_CONNECTION_TIMEOUT_MS,
  requestTimeoutMs: S3_REQUEST_TIMEOUT_MS,
  maxAttempts: S3_MAX_ATTEMPTS,
};

/** S3 implementation of ObjectStorage (works against AWS S3, RustFS and MinIO). */
export function createS3Storage(
  config: S3StorageConfig,
  timeouts: S3Timeouts = DEFAULT_S3_TIMEOUTS,
): ObjectStorage {
  const clientFor = (endpoint: string) =>
    new S3Client({
      endpoint,
      region: config.region,
      forcePathStyle: config.forcePathStyle,
      maxAttempts: timeouts.maxAttempts,
      credentials: { accessKeyId: config.accessKey, secretAccessKey: config.secretKey },
      requestHandler: {
        connectionTimeout: timeouts.connectionTimeoutMs,
        requestTimeout: timeouts.requestTimeoutMs,
        // Without this the SDK only logs a warning when requestTimeout passes and keeps waiting.
        throwOnRequestTimeout: true,
      },
    });
  const client = clientFor(config.endpoint);
  const signer =
    config.publicEndpoint === undefined || config.publicEndpoint === config.endpoint
      ? client
      : clientFor(config.publicEndpoint);
  const Bucket = config.bucket;

  return {
    async put(key, body, contentType) {
      await client.send(
        new PutObjectCommand({ Bucket, Key: key, Body: body, ContentType: contentType }),
      );
    },

    presignGet(key, { expiresInSeconds, downloadFileName, contentType }) {
      return getSignedUrl(
        signer,
        new GetObjectCommand({
          Bucket,
          Key: key,
          ResponseContentDisposition: `attachment; filename="${downloadFileName}"`,
          ResponseContentType: contentType,
        }),
        { expiresIn: expiresInSeconds },
      );
    },

    async delete(key) {
      await client.send(new DeleteObjectCommand({ Bucket, Key: key }));
    },
  };
}
