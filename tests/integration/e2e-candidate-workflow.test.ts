import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import path from 'node:path';
import QRCode from 'qrcode';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkMinioConnectivity, checkRedisConnectivity, createLogger } from '@parikshahub/config';
import { RabbitMQClient } from '@parikshahub/messaging';
import { createApplicationApp } from '../../services/application-service/src/app.js';
import { OutboxPublisher as AppOutboxPublisher } from '../../services/application-service/src/outbox/publisher.js';
import {
  checkDatabaseHealth as checkAppDbHealth,
  createPrismaClient as createAppPrismaClient,
} from '../../services/application-service/src/prisma.js';
import { MinioStorageService } from '../../services/application-service/src/storage/minio.js';
import type { PrismaClient as AppPrismaClient } from '../../services/application-service/generated/prisma/index.js';
import { createExaminationApp } from '../../services/examination-service/src/app.js';
import type {
  ApplicationServiceClient,
  MasterDistrictInfo,
  SubmittedApplicationSnapshot,
} from '../../services/examination-service/src/application-client.js';
import { startExaminationEventConsumers } from '../../services/examination-service/src/consumer.js';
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

async function listenEphemeral(
  app: ReturnType<typeof createApplicationApp> | ReturnType<typeof createExaminationApp>,
): Promise<{ server: Server; url: string }> {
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

describe('ParikshaHub Genuine End-to-End Candidate & Test-Data Isolation Workflow', () => {
  const logger = createLogger('e2e-candidate-workflow-test', 'error');
  const testRunId = randomUUID().slice(0, 8);
  const testExchange = `parikshahub.e2e.test.${testRunId}`;
  const workerQueue = `admit-card-worker.e2e.test.${testRunId}`;
  const appSubmittedQueue = `examination-service.e2e-apps.${testRunId}`;
  const paymentQueue = `examination-service.e2e-payments.${testRunId}`;

  let appPrisma: AppPrismaClient;
  let examPrisma: ExamPrismaClient;
  let rabbitClient: RabbitMQClient;
  let appStorage: MinioStorageService;
  let examStorage: MinioAdmitCardStorage;
  let appOutboxPublisher: AppOutboxPublisher;
  let examOutboxPublisher: ExamOutboxPublisher;
  let appServer: Server;
  let examServer: Server;
  let appBaseUrl: string;
  let examBaseUrl: string;

  let hydDistrictId: string;
  let rrdDistrictId: string;
  let wglDistrictId: string;

  const createdExamIds: string[] = [];
  const createdCentreIds: string[] = [];
  const deactivatedPreExistingCentreIds: string[] = [];
  const createdUserIds: string[] = [];
  const createdCandidateIds: string[] = [];
  const createdAppIds: string[] = [];
  const createdObjectKeys: string[] = [];
  const spawnedWorkers: ChildProcess[] = [];

  beforeAll(async () => {
    appPrisma = createAppPrismaClient(APP_DATABASE_URL);
    examPrisma = createExamPrismaClient(EXAM_DATABASE_URL);
    await appPrisma.$connect();
    await examPrisma.$connect();

    const [appDbOk, examDbOk, redisOk, minioOk] = await Promise.all([
      checkAppDbHealth(appPrisma),
      checkExamDbHealth(examPrisma),
      checkRedisConnectivity(REDIS_URL),
      checkMinioConnectivity(MINIO_ENDPOINT),
    ]);
    if (!appDbOk || !examDbOk || !redisOk || !minioOk) {
      throw new Error('Prerequisite infrastructure must be running before integration tests');
    }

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

    appOutboxPublisher = new AppOutboxPublisher({
      prisma: appPrisma,
      publishEvent: (env, rk) =>
        rabbitClient.publish(env, { exchange: testExchange, routingKey: rk }),
      logger,
      pollIntervalMs: 200,
      batchSize: 25,
    });

    examOutboxPublisher = new ExamOutboxPublisher({
      prisma: examPrisma,
      publishEvent: (env, rk) =>
        rabbitClient.publish(env, { exchange: testExchange, routingKey: rk }),
      logger,
      pollIntervalMs: 200,
      batchSize: 25,
    });

    const appExpress = createApplicationApp({
      serviceName: 'application-service-e2e-test',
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
      onApplicationSubmitted: () => appOutboxPublisher.trigger(),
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
      async getSubmittedApplication(
        applicationId: string,
      ): Promise<SubmittedApplicationSnapshot | null> {
        const res = await fetch(
          `${appBaseUrl}/internal/applications/submitted?applicationId=${encodeURIComponent(applicationId)}`,
          { headers: { 'x-admin-secret': ADMIN_SECRET } },
        );
        const body = (await res.json()) as { applications: SubmittedApplicationSnapshot[] };
        return body.applications[0] ?? null;
      },
    };

    await startExaminationEventConsumers(
      rabbitClient,
      {
        queue: appSubmittedQueue,
        paymentQueue,
        exchange: testExchange,
      },
      logger,
      examPrisma,
      appClientForExam,
    );

    const examExpress = createExaminationApp({
      serviceName: 'examination-service-e2e-test',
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

    appOutboxPublisher.start();
    examOutboxPublisher.start();

    const distRes = await fetch(`${appBaseUrl}/locations/districts`);
    const distBody = (await distRes.json()) as { districts: Array<{ id: string; name: string }> };
    hydDistrictId = distBody.districts.find((d) => d.name === 'Hyderabad')!.id;
    rrdDistrictId = distBody.districts.find((d) => d.name === 'Rangareddy')!.id;
    wglDistrictId = distBody.districts.find((d) => d.name === 'Warangal')!.id;

    // Preserve pre-existing active non-test centres (e.g. seeded simulation centres) while
    // temporarily deactivating them so the single-seat overflow assertion below stays isolated.
    const preExistingActive = await examPrisma.examinationCentre.findMany({
      where: {
        isTestData: false,
        isActive: true,
        districtId: { in: [hydDistrictId, rrdDistrictId, wglDistrictId] },
      },
      select: { id: true },
    });
    if (preExistingActive.length > 0) {
      for (const row of preExistingActive) {
        deactivatedPreExistingCentreIds.push(row.id);
      }
      await examPrisma.examinationCentre.updateMany({
        where: { id: { in: deactivatedPreExistingCentreIds } },
        data: { isActive: false },
      });
    }
  });

  afterAll(async () => {
    for (const child of spawnedWorkers) {
      if (child.exitCode === null && !child.killed) {
        child.kill('SIGKILL');
      }
    }
    await appOutboxPublisher?.stop();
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
      const aggIds = [...jobs.map((j) => j.id), ...cards.map((c) => c.id)];
      if (aggIds.length > 0) {
        await examPrisma.outboxEvent.deleteMany({ where: { aggregateId: { in: aggIds } } });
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
    if (deactivatedPreExistingCentreIds.length > 0) {
      await examPrisma.examinationCentre.updateMany({
        where: { id: { in: deactivatedPreExistingCentreIds } },
        data: { isActive: true },
      });
    }

    for (const key of createdObjectKeys) {
      await appStorage?.deleteObject(key).catch(() => undefined);
    }
    if (createdAppIds.length > 0) {
      await appPrisma.outboxEvent.deleteMany({ where: { aggregateId: { in: createdAppIds } } });
      await appPrisma.feeWaiver.deleteMany({ where: { applicationId: { in: createdAppIds } } });
      await appPrisma.payment.deleteMany({ where: { applicationId: { in: createdAppIds } } });
      await appPrisma.applicationDocument.deleteMany({
        where: { applicationId: { in: createdAppIds } },
      });
      await appPrisma.applicationDistrictPreference.deleteMany({
        where: { applicationId: { in: createdAppIds } },
      });
      await appPrisma.application.deleteMany({ where: { id: { in: createdAppIds } } });
    }
    if (createdCandidateIds.length > 0) {
      await appPrisma.candidateProfile.deleteMany({
        where: { id: { in: createdCandidateIds } },
      });
    }
    if (createdUserIds.length > 0) {
      await appPrisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
    if (createdExamIds.length > 0) {
      await appPrisma.recruitment.deleteMany({ where: { id: { in: createdExamIds } } });
    }

    await new Promise<void>((resolve) => appServer?.close(() => resolve()));
    await new Promise<void>((resolve) => examServer?.close(() => resolve()));
    await rabbitClient?.close();
    await appPrisma?.$disconnect();
    await examPrisma?.$disconnect();
  });

  function spawnAdmitCardWorker(): ChildProcess {
    const child = spawn(process.execPath, [TSX_CLI_PATH, WORKER_ENTRY_PATH], {
      env: {
        ...process.env,
        NODE_ENV: 'test',
        LOG_LEVEL: 'error',
        HEALTH_PORT: '0',
        REDIS_URL,
        RABBITMQ_URL,
        RABBITMQ_EXCHANGE: testExchange,
        ADMIT_CARD_QUEUE: workerQueue,
        MINIO_ENDPOINT,
        MINIO_ACCESS_KEY,
        MINIO_SECRET_KEY,
        MINIO_BUCKET,
        APPLICATION_SERVICE_URL: appBaseUrl,
        EXAMINATION_SERVICE_URL: examBaseUrl,
        EXAMINATION_ADMIN_SECRET: ADMIN_SECRET,
        ADMIT_CARD_WORKER_PREFETCH: '1',
      },
      stdio: 'ignore',
    });
    spawnedWorkers.push(child);
    return child;
  }

  async function registerAndSubmitCandidate(params: {
    recruitmentId: string;
    label: string;
    fullName: string;
    dob: string;
    prefs: [string, string, string];
  }) {
    const email = `e2e.${params.label}.${testRunId}@example.com`;
    const password = 'CandidatePass#2026';

    const reg = await request(appBaseUrl)
      .post('/auth/register')
      .send({ email, password, fullName: params.fullName });
    expect(reg.status).toBe(201);
    createdUserIds.push(reg.body.user.id);

    const login = await request(appBaseUrl).post('/auth/login').send({ email, password });
    expect(login.status).toBe(200);
    const token = login.body.accessToken as string;

    const prof = await request(appBaseUrl)
      .patch('/candidates/me')
      .set('Authorization', `Bearer ${token}`)
      .send({ fullName: params.fullName, dateOfBirth: params.dob });
    expect(prof.status).toBe(200);
    createdCandidateIds.push(prof.body.profile.id);

    const draft = await request(appBaseUrl)
      .post('/applications')
      .set('Authorization', `Bearer ${token}`)
      .send({
        recruitmentId: params.recruitmentId,
        districtPreferences: [
          { districtId: params.prefs[0], preferenceRank: 1 },
          { districtId: params.prefs[1], preferenceRank: 2 },
          { districtId: params.prefs[2], preferenceRank: 3 },
        ],
      });
    expect(draft.status).toBe(201);
    const applicationId = draft.body.application.id as string;
    createdAppIds.push(applicationId);

    const pngBuf = await QRCode.toBuffer(`E2E-PHOTO-${params.label}-${testRunId}`, {
      type: 'png',
      width: 64,
    });
    const photoRes = await request(appBaseUrl)
      .post(`/applications/${applicationId}/documents`)
      .set('Authorization', `Bearer ${token}`)
      .field('documentType', 'PHOTOGRAPH')
      .attach('file', pngBuf, { filename: `${params.label}-photo.png`, contentType: 'image/png' });
    expect(photoRes.status).toBe(201);
    createdObjectKeys.push(photoRes.body.document.objectKey);

    const idRes = await request(appBaseUrl)
      .post(`/applications/${applicationId}/documents`)
      .set('Authorization', `Bearer ${token}`)
      .field('documentType', 'IDENTITY_PROOF')
      .attach('file', pngBuf, { filename: `${params.label}-id.png`, contentType: 'image/png' });
    expect(idRes.status).toBe(201);
    createdObjectKeys.push(idRes.body.document.objectKey);

    const submit = await request(appBaseUrl)
      .post(`/applications/${applicationId}/submit`)
      .set('Authorization', `Bearer ${token}`);
    expect(submit.status).toBe(200);

    return {
      userId: reg.body.user.id as string,
      candidateId: prof.body.profile.id as string,
      token,
      applicationId,
      referenceNumber: submit.body.application.referenceNumber as string,
    };
  }

  it('isolates test data and runs the complete genuine candidate end-to-end flow', async () => {
    // 1. Create one genuine recruitment and one test-data scenario recruitment
    const genuineRecRes = await request(appBaseUrl)
      .post('/internal/recruitments')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({
        title: `Genuine State Recruitment ${testRunId}`,
        description: 'Official State Services Recruitment',
        totalVacancies: 25,
        examinationFee: 500,
        status: 'OPEN',
        isTestData: false,
      });
    expect(genuineRecRes.status).toBe(201);
    const genuineExamId = genuineRecRes.body.recruitment.id as string;
    createdExamIds.push(genuineExamId);

    const testRecRes = await request(appBaseUrl)
      .post('/internal/recruitments')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({
        title: `Scenario E2E Hidden Recruitment ${testRunId}`,
        description: 'Hidden scenario test recruitment',
        totalVacancies: 10,
        examinationFee: 500,
        status: 'OPEN',
        isTestData: true,
      });
    expect(testRecRes.status).toBe(201);
    const hiddenExamId = testRecRes.body.recruitment.id as string;
    createdExamIds.push(hiddenExamId);

    // Candidate-facing GET /recruitments & GET /recruitments/:id hide isTestData recruitments
    const publicRecList = await request(appBaseUrl).get('/recruitments');
    expect(publicRecList.status).toBe(200);
    const listedIds = (publicRecList.body.recruitments as Array<{ id: string }>).map((r) => r.id);
    expect(listedIds).toContain(genuineExamId);
    expect(listedIds).not.toContain(hiddenExamId);

    const hiddenDetail = await request(appBaseUrl).get(`/recruitments/${hiddenExamId}`);
    expect(hiddenDetail.status).toBe(404);

    // 2. Create one genuine Telangana centre (cap 1) and one isolated test-data centre (cap 10)
    const genuineCentreRes = await request(examBaseUrl)
      .post('/centres')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({
        centreName: `Osmania Genuine Centre ${testRunId}`,
        centreCode: `HYD-E2E-${testRunId.toUpperCase()}`,
        districtId: hydDistrictId,
        fullAddress: 'Osmania Campus, Hyderabad, Telangana',
        totalSeatCapacity: 1,
        isTestData: false,
      });
    expect(genuineCentreRes.status).toBe(201);
    const genuineCentreId = genuineCentreRes.body.centre.id as string;
    createdCentreIds.push(genuineCentreId);

    const testCentreRes = await request(examBaseUrl)
      .post('/centres')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({
        centreName: `Scenario Hidden Centre ${testRunId}`,
        centreCode: `HYD-SC-E2E-${testRunId.toUpperCase()}`,
        districtId: hydDistrictId,
        fullAddress: 'Test Centre Address, Hyderabad',
        totalSeatCapacity: 10,
        isTestData: true,
      });
    expect(testCentreRes.status).toBe(201);
    const hiddenCentreId = testCentreRes.body.centre.id as string;
    createdCentreIds.push(hiddenCentreId);

    const publicCentres = await request(examBaseUrl).get('/centres');
    expect(publicCentres.status).toBe(200);
    const publicCentreIds = (publicCentres.body.centres as Array<{ id: string }>).map((c) => c.id);
    expect(publicCentreIds).toContain(genuineCentreId);
    expect(publicCentreIds).not.toContain(hiddenCentreId);

    // 3. Configure exam schedule
    const scheduleRes = await request(examBaseUrl)
      .put(`/examinations/${genuineExamId}/schedule`)
      .set('x-admin-secret', ADMIN_SECRET)
      .send({
        examDate: '2026-12-20',
        shift: 'Forenoon (09:30 AM - 12:30 PM)',
      });
    expect(scheduleRes.status).toBe(200);

    // 4. Register & submit two genuine candidates sequentially (CandA submitted first -> gets 1 genuine seat; CandB -> unallocated)
    const candA = await registerAndSubmitCandidate({
      recruitmentId: genuineExamId,
      label: 'canda',
      fullName: 'Aarav Rao E2E',
      dob: '1997-04-12',
      prefs: [hydDistrictId, rrdDistrictId, wglDistrictId],
    });
    const candB = await registerAndSubmitCandidate({
      recruitmentId: genuineExamId,
      label: 'candb',
      fullName: 'Bhavana Reddy E2E',
      dob: '1998-06-19',
      prefs: [hydDistrictId, rrdDistrictId, wglDistrictId],
    });

    // Apply fee waiver for CandA and confirm PaymentWaived.v1 syncs to examination-service
    const waiverRes = await request(appBaseUrl)
      .post(`/applications/${candA.applicationId}/fee-waiver`)
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ reason: 'Eligible fee exemption verified for E2E test', eligibilityStatus: 'ELIGIBLE' });
    expect(waiverRes.status).toBe(201);

    await pollUntil(
      () =>
        examPrisma.submittedApplication.findUnique({
          where: { applicationId: candA.applicationId },
        }),
      (row) => Boolean(row && row.paymentSettled && row.paymentStatus === 'WAIVED'),
    );

    const adminRecList = await request(appBaseUrl)
      .get('/internal/recruitments')
      .set('x-admin-secret', ADMIN_SECRET);
    expect(adminRecList.status).toBe(200);
    const adminGenuineRow = (
      adminRecList.body.recruitments as Array<{
        id: string;
        stats: { submittedCount: number; paymentSettledCount: number; feeWaivedCount: number };
      }>
    ).find((r) => r.id === genuineExamId);
    expect(adminGenuineRow).toBeDefined();
    expect(adminGenuineRow!.stats.submittedCount).toBe(2);
    expect(adminGenuineRow!.stats.feeWaivedCount).toBe(1);
    expect(adminGenuineRow!.stats.paymentSettledCount).toBe(1);

    // 5. Run centre allocation (must allocate CandA to genuineCentreId and mark CandB UNALLOCATED without spilling into hiddenCentreId)
    const allocRes = await request(examBaseUrl)
      .post('/allocations/run')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ examId: genuineExamId, syncFromApplicationService: true });
    expect(allocRes.status).toBe(200);
    expect(allocRes.body.allocatedCount).toBe(1);
    expect(allocRes.body.unallocatedCount).toBe(1);

    const candAAlloc = (
      allocRes.body.assignments as Array<{
        applicationId: string;
        status: string;
        centre: { id: string } | null;
      }>
    ).find((a) => a.applicationId === candA.applicationId);
    const candBAlloc = (
      allocRes.body.assignments as Array<{
        applicationId: string;
        status: string;
        centre: { id: string } | null;
      }>
    ).find((a) => a.applicationId === candB.applicationId);
    expect(candAAlloc?.status).toBe('ALLOCATED');
    expect(candAAlloc?.centre?.id).toBe(genuineCentreId);
    expect(candBAlloc?.status).toBe('UNALLOCATED');

    // 6. Trigger admit card generation + process via live worker
    spawnAdmitCardWorker();
    const genRes = await request(examBaseUrl)
      .post('/admit-cards/generate')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ examId: genuineExamId });
    expect(genRes.status).toBe(202);
    expect(genRes.body.jobsCreated).toBe(1); // unallocated CandB excluded!

    const batchId = genRes.body.batch.id as string;
    const completedBatch = await pollUntil(
      async () => {
        const res = await request(examBaseUrl)
          .get(`/admit-cards/batches/${batchId}`)
          .set('x-admin-secret', ADMIN_SECRET);
        return res.body.batch as { status: string; completedJobs: number; totalJobs: number };
      },
      (b) => b.status === 'COMPLETED' && b.completedJobs === 1,
    );
    expect(completedBatch.totalJobs).toBe(1);

    // 7. Candidate A checks GET /admit-cards/me (sanitized DTO without bucket/objectKey) & downloads PDF
    const myCardsRes = await request(examBaseUrl)
      .get('/admit-cards/me')
      .set('Authorization', `Bearer ${candA.token}`);
    expect(myCardsRes.status).toBe(200);
    expect(myCardsRes.body.admitCards).toHaveLength(1);
    const cardEntry = myCardsRes.body.admitCards[0];
    expect(cardEntry.status).toBe('READY');
    expect(cardEntry.admitCard.admitCardNumber).toBe(`AC-${candA.referenceNumber}`);
    expect(cardEntry.admitCard.bucket).toBeUndefined();
    expect(cardEntry.admitCard.objectKey).toBeUndefined();

    const pdfDownload = await request(examBaseUrl)
      .get(`/admit-cards/application/${candA.applicationId}/download`)
      .set('Authorization', `Bearer ${candA.token}`)
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(pdfDownload.status).toBe(200);
    const rawPdf = (pdfDownload.body as Buffer).toString('latin1');
    const hexDecoded = Array.from(rawPdf.matchAll(/<([0-9a-fA-F]+)>/g))
      .map((m) => (m[1].length % 2 === 0 ? Buffer.from(m[1], 'hex').toString('utf8') : ''))
      .join('');
    const pdfText = `${rawPdf}\n${hexDecoded}`;
    expect(rawPdf.startsWith('%PDF-')).toBe(true);
    expect(pdfText).toContain('Aarav Rao E2E');
    expect(pdfText).toContain(`AC-${candA.referenceNumber}`);
    expect(pdfText).toContain(`HYD-E2E-${testRunId.toUpperCase()}`);
    expect((rawPdf.match(/\/Subtype \/Image/g) ?? []).length).toBeGreaterThanOrEqual(2);

    // Cross-candidate download forbidden (403) + unallocated candidate has no admit card (404)
    const crossForbidden = await request(examBaseUrl)
      .get(`/admit-cards/application/${candA.applicationId}/download`)
      .set('Authorization', `Bearer ${candB.token}`);
    expect(crossForbidden.status).toBe(403);

    const unallocStatus = await request(examBaseUrl)
      .get(`/admit-cards/application/${candB.applicationId}`)
      .set('Authorization', `Bearer ${candB.token}`);
    expect(unallocStatus.status).toBe(200);
    expect(unallocStatus.body.status).toBe('NOT_GENERATED');

    const unallocDownload = await request(examBaseUrl)
      .get(`/admit-cards/application/${candB.applicationId}/download`)
      .set('Authorization', `Bearer ${candB.token}`);
    expect(unallocDownload.status).toBe(404);
  }, 60000);
});
