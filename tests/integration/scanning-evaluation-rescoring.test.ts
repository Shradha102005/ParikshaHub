import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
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
import { createEvaluationApp } from '../../services/evaluation-service/src/app.js';
import type { ExaminationLookupClient } from '../../services/evaluation-service/src/clients.js';
import { EvaluationOutboxPublisher } from '../../services/evaluation-service/src/outbox/publisher.js';
import {
  checkDatabaseHealth as checkEvalDbHealth,
  createPrismaClient as createEvalPrismaClient,
} from '../../services/evaluation-service/src/prisma.js';
import { MinioEvaluationStorage } from '../../services/evaluation-service/src/storage/minio.js';
import type { PrismaClient as EvalPrismaClient } from '../../services/evaluation-service/generated/prisma/index.js';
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

const TSX_CLI_PATH = path.resolve('node_modules/tsx/dist/cli.mjs');
const SCORING_WORKER_ENTRY = path.resolve('workers/scoring-worker/src/index.ts');
const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function makeScanPng(responses: Record<string, string>, extra: Record<string, unknown> = {}) {
  const payload = JSON.stringify({ responses, ...extra });
  const buf = Buffer.concat([PNG_HEADER, Buffer.from(`PARIKSHA_OMR_V1:${payload}`, 'utf8')]);
  const sha256 = createHash('sha256').update(buf).digest('hex');
  return { buf, sha256 };
}

function build150Questions(
  overrides: Partial<
    Record<number, { correctOptions: string[]; isDropped?: boolean; changeReason?: string }>
  > = {},
) {
  const list = [];
  for (let i = 1; i <= 150; i += 1) {
    const ov = overrides[i];
    list.push({
      questionNumber: i,
      correctOptions: ov?.correctOptions ?? ['A'],
      isDropped: ov?.isDropped ?? false,
      ...(ov?.changeReason ? { changeReason: ov.changeReason } : {}),
    });
  }
  return list;
}

function build150Responses(overrides: Record<number, string> = {}): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 1; i <= 150; i += 1) {
    out[String(i)] = overrides[i] ?? 'A';
  }
  return out;
}

async function listenEphemeral(app: { listen: (...args: unknown[]) => unknown }): Promise<{
  server: Server;
  url: string;
}> {
  return new Promise((resolve) => {
    const server = (app as ReturnType<typeof createEvaluationApp>).listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({ server, url: `http://127.0.0.1:${port}` });
    });
  });
}

async function pollUntil<T>(
  fn: () => Promise<T>,
  predicate: (val: T) => boolean,
  timeoutMs = 30000,
  intervalMs = 150,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (predicate(val)) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe('Scenario 7 & Scenario 10: Scanning Ingestion, Evaluation, Key Revision & Re-scoring', () => {
  const logger = createLogger('scanning-rescoring-integration', 'error');
  const tag = randomUUID().slice(0, 8);
  const testExchange = `parikshahub.eval.test.${tag}`;
  const scoringQueue = `scoring-worker.test.${tag}`;
  const appSubmittedQueue = `exam-eval-apps.test.${tag}`;
  const paymentQueue = `exam-eval-payments.test.${tag}`;

  let appPrisma: AppPrismaClient;
  let examPrisma: ExamPrismaClient;
  let evalPrisma: EvalPrismaClient;
  let rabbitClient: RabbitMQClient;
  let appStorage: MinioStorageService;
  let examStorage: MinioAdmitCardStorage;
  let evalStorage: MinioEvaluationStorage;
  let appOutbox: AppOutboxPublisher;
  let examOutbox: ExamOutboxPublisher;
  let evalOutbox: EvaluationOutboxPublisher;
  let appServer: Server;
  let examServer: Server;
  let evalServer: Server;
  let appBaseUrl: string;
  let examBaseUrl: string;
  let evalBaseUrl: string;

  let hydDistrictId: string;
  let rrdDistrictId: string;
  let wglDistrictId: string;

  const createdExamIds: string[] = [];
  const createdCentreIds: string[] = [];
  const createdUserIds: string[] = [];
  const createdCandidateIds: string[] = [];
  const createdAppIds: string[] = [];
  const createdObjectKeys: string[] = [];
  const createdHubCodes: string[] = [];
  const spawnedWorkers: ChildProcess[] = [];

  beforeAll(async () => {
    appPrisma = createAppPrismaClient(APP_DATABASE_URL);
    examPrisma = createExamPrismaClient(EXAM_DATABASE_URL);
    evalPrisma = createEvalPrismaClient(EVAL_DATABASE_URL);
    await Promise.all([appPrisma.$connect(), examPrisma.$connect(), evalPrisma.$connect()]);

    const [ok1, ok2, ok3, ok4, ok5] = await Promise.all([
      checkAppDbHealth(appPrisma),
      checkExamDbHealth(examPrisma),
      checkEvalDbHealth(evalPrisma),
      checkRedisConnectivity(REDIS_URL),
      checkMinioConnectivity(MINIO_ENDPOINT),
    ]);
    if (!ok1 || !ok2 || !ok3 || !ok4 || !ok5) {
      throw new Error('Infrastructure must be running before integration test');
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
    examStorage = new MinioAdmitCardStorage({
      endpoint: MINIO_ENDPOINT,
      accessKey: MINIO_ACCESS_KEY,
      secretKey: MINIO_SECRET_KEY,
      bucket: MINIO_BUCKET,
      logger,
    });
    evalStorage = new MinioEvaluationStorage({
      endpoint: MINIO_ENDPOINT,
      accessKey: MINIO_ACCESS_KEY,
      secretKey: MINIO_SECRET_KEY,
      bucket: MINIO_BUCKET,
      logger,
    });
    await evalStorage.ensureBucket();

    appOutbox = new AppOutboxPublisher({
      prisma: appPrisma,
      publishEvent: (env, rk) => rabbitClient.publish(env, { exchange: testExchange, routingKey: rk }),
      logger,
      pollIntervalMs: 200,
      batchSize: 25,
    });
    examOutbox = new ExamOutboxPublisher({
      prisma: examPrisma,
      publishEvent: (env, rk) => rabbitClient.publish(env, { exchange: testExchange, routingKey: rk }),
      logger,
      pollIntervalMs: 200,
      batchSize: 25,
    });
    evalOutbox = new EvaluationOutboxPublisher({
      prisma: evalPrisma,
      publishEvent: (env, rk) => rabbitClient.publish(env, { exchange: testExchange, routingKey: rk }),
      logger,
      pollIntervalMs: 150,
      batchSize: 25,
    });

    const appExpress = createApplicationApp({
      serviceName: 'app-eval-test',
      corsOrigin: '*',
      logger,
      checkDatabase: () => checkAppDbHealth(appPrisma),
      checkRabbitMQ: () => rabbitClient.checkHealth(),
      checkRedis: () => checkRedisConnectivity(REDIS_URL),
      checkMinio: () => appStorage.checkHealth(),
      publishEvent: (env, rk) => rabbitClient.publish(env, { exchange: testExchange, routingKey: rk }),
      prisma: appPrisma,
      jwtSecret: JWT_SECRET,
      storage: appStorage,
      paymentAdminSecret: ADMIN_SECRET,
      enablePaymentSimulator: false,
      onApplicationSubmitted: () => appOutbox.trigger(),
    });
    ({ server: appServer, url: appBaseUrl } = await listenEphemeral(appExpress));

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

    await startExaminationEventConsumers(
      rabbitClient,
      { queue: appSubmittedQueue, paymentQueue, exchange: testExchange },
      logger,
      examPrisma,
      appClientForExam,
    );

    const examExpress = createExaminationApp({
      serviceName: 'exam-eval-test',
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
      onOutboxCreated: () => examOutbox.trigger(),
    });
    ({ server: examServer, url: examBaseUrl } = await listenEphemeral(examExpress));

    const examClientForEval: ExaminationLookupClient = {
      async lookupCandidateAllocation(params) {
        const q = new URLSearchParams();
        if (params.applicationId) q.set('applicationId', params.applicationId);
        if (params.referenceNumber) q.set('referenceNumber', params.referenceNumber);
        if (params.examId) q.set('examId', params.examId);
        const res = await fetch(`${examBaseUrl}/allocations/internal/lookup?${q.toString()}`, {
          headers: { 'x-admin-secret': ADMIN_SECRET },
        });
        return res.json();
      },
    };

    const evalExpress = createEvaluationApp({
      serviceName: 'eval-service-test',
      corsOrigin: '*',
      logger,
      checkDatabase: () => checkEvalDbHealth(evalPrisma),
      checkRabbitMQ: () => rabbitClient.checkHealth(),
      checkRedis: () => checkRedisConnectivity(REDIS_URL),
      prisma: evalPrisma,
      storage: evalStorage,
      examClient: examClientForEval,
      jwtSecret: JWT_SECRET,
      adminSecret: ADMIN_SECRET,
      onOutboxCreated: () => evalOutbox.trigger(),
    });
    ({ server: evalServer, url: evalBaseUrl } = await listenEphemeral(evalExpress));

    appOutbox.start();
    examOutbox.start();
    evalOutbox.start();

    const distRes = await fetch(`${appBaseUrl}/locations/districts`);
    const distBody = (await distRes.json()) as { districts: Array<{ id: string; name: string }> };
    hydDistrictId = distBody.districts.find((d) => d.name === 'Hyderabad')!.id;
    rrdDistrictId = distBody.districts.find((d) => d.name === 'Rangareddy')!.id;
    wglDistrictId = distBody.districts.find((d) => d.name === 'Warangal')!.id;
  });

  afterAll(async () => {
    for (const child of spawnedWorkers) {
      if (child.exitCode === null && !child.killed) child.kill('SIGKILL');
    }
    await Promise.all([appOutbox?.stop(), examOutbox?.stop(), evalOutbox?.stop()]);

    for (const examId of createdExamIds) {
      const sheets = await evalPrisma.answerSheet.findMany({
        where: { examId },
        select: { objectKey: true },
      });
      for (const s of sheets) {
        await evalStorage?.deleteObject(s.objectKey).catch(() => undefined);
      }
      await evalPrisma.examResultPublication.deleteMany({ where: { examId } });
      await evalPrisma.examResultVersion.deleteMany({ where: { examId } });
      await evalPrisma.evaluationAuditHistory.deleteMany({ where: { examId } });
      await evalPrisma.candidateResult.deleteMany({ where: { examId } });
      await evalPrisma.normalisationRun.deleteMany({ where: { examId } });
      await evalPrisma.candidateEvaluation.deleteMany({ where: { examId } });
      await evalPrisma.scoringJob.deleteMany({ where: { examId } });
      await evalPrisma.scoringBatch.deleteMany({ where: { examId } });
      await evalPrisma.answerSheet.deleteMany({ where: { examId } });
      await evalPrisma.scanUploadSheet.deleteMany({ where: { examId } });
      await evalPrisma.scanBatch.deleteMany({ where: { examId } });
      await evalPrisma.answerKeyRevision.deleteMany({ where: { examId } });

      await examPrisma.allocationHistory.deleteMany({ where: { examId } });
      await examPrisma.candidateAllocation.deleteMany({ where: { examId } });
      await examPrisma.allocationBatch.deleteMany({ where: { examId } });
      await examPrisma.examinationAllocationState.deleteMany({ where: { examId } });
      await examPrisma.submittedApplication.deleteMany({ where: { examId } });
      await examPrisma.examinationSchedule.deleteMany({ where: { examId } });
    }
    if (createdHubCodes.length > 0) {
      await evalPrisma.scanningHub.deleteMany({ where: { hubCode: { in: createdHubCodes } } });
    }
    if (createdCentreIds.length > 0) {
      await examPrisma.examinationCentre.deleteMany({ where: { id: { in: createdCentreIds } } });
    }
    for (const key of createdObjectKeys) {
      await appStorage?.deleteObject(key).catch(() => undefined);
    }
    if (createdAppIds.length > 0) {
      await appPrisma.outboxEvent.deleteMany({ where: { aggregateId: { in: createdAppIds } } });
      await appPrisma.applicationDocument.deleteMany({ where: { applicationId: { in: createdAppIds } } });
      await appPrisma.applicationDistrictPreference.deleteMany({
        where: { applicationId: { in: createdAppIds } },
      });
      await appPrisma.application.deleteMany({ where: { id: { in: createdAppIds } } });
    }
    if (createdCandidateIds.length > 0) {
      await appPrisma.candidateProfile.deleteMany({ where: { id: { in: createdCandidateIds } } });
    }
    if (createdUserIds.length > 0) {
      await appPrisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
    if (createdExamIds.length > 0) {
      await appPrisma.recruitment.deleteMany({ where: { id: { in: createdExamIds } } });
    }

    await new Promise<void>((resolve) => evalServer?.close(() => resolve()));
    await new Promise<void>((resolve) => examServer?.close(() => resolve()));
    await new Promise<void>((resolve) => appServer?.close(() => resolve()));
    await rabbitClient?.close();
    await Promise.all([
      appPrisma?.$disconnect(),
      examPrisma?.$disconnect(),
      evalPrisma?.$disconnect(),
    ]);
  });

  function spawnScoringWorker(extraEnv: Record<string, string> = {}): ChildProcess {
    const child = spawn(process.execPath, [TSX_CLI_PATH, SCORING_WORKER_ENTRY], {
      env: {
        ...process.env,
        NODE_ENV: 'test',
        LOG_LEVEL: 'error',
        HEALTH_PORT: '0',
        REDIS_URL,
        RABBITMQ_URL,
        RABBITMQ_EXCHANGE: testExchange,
        SCORING_QUEUE: scoringQueue,
        MINIO_ENDPOINT,
        MINIO_ACCESS_KEY,
        MINIO_SECRET_KEY,
        MINIO_BUCKET,
        EVALUATION_SERVICE_URL: evalBaseUrl,
        EXAMINATION_ADMIN_SECRET: ADMIN_SECRET,
        SCORING_WORKER_PREFETCH: '1',
        ...extraEnv,
      },
      stdio: 'ignore',
    });
    spawnedWorkers.push(child);
    return child;
  }

  async function submitCandidate(params: {
    examId: string;
    label: string;
    fullName: string;
  }) {
    const email = `eval.${params.label}.${tag}@example.com`;
    const password = 'EvalPass#2026';
    const reg = await request(appBaseUrl)
      .post('/auth/register')
      .send({ email, password, fullName: params.fullName });
    createdUserIds.push(reg.body.user.id);
    const login = await request(appBaseUrl).post('/auth/login').send({ email, password });
    const token = login.body.accessToken as string;

    const prof = await request(appBaseUrl)
      .patch('/candidates/me')
      .set('Authorization', `Bearer ${token}`)
      .send({ fullName: params.fullName, dateOfBirth: '1999-05-15' });
    createdCandidateIds.push(prof.body.profile.id);

    const draft = await request(appBaseUrl)
      .post('/applications')
      .set('Authorization', `Bearer ${token}`)
      .send({
        recruitmentId: params.examId,
        districtPreferences: [
          { districtId: hydDistrictId, preferenceRank: 1 },
          { districtId: rrdDistrictId, preferenceRank: 2 },
          { districtId: wglDistrictId, preferenceRank: 3 },
        ],
      });
    const appId = draft.body.application.id as string;
    createdAppIds.push(appId);

    const pngBuf = await QRCode.toBuffer(`EVAL-${params.label}-${tag}`, { type: 'png', width: 64 });
    const pRes = await request(appBaseUrl)
      .post(`/applications/${appId}/documents`)
      .set('Authorization', `Bearer ${token}`)
      .field('documentType', 'PHOTOGRAPH')
      .attach('file', pngBuf, { filename: 'photo.png', contentType: 'image/png' });
    createdObjectKeys.push(pRes.body.document.objectKey);
    const idRes = await request(appBaseUrl)
      .post(`/applications/${appId}/documents`)
      .set('Authorization', `Bearer ${token}`)
      .field('documentType', 'IDENTITY_PROOF')
      .attach('file', pngBuf, { filename: 'id.png', contentType: 'image/png' });
    createdObjectKeys.push(idRes.body.document.objectKey);

    const sub = await request(appBaseUrl)
      .post(`/applications/${appId}/submit`)
      .set('Authorization', `Bearer ${token}`);
    expect(sub.status).toBe(200);

    return {
      userId: reg.body.user.id as string,
      candidateId: prof.body.profile.id as string,
      token,
      applicationId: appId,
      referenceNumber: sub.body.application.referenceNumber as string,
    };
  }

  it('supports resumable/chunked scanning uploads, duplicate batch protection, manual review, multi-shift 150Q revision re-scoring across worker crash, normalisation & scheduled result publication', async () => {
    // 1. Setup test exam, centre, and 4 candidates across SHIFT-1 (c1, c2) & SHIFT-2 (c3, c4)
    const recRes = await request(appBaseUrl)
      .post('/internal/recruitments')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({
        title: `Scenario 7 & 10 Multi-Shift Exam ${tag}`,
        totalVacancies: 20,
        examinationFee: 500,
        isTestData: true,
      });
    expect(recRes.status).toBe(201);
    const examId = recRes.body.recruitment.id as string;
    createdExamIds.push(examId);

    const centreRes = await request(examBaseUrl)
      .post('/centres')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({
        centreName: `Hyderabad MultiShift Centre ${tag}`,
        centreCode: `HYD-EVAL-${tag.toUpperCase()}`,
        districtId: hydDistrictId,
        fullAddress: 'Hyderabad Campus, Telangana',
        totalSeatCapacity: 20,
        isTestData: true,
      });
    createdCentreIds.push(centreRes.body.centre.id);

    // Shift 1 batch
    const c1 = await submitCandidate({ examId, label: 'c1', fullName: 'Shift1 Candidate One' });
    const c2 = await submitCandidate({ examId, label: 'c2', fullName: 'Shift1 Candidate Two' });
    const alloc1 = await request(examBaseUrl)
      .post('/allocations/run')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ examId, syncFromApplicationService: true, examDate: '2026-12-21', shift: 'SHIFT-1' });
    expect(alloc1.status).toBe(200);

    // Shift 2 batch
    const c3 = await submitCandidate({ examId, label: 'c3', fullName: 'Shift2 Candidate Three' });
    const c4 = await submitCandidate({ examId, label: 'c4', fullName: 'Shift2 Candidate Four' });
    const alloc2 = await request(examBaseUrl)
      .post('/allocations/run')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ examId, syncFromApplicationService: true, examDate: '2026-12-22', shift: 'SHIFT-2' });
    expect(alloc2.status).toBe(200);

    // 2. Register Hub 1 & Hub 2 -> issue distinct per-hub API keys, never return apiKeyHash
    const hubCode = `HUB-TST-${tag.toUpperCase()}`;
    const hub2Code = `HUB-TST2-${tag.toUpperCase()}`;
    createdHubCodes.push(hubCode, hub2Code);

    const hub1Create = await request(evalBaseUrl)
      .post('/scanning/hubs')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ hubCode, hubName: 'Test District Hub 1', districtName: 'Hyderabad' });
    expect(hub1Create.status).toBe(201);
    expect(typeof hub1Create.body.apiKey).toBe('string');
    expect(hub1Create.body.hub.apiKeyHash).toBeUndefined();
    const hub1AuthHeader = `Hub ${hub1Create.body.apiKey as string}`;

    // Re-registering existing hub never exposes plaintext key again
    const hub1Replay = await request(evalBaseUrl)
      .post('/scanning/hubs')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ hubCode, hubName: 'Test District Hub 1', districtName: 'Hyderabad' });
    expect(hub1Replay.status).toBe(200);
    expect(hub1Replay.body.apiKey).toBeNull();
    expect(hub1Replay.body.hub.apiKeyHash).toBeUndefined();

    const hub2Create = await request(evalBaseUrl)
      .post('/scanning/hubs')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ hubCode: hub2Code, hubName: 'Test District Hub 2', districtName: 'Warangal' });
    expect(hub2Create.status).toBe(201);
    const hub2AuthHeader = `Hub ${hub2Create.body.apiKey as string}`;

    // Negative Security Checks: missing/invalid hub creds -> 401
    const noCredBatch = await request(evalBaseUrl)
      .post('/scanning/batches')
      .send({ examId, shiftCode: 'SHIFT-1', idempotencyKey: `unauth-${tag}`, expectedSheetCount: 1 });
    expect(noCredBatch.status).toBe(401);

    const invalidCredBatch = await request(evalBaseUrl)
      .post('/scanning/batches')
      .set('Authorization', 'Hub phub_00000000_000000000000000000000000000000000000000000000000')
      .send({ examId, shiftCode: 'SHIFT-1', idempotencyKey: `badauth-${tag}`, expectedSheetCount: 1 });
    expect(invalidCredBatch.status).toBe(401);

    // Hub cannot spoof another hubCode in request body
    const spoofHub = await request(evalBaseUrl)
      .post('/scanning/batches')
      .set('Authorization', hub2AuthHeader)
      .send({
        hubCode,
        examId,
        shiftCode: 'SHIFT-1',
        idempotencyKey: `spoof-${tag}`,
        expectedSheetCount: 1,
        isTestData: true,
      });
    expect(spoofHub.status).toBe(403);

    const s1Idem = `idem-s1-${tag}`;
    const b1Create = await request(evalBaseUrl)
      .post('/scanning/batches')
      .set('Authorization', hub1AuthHeader)
      .send({
        hubCode,
        examId,
        shiftCode: 'SHIFT-1',
        idempotencyKey: s1Idem,
        expectedSheetCount: 2,
        isTestData: true,
      });
    expect(b1Create.status).toBe(201);
    const batch1Id = b1Create.body.batch.id as string;

    // Cross-hub isolation: Hub 2 cannot read or upload into Hub 1's batch
    const crossHubGet = await request(evalBaseUrl)
      .get(`/scanning/batches/${batch1Id}`)
      .set('Authorization', hub2AuthHeader);
    expect(crossHubGet.status).toBe(403);

    const crossHubList = await request(evalBaseUrl)
      .get(`/scanning/batches?examId=${examId}&includeTest=true`)
      .set('Authorization', hub2AuthHeader);
    expect(crossHubList.status).toBe(200);
    expect(crossHubList.body.batches.some((b: { id: string }) => b.id === batch1Id)).toBe(false);

    // Sheet 1 responses: 150Q where c1 answers 'B' for Q5, 'D' for Q12
    const c1Resp = build150Responses({ 5: 'B', 12: 'D' });
    const scan1 = makeScanPng(c1Resp);

    const crossHubUpload = await request(evalBaseUrl)
      .post(`/scanning/batches/${batch1Id}/sheets`)
      .set('Authorization', hub2AuthHeader)
      .field('clientSheetId', 'SH-CROSS-HUB')
      .field('sheetSequence', '1')
      .field('referenceNumber', c1.referenceNumber)
      .field('expectedSha256', scan1.sha256)
      .attach('file', scan1.buf, { filename: 'cross.png', contentType: 'image/png' });
    expect(crossHubUpload.status).toBe(403);
    expect(
      await evalPrisma.scanUploadSheet.count({
        where: { batchId: batch1Id, clientSheetId: 'SH-CROSS-HUB' },
      }),
    ).toBe(0);

    // Key rotation & revocation test on Hub 2
    const hub2Rotate = await request(evalBaseUrl)
      .post(`/scanning/hubs/${hub2Code}/rotate-key`)
      .set('x-admin-secret', ADMIN_SECRET)
      .send({});
    expect(hub2Rotate.status).toBe(200);
    const hub2OldKeyFail = await request(evalBaseUrl)
      .get(`/scanning/batches?examId=${examId}`)
      .set('Authorization', hub2AuthHeader);
    expect(hub2OldKeyFail.status).toBe(401);

    const hub2Revoke = await request(evalBaseUrl)
      .post(`/scanning/hubs/${hub2Code}/revoke`)
      .set('x-admin-secret', ADMIN_SECRET)
      .send({});
    expect(hub2Revoke.status).toBe(200);
    const hub2RevokedFail = await request(evalBaseUrl)
      .get(`/scanning/batches?examId=${examId}`)
      .set('Authorization', `Hub ${hub2Rotate.body.apiKey as string}`);
    expect(hub2RevokedFail.status).toBe(403);

    const up1 = await request(evalBaseUrl)
      .post(`/scanning/batches/${batch1Id}/sheets`)
      .set('Authorization', hub1AuthHeader)
      .field('clientSheetId', 'SH-1')
      .field('sheetSequence', '1')
      .field('referenceNumber', c1.referenceNumber)
      .field('expectedSha256', scan1.sha256)
      .attach('file', scan1.buf, { filename: 's1.png', contentType: 'image/png' });
    expect(up1.status).toBe(201);

    // Corrupted upload must fail cleanly with validation tracking, then can be replaced cleanly
    const corruptBuf = Buffer.from('corrupt-bytes-bad');
    const corruptSha = createHash('sha256').update(corruptBuf).digest('hex');
    const badUp = await request(evalBaseUrl)
      .post(`/scanning/batches/${batch1Id}/sheets`)
      .set('Authorization', hub1AuthHeader)
      .field('clientSheetId', 'SH-CORRUPT')
      .field('sheetSequence', '99')
      .field('referenceNumber', c2.referenceNumber)
      .field('expectedSha256', corruptSha)
      .attach('file', corruptBuf, { filename: 'bad.png', contentType: 'image/png' });
    expect(badUp.status).toBe(400);

    // Try premature completion while sheet 2 is missing -> 409 Conflict
    const prematureComplete = await request(evalBaseUrl)
      .post(`/scanning/batches/${batch1Id}/complete`)
      .set('Authorization', hub1AuthHeader);
    expect(prematureComplete.status).toBe(409);

    // Simulate hub reconnect: resume batch by same idempotencyKey -> returns missingSequences [2]
    const b1Resume = await request(evalBaseUrl)
      .post('/scanning/batches')
      .set('Authorization', hub1AuthHeader)
      .send({
        hubCode,
        examId,
        shiftCode: 'SHIFT-1',
        idempotencyKey: s1Idem,
        expectedSheetCount: 2,
        isTestData: true,
      });
    expect(b1Resume.status).toBe(200);
    expect(b1Resume.body.duplicateBatch).toBe(true);
    expect(b1Resume.body.uploadedSequences).toEqual([1]);
    expect(b1Resume.body.missingSequences).toEqual([2]);

    // Upload sheet 2 via CHUNKED resumable upload + flagged for MANUAL_REVIEW_REQUIRED
    const c2Resp = build150Responses({ 1: 'B', 2: 'B', 12: '' });
    const scan2 = makeScanPng(c2Resp, {
      machineReadable: false,
      reason: 'Smudged corner bubble requires review',
    });
    const chunk0 = scan2.buf.subarray(0, Math.floor(scan2.buf.length / 2));
    const chunk1 = scan2.buf.subarray(Math.floor(scan2.buf.length / 2));

    const chunkInit = await request(evalBaseUrl)
      .post(`/scanning/batches/${batch1Id}/sheets/chunked/init`)
      .set('Authorization', hub1AuthHeader)
      .send({
        clientSheetId: 'SH-2',
        sheetSequence: 2,
        referenceNumber: c2.referenceNumber,
        fileName: 's2.png',
        fileSize: scan2.buf.length,
        expectedSha256: scan2.sha256,
        totalChunks: 2,
      });
    expect(chunkInit.status).toBe(201);
    const sheet2Id = chunkInit.body.sheet.id as string;

    await request(evalBaseUrl)
      .put(`/scanning/sheets/${sheet2Id}/chunks/0`)
      .set('Authorization', hub1AuthHeader)
      .attach('file', chunk0, { filename: 'c0.part', contentType: 'application/octet-stream' });

    // Interrupted before chunk 1 -> resume init shows missingChunkIndices: [1]
    const chunkResume = await request(evalBaseUrl)
      .post(`/scanning/batches/${batch1Id}/sheets/chunked/init`)
      .set('Authorization', hub1AuthHeader)
      .send({
        clientSheetId: 'SH-2',
        sheetSequence: 2,
        referenceNumber: c2.referenceNumber,
        fileName: 's2.png',
        fileSize: scan2.buf.length,
        expectedSha256: scan2.sha256,
        totalChunks: 2,
      });
    expect(chunkResume.body.missingChunkIndices).toEqual([1]);

    await request(evalBaseUrl)
      .put(`/scanning/sheets/${sheet2Id}/chunks/1`)
      .set('Authorization', hub1AuthHeader)
      .attach('file', chunk1, { filename: 'c1.part', contentType: 'application/octet-stream' });

    const commit2 = await request(evalBaseUrl)
      .post(`/scanning/sheets/${sheet2Id}/chunked/commit`)
      .set('Authorization', hub1AuthHeader)
      .send({});
    expect(commit2.status).toBe(200);

    // Re-uploading sheet 1 with same file skips transfer cleanly
    const dupSheet1 = await request(evalBaseUrl)
      .post(`/scanning/batches/${batch1Id}/sheets`)
      .set('Authorization', hub1AuthHeader)
      .field('clientSheetId', 'SH-1')
      .field('sheetSequence', '1')
      .field('referenceNumber', c1.referenceNumber)
      .field('expectedSha256', scan1.sha256)
      .attach('file', scan1.buf, { filename: 's1.png', contentType: 'image/png' });
    expect(dupSheet1.status).toBe(200);
    expect(dupSheet1.body.resumedSkipped).toBe(true);

    // Complete SHIFT-1 batch -> c1 INGESTED, c2 MANUAL_REVIEW_REQUIRED
    const comp1 = await request(evalBaseUrl)
      .post(`/scanning/batches/${batch1Id}/complete`)
      .set('Authorization', hub1AuthHeader);
    expect(comp1.status).toBe(200);
    expect(comp1.body.answerSheetsCreated).toBe(1);
    expect(comp1.body.batch.manualReviewCount).toBe(1);

    // Duplicate completion request does NOT create duplicate records
    const dupComp1 = await request(evalBaseUrl)
      .post(`/scanning/batches/${batch1Id}/complete`)
      .set('Authorization', hub1AuthHeader);
    expect(dupComp1.status).toBe(200);
    expect(dupComp1.body.duplicateCompletion).toBe(true);

    // Attempt to publish results while c2 is awaiting manual review -> blocked (409)
    const premPub = await request(evalBaseUrl)
      .post(`/results/exams/${examId}/publish`)
      .set('x-admin-secret', ADMIN_SECRET)
      .send({});
    expect(premPub.status).toBe(409);

    // Role separation: Hub credential & Candidate credential cannot resolve manual review, revise keys, trigger scoring, or access internal APIs
    const hubManualReviewAttempt = await request(evalBaseUrl)
      .post(`/scanning/sheets/${sheet2Id}/manual-review`)
      .set('Authorization', hub1AuthHeader)
      .send({ resolvedBy: 'rogue-hub', responses: c2Resp });
    expect(hubManualReviewAttempt.status).toBe(403);

    const candManualReviewAttempt = await request(evalBaseUrl)
      .post(`/scanning/sheets/${sheet2Id}/manual-review`)
      .set('Authorization', `Bearer ${c1.token}`)
      .send({ resolvedBy: 'rogue-candidate', responses: c2Resp });
    expect(candManualReviewAttempt.status).toBe(403);

    const hubKeyReviseAttempt = await request(evalBaseUrl)
      .post(`/answer-keys/exams/${examId}/revise`)
      .set('Authorization', hub1AuthHeader)
      .send({ changeSummary: 'rogue', papers: [] });
    expect(hubKeyReviseAttempt.status).toBe(403);

    const candKeyReviseAttempt = await request(evalBaseUrl)
      .post(`/answer-keys/exams/${examId}/revise`)
      .set('Authorization', `Bearer ${c1.token}`)
      .send({ changeSummary: 'rogue', papers: [] });
    expect(candKeyReviseAttempt.status).toBe(403);

    const hubScoringAttempt = await request(evalBaseUrl)
      .post('/scoring/trigger')
      .set('Authorization', hub1AuthHeader)
      .send({ examId });
    expect(hubScoringAttempt.status).toBe(403);

    const unauthInternalLookup = await request(examBaseUrl)
      .get(`/allocations/internal/lookup?examId=${examId}`);
    expect(unauthInternalLookup.status).toBe(401);

    const unauthInternalScoring = await request(evalBaseUrl)
      .post('/internal/scoring/recover')
      .send({ examId });
    expect(unauthInternalScoring.status).toBe(401);

    // Resolve manual review for c2 (Admin/Operator only)
    const resolveRes = await request(evalBaseUrl)
      .post(`/scanning/sheets/${sheet2Id}/manual-review`)
      .set('x-admin-secret', ADMIN_SECRET)
      .send({
        resolvedBy: 'reviewer-alice',
        notes: 'Verified OMR markings visually',
        responses: c2Resp,
      });
    expect(resolveRes.status).toBe(200);

    // Upload & complete SHIFT-2 batch (c3, c4)
    const c3Resp = build150Responses({ 8: 'D', 9: 'B', 10: 'B' });
    const c4Resp = build150Responses({ 8: 'A', 9: 'C', 10: 'C', 11: 'C', 12: '' });
    const scan3 = makeScanPng(c3Resp);
    const scan4 = makeScanPng(c4Resp);

    const b2Create = await request(evalBaseUrl)
      .post('/scanning/batches')
      .set('Authorization', hub1AuthHeader)
      .send({
        hubCode,
        examId,
        shiftCode: 'SHIFT-2',
        idempotencyKey: `idem-s2-${tag}`,
        expectedSheetCount: 2,
        isTestData: true,
      });
    const batch2Id = b2Create.body.batch.id as string;

    await request(evalBaseUrl)
      .post(`/scanning/batches/${batch2Id}/sheets`)
      .set('Authorization', hub1AuthHeader)
      .field('clientSheetId', 'SH-3')
      .field('sheetSequence', '1')
      .field('referenceNumber', c3.referenceNumber)
      .field('expectedSha256', scan3.sha256)
      .attach('file', scan3.buf, { filename: 's3.png', contentType: 'image/png' });
    await request(evalBaseUrl)
      .post(`/scanning/batches/${batch2Id}/sheets`)
      .set('Authorization', hub1AuthHeader)
      .field('clientSheetId', 'SH-4')
      .field('sheetSequence', '2')
      .field('referenceNumber', c4.referenceNumber)
      .field('expectedSha256', scan4.sha256)
      .attach('file', scan4.buf, { filename: 's4.png', contentType: 'image/png' });
    const comp2 = await request(evalBaseUrl)
      .post(`/scanning/batches/${batch2Id}/complete`)
      .set('Authorization', hub1AuthHeader);
    expect(comp2.status).toBe(200);
    expect(comp2.body.answerSheetsCreated).toBe(2);

    // 3. Publish 150Q Provisional Key v1 across SHIFT-1 & SHIFT-2 + score via live scoring-worker
    const worker1 = spawnScoringWorker({ SCORING_JOB_DELAY_MS: '60' });
    const pubV1 = await request(evalBaseUrl)
      .post('/answer-keys/provisional')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({
        examId,
        changeSummary: 'Provisional 150Q Key v1',
        papers: [
          { shiftCode: 'SHIFT-1', totalQuestions: 150, questions: build150Questions() },
          { shiftCode: 'SHIFT-2', totalQuestions: 150, questions: build150Questions() },
        ],
      });
    expect(pubV1.status).toBe(201);
    const v1BatchId = pubV1.body.scoringBatchId as string;

    await pollUntil(
      () => evalPrisma.scoringBatch.findUnique({ where: { id: v1BatchId } }),
      (b) => Boolean(b && b.status === 'COMPLETED' && b.completedJobs === 4),
    );
    await pollUntil(
      () => evalPrisma.normalisationRun.findMany({ where: { examId } }),
      (runs) => runs.length >= 1,
    );
    worker1.kill('SIGKILL');

    // Before v1 is published, candidate sees published: false & result: null
    const prePublishCand = await request(evalBaseUrl)
      .get(`/results/application/${c1.applicationId}`)
      .set('Authorization', `Bearer ${c1.token}`);
    expect(prePublishCand.status).toBe(200);
    expect(prePublishCand.body.published).toBe(false);
    expect(prePublishCand.body.result).toBeNull();

    // Publish Result v1 immediately -> all 4 candidates see immutable v1
    const pubResultV1 = await request(evalBaseUrl)
      .post(`/results/exams/${examId}/publish`)
      .set('x-admin-secret', ADMIN_SECRET)
      .send({});
    expect(pubResultV1.status).toBe(200);
    expect(pubResultV1.body.publication.activeResultVersion).toBe(1);

    const c1V1View = await request(evalBaseUrl)
      .get(`/results/application/${c1.applicationId}`)
      .set('Authorization', `Bearer ${c1.token}`);
    expect(c1V1View.status).toBe(200);
    expect(c1V1View.body.published).toBe(true);
    expect(c1V1View.body.resultVersion).toBe(1);
    expect(c1V1View.body.result.answerKeyVersion).toBe(1);
    expect(c1V1View.body.result.rawMarks).toBe(147.5);
    const c1V1NormMarks = c1V1View.body.result.normalisedMarks as number;

    // 4. Scenario 10 + Result Version Isolation: Revise key (v2), kill worker mid-rescoring, verify ALL candidates still see consistent v1!
    const workerCrash = spawnScoringWorker({ SCORING_JOB_DELAY_MS: '350' });
    const reviseRes = await request(evalBaseUrl)
      .post(`/answer-keys/exams/${examId}/revise`)
      .set('x-admin-secret', ADMIN_SECRET)
      .send({
        changeSummary: 'Accepted B for S1 Q5, dropped S1 Q12 (+1), revised S2 Q8 to D',
        papers: [
          {
            shiftCode: 'SHIFT-1',
            totalQuestions: 150,
            questions: [
              { questionNumber: 5, correctOptions: ['A', 'B'], changeReason: 'Multiple correct' },
              { questionNumber: 12, correctOptions: ['A'], isDropped: true, changeReason: 'Dropped +1' },
            ],
          },
          {
            shiftCode: 'SHIFT-2',
            totalQuestions: 150,
            questions: [
              { questionNumber: 8, correctOptions: ['D'], changeReason: 'Correct option changed to D' },
            ],
          },
        ],
        autoTriggerRescoring: true,
      });
    expect(reviseRes.status).toBe(201);
    expect(reviseRes.body.previousVersionNumber).toBe(1);
    expect(reviseRes.body.affectedSheetCount).toBe(4);
    const v2BatchId = reviseRes.body.rescoringBatch.id as string;

    await pollUntil(
      () => evalPrisma.scoringBatch.findUnique({ where: { id: v2BatchId } }),
      (b) => Boolean(b && b.completedJobs >= 1),
    );
    workerCrash.kill('SIGKILL');

    // Mid-rescore: every candidate must STILL consistently see v1 via BOTH /results/application/:id and /results/me!
    for (const cand of [c1, c2, c3, c4]) {
      const appView = await request(evalBaseUrl)
        .get(`/results/application/${cand.applicationId}`)
        .set('Authorization', `Bearer ${cand.token}`);
      expect(appView.status).toBe(200);
      expect(appView.body.published).toBe(true);
      expect(appView.body.resultVersion).toBe(1);
      expect(appView.body.result.answerKeyVersion).toBe(1);

      const meView = await request(evalBaseUrl)
        .get('/results/me')
        .set('Authorization', `Bearer ${cand.token}`);
      expect(meView.status).toBe(200);
      expect(meView.body.results[0].resultVersion).toBe(1);
      expect(meView.body.results[0].result.answerKeyVersion).toBe(1);
    }
    const midRescoreC1 = await request(evalBaseUrl)
      .get(`/results/application/${c1.applicationId}`)
      .set('Authorization', `Bearer ${c1.token}`);
    expect(midRescoreC1.body.result.rawMarks).toBe(147.5);
    expect(midRescoreC1.body.result.normalisedMarks).toBe(c1V1NormMarks);

    // Premature publication while v2 is half-rescored is blocked (409) and does NOT disrupt v1
    const premV2Pub = await request(evalBaseUrl)
      .post(`/results/exams/${examId}/publish`)
      .set('x-admin-secret', ADMIN_SECRET)
      .send({});
    expect(premV2Pub.status).toBe(409);

    // Restart worker -> recovers unfinished v2 jobs without double counting
    const worker2 = spawnScoringWorker({ SCORING_JOB_DELAY_MS: '40' });
    await pollUntil(
      () => evalPrisma.scoringBatch.findUnique({ where: { id: v2BatchId } }),
      (b) => Boolean(b && b.status === 'COMPLETED' && b.completedJobs === 4),
    );
    await pollUntil(
      () => evalPrisma.examResultVersion.findMany({ where: { examId } }),
      (vers) => vers.some((v) => v.answerKeyVersion === 2 && v.resultVersion === 2),
    );
    worker2.kill('SIGKILL');

    // Concurrent schedule & key revision check (serialized via advisory lock; no torn promotion)
    const futureTime = new Date(Date.now() + 3_600_000).toISOString();
    const schedRes = await request(evalBaseUrl)
      .post(`/results/exams/${examId}/publish`)
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ publishAt: futureTime });
    expect(schedRes.status).toBe(200);
    // v1 remains active & PUBLISHED while v2 is scheduled as pendingResultVersion=2
    expect(schedRes.body.publication.activeResultVersion).toBe(1);
    expect(schedRes.body.publication.pendingResultVersion).toBe(2);

    // Before publishAt, candidates STILL see v1 consistently (v2 not leaked early)
    const beforePromoC1 = await request(evalBaseUrl)
      .get(`/results/application/${c1.applicationId}`)
      .set('Authorization', `Bearer ${c1.token}`);
    expect(beforePromoC1.status).toBe(200);
    expect(beforePromoC1.body.published).toBe(true);
    expect(beforePromoC1.body.resultVersion).toBe(1);
    expect(beforePromoC1.body.result.answerKeyVersion).toBe(1);

    // Advance controllable clock -> v2 atomically promotes!
    const promoRes = await request(evalBaseUrl)
      .post(`/results/exams/${examId}/check-schedule`)
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ currentTime: new Date(Date.now() + 7_200_000).toISOString() });
    expect(promoRes.status).toBe(200);
    expect(promoRes.body.publication.activeResultVersion).toBe(2);
    expect(promoRes.body.publication.pendingResultVersion).toBeNull();

    // Immutable v1 snapshots remain intact in DB alongside active v2 snapshots
    const v1Snapshots = await evalPrisma.candidateResultSnapshot.findMany({
      where: { examId, resultVersion: 1 },
    });
    const v2Snapshots = await evalPrisma.candidateResultSnapshot.findMany({
      where: { examId, resultVersion: 2 },
    });
    expect(v1Snapshots).toHaveLength(4);
    expect(v2Snapshots).toHaveLength(4);
    expect(v1Snapshots.every((s) => s.answerKeyVersion === 1)).toBe(true);
    expect(v2Snapshots.every((s) => s.answerKeyVersion === 2)).toBe(true);

    const c1FinalView = await request(evalBaseUrl)
      .get(`/results/application/${c1.applicationId}`)
      .set('Authorization', `Bearer ${c1.token}`);
    expect(c1FinalView.status).toBe(200);
    expect(c1FinalView.body.published).toBe(true);
    expect(c1FinalView.body.resultVersion).toBe(2);
    expect(c1FinalView.body.result.answerKeyVersion).toBe(2);
    expect(c1FinalView.body.result.previousRawMarks).toBe(147.5);
    // c1 gained +1.25 on Q5 (wrong -> correct) and +1.25 on Q12 (wrong -> dropped) = 150
    expect(c1FinalView.body.result.rawMarks).toBe(150);
    expect(c1FinalView.body.result.marksChanged).toBe(true);
    expect(c1FinalView.body.result.revisionDeltaReason).toContain('Q5');
    expect(c1FinalView.body.result.revisionDeltaReason).toContain('Q12');

    // c3 in SHIFT-2 also revised (Q8 wrong -> correct: +1.25)
    const c3FinalView = await request(evalBaseUrl)
      .get(`/results/application/${c3.applicationId}`)
      .set('Authorization', `Bearer ${c3.token}`);
    expect(c3FinalView.status).toBe(200);
    expect(c3FinalView.body.resultVersion).toBe(2);
    expect(c3FinalView.body.result.answerKeyVersion).toBe(2);
    expect(c3FinalView.body.result.rawMarks).toBeGreaterThan(
      c3FinalView.body.result.previousRawMarks,
    );

    // Candidate privacy guard (c2 cannot access c1's result)
    const privacyBlock = await request(evalBaseUrl)
      .get(`/results/application/${c1.applicationId}`)
      .set('Authorization', `Bearer ${c2.token}`);
    expect(privacyBlock.status).toBe(403);

    // Concurrent publication vs answer-key revision race test (advisory lock serializes both without torn state)
    const [racePub, raceRevise] = await Promise.all([
      request(evalBaseUrl)
        .post(`/results/exams/${examId}/publish`)
        .set('x-admin-secret', ADMIN_SECRET)
        .send({}),
      request(evalBaseUrl)
        .post(`/answer-keys/exams/${examId}/revise`)
        .set('x-admin-secret', ADMIN_SECRET)
        .send({
          changeSummary: 'Concurrent v3 key race check',
          papers: [
            {
              shiftCode: 'SHIFT-1',
              totalQuestions: 150,
              questions: [{ questionNumber: 15, correctOptions: ['A', 'D'], changeReason: 'Race check' }],
            },
          ],
          autoTriggerRescoring: false,
        }),
    ]);
    expect([200, 409]).toContain(racePub.status);
    expect(raceRevise.status).toBe(201);

    // Regardless of lock winner order, candidates consistently see active v2 snapshots (never v3/mixed)
    const postRaceCandView = await request(evalBaseUrl)
      .get(`/results/application/${c1.applicationId}`)
      .set('Authorization', `Bearer ${c1.token}`);
    expect(postRaceCandView.status).toBe(200);
    expect(postRaceCandView.body.published).toBe(true);
    expect(postRaceCandView.body.resultVersion).toBe(2);
    expect(postRaceCandView.body.result.answerKeyVersion).toBe(2);
  }, 60000);
});
