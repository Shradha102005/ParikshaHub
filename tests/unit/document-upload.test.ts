import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createLogger } from '@parikshahub/config';
import { createApplicationApp } from '../../services/application-service/src/app.js';
import { signAccessToken } from '../../services/application-service/src/auth/jwt.js';
import {
  ApplicationStatus,
  Role,
  type PrismaClient,
} from '../../services/application-service/generated/prisma/index.js';
import type { DocumentStorage } from '../../services/application-service/src/storage/minio.js';

describe('Document upload failure handling (unit)', () => {
  it('does not create ApplicationDocument metadata if MinIO upload fails', async () => {
    const userId = randomUUID();
    const applicationId = randomUUID();
    const jwtSecret = 'unit-test-secret-key-at-least-32-chars';
    const token = signAccessToken({ sub: userId, role: Role.CANDIDATE }, jwtSecret, '1h');

    const upsertMock = vi.fn();
    const fakePrisma = {
      user: {
        findUnique: vi.fn(async () => ({ id: userId, role: Role.CANDIDATE, isActive: true })),
      },
      application: {
        findUnique: vi.fn(async () => ({
          id: applicationId,
          status: ApplicationStatus.DRAFT,
          candidate: { userId },
        })),
      },
      applicationDocument: {
        findUnique: vi.fn(),
        upsert: upsertMock,
      },
    } as unknown as PrismaClient;

    const failingStorage: DocumentStorage = {
      ensureBucket: vi.fn(async () => undefined),
      uploadObject: vi.fn(async () => {
        throw new Error('MinIO connection refused');
      }),
      getObjectStream: vi.fn(),
      deleteObject: vi.fn(async () => undefined),
    };

    const app = createApplicationApp({
      serviceName: 'application-service',
      corsOrigin: '*',
      logger: createLogger('doc-unit-test', 'error'),
      checkDatabase: async () => ({ status: 'up' }),
      checkRabbitMQ: async () => ({ status: 'up' }),
      checkRedis: async () => ({ status: 'up' }),
      publishEvent: vi.fn(async () => undefined),
      prisma: fakePrisma,
      jwtSecret,
      storage: failingStorage,
    });

    const res = await request(app)
      .post(`/applications/${applicationId}/documents`)
      .set('Authorization', `Bearer ${token}`)
      .field('documentType', 'PHOTOGRAPH')
      .attach('file', Buffer.from([0xff, 0xd8, 0xff]), {
        filename: 'photo.jpg',
        contentType: 'image/jpeg',
      });

    expect(res.status).toBe(502);
    expect(upsertMock).not.toHaveBeenCalled();
  });
});
