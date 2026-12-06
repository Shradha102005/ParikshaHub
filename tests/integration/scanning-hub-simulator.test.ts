import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkMinioConnectivity, checkRedisConnectivity, createLogger } from '@parikshahub/config';
import { RabbitMQClient } from '@parikshahub/messaging';
import { runScanningHubSimulation } from '../../scripts/lib/scanning-hub-simulator.js';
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
import { createEvaluationApp } from '../../services/evaluation-service/src/app.js';
import {
  HttpApplicationSummaryLookupClient,
  HttpExaminationLookupClient,
} from '../../services/evaluation-service/src/clients.js';
import {
  checkDatabaseHealth as checkEvalDbHealth,
  createPrismaClient as createEvalPrismaClient,
} from '../../services/evaluation-service/src/prisma.js';
import { MinioEvaluationStorage } from '../../services/evaluation-service/src/storage/minio.js';
import type { PrismaClient as EvalPrismaClient } from '../../services/evaluation-service/generated/prisma/index.js';
import { createExaminationApp } from '../../services/examination-service/src/app.js';
import { HttpApplicationServiceClient } from '../../services/examination-service/src/application-client.js';
import {
  checkDatabaseHealth as checkExamDbHealth,
  createPrismaClient as createExamPrismaClient,
} from '../../services/examination-service/src/prisma.js';
import { AllocationService } from '../../services/examination-service/src/services/allocation.service.js';
import type { PrismaClient as ExamPrismaClient } from '../../services/examination-service/generated/prisma/index.js';

const APP_DATABASE_URL =
  process.env.APPLICATION_DATABASE_URL ??
  'postgresql://pariksha_admin:change_me_postgres_password@localhost:5432/application_db?schema=public';
const EXAM_DATABASE_URL =
  process.env.EXAMINATION_DATABASE_URL ??
  'postgresql://pariksha_admin:change_me_postgres_password@localhost:5432/examination_db?schema=public';
const EVAL_DATABASE_URL =
  process.env.EVALUATION_DATABASE_URL ??
  'postgresql://pariksha_admin:change_me_postgres_password@localhost:5432/evaluation_db?schema=public';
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

const JPEG_HEADER = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00]);
const PDF_HEADER = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n');

function build150Questions() {
  return Array.from({ length: 150 }, (_, idx) => ({
    questionNumber: idx + 1,
    correctOptions: ['A'],
    isDropped: false,
  }));
}

async function listenEphemeral(app: ReturnType<typeof createApplicationApp>): Promise<{ server: Server; url: string }> {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({ server, url: `http://127.0.0.1:${port}` });
    });
  });
}

describe('Scanning Hub Simulator Integration (All 8 Reliability & Security Requirements)', () => {
  const logger = createLogger('scanning-sim-test', 'error');
  const tag = randomUUID().slice(0, 8);

  let appPrisma: AppPrismaClient;
  let examPrisma: ExamPrismaClient;
  let evalPrisma: EvalPrismaClient;
  let rabbitClient: RabbitMQClient;

  let appBaseUrl = '';
  let examBaseUrl = '';
  let evalBaseUrl = '';
  const servers: Server[] = [];

  const createdUserIds: string[] = [];
  const createdExamIds: string[] = [];
  const createdCentreIds: string[] = [];
  const createdHubCodes: string[] = [];

  let examId = '';
  let hub1Code = '';
  let hub1Key = '';
  let hub2Code = '';
  let hub2Key = '';
  const candRefs: Array<{ applicationId: string; referenceNumber: string }> = [];

  beforeAll(async () => {
    appPrisma = createAppPrismaClient(APP_DATABASE_URL);
    examPrisma = createExamPrismaClient(EXAM_DATABASE_URL);
    evalPrisma = createEvalPrismaClient(EVAL_DATABASE_URL);
    await Promise.all([appPrisma.$connect(), examPrisma.$connect(), evalPrisma.$connect()]);

    rabbitClient = new RabbitMQClient({
      url: RABBITMQ_URL,
      defaultExchange: 'parikshahub.events',
      logger,
    });
    await rabbitClient.connect();

    const appStorage = new MinioStorageService({
      endpoint: MINIO_ENDPOINT,
      accessKey: MINIO_ACCESS_KEY,
      secretKey: MINIO_SECRET_KEY,
      bucket: MINIO_BUCKET,
      logger,
    });
    const evalStorage = new MinioEvaluationStorage({
      endpoint: MINIO_ENDPOINT,
      accessKey: MINIO_ACCESS_KEY,
      secretKey: MINIO_SECRET_KEY,
      bucket: MINIO_BUCKET,
      logger,
    });
    await appStorage.ensureBucket();

    const appSrv = await listenEphemeral(
      createApplicationApp({
        serviceName: 'application-service',
        corsOrigin: '*',
        logger,
        checkDatabase: () => checkAppDbHealth(appPrisma),
        checkRabbitMQ: () => rabbitClient.checkHealth(),
        checkRedis: () => checkRedisConnectivity(REDIS_URL),
        prisma: appPrisma,
        storage: appStorage,
        jwtSecret: JWT_SECRET,
        paymentAdminSecret: ADMIN_SECRET,
      }),
    );
    servers.push(appSrv.server);
    appBaseUrl = appSrv.url;

    const appClient = new HttpApplicationServiceClient({
      baseUrl: appBaseUrl,
      adminSecret: ADMIN_SECRET,
      logger,
    });
    const allocationService = new AllocationService({
      prisma: examPrisma,
      logger,
      applicationClient: appClient,
      defaultRequirePaymentSettlement: false,
    });

    const examSrv = await listenEphemeral(
      createExaminationApp({
        serviceName: 'examination-service',
        corsOrigin: '*',
        logger,
        checkDatabase: () => checkExamDbHealth(examPrisma),
        checkRabbitMQ: () => rabbitClient.checkHealth(),
        checkRedis: () => checkRedisConnectivity(REDIS_URL),
        prisma: examPrisma,
        jwtSecret: JWT_SECRET,
        adminSecret: ADMIN_SECRET,
        applicationServiceUrl: appBaseUrl,
        applicationClient: appClient,
        allocationService,
      }) as unknown as ReturnType<typeof createApplicationApp>,
    );
    servers.push(examSrv.server);
    examBaseUrl = examSrv.url;

    const evalSrv = await listenEphemeral(
      createEvaluationApp({
        serviceName: 'evaluation-service',
        corsOrigin: '*',
        logger,
        checkDatabase: () => checkEvalDbHealth(evalPrisma),
        checkRabbitMQ: () => rabbitClient.checkHealth(),
        checkRedis: () => checkRedisConnectivity(REDIS_URL),
        prisma: evalPrisma,
        storage: evalStorage,
        applicationServiceUrl: appBaseUrl,
        applicationClient: new HttpApplicationSummaryLookupClient({
          baseUrl: appBaseUrl,
          adminSecret: ADMIN_SECRET,
          logger,
        }),
        examinationServiceUrl: examBaseUrl,
        examClient: new HttpExaminationLookupClient({
          baseUrl: examBaseUrl,
          adminSecret: ADMIN_SECRET,
          logger,
        }),
        jwtSecret: JWT_SECRET,
        adminSecret: ADMIN_SECRET,
      }) as unknown as ReturnType<typeof createApplicationApp>,
    );
    servers.push(evalSrv.server);
    evalBaseUrl = evalSrv.url;

    // Provision isolated exam, 6 allocated candidates, and 2 hubs
    const distRes = await request(appBaseUrl).get('/locations/districts');
    const districts = distRes.body.districts as Array<{ id: string }>;
    const [d1, d2, d3] = [districts[0]!.id, districts[1]!.id, districts[2]!.id];

    const recRes = await request(appBaseUrl)
      .post('/internal/recruitments')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({
        title: `Scanning Simulator Test Exam ${tag}`,
        description: 'Automated test exam for scanning hub simulator',
        totalVacancies: 30,
        examinationFee: 500,
        status: RecruitmentStatus.OPEN,
        isTestData: true,
      });
    examId = recRes.body.recruitment.id;
    createdExamIds.push(examId);

    await request(examBaseUrl)
      .put(`/examinations/${examId}/schedule`)
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ examDate: '2026-12-21', shift: 'SHIFT-1' });

    const centreRes = await request(examBaseUrl)
      .post('/centres')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({
        centreName: `Sim Test Centre ${tag}`,
        centreCode: `SIMC-${tag.toUpperCase()}`,
        districtId: d1,
        fullAddress: 'Hyderabad Campus',
        totalSeatCapacity: 30,
        isTestData: true,
      });
    createdCentreIds.push(centreRes.body.centre.id);

    for (let i = 1; i <= 10; i += 1) {
      const email = `scsim.${tag}.c${i}@parikshahub.test`;
      const reg = await request(appBaseUrl).post('/auth/register').send({
        email,
        password: 'Password123!',
        fullName: `Sim Candidate ${i}`,
      });
      createdUserIds.push(reg.body.user.id);
      const login = await request(appBaseUrl)
        .post('/auth/login')
        .send({ email, password: 'Password123!' });
      const tok = login.body.accessToken as string;
      await request(appBaseUrl)
        .patch('/candidates/me')
        .set('Authorization', `Bearer ${tok}`)
        .send({ fullName: `Sim Candidate ${i}`, dateOfBirth: '1999-01-10', districtId: d1 });
      const draft = await request(appBaseUrl)
        .post('/applications')
        .set('Authorization', `Bearer ${tok}`)
        .send({
          recruitmentId: examId,
          districtPreferences: [
            { districtId: d1, preferenceRank: 1 },
            { districtId: d2, preferenceRank: 2 },
            { districtId: d3, preferenceRank: 3 },
          ],
        });
      const appId = draft.body.application.id as string;
      await request(appBaseUrl)
        .post(`/applications/${appId}/documents`)
        .set('Authorization', `Bearer ${tok}`)
        .field('documentType', 'PHOTOGRAPH')
        .attach('file', JPEG_HEADER, { filename: 'p.jpg', contentType: 'image/jpeg' });
      await request(appBaseUrl)
        .post(`/applications/${appId}/documents`)
        .set('Authorization', `Bearer ${tok}`)
        .field('documentType', 'IDENTITY_PROOF')
        .attach('file', PDF_HEADER, { filename: 'id.pdf', contentType: 'application/pdf' });
      const sub = await request(appBaseUrl)
        .post(`/applications/${appId}/submit`)
        .set('Authorization', `Bearer ${tok}`)
        .send({});
      candRefs.push({
        applicationId: appId,
        referenceNumber: sub.body.application.referenceNumber,
      });
    }

    await request(examBaseUrl)
      .post('/allocations/run')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ examId, syncFromApplicationService: true });

    hub1Code = `HUB-SIM1-${tag.toUpperCase()}`;
    hub2Code = `HUB-SIM2-${tag.toUpperCase()}`;
    createdHubCodes.push(hub1Code, hub2Code);

    const h1 = await request(evalBaseUrl)
      .post('/scanning/hubs')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ hubCode: hub1Code, hubName: 'Simulator Hub 1', districtName: 'Hyderabad' });
    hub1Key = h1.body.apiKey;

    const h2 = await request(evalBaseUrl)
      .post('/scanning/hubs')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ hubCode: hub2Code, hubName: 'Simulator Hub 2', districtName: 'Warangal' });
    hub2Key = h2.body.apiKey;
  }, 60000);

  afterAll(async () => {
    for (const id of createdExamIds) {
      await evalPrisma.candidateResultSnapshot.deleteMany({ where: { examId: id } }).catch(() => undefined);
      await evalPrisma.examResultVersion.deleteMany({ where: { examId: id } }).catch(() => undefined);
      await evalPrisma.normalisationRun.deleteMany({ where: { examId: id } }).catch(() => undefined);
      await evalPrisma.candidateEvaluation.deleteMany({ where: { examId: id } }).catch(() => undefined);
      await evalPrisma.scoringJob.deleteMany({ where: { examId: id } }).catch(() => undefined);
      await evalPrisma.scoringBatch.deleteMany({ where: { examId: id } }).catch(() => undefined);
      await evalPrisma.answerSheet.deleteMany({ where: { examId: id } }).catch(() => undefined);
      await evalPrisma.scanUploadSheet.deleteMany({ where: { examId: id } }).catch(() => undefined);
      await evalPrisma.scanBatch.deleteMany({ where: { examId: id } }).catch(() => undefined);
      await evalPrisma.answerKeyRevision.deleteMany({ where: { examId: id } }).catch(() => undefined);
      await examPrisma.allocationHistory.deleteMany({ where: { examId: id } }).catch(() => undefined);
      await examPrisma.candidateAllocation.deleteMany({ where: { examId: id } }).catch(() => undefined);
      await examPrisma.allocationBatch.deleteMany({ where: { examId: id } }).catch(() => undefined);
      await examPrisma.submittedApplication.deleteMany({ where: { examId: id } }).catch(() => undefined);
      await examPrisma.examinationAllocationState.deleteMany({ where: { examId: id } }).catch(() => undefined);
      await appPrisma.recruitment.deleteMany({ where: { id: id } }).catch(() => undefined);
    }
    for (const cId of createdCentreIds) {
      await examPrisma.examinationCentre.deleteMany({ where: { id: cId } }).catch(() => undefined);
    }
    for (const h of createdHubCodes) {
      await evalPrisma.scanningHub.deleteMany({ where: { hubCode: h } }).catch(() => undefined);
    }
    for (const u of createdUserIds) {
      await appPrisma.user.deleteMany({ where: { id: u } }).catch(() => undefined);
    }
    for (const s of servers) {
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
    await rabbitClient?.close().catch(() => undefined);
    await Promise.all([appPrisma?.$disconnect(), examPrisma?.$disconnect(), evalPrisma?.$disconnect()]).catch(() => undefined);
  });

  it('1) resumes an interrupted chunked upload without duplicating chunks and ingests cleanly', async () => {
    const report = await runScanningHubSimulation({
      baseUrl: evalBaseUrl,
      hubCode: hub1Code,
      hubApiKey: hub1Key,
      examId,
      candidates: [candRefs[0]!],
      sheetsPerBatch: 1,
      chunkSizeBytes: 12000,
      interruptAfterChunk: 1,
      seed: 101,
    });

    expect(report.interruptedResumedCount).toBe(1);
    expect(report.successfulUploads).toBe(1);
    expect(report.sheets[0]!.missingChunksOnResume.length).toBeGreaterThanOrEqual(1);
    expect(report.backendCounts.ingestedSheets).toBe(1);

    const dbSheet = await evalPrisma.scanUploadSheet.findUnique({
      where: {
        batchId_clientSheetId: {
          batchId: report.batches[0]!.batchId,
          clientSheetId: report.sheets[0]!.clientSheetId,
        },
      },
      include: { chunks: true },
    });
    expect(dbSheet?.ingestionStatus).toBe('INGESTED');
    expect(dbSheet?.uploadedChunks).toBe(dbSheet?.totalChunks);
    expect(dbSheet?.chunks.length).toBe(dbSheet?.totalChunks);
  });

  it('2) retries transient poor-network failures with exponential backoff and recovers in backend', async () => {
    const logs: string[] = [];
    const report = await runScanningHubSimulation({
      baseUrl: evalBaseUrl,
      hubCode: hub1Code,
      hubApiKey: hub1Key,
      examId,
      candidates: [candRefs[1]!],
      sheetsPerBatch: 1,
      deterministicFailures: 2,
      failureMode: 'mixed',
      maxRetries: 3,
      latencyMs: 5,
      baseBackoffMs: 10,
      seed: 202,
      onLog: (m) => logs.push(m),
    });

    expect(report.networkFailuresInjected).toBe(2);
    expect(report.totalRetriesPerformed).toBe(2);
    expect(report.successfulUploads).toBe(1);
    expect(report.backendCounts.ingestedSheets).toBe(1);
    // Plaintext Hub API key never appears in logs or serialized report
    expect(logs.join('\n')).not.toContain(hub1Key);
    expect(JSON.stringify(report)).not.toContain(hub1Key);
  });

  it('3) stops after configured maxRetries when persistent failure exceeds limit and persists no partial answer sheet', async () => {
    const logs: string[] = [];
    const report = await runScanningHubSimulation({
      baseUrl: evalBaseUrl,
      hubCode: hub1Code,
      hubApiKey: hub1Key,
      examId,
      candidates: [candRefs[2]!],
      sheetsPerBatch: 1,
      deterministicFailures: 6,
      failureMode: 'connection',
      maxRetries: 2,
      baseBackoffMs: 10,
      completeBatches: false,
      seed: 303,
      onLog: (m) => logs.push(m),
    });

    expect(report.failedUploads).toBe(1);
    expect(report.sheets[0]!.retryAttemptsUsed).toBe(2);
    expect(report.sheets[0]!.outcome).toBe('FAILED_AFTER_RETRIES');
    expect(logs.join('\n')).not.toContain(hub1Key);

    const dbAnswerSheet = await evalPrisma.answerSheet.findFirst({
      where: { examId, applicationId: candRefs[2]!.applicationId },
    });
    expect(dbAnswerSheet).toBeNull();
  });

  it('4) duplicate batch submissions and duplicate completion do not create duplicate logical sheets or scoring jobs', async () => {
    const report = await runScanningHubSimulation({
      baseUrl: evalBaseUrl,
      hubCode: hub1Code,
      hubApiKey: hub1Key,
      examId,
      candidates: [candRefs[3]!],
      sheetsPerBatch: 1,
      duplicateBatchCount: 2,
      seed: 404,
    });

    expect(report.batches[0]!.duplicateBatchDetected).toBe(true);
    expect(report.batches[0]!.duplicateCompletionDetected).toBe(true);
    expect(report.duplicateBatchesBlocked).toBeGreaterThanOrEqual(4);

    const batchRow = await evalPrisma.scanBatch.findUnique({
      where: { id: report.batches[0]!.batchId },
    });
    expect(batchRow?.duplicateSubmissionCount).toBeGreaterThanOrEqual(2);

    const sheetCount = await evalPrisma.answerSheet.count({
      where: { examId, applicationId: candRefs[3]!.applicationId },
    });
    expect(sheetCount).toBe(1);
  });

  it('5 & 6) flags unreadable/corrupt sheets accurately while readable sheets ingest and queue scoring', async () => {
    const report = await runScanningHubSimulation({
      baseUrl: evalBaseUrl,
      hubCode: hub1Code,
      hubApiKey: hub1Key,
      examId,
      candidates: [candRefs[4]!, candRefs[5]!, candRefs[6]!, candRefs[7]!],
      sheetsPerBatch: 4,
      unreadableSheets: 2, // multi-mark & smudge
      corruptSheets: 1, // invalid binary PNG
      seed: 505,
    });

    expect(report.backendCounts.ingestedSheets).toBe(1);
    expect(report.backendCounts.manualReviewSheets).toBe(2);
    expect(report.backendCounts.failedSheets).toBe(1);

    const readableSheet = await evalPrisma.answerSheet.findFirst({
      where: { examId, applicationId: candRefs[4]!.applicationId },
    });
    expect(readableSheet).toBeTruthy();

    const reviewSheets = await evalPrisma.scanUploadSheet.findMany({
      where: {
        batchId: report.batches[0]!.batchId,
        ingestionStatus: 'MANUAL_REVIEW_REQUIRED',
      },
    });
    expect(reviewSheets).toHaveLength(2);

    // Readable sheet scores cleanly under Answer Key v1 while unreadable sheets wait in MANUAL_REVIEW_REQUIRED
    const keyRes = await request(evalBaseUrl)
      .post('/answer-keys/provisional')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({
        examId,
        changeSummary: 'Key v1 for simulator readable sheet verification',
        papers: [{ shiftCode: 'SHIFT-1', totalQuestions: 150, questions: build150Questions() }],
      });
    expect([200, 201]).toContain(keyRes.status);
    const jobsForBatch = await evalPrisma.scoringJob.findMany({
      where: { examId, answerSheetId: readableSheet!.id },
    });
    expect(jobsForBatch.length).toBeGreaterThanOrEqual(1);
  });

  it('7 & 8) runs mixed-failure simulation with verified counts and enforces Hub auth & cross-hub isolation', async () => {
    const mixedReport = await runScanningHubSimulation({
      baseUrl: evalBaseUrl,
      hubCode: hub1Code,
      hubApiKey: hub1Key,
      examId,
      candidates: [candRefs[8]!, candRefs[9]!],
      sheetsPerBatch: 2,
      chunkSizeBytes: 12000,
      interruptAfterChunk: 1,
      deterministicFailures: 2,
      failureMode: 'mixed',
      maxRetries: 3,
      duplicateBatchCount: 1,
      unreadableSheets: 1,
      seed: 707,
    });

    expect(mixedReport.interruptedResumedCount).toBe(1);
    expect(mixedReport.totalRetriesPerformed).toBe(2);
    expect(mixedReport.duplicateBatchesBlocked).toBeGreaterThanOrEqual(2);
    expect(mixedReport.backendCounts.ingestedSheets).toBe(1);
    expect(mixedReport.backendCounts.manualReviewSheets).toBe(1);

    // Security check: Hub 2 cannot read Hub 1's simulator batch (403)
    const crossHubRead = await request(evalBaseUrl)
      .get(`/scanning/batches/${mixedReport.batches[0]!.batchId}`)
      .set('Authorization', `Hub ${hub2Key}`);
    expect(crossHubRead.status).toBe(403);

    // Invalid Hub API key is rejected (401)
    const badKey = await request(evalBaseUrl)
      .get(`/scanning/batches/${mixedReport.batches[0]!.batchId}`)
      .set('Authorization', 'Hub phub_invalid_key_00000000');
    expect(badKey.status).toBe(401);

    // Hub key cannot resolve manual review (admin only -> 403)
    const manualSheet = await evalPrisma.scanUploadSheet.findFirst({
      where: { batchId: mixedReport.batches[0]!.batchId, ingestionStatus: 'MANUAL_REVIEW_REQUIRED' },
    });
    expect(manualSheet).toBeTruthy();
    const hubManualReview = await request(evalBaseUrl)
      .post(`/scanning/sheets/${manualSheet!.id}/manual-review`)
      .set('Authorization', `Hub ${hub1Key}`)
      .send({ resolvedBy: 'hub-attempt', responses: { '1': 'A' } });
    expect(hubManualReview.status).toBe(403);
  });
});
