import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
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

export interface EvaluationStorage {
  bucketName: string;
  ensureBucket(): Promise<void>;
  uploadObject(input: UploadObjectInput): Promise<{ etag?: string }>;
  headObject(key: string): Promise<{ exists: boolean; contentLength?: number; etag?: string }>;
  getObjectStream(key: string): Promise<DownloadedObject>;
  getObjectBuffer(key: string): Promise<Buffer>;
  deleteObject(key: string): Promise<void>;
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

async function streamToBuffer(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

export class MinioEvaluationStorage implements EvaluationStorage {
  public readonly bucketName: string;
  private readonly client: S3Client;
  private readonly logger: StructuredLogger;
  private bucketEnsured = false;

  constructor(options: {
    endpoint: string;
    accessKey: string;
    secretKey: string;
    bucket: string;
    logger: StructuredLogger;
  }) {
    this.bucketName = options.bucket;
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
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucketName }));
      this.bucketEnsured = true;
    } catch (err) {
      if (isBucketMissingError(err)) {
        await this.client.send(new CreateBucketCommand({ Bucket: this.bucketName }));
        this.bucketEnsured = true;
        this.logger.info('Created MinIO bucket for evaluation service', {
          bucket: this.bucketName,
        });
        return;
      }
      throw err;
    }
  }

  public async uploadObject(input: UploadObjectInput): Promise<{ etag?: string }> {
    await this.ensureBucket();
    const res = await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucketName,
        Key: input.key,
        Body: input.body,
        ContentType: input.contentType,
      }),
    );
    return { etag: res.ETag };
  }

  public async headObject(
    key: string,
  ): Promise<{ exists: boolean; contentLength?: number; etag?: string }> {
    try {
      const res = await this.client.send(
        new HeadObjectCommand({
          Bucket: this.bucketName,
          Key: key,
        }),
      );
      return {
        exists: true,
        contentLength: res.ContentLength,
        etag: res.ETag,
      };
    } catch (err) {
      if (isBucketMissingError(err)) {
        return { exists: false };
      }
      throw err;
    }
  }

  public async getObjectStream(key: string): Promise<DownloadedObject> {
    const response = await this.client.send(
      new GetObjectCommand({
        Bucket: this.bucketName,
        Key: key,
      }),
    );
    if (!response.Body) {
      throw new Error(`MinIO returned empty body for key ${key}`);
    }
    return {
      stream: response.Body as Readable,
      contentType: response.ContentType,
      contentLength: response.ContentLength,
    };
  }

  public async getObjectBuffer(key: string): Promise<Buffer> {
    const obj = await this.getObjectStream(key);
    return streamToBuffer(obj.stream);
  }

  public async deleteObject(key: string): Promise<void> {
    await this.client.send(
      new DeleteObjectCommand({
        Bucket: this.bucketName,
        Key: key,
      }),
    );
  }
}
