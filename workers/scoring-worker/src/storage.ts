import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { createHash } from 'node:crypto';
import type { Readable } from 'node:stream';

export interface WorkerSheetStorage {
  verifyObjectSha256(bucket: string, objectKey: string, expectedSha256: string): Promise<boolean>;
}

export class WorkerMinioSheetStorage implements WorkerSheetStorage {
  private readonly client: S3Client;

  constructor(options: { endpoint: string; accessKey: string; secretKey: string }) {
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

  public async verifyObjectSha256(
    bucket: string,
    objectKey: string,
    expectedSha256: string,
  ): Promise<boolean> {
    const response = await this.client.send(
      new GetObjectCommand({
        Bucket: bucket,
        Key: objectKey,
      }),
    );
    if (!response.Body) {
      return false;
    }
    // Stream-hash incrementally instead of buffering the entire file in memory
    const hash = createHash('sha256');
    for await (const chunk of response.Body as Readable) {
      hash.update(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const actual = hash.digest('hex');
    return actual === expectedSha256.toLowerCase();
  }
}
