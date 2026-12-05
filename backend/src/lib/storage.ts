import {
  CreateBucketCommand,
  GetObjectCommand,
  HeadBucketCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import type { Readable } from 'node:stream';
import { config } from '../config.js';

export const s3 = new S3Client({
  region: config.S3_REGION,
  endpoint: config.S3_ENDPOINT || undefined,
  forcePathStyle: config.S3_FORCE_PATH_STYLE,
  // S3-compatible servers often reject the SDK's newer default checksum headers.
  ...(config.S3_ENDPOINT ? { requestChecksumCalculation: 'WHEN_REQUIRED' as const, responseChecksumValidation: 'WHEN_REQUIRED' as const } : {}),
  // On AWS, credentials come from the default provider chain (task role etc.).
  credentials:
    config.AWS_ACCESS_KEY_ID && config.AWS_SECRET_ACCESS_KEY
      ? { accessKeyId: config.AWS_ACCESS_KEY_ID, secretAccessKey: config.AWS_SECRET_ACCESS_KEY }
      : undefined,
});

export async function putObject(key: string, body: Buffer, contentType: string): Promise<void> {
  await s3.send(
    new PutObjectCommand({
      Bucket: config.S3_BUCKET,
      Key: key,
      Body: body,
      ContentType: contentType,
      ServerSideEncryption: config.S3_ENDPOINT ? undefined : 'AES256',
    }),
  );
}

/** Streams a body of unknown length (multipart under the hood). */
export async function uploadStream(key: string, body: Readable, contentType: string): Promise<void> {
  await new Upload({
    client: s3,
    params: { Bucket: config.S3_BUCKET, Key: key, Body: body, ContentType: contentType },
  }).done();
}

export async function getObjectStream(key: string): Promise<{ body: Readable; length?: number; contentType?: string }> {
  const res = await s3.send(new GetObjectCommand({ Bucket: config.S3_BUCKET, Key: key }));
  return { body: res.Body as Readable, length: res.ContentLength, contentType: res.ContentType };
}

export async function getObjectBuffer(key: string): Promise<Buffer> {
  const { body } = await getObjectStream(key);
  const chunks: Buffer[] = [];
  for await (const chunk of body) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

/** Creates the bucket if it is missing (local MinIO). On AWS the bucket is provisioned separately. */
export async function ensureBucket(): Promise<void> {
  try {
    await s3.send(new HeadBucketCommand({ Bucket: config.S3_BUCKET }));
  } catch {
    await s3.send(new CreateBucketCommand({ Bucket: config.S3_BUCKET })).catch((err) => {
      if (err?.name !== 'BucketAlreadyOwnedByYou' && err?.name !== 'BucketAlreadyExists') throw err;
    });
  }
}

export async function pingStorage(): Promise<void> {
  await s3.send(new HeadBucketCommand({ Bucket: config.S3_BUCKET }));
}
