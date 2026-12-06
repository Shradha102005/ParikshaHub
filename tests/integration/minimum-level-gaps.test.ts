import { createHash, randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkMinioConnectivity, checkRedisConnectivity, createLogger } from '@parikshahub/config';
import {
  EVENT_ROUTING_KEYS,
  EVENT_TYPES,
  createEventEnvelope,
  type AllocationRunRequestedV1Payload,
  type CandidatePhotoUpdatedV1Payload,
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
import { createEvaluationApp } from '../../services/evaluation-service/src/app.js';
import {
  HttpApplicationSummaryLookupClient,
  HttpExaminationLookupClient,
} from '../../services/evaluation-service/src/clients.js';
import {
  checkDatabaseHealth as checkEvalDbHealth,
  createPrismaClient as createEvalPrismaClient,
} from '../../services/evaluation-service/src/prisma.js';
import { generateOmrSheetPng } from '../../services/evaluation-service/src/services/omr-image-processor.js';
import { MinioEvaluationStorage } from '../../services/evaluation-service/src/storage/minio.js';
import type { PrismaClient as EvalPrismaClient } from '../../services/evaluation-service/generated/prisma/index.js';
import { createExaminationApp } from '../../services/examination-service/src/app.js';
import { HttpApplicationServiceClient } from '../../services/examination-service/src/application-client.js';
import {
  handleAllocationRunRequestedEvent,
  handleCandidatePhotoUpdatedEvent,
} from '../../services/examination-service/src/consumer.js';
import {
  checkDatabaseHealth as checkExamDbHealth,
  createPrismaClient as createExamPrismaClient,
} from '../../services/examination-service/src/prisma.js';
import { AdmitCardService } from '../../services/examination-service/src/services/admit-card.service.js';
import { AllocationDeadlineScheduler } from '../../services/examination-service/src/services/allocation-scheduler.js';
import { AllocationService } from '../../services/examination-service/src/services/allocation.service.js';
import { MinioAdmitCardStorage } from '../../services/examination-service/src/storage/minio.js';
import type { PrismaClient as ExamPrismaClient } from '../../services/examination-service/generated/prisma/index.js';
import {
  HttpApplicationWorkerClient,
  HttpExaminationWorkerClient,
} from '../../workers/admit-card-worker/src/clients.js';
import { processAdmitCardGenerationJob } from '../../workers/admit-card-worker/src/processor.js';
import { WorkerMinioStorage } from '../../workers/admit-card-worker/src/storage.js';
import { HttpEvaluationWorkerClient } from '../../workers/scoring-worker/src/clients.js';
import { processScoringJob } from '../../workers/scoring-worker/src/processor.js';
import { WorkerMinioSheetStorage } from '../../workers/scoring-worker/src/storage.js';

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

function build150Questions(
  overrides: Partial<Record<number, { correctOptions: string[] }>> = {},
) {
  return Array.from({ length: 150 }, (_, idx) => {
    const q = idx + 1;
    return {
      questionNumber: q,
      correctOptions: overrides[q]?.correctOptions ?? ['A'],
      isDropped: false,
    };
  });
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

describe('Minimum-Level Gap Completion Integration (OMR, Auto-Scheduler, Job Posts, Payment Gate, Replacement Card, Simulators)', () => {
  const logger = createLogger('min-gaps-integration-test', 'error');
  const tag = randomUUID().slice(0, 8);

  let appPrisma: AppPrismaClient;
  let examPrisma: ExamPrismaClient;
  let evalPrisma: EvalPrismaClient;
  let rabbitClient: RabbitMQClient;

  let appStorage: MinioStorageService;
  let examStorage: MinioAdmitCardStorage;
  let evalStorage: MinioEvaluationStorage;

  let appBaseUrl = '';
  let examBaseUrl = '';
  let evalBaseUrl = '';
  const servers: Server[] = [];

  let examServiceClient: HttpApplicationServiceClient;
  let allocationService: AllocationService;
  let admitCardService: AdmitCardService;
  let scheduler: AllocationDeadlineScheduler;

  const createdUserIds: string[] = [];
  const createdExamIds: string[] = [];
  const createdCentreIds: string[] = [];
  const createdHubCodes: string[] = [];
  const createdNotificationIds: string[] = [];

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
    await appStorage.ensureBucket();

    const appExpress = createApplicationApp({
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
      enablePaymentSimulator: true,
    });
    const appSrv = await listenEphemeral(appExpress);
    servers.push(appSrv.server);
    appBaseUrl = appSrv.url;

    examServiceClient = new HttpApplicationServiceClient({
      baseUrl: appBaseUrl,
      adminSecret: ADMIN_SECRET,
      logger,
    });

    allocationService = new AllocationService({
      prisma: examPrisma,
      logger,
      applicationClient: examServiceClient,
      defaultRequirePaymentSettlement: false,
    });

    admitCardService = new AdmitCardService({
      prisma: examPrisma,
      logger,
      bucket: MINIO_BUCKET,
      applicationClient: examServiceClient,
    });

    scheduler = new AllocationDeadlineScheduler({
      prisma: examPrisma,
      applicationClient: examServiceClient,
      logger,
      defaultRequirePaymentSettlement: false,
    });

    const examExpress = createExaminationApp({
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
      applicationClient: examServiceClient,
      storage: examStorage,
      admitCardBucket: MINIO_BUCKET,
      allocationService,
      admitCardService,
      allocationScheduler: scheduler,
    });
    const examSrv = await listenEphemeral(examExpress as unknown as ReturnType<typeof createApplicationApp>);
    servers.push(examSrv.server);
    examBaseUrl = examSrv.url;

    const evalExpress = createEvaluationApp({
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
    });
    const evalSrv = await listenEphemeral(evalExpress as unknown as ReturnType<typeof createApplicationApp>);
    servers.push(evalSrv.server);
    evalBaseUrl = evalSrv.url;
  }, 60000);

  afterAll(async () => {
    await appPrisma.simulatorControlState
      .upsert({
        where: { id: 'default' },
        update: { failNextSmsCount: 0, failNextWhatsappCount: 0 },
        create: { id: 'default', failNextSmsCount: 0, failNextWhatsappCount: 0 },
      })
      .catch(() => undefined);

    await evalPrisma.departmentSimulatorState
      .upsert({
        where: { id: 'default' },
        update: { failNextRequests: 0 },
        create: { id: 'default', failNextRequests: 0 },
      })
      .catch(() => undefined);

    if (createdNotificationIds.length > 0) {
      await appPrisma.notificationSimulationLog
        .deleteMany({ where: { id: { in: createdNotificationIds } } })
        .catch(() => undefined);
    }

    for (const examId of createdExamIds) {
      await evalPrisma.departmentMeritSubmission.deleteMany({ where: { examId } }).catch(() => undefined);
      await evalPrisma.candidateResultSnapshot.deleteMany({ where: { examId } }).catch(() => undefined);
      await evalPrisma.examResultVersion.deleteMany({ where: { examId } }).catch(() => undefined);
      await evalPrisma.normalisationRun.deleteMany({ where: { examId } }).catch(() => undefined);
      await evalPrisma.candidateEvaluation.deleteMany({ where: { examId } }).catch(() => undefined);
      await evalPrisma.scoringJob.deleteMany({ where: { examId } }).catch(() => undefined);
      await evalPrisma.scoringBatch.deleteMany({ where: { examId } }).catch(() => undefined);
      await evalPrisma.answerSheet.deleteMany({ where: { examId } }).catch(() => undefined);
      await evalPrisma.scanUploadSheet.deleteMany({ where: { examId } }).catch(() => undefined);
      await evalPrisma.scanBatch.deleteMany({ where: { examId } }).catch(() => undefined);
      await evalPrisma.answerKeyRevision.deleteMany({ where: { examId } }).catch(() => undefined);

      await examPrisma.admitCard.deleteMany({ where: { examId } }).catch(() => undefined);
      await examPrisma.admitCardJob.deleteMany({ where: { examId } }).catch(() => undefined);
      await examPrisma.admitCardBatch.deleteMany({ where: { examId } }).catch(() => undefined);
      await examPrisma.allocationHistory.deleteMany({ where: { examId } }).catch(() => undefined);
      await examPrisma.candidateAllocation.deleteMany({ where: { examId } }).catch(() => undefined);
      await examPrisma.allocationBatch.deleteMany({ where: { examId } }).catch(() => undefined);
      await examPrisma.submittedApplication.deleteMany({ where: { examId } }).catch(() => undefined);
      await examPrisma.examinationAllocationState.deleteMany({ where: { examId } }).catch(() => undefined);

      await appPrisma.notificationSimulationLog.deleteMany({ where: { applicationId: { not: null }, messageBody: { contains: examId } } }).catch(() => undefined);
      await appPrisma.recruitment.deleteMany({ where: { id: examId } }).catch(() => undefined);
    }

    for (const centreId of createdCentreIds) {
      await examPrisma.examinationCentre.deleteMany({ where: { id: centreId } }).catch(() => undefined);
    }
    for (const hubCode of createdHubCodes) {
      await evalPrisma.scanningHub.deleteMany({ where: { hubCode } }).catch(() => undefined);
    }
    for (const userId of createdUserIds) {
      await appPrisma.user.deleteMany({ where: { id: userId } }).catch(() => undefined);
    }

    for (const srv of servers) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    await rabbitClient?.close().catch(() => undefined);
    await Promise.all([
      appPrisma?.$disconnect(),
      examPrisma?.$disconnect(),
      evalPrisma?.$disconnect(),
    ]).catch(() => undefined);
  });

  async function registerAndSubmitCandidate(params: {
    examId: string;
    label: string;
    dob: string;
    category: string;
    gender: string;
    selectedPostIds?: string[];
    districtIds: [string, string, string];
    payFee?: boolean;
  }) {
    const email = `gaps.${tag}.${params.label}@parikshahub.test`;
    const mobile = `9${String(Math.floor(100000000 + Math.random() * 899999999))}`;
    const reg = await request(appBaseUrl).post('/auth/register').send({
      email,
      mobile,
      password: 'Password123!',
      fullName: `Candidate ${params.label}`,
    });
    expect(reg.status).toBe(201);
    createdUserIds.push(reg.body.user.id);
    const login = await request(appBaseUrl).post('/auth/login').send({
      email,
      password: 'Password123!',
    });
    expect(login.status).toBe(200);
    const token = login.body.accessToken as string;

    const prof = await request(appBaseUrl)
      .patch('/candidates/me')
      .set('Authorization', `Bearer ${token}`)
      .send({
        fullName: `Candidate ${params.label}`,
        dateOfBirth: params.dob,
        gender: params.gender,
        category: params.category,
        address: 'Hyderabad, Telangana',
        districtId: params.districtIds[0],
      });
    expect(prof.status).toBe(200);

    const draft = await request(appBaseUrl)
      .post('/applications')
      .set('Authorization', `Bearer ${token}`)
      .send({
        recruitmentId: params.examId,
        disabilityStatus: false,
        requiresScribe: false,
        districtPreferences: [
          { districtId: params.districtIds[0], preferenceRank: 1 },
          { districtId: params.districtIds[1], preferenceRank: 2 },
          { districtId: params.districtIds[2], preferenceRank: 3 },
        ],
        ...(params.selectedPostIds ? { selectedPostIds: params.selectedPostIds } : {}),
      });
    expect(draft.status).toBe(201);
    const applicationId = draft.body.application.id as string;

    const upPhoto = await request(appBaseUrl)
      .post(`/applications/${applicationId}/documents`)
      .set('Authorization', `Bearer ${token}`)
      .field('documentType', 'PHOTOGRAPH')
      .attach('file', JPEG_HEADER, { filename: 'photo.jpg', contentType: 'image/jpeg' });
    expect(upPhoto.status).toBe(201);

    const upId = await request(appBaseUrl)
      .post(`/applications/${applicationId}/documents`)
      .set('Authorization', `Bearer ${token}`)
      .field('documentType', 'IDENTITY_PROOF')
      .attach('file', PDF_HEADER, { filename: 'id.pdf', contentType: 'application/pdf' });
    expect(upId.status).toBe(201);

    const sub = await request(appBaseUrl)
      .post(`/applications/${applicationId}/submit`)
      .set('Authorization', `Bearer ${token}`)
      .send({});
    expect(sub.status).toBe(200);

    if (params.payFee) {
      const initPay = await request(appBaseUrl)
        .post(`/applications/${applicationId}/payments`)
        .set('Authorization', `Bearer ${token}`)
        .set('Idempotency-Key', `pay-${tag}-${params.label}`)
        .send({});
      expect([200, 201]).toContain(initPay.status);
      const paymentId = initPay.body.payment.id as string;

      const simSuccess = await request(appBaseUrl)
        .post(`/simulator/payments/${paymentId}/success`)
        .set('Authorization', `Bearer ${token}`)
        .send({});
      expect(simSuccess.status).toBe(200);
      const payCheck = await request(appBaseUrl)
        .get(`/applications/${applicationId}/payment`)
        .set('Authorization', `Bearer ${token}`);
      expect(payCheck.status).toBe(200);
      expect(payCheck.body.payment.status).toBe('SUCCESS');
    }

    return {
      token,
      userId: reg.body.user.id as string,
      candidateId: prof.body.profile.id as string,
      applicationId,
      referenceNumber: sub.body.application.referenceNumber as string,
    };
  }

  it('validates Job-Post selection, Deadline Scheduler, Payment Gate, Centre Cancellation + Priority Replacement + Photo Update + QR Verify, Real OMR Raster Processing, and Simulators E2E', async () => {
    const districtsRes = await request(appBaseUrl).get('/locations/districts');
    expect(districtsRes.status).toBe(200);
    const districts = districtsRes.body.districts as Array<{ id: string; name: string }>;
    const d1 = districts[0]!.id;
    const d2 = districts[1]!.id;
    const d3 = districts[2]!.id;

    // 1. Create recruitment with active application window & 2 Job Posts (eligible vs ineligible)
    const futureDeadline = new Date(Date.now() + 600_000).toISOString();
    const recRes = await request(appBaseUrl)
      .post('/internal/recruitments')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({
        title: `Minimum Level E2E Exam ${tag}`,
        description: 'Automated test exam for Phases 2-8 verification',
        totalVacancies: 50,
        examinationFee: 500,
        status: RecruitmentStatus.OPEN,
        applicationStartDate: new Date(Date.now() - 86_400_000).toISOString(),
        applicationEndDate: futureDeadline,
        isTestData: true,
      });
    expect(recRes.status).toBe(201);
    const examId = recRes.body.recruitment.id as string;
    createdExamIds.push(examId);

    const postEligRes = await request(appBaseUrl)
      .post(`/internal/recruitments/${examId}/posts`)
      .set('x-admin-secret', ADMIN_SECRET)
      .send({
        postCode: `ELIG-${tag.slice(0, 4).toUpperCase()}`,
        postName: 'Assistant Section Officer',
        departmentName: 'Finance',
        vacancies: 30,
        minAge: 18,
        maxAge: 40,
        allowedCategories: ['OBC', 'GENERAL'],
        allowedGenders: ['MALE', 'FEMALE'],
      });
    expect(postEligRes.status).toBe(201);
    const eligPostId = postEligRes.body.post.id as string;

    const postIneligRes = await request(appBaseUrl)
      .post(`/internal/recruitments/${examId}/posts`)
      .set('x-admin-secret', ADMIN_SECRET)
      .send({
        postCode: `INELIG-${tag.slice(0, 4).toUpperCase()}`,
        postName: 'Special Cadre Inspector',
        departmentName: 'Home',
        vacancies: 20,
        minAge: 18,
        maxAge: 24,
        allowedCategories: ['SC'],
      });
    expect(postIneligRes.status).toBe(201);
    const ineligPostId = postIneligRes.body.post.id as string;

    // 2. Register Candidate A (OBC, Age 28) & Candidate C (OBC, Age 29) -> test eligible-posts filter & submit
    const candA = await registerAndSubmitCandidate({
      examId,
      label: 'candA',
      dob: '1998-05-10',
      category: 'OBC',
      gender: 'MALE',
      selectedPostIds: [eligPostId],
      districtIds: [d1, d2, d3],
      payFee: false,
    });
    const candC = await registerAndSubmitCandidate({
      examId,
      label: 'candC',
      dob: '1997-08-14',
      category: 'OBC',
      gender: 'FEMALE',
      selectedPostIds: [eligPostId],
      districtIds: [d1, d2, d3],
      payFee: false,
    });

    const eligCheck = await request(appBaseUrl)
      .get(`/recruitments/${examId}/eligible-posts`)
      .set('Authorization', `Bearer ${candA.token}`);
    expect(eligCheck.status).toBe(200);
    expect(eligCheck.body.eligiblePosts.map((p: { id: string }) => p.id)).toEqual([eligPostId]);
    expect(eligCheck.body.ineligiblePosts).toHaveLength(1);
    expect(eligCheck.body.ineligiblePosts[0].post.id).toBe(ineligPostId);

    // Create unpaid Cand B separately to verify draft job-post validation & payment-settlement gate
    const regB = await request(appBaseUrl).post('/auth/register').send({
      email: `gaps.${tag}.candB@parikshahub.test`,
      mobile: `8${String(Math.floor(100000000 + Math.random() * 899999999))}`,
      password: 'Password123!',
      fullName: 'Candidate B',
    });
    expect(regB.status).toBe(201);
    createdUserIds.push(regB.body.user.id);
    const loginB = await request(appBaseUrl).post('/auth/login').send({
      email: `gaps.${tag}.candB@parikshahub.test`,
      password: 'Password123!',
    });
    expect(loginB.status).toBe(200);
    const tokB = loginB.body.accessToken as string;
    await request(appBaseUrl)
      .patch('/candidates/me')
      .set('Authorization', `Bearer ${tokB}`)
      .send({
        fullName: 'Candidate B',
        dateOfBirth: '1998-03-10',
        gender: 'FEMALE',
        category: 'OBC',
        address: 'Warangal, Telangana',
        districtId: d2,
      });

    // Reject ineligible post on draft create
    const badPostDraft = await request(appBaseUrl)
      .post('/applications')
      .set('Authorization', `Bearer ${tokB}`)
      .send({
        recruitmentId: examId,
        districtPreferences: [
          { districtId: d2, preferenceRank: 1 },
          { districtId: d1, preferenceRank: 2 },
          { districtId: d3, preferenceRank: 3 },
        ],
        selectedPostIds: [ineligPostId],
      });
    expect(badPostDraft.status).toBe(400);

    // Reject duplicate post selection
    const dupPostDraft = await request(appBaseUrl)
      .post('/applications')
      .set('Authorization', `Bearer ${tokB}`)
      .send({
        recruitmentId: examId,
        districtPreferences: [
          { districtId: d2, preferenceRank: 1 },
          { districtId: d1, preferenceRank: 2 },
          { districtId: d3, preferenceRank: 3 },
        ],
        selectedPostIds: [eligPostId, eligPostId],
      });
    expect(dupPostDraft.status).toBe(400);

    // Verify selectedJobPosts exposed via internal summary for merit handoff
    const summaryRes = await request(appBaseUrl)
      .get(`/internal/applications/${candA.applicationId}/summary`)
      .set('x-admin-secret', ADMIN_SECRET);
    expect(summaryRes.status).toBe(200);
    expect(summaryRes.body.selectedJobPosts).toHaveLength(1);
    expect(summaryRes.body.selectedJobPosts[0].postCode).toBe(postEligRes.body.post.postCode);

    // 3. Create 2 Centres in d1 & schedule exam
    const centre1Res = await request(examBaseUrl)
      .post('/centres')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({
        centreName: `Centre Primary ${tag}`,
        centreCode: `GP1-${tag.toUpperCase()}`,
        districtId: d1,
        fullAddress: 'Hyderabad Main Campus',
        totalSeatCapacity: 10,
        accessibilityFacilities: {
          wheelchairAccess: true,
          groundFloorAvailable: true,
          scribeRoomSupport: true,
        },
        isTestData: true,
      });
    expect(centre1Res.status).toBe(201);
    const centre1Id = centre1Res.body.centre.id as string;
    createdCentreIds.push(centre1Id);

    const centre2Res = await request(examBaseUrl)
      .post('/centres')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({
        centreName: `Centre Backup ${tag}`,
        centreCode: `GP2-${tag.toUpperCase()}`,
        districtId: d1,
        fullAddress: 'Hyderabad Backup Campus',
        totalSeatCapacity: 10,
        accessibilityFacilities: {
          wheelchairAccess: true,
          groundFloorAvailable: true,
          scribeRoomSupport: true,
        },
        isTestData: true,
      });
    expect(centre2Res.status).toBe(201);
    const centre2Id = centre2Res.body.centre.id as string;
    createdCentreIds.push(centre2Id);

    // Advance deadline into the past so Deadline Scheduler triggers automatic allocation
    const closeRecRes = await request(appBaseUrl)
      .patch(`/internal/recruitments/${examId}`)
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ applicationEndDate: new Date(Date.now() - 10_000).toISOString() });
    expect(closeRecRes.status).toBe(200);

    // Set exam schedule via API; scheduler/tick will sync applicationDeadline automatically
    const schedSet = await request(examBaseUrl)
      .put(`/examinations/${examId}/schedule`)
      .set('x-admin-secret', ADMIN_SECRET)
      .send({
        examDate: '2026-12-28',
        shift: 'SHIFT-1',
      });
    expect(schedSet.status).toBe(200);

    const tick1 = await request(examBaseUrl)
      .post('/allocations/scheduler/tick')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ examId, includeTest: true });
    expect(tick1.status).toBe(200);
    expect(tick1.body.triggeredExamIds).toEqual([examId]);

    const tick2 = await request(examBaseUrl)
      .post('/allocations/scheduler/tick')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ examId, includeTest: true });
    expect(tick2.status).toBe(200);
    expect(tick2.body.triggeredExamIds).toEqual([]);

    // Deliver AllocationRunRequested.v1 event through consumer -> allocates Cand A even when unpaid (requirePaymentSettlement=false)
    const stateRow = await examPrisma.examinationAllocationState.findUnique({ where: { examId } });
    expect(stateRow?.autoAllocationJobId).toBeTruthy();
    const outboxEvent = await examPrisma.outboxEvent.findUnique({
      where: { id: stateRow!.autoAllocationJobId! },
    });
    expect(outboxEvent?.eventType).toBe(EVENT_ROUTING_KEYS.ALLOCATION_RUN_REQUESTED_V1);

    await handleAllocationRunRequestedEvent(
      outboxEvent!.payload as unknown as ReturnType<typeof createEventEnvelope<AllocationRunRequestedV1Payload>>,
      { routingKey: EVENT_ROUTING_KEYS.ALLOCATION_RUN_REQUESTED_V1 },
      logger,
      examPrisma,
      allocationService,
    );

    const allocAfterAuto = await examPrisma.candidateAllocation.findUnique({
      where: { applicationId: candA.applicationId },
    });
    expect(allocAfterAuto?.status).toBe('ALLOCATED');
    const originalCentreId = allocAfterAuto!.centreId!;

    // Verify Payment Gate when requirePaymentSettlement=true blocks unpaid candidates and admits paid ones
    const payGateRec = await request(appBaseUrl)
      .post('/internal/recruitments')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({
        title: `Pay Gate Exam ${tag}`,
        description: 'Payment settlement gate check',
        totalVacancies: 20,
        examinationFee: 500,
        status: RecruitmentStatus.OPEN,
        applicationEndDate: new Date(Date.now() + 86_400_000).toISOString(),
        isTestData: true,
      });
    expect(payGateRec.status).toBe(201);
    const payGateExamId = payGateRec.body.recruitment.id as string;
    createdExamIds.push(payGateExamId);

    const unpaidCand = await registerAndSubmitCandidate({
      examId: payGateExamId,
      label: 'unpaid',
      dob: '1999-01-15',
      category: 'GENERAL',
      gender: 'FEMALE',
      districtIds: [d1, d2, d3],
      payFee: false,
    });
    const paidCand = await registerAndSubmitCandidate({
      examId: payGateExamId,
      label: 'paid',
      dob: '1999-02-20',
      category: 'GENERAL',
      gender: 'MALE',
      districtIds: [d1, d2, d3],
      payFee: true,
    });

    const gateRun = await allocationService.runAllocation(payGateExamId, {
      syncFromApplicationService: true,
      requirePaymentSettlement: true,
    });
    expect(gateRun.totalEligible).toBe(1);
    expect(gateRun.allocatedCount).toBe(1);
    const paidRow = await examPrisma.candidateAllocation.findUnique({
      where: { applicationId: paidCand.applicationId },
    });
    const unpaidRow = await examPrisma.candidateAllocation.findUnique({
      where: { applicationId: unpaidCand.applicationId },
    });
    expect(paidRow?.status).toBe('ALLOCATED');
    expect(unpaidRow).toBeNull();

    // 4. Admit Card Lifecycle: generate initial -> verify VALID -> cancel allocated centre -> reallocate -> old QR INVALIDATED -> priority replacement (-R2) -> photo update regen
    const gen1 = await admitCardService.triggerGenerationBatch(examId);
    expect(gen1.jobsCreated).toBe(2);
    const job1 = await examPrisma.admitCardJob.findFirst({
      where: { batchId: gen1.batch.id, applicationId: candA.applicationId },
    });
    expect(job1).toBeTruthy();

    const workerDeps = {
      workerId: `worker-test-${tag}`,
      examClient: new HttpExaminationWorkerClient({
        baseUrl: examBaseUrl,
        adminSecret: ADMIN_SECRET,
      }),
      appClient: new HttpApplicationWorkerClient({
        baseUrl: appBaseUrl,
        adminSecret: ADMIN_SECRET,
      }),
      storage: new WorkerMinioStorage({
        endpoint: MINIO_ENDPOINT,
        accessKey: MINIO_ACCESS_KEY,
        secretKey: MINIO_SECRET_KEY,
        bucket: MINIO_BUCKET,
        logger,
      }),
      logger,
      maxRetries: 3,
    };

    await processAdmitCardGenerationJob(
      createEventEnvelope({
        eventId: randomUUID(),
        eventType: EVENT_TYPES.ADMIT_CARD_GENERATION_REQUESTED,
        eventVersion: 'v1',
        timestamp: new Date().toISOString(),
        payload: {
          jobId: job1!.id,
          batchId: job1!.batchId,
          examId,
          applicationId: candA.applicationId,
          candidateId: candA.candidateId,
          attempt: 1,
          requestedAt: new Date().toISOString(),
        },
      }),
      { routingKey: EVENT_ROUTING_KEYS.ADMIT_CARD_GENERATION_REQUESTED_V1, redelivered: false },
      workerDeps,
    );

    const cardV1 = await examPrisma.admitCard.findUnique({
      where: { applicationId: candA.applicationId },
    });
    expect(cardV1?.isValid).toBe(true);

    const verifyValidRes = await request(examBaseUrl)
      .post('/admit-cards/verify')
      .send({ qrPayload: cardV1!.qrCodePayload });
    expect(verifyValidRes.status).toBe(200);
    expect(verifyValidRes.body.valid).toBe(true);
    expect(verifyValidRes.body.status).toBe('VALID');

    // Cancel the allocated centre
    const cancelRes = await request(examBaseUrl)
      .post(`/centres/${originalCentreId}/cancel`)
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ examId, reason: 'Structural maintenance' });
    expect(cancelRes.status).toBe(200);

    // Old QR immediately reports INVALIDATED
    const verifyInvalidRes = await request(examBaseUrl)
      .post('/admit-cards/verify')
      .send({ qrPayload: cardV1!.qrCodePayload });
    expect(verifyInvalidRes.status).toBe(200);
    expect(verifyInvalidRes.body.valid).toBe(false);
    expect(verifyInvalidRes.body.status).toBe('INVALIDATED');

    // Run targeted reallocation -> moves to alternate active centre + creates priority 9 REPLACEMENT batch + sends 1 SMS
    const reallocRes = await request(examBaseUrl)
      .post('/allocations/reallocate')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ examId });
    expect(reallocRes.status).toBe(200);
    expect(reallocRes.body.reallocatedCount).toBeGreaterThanOrEqual(1);
    expect(reallocRes.body.replacementBatch?.batch?.batchKind).toBe('REPLACEMENT');
    expect(reallocRes.body.replacementBatch?.batch?.priority).toBe(9);

    const repJob = await examPrisma.admitCardJob.findFirst({
      where: {
        batchId: reallocRes.body.replacementBatch.batch.id,
        applicationId: candA.applicationId,
      },
    });
    expect(repJob).toBeTruthy();

    await processAdmitCardGenerationJob(
      createEventEnvelope({
        eventId: randomUUID(),
        eventType: EVENT_TYPES.ADMIT_CARD_REPLACEMENT_REQUESTED,
        eventVersion: 'v1',
        timestamp: new Date().toISOString(),
        payload: {
          jobId: repJob!.id,
          batchId: repJob!.batchId,
          examId,
          applicationId: candA.applicationId,
          candidateId: candA.candidateId,
          attempt: 1,
          requestedAt: new Date().toISOString(),
        },
      }),
      { routingKey: EVENT_ROUTING_KEYS.ADMIT_CARD_REPLACEMENT_REQUESTED_V1, redelivered: false },
      workerDeps,
    );

    const cardV2 = await examPrisma.admitCard.findUnique({
      where: { applicationId: candA.applicationId },
    });
    expect(cardV2?.isValid).toBe(true);
    expect(cardV2?.admitCardNumber).toContain('-R2');

    // Old card payload presented against superseded -R2 also reports INVALIDATED!
    const verifyOldPresentedAgain = await request(examBaseUrl)
      .post('/admit-cards/verify')
      .send({ qrPayload: cardV1!.qrCodePayload });
    expect(verifyOldPresentedAgain.status).toBe(200);
    expect(verifyOldPresentedAgain.body.valid).toBe(false);
    expect(verifyOldPresentedAgain.body.status).toBe('INVALIDATED');

    // Notification log has at most 1 entry for centre-reallocated:...
    const reallocNotifCount = await appPrisma.notificationSimulationLog.count({
      where: { idempotencyKey: `centre-reallocated:${examId}:${candA.applicationId}` },
    });
    expect(reallocNotifCount).toBe(1);

    // Post-submission photo update -> queues replacement regeneration
    const photoUpdateRes = await request(appBaseUrl)
      .post(`/applications/${candA.applicationId}/photo-update`)
      .set('Authorization', `Bearer ${candA.token}`)
      .attach('file', JPEG_HEADER, { filename: 'photo_new.jpg', contentType: 'image/jpeg' });
    expect(photoUpdateRes.status).toBe(200);
    expect(photoUpdateRes.body.photoUpdateEventQueued).toBe(true);

    const photoOutbox = await appPrisma.outboxEvent.findFirst({
      where: {
        aggregateId: candA.applicationId,
        eventType: EVENT_ROUTING_KEYS.CANDIDATE_PHOTO_UPDATED_V1,
      },
      orderBy: { createdAt: 'desc' },
    });
    expect(photoOutbox).toBeTruthy();

    await handleCandidatePhotoUpdatedEvent(
      photoOutbox!.payload as unknown as ReturnType<typeof createEventEnvelope<CandidatePhotoUpdatedV1Payload>>,
      { routingKey: EVENT_ROUTING_KEYS.CANDIDATE_PHOTO_UPDATED_V1 },
      logger,
      examPrisma,
      admitCardService,
    );

    const afterPhotoCard = await examPrisma.admitCard.findUnique({
      where: { applicationId: candA.applicationId },
    });
    expect(afterPhotoCard?.isValid).toBe(false);

    // 5. Real Raster OMR Processing via MinIO + Manual Review Ambiguous Sheet + Publish + Department & Notification Simulators
    const hubCode = `HUB-GAP-${tag.toUpperCase()}`;
    createdHubCodes.push(hubCode);
    const hubRes = await request(evalBaseUrl)
      .post('/scanning/hubs')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ hubCode, hubName: 'Gap Raster OMR Hub', districtName: 'Hyderabad' });
    expect(hubRes.status).toBe(201);
    const hubAuth = `Hub ${hubRes.body.apiKey as string}`;

    const batchRes = await request(evalBaseUrl)
      .post('/scanning/batches')
      .set('Authorization', hubAuth)
      .send({
        hubCode,
        examId,
        shiftCode: 'SHIFT-1',
        idempotencyKey: `omr-raster-${tag}`,
        expectedSheetCount: 2,
        isTestData: true,
      });
    expect(batchRes.status).toBe(201);
    const scanBatchId = batchRes.body.batch.id as string;

    // Sheet 1: authentic skewed raster OMR PNG (NO explicitResponses / NO PARIKSHA_OMR_V1 text!)
    const rasterResponses: Record<string, string> = {};
    for (let q = 1; q <= 150; q += 1) {
      rasterResponses[String(q)] = q === 1 ? 'A' : q === 2 ? 'B' : 'A';
    }
    const cleanRasterPng = generateOmrSheetPng({
      responses: rasterResponses,
      rotationDeg: 0.7,
      brightnessShift: -6,
    });
    const cleanSha = createHash('sha256').update(cleanRasterPng).digest('hex');

    const upRaster = await request(evalBaseUrl)
      .post(`/scanning/batches/${scanBatchId}/sheets`)
      .set('Authorization', hubAuth)
      .field('clientSheetId', 'RASTER-1')
      .field('sheetSequence', '1')
      .field('applicationId', candA.applicationId)
      .field('referenceNumber', candA.referenceNumber)
      .field('expectedSha256', cleanSha)
      .attach('file', cleanRasterPng, { filename: 'omr1.png', contentType: 'image/png' });
    expect(upRaster.status).toBe(201);

    // Sheet 2 (Candidate C): ambiguous multi-marked raster -> must be flagged MANUAL_REVIEW_REQUIRED
    const ambiguousPng = generateOmrSheetPng({
      responses: rasterResponses,
      multiMarkQuestions: [{ questionNumber: 1, options: ['A', 'B'] }],
    });
    const ambigSha = createHash('sha256').update(ambiguousPng).digest('hex');

    const upAmbig = await request(evalBaseUrl)
      .post(`/scanning/batches/${scanBatchId}/sheets`)
      .set('Authorization', hubAuth)
      .field('clientSheetId', 'RASTER-AMBIG-2')
      .field('sheetSequence', '2')
      .field('applicationId', candC.applicationId)
      .field('referenceNumber', candC.referenceNumber)
      .field('expectedSha256', ambigSha)
      .attach('file', ambiguousPng, { filename: 'omr2.png', contentType: 'image/png' });
    expect(upAmbig.status).toBe(201);

    const completeScan = await request(evalBaseUrl)
      .post(`/scanning/batches/${scanBatchId}/complete`)
      .set('Authorization', hubAuth)
      .send({});
    expect(completeScan.status).toBe(200);
    expect(completeScan.body.batch.ingestedSheetCount).toBe(1);
    expect(completeScan.body.batch.manualReviewCount).toBe(1);

    // Operator resolves the multi-marked manual-review sheet (unblocking result publication)
    const ambigSheetId = upAmbig.body.sheet.id as string;
    const revResolve = await request(evalBaseUrl)
      .post(`/scanning/sheets/${ambigSheetId}/manual-review`)
      .set('x-admin-secret', ADMIN_SECRET)
      .send({
        resolvedBy: 'operator-gaps',
        notes: 'Operator verified Q1 response visually',
        responses: rasterResponses,
      });
    expect(revResolve.status).toBe(200);

    const ingestedSheet = await evalPrisma.answerSheet.findFirst({
      where: { examId, applicationId: candA.applicationId },
    });
    expect(ingestedSheet).toBeTruthy();
    expect(ingestedSheet!.omrProcessingVersion).toBe('omr-raster-homography-v2');
    expect(ingestedSheet!.omrConfidence).toBeGreaterThan(0.5);
    expect(ingestedSheet!.imageProcessedAt).toBeTruthy();
    expect((ingestedSheet!.responses as Record<string, string>)['1']).toBe('A');
    expect((ingestedSheet!.responses as Record<string, string>)['2']).toBe('B');

    // Publish provisional answer key (1=A, 2=B, 3..150=A), score & normalise & publish
    const keyRes = await request(evalBaseUrl)
      .post('/answer-keys/provisional')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({
        examId,
        changeSummary: 'Initial key',
        papers: [
          {
            shiftCode: 'SHIFT-1',
            totalQuestions: 150,
            questions: build150Questions({ 2: { correctOptions: ['B'] } }),
          },
        ],
      });
    expect(keyRes.status).toBe(201);

    const scoreRes = await request(evalBaseUrl)
      .post('/scoring/trigger')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ examId });
    expect([200, 202]).toContain(scoreRes.status);
    const scoreBatchId = scoreRes.body.batch.id as string;

    // Score directly via internal claim/complete or scoring engine path isn't running a worker here, so claim + complete cleanly
    const jobsToScore = await evalPrisma.scoringJob.findMany({ where: { batchId: scoreBatchId } });
    expect(jobsToScore.length).toBe(2);
    const scoreDeps = {
      workerId: `scorer-${tag}`,
      evalClient: new HttpEvaluationWorkerClient({
        baseUrl: evalBaseUrl,
        adminSecret: ADMIN_SECRET,
      }),
      storage: new WorkerMinioSheetStorage({
        endpoint: MINIO_ENDPOINT,
        accessKey: MINIO_ACCESS_KEY,
        secretKey: MINIO_SECRET_KEY,
      }),
      logger,
      maxRetries: 3,
    };
    for (const jobToScore of jobsToScore) {
      await processScoringJob(
        createEventEnvelope({
          eventId: randomUUID(),
          eventType: EVENT_TYPES.SCORING_REQUESTED,
          eventVersion: 'v1',
          timestamp: new Date().toISOString(),
          payload: {
            jobId: jobToScore.id,
            batchId: jobToScore.batchId,
            examId,
            answerSheetId: jobToScore.answerSheetId,
            applicationId: jobToScore.applicationId,
            candidateId: jobToScore.candidateId,
            shiftCode: jobToScore.shiftCode,
            answerKeyRevisionId: jobToScore.answerKeyRevisionId,
            answerKeyVersion: jobToScore.answerKeyVersion,
            jobKind: jobToScore.jobKind,
            attempt: 1,
            requestedAt: new Date().toISOString(),
          },
        }),
        { routingKey: EVENT_ROUTING_KEYS.SCORING_REQUESTED_V1, redelivered: false },
        scoreDeps,
      );
    }

    const normRes = await request(evalBaseUrl)
      .post(`/results/exams/${examId}/normalise`)
      .set('x-admin-secret', ADMIN_SECRET)
      .send({});
    expect(normRes.status).toBe(200);

    const pubRes = await request(evalBaseUrl)
      .post(`/results/exams/${examId}/publish`)
      .set('x-admin-secret', ADMIN_SECRET)
      .send({});
    expect(pubRes.status).toBe(200);

    // Candidate result lookup end-to-end (GET /results/application/:id and GET /results/me)
    const candAppResult = await request(evalBaseUrl)
      .get(`/results/application/${candA.applicationId}`)
      .set('Authorization', `Bearer ${candA.token}`);
    expect(candAppResult.status).toBe(200);
    expect(candAppResult.body.published).toBe(true);
    expect(candAppResult.body.resultVersion).toBeGreaterThanOrEqual(1);
    expect(candAppResult.body.result.rawMarks).toBe(150);

    const candMeResult = await request(evalBaseUrl)
      .get('/results/me')
      .set('Authorization', `Bearer ${candA.token}`);
    expect(candMeResult.status).toBe(200);
    expect(candMeResult.body.results.some((r: { applicationId: string }) => r.applicationId === candA.applicationId)).toBe(true);

    // SMS Simulator Failure Injection + Idempotent Retry
    await request(appBaseUrl)
      .post('/simulators/notifications/config')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ failNextSmsCount: 1, failNextWhatsappCount: 0 });

    const smsKey = `sms-gap-test-${tag}`;
    const smsFail = await request(appBaseUrl)
      .post('/simulators/notifications/dispatch')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({
        channel: 'SMS',
        idempotencyKey: smsKey,
        recipient: '9999999999',
        applicationId: candA.applicationId,
        eventType: 'TEST_FAILURE',
        messageBody: 'Test SMS retry',
      });
    expect(smsFail.status).toBe(503);
    expect(smsFail.body.log?.status).toBe('FAILED');
    createdNotificationIds.push(smsFail.body.log.id);

    const smsRetry = await request(appBaseUrl)
      .post('/simulators/notifications/retry')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ applicationId: candA.applicationId });
    expect(smsRetry.status).toBe(200);
    expect(smsRetry.body.deliveredCount).toBeGreaterThanOrEqual(1);

    const smsDup = await request(appBaseUrl)
      .post('/simulators/notifications/dispatch')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({
        channel: 'SMS',
        idempotencyKey: smsKey,
        recipient: '9999999999',
        applicationId: candA.applicationId,
        eventType: 'TEST_FAILURE',
        messageBody: 'Test SMS retry',
      });
    expect(smsDup.status).toBe(200);
    expect(smsDup.body.duplicateSkipped).toBe(true);

    // WhatsApp Simulator Failure Injection + Idempotent Retry
    await request(appBaseUrl)
      .post('/simulators/notifications/config')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ failNextSmsCount: 0, failNextWhatsappCount: 1 });

    const waKey = `wa-gap-test-${tag}`;
    const waFail = await request(appBaseUrl)
      .post('/simulators/notifications/dispatch')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({
        channel: 'WHATSAPP',
        idempotencyKey: waKey,
        recipient: '9999999999',
        applicationId: candA.applicationId,
        eventType: 'TEST_WA_FAILURE',
        messageBody: 'Test WhatsApp retry',
      });
    expect(waFail.status).toBe(503);
    expect(waFail.body.log?.status).toBe('FAILED');
    createdNotificationIds.push(waFail.body.log.id);

    const waRetry = await request(appBaseUrl)
      .post('/simulators/notifications/retry')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ applicationId: candA.applicationId });
    expect(waRetry.status).toBe(200);
    expect(waRetry.body.deliveredCount).toBeGreaterThanOrEqual(1);

    // Inject 2 failures (one per candidate snapshot) -> triggers 503 for all, then retry delivers all!
    const deptCfgFail = await request(evalBaseUrl)
      .post('/simulators/department/config')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ failNextRequests: 2 });
    expect(deptCfgFail.status).toBe(200);

    const handoffFail = await request(evalBaseUrl)
      .post('/simulators/department/merit-handoff')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ examId });
    expect(handoffFail.status).toBe(503);
    expect(handoffFail.body.failedCount).toBe(2);

    const handoffRetry = await request(evalBaseUrl)
      .post('/simulators/department/retry')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ examId });
    expect(handoffRetry.status).toBe(200);
    expect(handoffRetry.body.deliveredCount).toBe(2);
    expect(handoffRetry.body.submissions[0].selectedJobPosts[0].postCode).toBe(
      postEligRes.body.post.postCode,
    );
  }, 90000);
});
