import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import type { Readable } from 'node:stream';
import type { StructuredLogger } from '@parikshahub/config';

export interface UploadObjectInput {
  key: string;
  body: Buffer;
  contentType: string;
}

export interface DownloadedObject {
  stream: Readable;
  contentType?: string;
  contentLength?: number;
}

export interface DocumentStorage {
  ensureBucket(): Promise<void>;
  uploadObject(input: UploadObjectInput): Promise<void>;
  getObjectStream(key: string): Promise<DownloadedObject>;
  deleteObject(key: string): Promise<void>;
}

export interface MinioStorageOptions {
  endpoint: string;
  accessKey: string;
  secretKey: string;
  bucket: string;
  logger: StructuredLogger;
}

function isBucketMissingError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const candidate = err as { name?: string; $metadata?: { httpStatusCode?: number } };
  return (
    candidate.name === 'NotFound' ||
    candidate.name === 'NoSuchBucket' ||
    candidate.$metadata?.httpStatusCode === 404
  );
}

export class MinioStorageService implements DocumentStorage {
  private readonly client: S3Client;
  private readonly bucket: string;
  private readonly logger: StructuredLogger;
  private bucketEnsured = false;

  constructor(options: MinioStorageOptions) {
    this.bucket = options.bucket;
    this.logger = options.logger;
    this.client = new S3Client({
      endpoint: options.endpoint,
      region: 'us-east-1',
      forcePathStyle: true,
      credentials: {
        accessKeyId: options.accessKey,
        secretAccessKey: options.secretKey,
      },
    });
  }

  public async ensureBucket(): Promise<void> {
    if (this.bucketEnsured) {
      return;
    }
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
      this.bucketEnsured = true;
    } catch (err) {
      if (isBucketMissingError(err)) {
        await this.client.send(new CreateBucketCommand({ Bucket: this.bucket }));
        this.bucketEnsured = true;
        this.logger.info('Created MinIO bucket', { bucket: this.bucket });
        return;
      }
      throw err;
    }
  }

  public async uploadObject(input: UploadObjectInput): Promise<void> {
    await this.ensureBucket();
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: input.key,
        Body: input.body,
        ContentType: input.contentType,
      }),
    );
  }

  public async getObjectStream(key: string): Promise<DownloadedObject> {
    const response = await this.client.send(
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
      }),
    );

    if (!response.Body) {
      throw new Error(`Empty response body for MinIO object key: ${key}`);
    }

    return {
      stream: response.Body as Readable,
      contentType: response.ContentType,
      contentLength: response.ContentLength,
    };
  }

  public async deleteObject(key: string): Promise<void> {
    await this.client.send(
      new DeleteObjectCommand({
        Bucket: this.bucket,
        Key: key,
      }),
    );
  }
}
