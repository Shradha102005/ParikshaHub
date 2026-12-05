import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { checkMinioConnectivity, checkRedisConnectivity, createLogger } from '@parikshahub/config';
import { RabbitMQClient } from '@parikshahub/messaging';
import { createApplicationApp } from '../../services/application-service/src/app.js';
import { OutboxPublisher } from '../../services/application-service/src/outbox/publisher.js';
import { checkDatabaseHealth, createPrismaClient } from '../../services/application-service/src/prisma.js';
import { MinioStorageService } from '../../services/application-service/src/storage/minio.js';
import {
  ApplicationStatus,
  OutboxStatus,
  RecruitmentStatus,
  type PrismaClient,
} from '../../services/application-service/generated/prisma/index.js';

const DATABASE_URL =
  process.env.APPLICATION_DATABASE_URL ??
  'postgresql://pariksha_admin:change_me_postgres_password@localhost:5432/application_db?schema=public';
const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';
const RABBITMQ_URL =
  process.env.RABBITMQ_URL ??
  'amqp://pariksha_mq:change_me_rabbitmq_password@localhost:5672/';
const MINIO_ENDPOINT = process.env.MINIO_ENDPOINT ?? 'http://localhost:9000';
const MINIO_ACCESS_KEY = process.env.MINIO_ROOT_USER ?? 'pariksha_minio';
const MINIO_SECRET_KEY = process.env.MINIO_ROOT_PASSWORD ?? 'change_me_minio_password';
const MINIO_BUCKET = process.env.MINIO_BUCKET ?? 'candidate-documents';
const JWT_SECRET =
  process.env.JWT_SECRET ?? 'change_me_jwt_signing_secret_at_least_32_chars';

describe('Phase 2 Candidate & Application Workflow (integration)', () => {
  const logger = createLogger('phase2-integration-test', 'error');
  let prisma: PrismaClient;
  let rabbitClient: RabbitMQClient;
  let storage: MinioStorageService;
  let app: ReturnType<typeof createApplicationApp>;

  const createdUserIds: string[] = [];
  const createdRecruitmentIds: string[] = [];
  const createdObjectKeys: string[] = [];

  const testRunTag = randomUUID().slice(0, 8);
  const candidateAEmail = `cand.a.${testRunTag}@example.com`;
  const candidateAMobile = `+9199${Math.floor(10000000 + Math.random() * 89999999)}`;
  const candidateBEmail = `cand.b.${testRunTag}@example.com`;
  const inactiveEmail = `inactive.${testRunTag}@example.com`;

  let candidateAToken = '';
  let candidateBToken = '';
  let openRecruitmentId = '';
  let closedWindowRecruitmentId = '';
  let candidateADraftId = '';
  let candidateAPhotoDocId = '';
  let telanganaStateId = '';
  let districtIds: string[] = [];

  beforeAll(async () => {
    prisma = createPrismaClient(DATABASE_URL);
    await prisma.$connect();

    rabbitClient = new RabbitMQClient({
      url: RABBITMQ_URL,
      defaultExchange: 'parikshahub.events',
      logger,
    });
    await rabbitClient.connect();

    storage = new MinioStorageService({
      endpoint: MINIO_ENDPOINT,
      accessKey: MINIO_ACCESS_KEY,
      secretKey: MINIO_SECRET_KEY,
      bucket: MINIO_BUCKET,
      logger,
    });
    await storage.ensureBucket();

    app = createApplicationApp({
      serviceName: 'application-service',
      corsOrigin: '*',
      logger,
      checkDatabase: () => checkDatabaseHealth(prisma),
      checkRabbitMQ: () => rabbitClient.checkHealth(),
      checkRedis: () => checkRedisConnectivity(REDIS_URL),
      checkMinio: () => checkMinioConnectivity(MINIO_ENDPOINT),
      publishEvent: (envelope, routingKey) =>
        rabbitClient.publish(envelope, { exchange: 'parikshahub.events', routingKey }),
      prisma,
      jwtSecret: JWT_SECRET,
      jwtExpiresIn: '1h',
      storage,
    });

    const now = new Date();
    const openRec = await prisma.recruitment.create({
      data: {
        title: `Test Open Recruitment ${testRunTag}`,
        description: 'Integration test recruitment',
        totalVacancies: 50,
        applicationStartDate: new Date(now.getTime() - 60 * 60 * 1000),
        applicationEndDate: new Date(now.getTime() + 24 * 60 * 60 * 1000),
        examinationFee: 500,
        status: RecruitmentStatus.OPEN,
      },
    });
    openRecruitmentId = openRec.id;
    createdRecruitmentIds.push(openRec.id);

    const expiredRec = await prisma.recruitment.create({
      data: {
        title: `Test Expired Window Recruitment ${testRunTag}`,
        description: 'Open status with past window for rejection test',
        totalVacancies: 10,
        applicationStartDate: new Date(now.getTime() - 48 * 60 * 60 * 1000),
        applicationEndDate: new Date(now.getTime() - 60 * 60 * 1000),
        examinationFee: 500,
        status: RecruitmentStatus.OPEN,
      },
    });
    closedWindowRecruitmentId = expiredRec.id;
    createdRecruitmentIds.push(expiredRec.id);

    const statesRes = await request(app).get('/locations/states');
    telanganaStateId = statesRes.body.states[0].id;
    const districtsRes = await request(app).get(`/locations/states/${telanganaStateId}/districts`);
    districtIds = districtsRes.body.districts.map((d: { id: string }) => d.id);
  });

  afterAll(async () => {
    for (const key of createdObjectKeys) {
      await storage?.deleteObject(key).catch(() => undefined);
    }
    if (createdUserIds.length > 0) {
      await prisma.user.deleteMany({
        where: { id: { in: createdUserIds } },
      });
    }
    if (createdRecruitmentIds.length > 0) {
      await prisma.recruitment.deleteMany({
        where: { id: { in: createdRecruitmentIds } },
      });
    }
    await rabbitClient?.close();
    await prisma?.$disconnect();
  });

  describe('Authentication & Authorization', () => {
    it('registers a candidate with Argon2id hash, normalizes email, and hides passwordHash', async () => {
      const res = await request(app).post('/auth/register').send({
        email: `  ${candidateAEmail.toUpperCase()} `,
        mobile: candidateAMobile,
        password: 'CandidatePass#2026',
        fullName: 'Aarav Test',
      });

      expect(res.status).toBe(201);
      expect(res.body.user.email).toBe(candidateAEmail);
      expect(res.body.user.passwordHash).toBeUndefined();
      expect(res.body.user.role).toBe('CANDIDATE');
      createdUserIds.push(res.body.user.id);

      const dbUser = await prisma.user.findUnique({ where: { id: res.body.user.id } });
      expect(dbUser?.passwordHash).toMatch(/^\$argon2id\$/);
      expect(dbUser?.passwordHash).not.toBe('CandidatePass#2026');
    });

    it('rejects duplicate email and duplicate mobile registration', async () => {
      const dupEmail = await request(app).post('/auth/register').send({
        email: candidateAEmail,
        password: 'CandidatePass#2026',
      });
      expect(dupEmail.status).toBe(409);

      const dupMobile = await request(app).post('/auth/register').send({
        email: `other.${testRunTag}@example.com`,
        mobile: candidateAMobile,
        password: 'CandidatePass#2026',
      });
      expect(dupMobile.status).toBe(409);
    });

    it('logs in valid user, rejects wrong password, inactive user, and invalid JWT', async () => {
      const loginRes = await request(app).post('/auth/login').send({
        email: candidateAEmail,
        password: 'CandidatePass#2026',
      });
      expect(loginRes.status).toBe(200);
      expect(loginRes.body.accessToken).toBeTruthy();
      expect(loginRes.body.user.passwordHash).toBeUndefined();
      candidateAToken = loginRes.body.accessToken;

      const wrongPass = await request(app).post('/auth/login').send({
        email: candidateAEmail,
        password: 'IncorrectPassword',
      });
      expect(wrongPass.status).toBe(401);

      // Register & deactivate account
      const inactiveReg = await request(app).post('/auth/register').send({
        email: inactiveEmail,
        password: 'CandidatePass#2026',
      });
      createdUserIds.push(inactiveReg.body.user.id);
      await prisma.user.update({
        where: { id: inactiveReg.body.user.id },
        data: { isActive: false },
      });

      const inactiveLogin = await request(app).post('/auth/login').send({
        email: inactiveEmail,
        password: 'CandidatePass#2026',
      });
      expect(inactiveLogin.status).toBe(403);

      // Unauthenticated and invalid JWT checks
      const noAuth = await request(app).get('/candidates/me');
      expect(noAuth.status).toBe(401);

      const badJwt = await request(app)
        .get('/candidates/me')
        .set('Authorization', 'Bearer invalid.jwt.token');
      expect(badJwt.status).toBe(401);
    });
  });

  describe('Candidate Profile & Application Draft Lifecycle', () => {
    it('updates candidate profile and blocks forbidden role updates', async () => {
      const forbiddenUpdate = await request(app)
        .patch('/candidates/me')
        .set('Authorization', `Bearer ${candidateAToken}`)
        .send({
          fullName: 'Aarav Test',
          dateOfBirth: '1999-08-15',
          role: 'ADMIN',
        });
      expect(forbiddenUpdate.status).toBe(400);

      const invalidLocationUpdate = await request(app)
        .patch('/candidates/me')
        .set('Authorization', `Bearer ${candidateAToken}`)
        .send({
          fullName: 'Aarav Test',
          dateOfBirth: '1999-08-15',
          stateId: telanganaStateId,
          districtId: randomUUID(),
        });
      expect(invalidLocationUpdate.status).toBe(400);

      const okUpdate = await request(app)
        .patch('/candidates/me')
        .set('Authorization', `Bearer ${candidateAToken}`)
        .send({
          fullName: 'Aarav Test',
          dateOfBirth: '1999-08-15',
          gender: 'Male',
          address: '12 MG Road, Hyderabad',
          category: 'GENERAL',
          stateId: telanganaStateId,
          districtId: districtIds[0],
        });
      expect(okUpdate.status).toBe(200);
      expect(okUpdate.body.profile.fullName).toBe('Aarav Test');
      expect(okUpdate.body.profile.stateId).toBe(telanganaStateId);
      expect(okUpdate.body.profile.districtId).toBe(districtIds[0]);
    });

    it('creates a draft, prevents duplicate application, rejects invalid/duplicate districts, and updates draft preferences', async () => {
      const createRes = await request(app)
        .post('/applications')
        .set('Authorization', `Bearer ${candidateAToken}`)
        .send({ recruitmentId: openRecruitmentId });

      expect(createRes.status).toBe(201);
      expect(createRes.body.application.status).toBe('DRAFT');
      expect(createRes.body.application.referenceNumber).toBeNull();
      expect(createRes.body.application.submittedAt).toBeNull();
      candidateADraftId = createRes.body.application.id;

      // Duplicate application for same recruitment must be rejected
      const dupApp = await request(app)
        .post('/applications')
        .set('Authorization', `Bearer ${candidateAToken}`)
        .send({ recruitmentId: openRecruitmentId });
      expect(dupApp.status).toBe(409);

      // Invalid (unknown) district ID rejected
      const unknownDistrict = await request(app)
        .patch(`/applications/${candidateADraftId}`)
        .set('Authorization', `Bearer ${candidateAToken}`)
        .send({
          districtPreferences: [
            { districtId: randomUUID(), preferenceRank: 1 },
          ],
        });
      expect(unknownDistrict.status).toBe(400);

      // Duplicate district preferences rejected
      const invalidPrefs = await request(app)
        .patch(`/applications/${candidateADraftId}`)
        .set('Authorization', `Bearer ${candidateAToken}`)
        .send({
          districtPreferences: [
            { districtId: districtIds[1], preferenceRank: 1 },
            { districtId: districtIds[1], preferenceRank: 2 },
          ],
        });
      expect(invalidPrefs.status).toBe(400);

      // Valid draft update
      const updateRes = await request(app)
        .patch(`/applications/${candidateADraftId}`)
        .set('Authorization', `Bearer ${candidateAToken}`)
        .send({
          disabilityStatus: false,
          requiresScribe: false,
          districtPreferences: [
            { districtId: districtIds[1], preferenceRank: 1 },
            { districtId: districtIds[2], preferenceRank: 2 },
            { districtId: districtIds[3], preferenceRank: 3 },
          ],
        });
      expect(updateRes.status).toBe(200);
      expect(updateRes.body.application.districtPreferences).toHaveLength(3);
      expect(updateRes.body.application.districtPreferences[0].districtId).toBe(districtIds[1]);

      // Candidate can retrieve own applications
      const listRes = await request(app)
        .get('/applications')
        .set('Authorization', `Bearer ${candidateAToken}`);
      expect(listRes.status).toBe(200);
      expect(listRes.body.applications.some((a: { id: string }) => a.id === candidateADraftId)).toBe(
        true,
      );
    });
  });

  describe('MinIO Document Upload, Validation & Cross-Candidate Ownership', () => {
    it('rejects invalid MIME type and oversized files without storing DB metadata', async () => {
      const badMime = await request(app)
        .post(`/applications/${candidateADraftId}/documents`)
        .set('Authorization', `Bearer ${candidateAToken}`)
        .field('documentType', 'PHOTOGRAPH')
        .attach('file', Buffer.from('not-an-image'), {
          filename: 'script.txt',
          contentType: 'text/plain',
        });
      expect(badMime.status).toBe(400);

      const oversizedPhoto = Buffer.alloc(2 * 1024 * 1024 + 1024, 0xff);
      const tooLarge = await request(app)
        .post(`/applications/${candidateADraftId}/documents`)
        .set('Authorization', `Bearer ${candidateAToken}`)
        .field('documentType', 'PHOTOGRAPH')
        .attach('file', oversizedPhoto, {
          filename: 'big-photo.jpg',
          contentType: 'image/jpeg',
        });
      expect(tooLarge.status).toBe(413);

      const docs = await prisma.applicationDocument.findMany({
        where: { applicationId: candidateADraftId },
      });
      expect(docs).toHaveLength(0);
    });

    it('uploads photograph and identity proof to MinIO and allows authenticated download', async () => {
      const photoBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
      const photoRes = await request(app)
        .post(`/applications/${candidateADraftId}/documents`)
        .set('Authorization', `Bearer ${candidateAToken}`)
        .field('documentType', 'PHOTOGRAPH')
        .attach('file', photoBytes, {
          filename: '../../evil/photo.jpg',
          contentType: 'image/jpeg',
        });

      expect(photoRes.status).toBe(201);
      expect(photoRes.body.document.objectKey).toContain(`applications/${candidateADraftId}/photograph/`);
      expect(photoRes.body.document.objectKey).not.toContain('..');
      candidateAPhotoDocId = photoRes.body.document.id;
      createdObjectKeys.push(photoRes.body.document.objectKey);

      const idBytes = Buffer.from('%PDF-1.4\n%test-id-proof\n');
      const idRes = await request(app)
        .post(`/applications/${candidateADraftId}/documents`)
        .set('Authorization', `Bearer ${candidateAToken}`)
        .field('documentType', 'IDENTITY_PROOF')
        .attach('file', idBytes, {
          filename: 'id-card.pdf',
          contentType: 'application/pdf',
        });

      expect(idRes.status).toBe(201);
      createdObjectKeys.push(idRes.body.document.objectKey);

      const downloadRes = await request(app)
        .get(`/documents/${candidateAPhotoDocId}/download`)
        .set('Authorization', `Bearer ${candidateAToken}`);
      expect(downloadRes.status).toBe(200);
      expect(Buffer.compare(Buffer.from(downloadRes.body), photoBytes)).toBe(0);

      const unauthDownload = await request(app).get(
        `/documents/${candidateAPhotoDocId}/download`,
      );
      expect(unauthDownload.status).toBe(401);
    });

    it('enforces strict candidate ownership across profiles, applications, and documents', async () => {
      const regB = await request(app).post('/auth/register').send({
        email: candidateBEmail,
        password: 'CandidatePass#2026',
        fullName: 'Other Candidate',
      });
      createdUserIds.push(regB.body.user.id);

      const loginB = await request(app).post('/auth/login').send({
        email: candidateBEmail,
        password: 'CandidatePass#2026',
      });
      candidateBToken = loginB.body.accessToken;

      // Candidate B cannot see Candidate A's applications in /applications
      const listB = await request(app)
        .get('/applications')
        .set('Authorization', `Bearer ${candidateBToken}`);
      expect(listB.status).toBe(200);
      expect(listB.body.applications).toHaveLength(0);

      // Candidate B gets 403 on Candidate A's application and document
      const getAppB = await request(app)
        .get(`/applications/${candidateADraftId}`)
        .set('Authorization', `Bearer ${candidateBToken}`);
      expect(getAppB.status).toBe(403);

      const patchAppB = await request(app)
        .patch(`/applications/${candidateADraftId}`)
        .set('Authorization', `Bearer ${candidateBToken}`)
        .send({ disabilityStatus: true });
      expect(patchAppB.status).toBe(403);

      const getDocsB = await request(app)
        .get(`/applications/${candidateADraftId}/documents`)
        .set('Authorization', `Bearer ${candidateBToken}`);
      expect(getDocsB.status).toBe(403);

      const downloadB = await request(app)
        .get(`/documents/${candidateAPhotoDocId}/download`)
        .set('Authorization', `Bearer ${candidateBToken}`);
      expect(downloadB.status).toBe(403);

      // Candidate B profile returns only Candidate B's data
      const profileB = await request(app)
        .get('/candidates/me')
        .set('Authorization', `Bearer ${candidateBToken}`);
      expect(profileB.status).toBe(200);
      expect(profileB.body.account.email).toBe(candidateBEmail);
      expect(profileB.body.profile.fullName).toBe('Other Candidate');
    });
  });

  describe('Application Submission, Atomicity, and Transactional Outbox', () => {
    it('rejects submission of incomplete application and outside recruitment window without leaving outbox events', async () => {
      // Candidate B creates a draft for the expired-window recruitment
      const expiredDraftRes = await request(app)
        .post('/applications')
        .set('Authorization', `Bearer ${candidateBToken}`)
        .send({ recruitmentId: closedWindowRecruitmentId });
      expect(expiredDraftRes.status).toBe(201);
      const expiredDraftId = expiredDraftRes.body.application.id;

      const outboxBefore = await prisma.outboxEvent.count({
        where: { aggregateId: expiredDraftId },
      });
      expect(outboxBefore).toBe(0);

      const expiredSubmit = await request(app)
        .post(`/applications/${expiredDraftId}/submit`)
        .set('Authorization', `Bearer ${candidateBToken}`);
      expect(expiredSubmit.status).toBe(400);

      // Candidate B creates a draft for the open recruitment without profile DOB/preferences/docs
      const incompleteDraftRes = await request(app)
        .post('/applications')
        .set('Authorization', `Bearer ${candidateBToken}`)
        .send({ recruitmentId: openRecruitmentId });
      const incompleteDraftId = incompleteDraftRes.body.application.id;

      const incompleteSubmit = await request(app)
        .post(`/applications/${incompleteDraftId}/submit`)
        .set('Authorization', `Bearer ${candidateBToken}`);
      expect(incompleteSubmit.status).toBe(400);

      const outboxAfterFailed = await prisma.outboxEvent.count({
        where: { aggregateId: { in: [expiredDraftId, incompleteDraftId] } },
      });
      expect(outboxAfterFailed).toBe(0);
    });

    it('submits atomically with unique reference number, blocks subsequent edits, and publishes reliably with OutboxPublisher', async () => {
      const submitRes = await request(app)
        .post(`/applications/${candidateADraftId}/submit`)
        .set('Authorization', `Bearer ${candidateAToken}`);

      expect(submitRes.status).toBe(200);
      expect(submitRes.body.application.status).toBe(ApplicationStatus.SUBMITTED);
      expect(submitRes.body.application.referenceNumber).toMatch(/^PH-\d{4}-\d{6}$/);
      expect(submitRes.body.application.submittedAt).toBeTruthy();

      // Submitted application cannot be edited or receive documents
      const editAfterSubmit = await request(app)
        .patch(`/applications/${candidateADraftId}`)
        .set('Authorization', `Bearer ${candidateAToken}`)
        .send({ disabilityStatus: true });
      expect(editAfterSubmit.status).toBe(409);

      const uploadAfterSubmit = await request(app)
        .post(`/applications/${candidateADraftId}/documents`)
        .set('Authorization', `Bearer ${candidateAToken}`)
        .field('documentType', 'PHOTOGRAPH')
        .attach('file', Buffer.from([0xff, 0xd8, 0xff]), {
          filename: 'late.jpg',
          contentType: 'image/jpeg',
        });
      expect(uploadAfterSubmit.status).toBe(409);

      // Verify OutboxEvent was created atomically in PENDING state
      const outboxRow = await prisma.outboxEvent.findFirst({
        where: { aggregateId: candidateADraftId },
      });
      expect(outboxRow).not.toBeNull();
      expect(outboxRow?.status).toBe(OutboxStatus.PENDING);

      // Failing broker leaves OutboxEvent PENDING
      const failingPublisher = new OutboxPublisher({
        prisma,
        publishEvent: async () => {
          throw new Error('Simulated RabbitMQ outage');
        },
        logger,
      });
      const failResult = await failingPublisher.publishNextPendingEvent();
      expect(failResult).toBe(false);

      const stillPending = await prisma.outboxEvent.findUnique({
        where: { id: outboxRow!.id },
      });
      expect(stillPending?.status).toBe(OutboxStatus.PENDING);

      // Ensure no unrelated pre-existing PENDING outbox rows (e.g. from earlier scenario runs)
      // interfere with testing two concurrent publishers competing for this single event.
      await prisma.outboxEvent.updateMany({
        where: {
          status: OutboxStatus.PENDING,
          id: { not: outboxRow!.id },
        },
        data: { status: OutboxStatus.PUBLISHED, publishedAt: new Date() },
      });

      // Concurrent publishers must NOT publish the same pending event twice (FOR UPDATE SKIP LOCKED)
      const publishSpy = vi.fn(async (envelope, routingKey) => {
        await new Promise((r) => setTimeout(r, 100));
        await rabbitClient.publish(envelope, { exchange: 'parikshahub.events', routingKey });
      });

      const pub1 = new OutboxPublisher({ prisma, publishEvent: publishSpy, logger });
      const pub2 = new OutboxPublisher({ prisma, publishEvent: publishSpy, logger });

      const [r1, r2] = await Promise.all([
        pub1.publishNextPendingEvent(),
        pub2.publishNextPendingEvent(),
      ]);

      expect([r1, r2].filter(Boolean)).toHaveLength(1);
      expect(publishSpy).toHaveBeenCalledTimes(1);

      const publishedRow = await prisma.outboxEvent.findUnique({
        where: { id: outboxRow!.id },
      });
      expect(publishedRow?.status).toBe(OutboxStatus.PUBLISHED);
      expect(publishedRow?.publishedAt).not.toBeNull();

      // Verify a second candidate submitting generates a distinct unique reference number
      await request(app)
        .patch('/candidates/me')
        .set('Authorization', `Bearer ${candidateBToken}`)
        .send({
          fullName: 'Other Candidate',
          dateOfBirth: '1998-03-20',
        });

      const listB = await request(app)
        .get('/applications')
        .set('Authorization', `Bearer ${candidateBToken}`);
      const secondDraftId = listB.body.applications.find(
        (a: { recruitmentId: string }) => a.recruitmentId === openRecruitmentId,
      ).id;

      await request(app)
        .patch(`/applications/${secondDraftId}`)
        .set('Authorization', `Bearer ${candidateBToken}`)
        .send({
          districtPreferences: [
            { districtId: districtIds[4], preferenceRank: 1 },
            { districtId: districtIds[5], preferenceRank: 2 },
            { districtId: districtIds[6], preferenceRank: 3 },
          ],
        });

      const bPhoto = await request(app)
        .post(`/applications/${secondDraftId}/documents`)
        .set('Authorization', `Bearer ${candidateBToken}`)
        .field('documentType', 'PHOTOGRAPH')
        .attach('file', Buffer.from([0xff, 0xd8, 0xff, 0xe0]), {
          filename: 'b-photo.jpg',
          contentType: 'image/jpeg',
        });
      createdObjectKeys.push(bPhoto.body.document.objectKey);

      const bId = await request(app)
        .post(`/applications/${secondDraftId}/documents`)
        .set('Authorization', `Bearer ${candidateBToken}`)
        .field('documentType', 'IDENTITY_PROOF')
        .attach('file', Buffer.from('%PDF-1.4\n'), {
          filename: 'b-id.pdf',
          contentType: 'application/pdf',
        });
      createdObjectKeys.push(bId.body.document.objectKey);

      const secondSubmit = await request(app)
        .post(`/applications/${secondDraftId}/submit`)
        .set('Authorization', `Bearer ${candidateBToken}`);
      expect(secondSubmit.status).toBe(200);
      expect(secondSubmit.body.application.referenceNumber).toMatch(/^PH-\d{4}-\d{6}$/);
      expect(secondSubmit.body.application.referenceNumber).not.toBe(
        submitRes.body.application.referenceNumber,
      );
    });
  });
});
