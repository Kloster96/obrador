import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { ObjectStorage } from './object-storage.js';

export interface S3StorageConfig {
  endpoint: string;
  region: string;
  /** Path-style addressing (`endpoint/bucket/key`): what RustFS and MinIO need. */
  forcePathStyle: boolean;
  accessKey: string;
  secretKey: string;
  bucket: string;
}

/** S3 implementation of ObjectStorage (works against AWS S3, RustFS and MinIO). */
export function createS3Storage(config: S3StorageConfig): ObjectStorage {
  const client = new S3Client({
    endpoint: config.endpoint,
    region: config.region,
    forcePathStyle: config.forcePathStyle,
    credentials: { accessKeyId: config.accessKey, secretAccessKey: config.secretKey },
  });
  const Bucket = config.bucket;

  return {
    async put(key, body, contentType) {
      await client.send(
        new PutObjectCommand({ Bucket, Key: key, Body: body, ContentType: contentType }),
      );
    },

    presignGet(key, { expiresInSeconds, downloadFileName, contentType }) {
      return getSignedUrl(
        client,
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
