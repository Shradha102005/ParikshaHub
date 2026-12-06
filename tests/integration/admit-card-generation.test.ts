import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import path from 'node:path';
import QRCode from 'qrcode';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkMinioConnectivity, checkRedisConnectivity, createLogger } from '@parikshahub/config';
import {
  EVENT_ROUTING_KEYS,
  EVENT_TYPES,
  createEventEnvelope,
  type AdmitCardGenerationRequestedV1Payload,
} from '@parikshahub/contracts';
import { RabbitMQClient } from '@parikshahub/messaging';
import { createApplicationApp } from '../../services/application-service/src/app.js';
import {
  checkDatabaseHealth as checkAppDbHealth,
  createPrismaClient as createAppPrismaClient,
} from '../../services/application-service/src/prisma.js';
import { MinioStorageService } from '../../services/application-service/src/storage/minio.js';
import {
  RecruitmentStatus,
  type PrismaClient as AppPrismaClient,
} from '../../services/application-service/generated/prisma/index.js';
import { createExaminationApp } from '../../services/examination-service/src/app.js';
import type {
  ApplicationServiceClient,
  MasterDistrictInfo,
  SubmittedApplicationSnapshot,
} from '../../services/examination-service/src/application-client.js';
import { ExamOutboxPublisher } from '../../services/examination-service/src/outbox/publisher.js';
import {
  checkDatabaseHealth as checkExamDbHealth,
  createPrismaClient as createExamPrismaClient,
} from '../../services/examination-service/src/prisma.js';
import { MinioAdmitCardStorage } from '../../services/examination-service/src/storage/minio.js';
import type { PrismaClient as ExamPrismaClient } from '../../services/examination-service/generated/prisma/index.js';

const APP_DATABASE_URL =
  process.env.APPLICATION_DATABASE_URL ??
  'postgresql://pariksha_admin:change_me_postgres_password@localhost:5432/application_db?schema=public';
const EXAM_DATABASE_URL =
  process.env.EXAMINATION_DATABASE_URL ??
  'postgresql://pariksha_admin:change_me_postgres_password@localhost:5432/examination_db?schema=public';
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
const ADMIN_SECRET =
  process.env.EXAMINATION_ADMIN_SECRET ??
  process.env.PAYMENT_ADMIN_SECRET ??
  'change_me_payment_admin_secret';

const TSX_CLI_PATH = path.resolve('node_modules/tsx/dist/cli.mjs');
const WORKER_ENTRY_PATH = path.resolve('workers/admit-card-worker/src/index.ts');

async function listenEphemeral(app: ReturnType<typeof createApplicationApp> | ReturnType<typeof createExaminationApp>): Promise<{ server: Server; url: string }> {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({ server, url: `http://127.0.0.1:${port}` });
    });
  });
}

async function pollUntil<T>(
  fn: () => Promise<T>,
  predicate: (value: T) => boolean,
  timeoutMs = 30000,
  intervalMs = 150,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (predicate(val)) {
      return val;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe('Block 3: Admit Card Generation & Scenario 4 Worker Failure/Recovery (integration)', () => {
  const logger = createLogger('admit-card-integration-test', 'error');
  const tag = randomUUID().slice(0, 8);
  const testExchange = `parikshahub.ac.test.${tag}`;
  const testQueue = `admit-card-worker.test.${tag}`;

  let appPrisma: AppPrismaClient;
  let examPrisma: ExamPrismaClient;
  let rabbitClient: RabbitMQClient;
  let appStorage: MinioStorageService;
  let examStorage: MinioAdmitCardStorage;
  let examOutboxPublisher: ExamOutboxPublisher;

  let appServer: Server;
  let examServer: Server;
  let appBaseUrl = '';
  let examBaseUrl = '';
  let samplePhotoPng: Buffer;

  const spawnedWorkers: ChildProcess[] = [];
  const createdUserIds: string[] = [];
  const createdRecruitmentIds: string[] = [];
  const createdObjectKeys: string[] = [];
  const createdCentreIds: string[] = [];
  const createdExamIds: string[] = [];
  const createdOutboxIds: string[] = [];

  let hydDistrictId = '';
  let rrdDistrictId = '';
  let wglDistrictId = '';

  function spawnAdmitCardWorker(extraEnv: Record<string, string> = {}): ChildProcess {
    const child = spawn(process.execPath, [TSX_CLI_PATH, WORKER_ENTRY_PATH], {
      env: {
        ...process.env,
        NODE_ENV: 'test',
        LOG_LEVEL: 'error',
        HEALTH_PORT: '0',
        REDIS_URL,
        RABBITMQ_URL,
        RABBITMQ_EXCHANGE: testExchange,
        ADMIT_CARD_QUEUE: testQueue,
        MINIO_ENDPOINT,
        MINIO_ACCESS_KEY,
        MINIO_SECRET_KEY,
        MINIO_BUCKET,
        APPLICATION_SERVICE_URL: appBaseUrl,
        EXAMINATION_SERVICE_URL: examBaseUrl,
        EXAMINATION_ADMIN_SECRET: ADMIN_SECRET,
        ADMIT_CARD_WORKER_PREFETCH: '1',
        ...extraEnv,
      },
      stdio: 'ignore',
    });
    spawnedWorkers.push(child);
    return child;
  }

  beforeAll(async () => {
    samplePhotoPng = await QRCode.toBuffer('VALID-CANDIDATE-PHOTO-PNG', {
      type: 'png',
      width: 60,
      margin: 1,
    });

    appPrisma = createAppPrismaClient(APP_DATABASE_URL);
    await appPrisma.$connect();

    examPrisma = createExamPrismaClient(EXAM_DATABASE_URL);
    await examPrisma.$connect();

    rabbitClient = new RabbitMQClient({
      url: RABBITMQ_URL,
      defaultExchange: testExchange,
      logger,
    });
    await rabbitClient.connect();

    appStorage = new MinioStorageService({
      endpoint: MINIO_ENDPOINT,
      accessKey: MINIO_ACCESS_KEY,
      secretKey: MINIO_SECRET_KEY,
      bucket: MINIO_BUCKET,
      logger,
    });
    await appStorage.ensureBucket();

    examStorage = new MinioAdmitCardStorage({
      endpoint: MINIO_ENDPOINT,
      accessKey: MINIO_ACCESS_KEY,
      secretKey: MINIO_SECRET_KEY,
      bucket: MINIO_BUCKET,
      logger,
    });
    await examStorage.ensureBucket();

    examOutboxPublisher = new ExamOutboxPublisher({
      prisma: examPrisma,
      publishEvent: (env, rk) =>
        rabbitClient.publish(env, { exchange: testExchange, routingKey: rk }),
      logger,
      pollIntervalMs: 250,
      batchSize: 25,
    });

    const appExpress = createApplicationApp({
      serviceName: 'application-service-ac-test',
      corsOrigin: '*',
      logger,
      checkDatabase: () => checkAppDbHealth(appPrisma),
      checkRabbitMQ: () => rabbitClient.checkHealth(),
      checkRedis: () => checkRedisConnectivity(REDIS_URL),
      checkMinio: () => appStorage.checkHealth(),
      publishEvent: (env, rk) =>
        rabbitClient.publish(env, { exchange: testExchange, routingKey: rk }),
      prisma: appPrisma,
      jwtSecret: JWT_SECRET,
      storage: appStorage,
      paymentAdminSecret: ADMIN_SECRET,
      enablePaymentSimulator: false,
    });
    const startedApp = await listenEphemeral(appExpress);
    appServer = startedApp.server;
    appBaseUrl = startedApp.url;

    const appClientForExam: ApplicationServiceClient = {
      async listActiveDistricts(): Promise<MasterDistrictInfo[]> {
        const res = await fetch(`${appBaseUrl}/locations/districts`);
        const body = (await res.json()) as { districts: MasterDistrictInfo[] };
        return body.districts;
      },
      async listSubmittedApplications(examId?: string): Promise<SubmittedApplicationSnapshot[]> {
        const qs = examId ? `?examId=${encodeURIComponent(examId)}` : '';
        const res = await fetch(`${appBaseUrl}/internal/applications/submitted${qs}`, {
          headers: { 'x-admin-secret': ADMIN_SECRET },
        });
        const body = (await res.json()) as { applications: SubmittedApplicationSnapshot[] };
        return body.applications;
      },
      async getSubmittedApplication(applicationId: string): Promise<SubmittedApplicationSnapshot | null> {
        const res = await fetch(
          `${appBaseUrl}/internal/applications/submitted?applicationId=${encodeURIComponent(applicationId)}`,
          { headers: { 'x-admin-secret': ADMIN_SECRET } },
        );
        const body = (await res.json()) as { applications: SubmittedApplicationSnapshot[] };
        return body.applications[0] ?? null;
      },
    };

    const examExpress = createExaminationApp({
      serviceName: 'examination-service-ac-test',
      corsOrigin: '*',
      logger,
      checkDatabase: () => checkExamDbHealth(examPrisma),
      checkRabbitMQ: () => rabbitClient.checkHealth(),
      checkRedis: () => checkRedisConnectivity(REDIS_URL),
      prisma: examPrisma,
      jwtSecret: JWT_SECRET,
      adminSecret: ADMIN_SECRET,
      applicationClient: appClientForExam,
      storage: examStorage,
      admitCardBucket: MINIO_BUCKET,
      onOutboxCreated: () => examOutboxPublisher.trigger(),
    });
    const startedExam = await listenEphemeral(examExpress);
    examServer = startedExam.server;
    examBaseUrl = startedExam.url;

    examOutboxPublisher.start();

    const distRes = await fetch(`${appBaseUrl}/locations/districts`);
    const distBody = (await distRes.json()) as { districts: Array<{ id: string; name: string }> };
    hydDistrictId = distBody.districts.find((d) => d.name === 'Hyderabad')!.id;
    rrdDistrictId = distBody.districts.find((d) => d.name === 'Rangareddy')!.id;
    wglDistrictId = distBody.districts.find((d) => d.name === 'Warangal')!.id;
  });

  afterAll(async () => {
    for (const child of spawnedWorkers) {
      if (child.exitCode === null && !child.killed) {
        child.kill('SIGKILL');
      }
    }
    await examOutboxPublisher?.stop();

    for (const examId of createdExamIds) {
      const jobs = await examPrisma.admitCardJob.findMany({
        where: { examId },
        select: { id: true },
      });
      const cards = await examPrisma.admitCard.findMany({
        where: { examId },
        select: { id: true, objectKey: true },
      });
      for (const c of cards) {
        await examStorage?.deleteObject(c.objectKey).catch(() => undefined);
      }
      const aggIds = [
        ...jobs.map((j) => j.id),
        ...cards.map((c) => c.id),
        ...createdOutboxIds,
      ];
      if (aggIds.length > 0) {
        await examPrisma.outboxEvent.deleteMany({
          where: { aggregateId: { in: aggIds } },
        });
      }
      await examPrisma.admitCard.deleteMany({ where: { examId } });
      await examPrisma.admitCardJob.deleteMany({ where: { examId } });
      await examPrisma.admitCardBatch.deleteMany({ where: { examId } });
      await examPrisma.allocationHistory.deleteMany({ where: { examId } });
      await examPrisma.cancelledExamCentre.deleteMany({ where: { examId } });
      await examPrisma.candidateAllocation.deleteMany({ where: { examId } });
      await examPrisma.allocationBatch.deleteMany({ where: { examId } });
      await examPrisma.examinationAllocationState.deleteMany({ where: { examId } });
      await examPrisma.submittedApplication.deleteMany({ where: { examId } });
      await examPrisma.examinationSchedule.deleteMany({ where: { examId } });
    }
    if (createdCentreIds.length > 0) {
      await examPrisma.examinationCentre.deleteMany({
        where: { id: { in: createdCentreIds } },
      });
    }
    for (const key of createdObjectKeys) {
      await appStorage?.deleteObject(key).catch(() => undefined);
    }
    if (createdUserIds.length > 0) {
      await appPrisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
    if (createdRecruitmentIds.length > 0) {
      await appPrisma.recruitment.deleteMany({ where: { id: { in: createdRecruitmentIds } } });
    }

    await new Promise<void>((resolve) => examServer?.close(() => resolve()) ?? resolve());
    await new Promise<void>((resolve) => appServer?.close(() => resolve()) ?? resolve());
    await rabbitClient?.close();
    await examPrisma?.$disconnect();
    await appPrisma?.$disconnect();
  });

  async function setupAllocatedExamWithCandidates(count: number, suffix: string) {
    const now = new Date();
    const rec = await appPrisma.recruitment.create({
      data: {
        title: `Admit Card Exam ${suffix} ${tag}`,
        description: 'Block 3 Admit Card Scenario 4 Test',
        totalVacancies: 100,
        applicationStartDate: new Date(now.getTime() - 86_400_000),
        applicationEndDate: new Date(now.getTime() + 86_400_000 * 30),
        examinationFee: 500,
        status: RecruitmentStatus.OPEN,
      },
    });
    createdRecruitmentIds.push(rec.id);
    createdExamIds.push(rec.id);
    const examId = rec.id;

    const schedRes = await request(examBaseUrl)
      .put(`/examinations/${examId}/schedule`)
      .set('x-admin-secret', ADMIN_SECRET)
      .send({
        examDate: '2026-10-18',
        shift: 'Morning (09:30 AM - 12:30 PM)',
      });
    expect(schedRes.status).toBe(200);

    const centreRes = await request(examBaseUrl)
      .post('/centres')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({
        centreName: `Hyderabad Admit Centre ${suffix}`,
        centreCode: `HYD-AC-${tag.toUpperCase()}-${suffix}`,
        districtId: hydDistrictId,
        fullAddress: 'Barkatpura Examination Complex, Hyderabad, Telangana',
        totalSeatCapacity: count + 2,
        accessibilityFacilities: {
          wheelchairAccess: true,
          groundFloorAvailable: true,
          scribeRoomSupport: true,
        },
      });
    expect(centreRes.status).toBe(201);
    const centreId = centreRes.body.centre.id as string;
    createdCentreIds.push(centreId);

    const candidates: Array<{
      label: string;
      fullName: string;
      userId: string;
      candidateId: string;
      token: string;
      applicationId: string;
      referenceNumber: string;
    }> = [];

    for (let i = 1; i <= count; i += 1) {
      const label = `${suffix}-c${i}`;
      const fullName = `Scenario Four Candidate ${i}`;
      const email = `ac.${label}.${tag}@example.com`;
      const reg = await request(appBaseUrl).post('/auth/register').send({
        email,
        password: 'CandidatePass#2026',
        fullName,
      });
      expect(reg.status).toBe(201);
      createdUserIds.push(reg.body.user.id);

      const login = await request(appBaseUrl).post('/auth/login').send({
        email,
        password: 'CandidatePass#2026',
      });
      const token = login.body.accessToken as string;

      await request(appBaseUrl)
        .patch('/candidates/me')
        .set('Authorization', `Bearer ${token}`)
        .send({ fullName, dateOfBirth: '1999-07-22', category: 'OBC' });

      const draft = await request(appBaseUrl)
        .post('/applications')
        .set('Authorization', `Bearer ${token}`)
        .send({
          recruitmentId: examId,
          districtPreferences: [
            { districtId: hydDistrictId, preferenceRank: 1 },
            { districtId: rrdDistrictId, preferenceRank: 2 },
            { districtId: wglDistrictId, preferenceRank: 3 },
          ],
        });
      const applicationId = draft.body.application.id as string;

      const photo = await request(appBaseUrl)
        .post(`/applications/${applicationId}/documents`)
        .set('Authorization', `Bearer ${token}`)
        .field('documentType', 'PHOTOGRAPH')
        .attach('file', samplePhotoPng, {
          filename: `photo-${i}.png`,
          contentType: 'image/png',
        });
      expect(photo.status).toBe(201);
      createdObjectKeys.push(photo.body.document.objectKey);

      const idDoc = await request(appBaseUrl)
        .post(`/applications/${applicationId}/documents`)
        .set('Authorization', `Bearer ${token}`)
        .field('documentType', 'IDENTITY_PROOF')
        .attach('file', Buffer.from('%PDF-1.4\n'), {
          filename: `id-${i}.pdf`,
          contentType: 'application/pdf',
        });
      expect(idDoc.status).toBe(201);
      createdObjectKeys.push(idDoc.body.document.objectKey);

      const submit = await request(appBaseUrl)
        .post(`/applications/${applicationId}/submit`)
        .set('Authorization', `Bearer ${token}`);
      expect(submit.status).toBe(200);

      candidates.push({
        label,
        fullName,
        userId: reg.body.user.id,
        candidateId: reg.body.profile.id,
        token,
        applicationId,
        referenceNumber: submit.body.application.referenceNumber,
      });
    }

    const allocRun = await request(examBaseUrl)
      .post('/allocations/run')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ examId });
    expect(allocRun.status).toBe(200);
    expect(allocRun.body.allocatedCount).toBe(count);

    return { examId, centreId, candidates };
  }

  it('Scenario 4: completes admit card batch reliably across SIGKILL worker crash, restart recovery, duplicate delivery, and PDF/QR verification', async () => {
    const { examId, centreId, candidates } = await setupAllocatedExamWithCandidates(6, 'S4');

    // Trigger generation -> returns promptly with 202 Accepted
    const genRes = await request(examBaseUrl)
      .post('/admit-cards/generate')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ examId });
    expect(genRes.status).toBe(202);
    expect(genRes.body.jobsCreated).toBe(6);
    const batchId = genRes.body.batch.id as string;

    // Duplicate trigger while batch is queued/processing returns idempotently without creating duplicate jobs
    const dupTrigger = await request(examBaseUrl)
      .post('/admit-cards/generate')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ examId });
    expect(dupTrigger.status).toBe(200);
    expect(dupTrigger.body.idempotentReplay).toBe(true);
    expect(dupTrigger.body.jobsCreated).toBe(0);

    // Ensure outbox flushed the 6 jobs into testQueue
    await examOutboxPublisher.flushPending();

    // Start Worker 1 with deliberate per-job delay so we can SIGKILL it halfway through the batch!
    const worker1 = spawnAdmitCardWorker({ ADMIT_CARD_JOB_DELAY_MS: '450' });

    const midState = await pollUntil(
      async () => {
        const res = await request(examBaseUrl)
          .get(`/admit-cards/batches/${batchId}`)
          .set('x-admin-secret', ADMIN_SECRET);
        return res.body as {
          batch: { status: string; completedJobs: number; totalJobs: number };
        };
      },
      (data) => data.batch.completedJobs >= 2,
      25000,
      100,
    );

    // Terminate Worker 1 abruptly mid-batch!
    worker1.kill('SIGKILL');
    await new Promise<void>((resolve) => {
      if (worker1.exitCode !== null) {
        resolve();
        return;
      }
      worker1.once('exit', () => resolve());
    });

    const partialCheck = await request(examBaseUrl)
      .get(`/admit-cards/batches/${batchId}`)
      .set('x-admin-secret', ADMIN_SECRET);
    expect(partialCheck.body.batch.completedJobs).toBeGreaterThanOrEqual(2);
    expect(partialCheck.body.batch.completedJobs).toBeLessThan(6);

    // Start Worker 2 (recovery + RabbitMQ redelivery resumes incomplete jobs without duplicating completed ones)
    const worker2 = spawnAdmitCardWorker({ ADMIT_CARD_JOB_DELAY_MS: '50' });

    const finalState = await pollUntil(
      async () => {
        const res = await request(examBaseUrl)
          .get(`/admit-cards/batches/${batchId}`)
          .set('x-admin-secret', ADMIN_SECRET);
        return res.body as {
          batch: { status: string; completedJobs: number; failedJobs: number; totalJobs: number };
          jobs: Array<{ id: string; applicationId: string; status: string; admitCardNumber: string | null }>;
        };
      },
      (data) => data.batch.status === 'COMPLETED',
      30000,
      150,
    );

    expect(finalState.batch.totalJobs).toBe(6);
    expect(finalState.batch.completedJobs).toBe(6);
    expect(finalState.batch.failedJobs).toBe(0);

    // Verify exactly 6 logical AdmitCard records in DB (no missing, no duplicates)
    const dbCards = await examPrisma.admitCard.findMany({ where: { examId } });
    expect(dbCards).toHaveLength(6);

    // Verify duplicate job delivery (re-publishing an already completed job) does NOT create duplicates or mutate checksum/admitCardNumber
    const firstJob = finalState.jobs[0];
    const cardBeforeDup = dbCards.find((c) => c.applicationId === firstJob.applicationId)!;
    const dupEvent = createEventEnvelope<AdmitCardGenerationRequestedV1Payload>({
      eventType: EVENT_TYPES.ADMIT_CARD_GENERATION_REQUESTED,
      eventVersion: 'v1',
      payload: {
        jobId: firstJob.id,
        batchId,
        examId,
        applicationId: firstJob.applicationId,
        candidateId: cardBeforeDup.candidateId,
        requestedAt: new Date().toISOString(),
      },
    });
    await rabbitClient.publish(dupEvent, {
      exchange: testExchange,
      routingKey: EVENT_ROUTING_KEYS.ADMIT_CARD_GENERATION_REQUESTED_V1,
    });
    await new Promise((r) => setTimeout(r, 400));

    const dbCardsAfterDup = await examPrisma.admitCard.findMany({ where: { examId } });
    expect(dbCardsAfterDup).toHaveLength(6);
    const cardAfterDup = dbCardsAfterDup.find((c) => c.applicationId === firstJob.applicationId)!;
    expect(cardAfterDup.id).toBe(cardBeforeDup.id);
    expect(cardAfterDup.checksumSha256).toBe(cardBeforeDup.checksumSha256);

    // Verify candidate download, PDF content (candidate, centre, shift, photo, QR), and ownership guard
    const cand0 = candidates[0];
    const cand1 = candidates[1];

    const forbiddenDownload = await request(examBaseUrl)
      .get(`/admit-cards/application/${cand0.applicationId}/download`)
      .set('Authorization', `Bearer ${cand1.token}`);
    expect(forbiddenDownload.status).toBe(403);

    const forbiddenStatus = await request(examBaseUrl)
      .get(`/admit-cards/application/${cand0.applicationId}`)
      .set('Authorization', `Bearer ${cand1.token}`);
    expect(forbiddenStatus.status).toBe(403);

    const statusRes = await request(examBaseUrl)
      .get(`/admit-cards/application/${cand0.applicationId}`)
      .set('Authorization', `Bearer ${cand0.token}`);
    expect(statusRes.status).toBe(200);
    expect(statusRes.body.status).toBe('READY');
    expect(statusRes.body.admitCard.admitCardNumber).toBe(`AC-${cand0.referenceNumber}`);
    expect(statusRes.body.admitCard.bucket).toBeUndefined();
    expect(statusRes.body.admitCard.objectKey).toBeUndefined();

    const downloadRes = await request(examBaseUrl)
      .get(`/admit-cards/application/${cand0.applicationId}/download`)
      .set('Authorization', `Bearer ${cand0.token}`)
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(downloadRes.status).toBe(200);
    expect(downloadRes.headers['content-type']).toContain('application/pdf');
    const rawPdf = (downloadRes.body as Buffer).toString('latin1');
    const hexDecoded = Array.from(rawPdf.matchAll(/<([0-9a-fA-F]+)>/g))
      .map((m) => (m[1].length % 2 === 0 ? Buffer.from(m[1], 'hex').toString('utf8') : ''))
      .join('');
    const pdfText = `${rawPdf}\n${hexDecoded}`;
    expect(rawPdf.startsWith('%PDF-')).toBe(true);
    expect(pdfText).toContain(cand0.fullName);
    expect(pdfText).toContain(cand0.referenceNumber);
    expect(pdfText).toContain(`AC-${cand0.referenceNumber}`);
    expect(pdfText).toContain('Hyderabad Admit Centre S4');
    expect(pdfText).toContain('2026-10-18');
    expect(pdfText).toContain('Morning (09:30 AM - 12:30 PM)');
    expect(pdfText).toContain('Candidate Photograph');
    expect((rawPdf.match(/\/Subtype \/Image/g) ?? []).length).toBeGreaterThanOrEqual(2);

    // Verify AdmitCardGenerated.v1 outbox events were created and published cleanly
    const generatedOutboxCount = await examPrisma.outboxEvent.count({
      where: {
        aggregateId: { in: dbCards.map((c) => c.id) },
        eventType: EVENT_ROUTING_KEYS.ADMIT_CARD_GENERATED_V1,
        status: 'PUBLISHED',
      },
    });
    expect(generatedOutboxCount).toBe(6);

    worker2.kill('SIGTERM');

    // Verify failure tracking endpoint when a job fails non-retryably
    const failBatchRes = await setupAllocatedExamWithCandidates(1, 'FAIL');
    const failGenRes = await request(examBaseUrl)
      .post('/admit-cards/generate')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ examId: failBatchRes.examId });
    expect(failGenRes.status).toBe(202);
    const failBatchId = failGenRes.body.batch.id as string;

    const failBatchDetail = await request(examBaseUrl)
      .get(`/admit-cards/batches/${failBatchId}`)
      .set('x-admin-secret', ADMIN_SECRET);
    const targetFailJobId = failBatchDetail.body.jobs[0].id as string;

    await request(examBaseUrl)
      .post(`/internal/admit-cards/jobs/${targetFailJobId}/claim`)
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ workerId: 'test-fail-worker', redelivered: false });
    await request(examBaseUrl)
      .post(`/internal/admit-cards/jobs/${targetFailJobId}/fail`)
      .set('x-admin-secret', ADMIN_SECRET)
      .send({
        error: 'Simulated non-retryable failure for admin inspection',
        retryable: false,
        workerId: 'test-fail-worker',
      });

    const failuresRes = await request(examBaseUrl)
      .get(`/admit-cards/failures?batchId=${failBatchId}`)
      .set('x-admin-secret', ADMIN_SECRET);
    expect(failuresRes.status).toBe(200);
    expect(failuresRes.body.failures).toHaveLength(1);
    expect(failuresRes.body.failures[0].lastError).toBe(
      'Simulated non-retryable failure for admin inspection',
    );

    // Verify stale admit card invalidation when a centre is cancelled after generation
    const cancelRes = await request(examBaseUrl)
      .post(`/allocations/centres/${centreId}/cancel`)
      .set('x-admin-secret', ADMIN_SECRET)
      .send({
        examId,
        reason: 'Centre maintenance scheduled after generation',
      });
    expect(cancelRes.status).toBe(200);
    expect(cancelRes.body.lifecycleStatus).toBe('REALLOCATION_REQUIRED');

    const invalidatedStatus = await request(examBaseUrl)
      .get(`/admit-cards/application/${cand0.applicationId}`)
      .set('Authorization', `Bearer ${cand0.token}`);
    expect(invalidatedStatus.status).toBe(200);
    expect(invalidatedStatus.body.status).toBe('INVALIDATED');
    expect(invalidatedStatus.body.admitCard).toBeNull();
    expect(invalidatedStatus.body.invalidationReason).toContain(
      'Centre maintenance scheduled after generation',
    );

    const invalidatedDownload = await request(examBaseUrl)
      .get(`/admit-cards/application/${cand0.applicationId}/download`)
      .set('Authorization', `Bearer ${cand0.token}`);
    expect(invalidatedDownload.status).toBe(409);

    // Clean up centres active flag
    await request(examBaseUrl)
      .patch(`/centres/${centreId}`)
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ isActive: false });
    await request(examBaseUrl)
      .patch(`/centres/${failBatchRes.centreId}`)
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ isActive: false });
  });
});
