import {
  CreateBucketCommand,
  HeadBucketCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import type { StructuredLogger } from '@parikshahub/config';

export interface WorkerPdfStorage {
  ensureBucket(): Promise<void>;
  uploadPdf(key: string, body: Buffer): Promise<void>;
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

export class WorkerMinioStorage implements WorkerPdfStorage {
  private readonly client: S3Client;
  private readonly bucket: string;
  private readonly logger: StructuredLogger;
  private bucketEnsured = false;

  constructor(options: {
    endpoint: string;
    accessKey: string;
    secretKey: string;
    bucket: string;
    logger: StructuredLogger;
  }) {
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
        this.logger.info('Created MinIO bucket from admit-card-worker', {
          bucket: this.bucket,
        });
        return;
      }
      throw err;
    }
  }

  public async uploadPdf(key: string, body: Buffer): Promise<void> {
    await this.ensureBucket();
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: body,
        ContentType: 'application/pdf',
      }),
    );
  }
}
