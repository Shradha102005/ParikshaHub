import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkRedisConnectivity, createLogger } from '@parikshahub/config';
import {
  EVENT_ROUTING_KEYS,
  type AllocationRunRequestedV1Payload,
  type createEventEnvelope,
} from '@parikshahub/contracts';
import { RabbitMQClient } from '@parikshahub/messaging';
import {
  SIMULATION_CENTRE_DEFINITIONS,
  seedSimulationCentresViaApi,
} from '../../services/examination-service/prisma/seed-simulation-centres.js';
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
import { HttpApplicationServiceClient } from '../../services/examination-service/src/application-client.js';
import { handleAllocationRunRequestedEvent } from '../../services/examination-service/src/consumer.js';
import {
  checkDatabaseHealth as checkExamDbHealth,
  createPrismaClient as createExamPrismaClient,
} from '../../services/examination-service/src/prisma.js';
import { AllocationDeadlineScheduler } from '../../services/examination-service/src/services/allocation-scheduler.js';
import { AllocationService } from '../../services/examination-service/src/services/allocation.service.js';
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

const JPEG_HEADER = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00]);
const PDF_HEADER = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n');

async function listenEphemeral(app: ReturnType<typeof createApplicationApp>): Promise<{ server: Server; url: string }> {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({ server, url: `http://127.0.0.1:${port}` });
    });
  });
}

describe('Telangana Simulation Examination Centres & Allocation Readiness', () => {
  const logger = createLogger('sim-centres-test', 'error');
  const tag = randomUUID().slice(0, 8);

  let appPrisma: AppPrismaClient;
  let examPrisma: ExamPrismaClient;
  let rabbitClient: RabbitMQClient;

  let appBaseUrl = '';
  let examBaseUrl = '';
  const servers: Server[] = [];

  let allocationService: AllocationService;
  const createdUserIds: string[] = [];
  const createdExamIds: string[] = [];
  const createdCentreIds: string[] = [];

  beforeAll(async () => {
    appPrisma = createAppPrismaClient(APP_DATABASE_URL);
    examPrisma = createExamPrismaClient(EXAM_DATABASE_URL);
    await Promise.all([appPrisma.$connect(), examPrisma.$connect()]);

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
    allocationService = new AllocationService({
      prisma: examPrisma,
      logger,
      applicationClient: appClient,
      defaultRequirePaymentSettlement: false,
    });
    const scheduler = new AllocationDeadlineScheduler({
      prisma: examPrisma,
      applicationClient: appClient,
      logger,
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
        allocationScheduler: scheduler,
      }) as unknown as ReturnType<typeof createApplicationApp>,
    );
    servers.push(examSrv.server);
    examBaseUrl = examSrv.url;
  }, 45000);

  afterAll(async () => {
    for (const id of createdExamIds) {
      await examPrisma.allocationHistory.deleteMany({ where: { examId: id } }).catch(() => undefined);
      await examPrisma.candidateAllocation.deleteMany({ where: { examId: id } }).catch(() => undefined);
      await examPrisma.allocationBatch.deleteMany({ where: { examId: id } }).catch(() => undefined);
      await examPrisma.submittedApplication.deleteMany({ where: { examId: id } }).catch(() => undefined);
      await examPrisma.examinationAllocationState.deleteMany({ where: { examId: id } }).catch(() => undefined);
      await examPrisma.examinationSchedule.deleteMany({ where: { examId: id } }).catch(() => undefined);
      await appPrisma.recruitment.deleteMany({ where: { id } }).catch(() => undefined);
    }
    for (const cId of createdCentreIds) {
      await examPrisma.examinationCentre.deleteMany({ where: { id: cId } }).catch(() => undefined);
    }
    for (const uId of createdUserIds) {
      await appPrisma.user.deleteMany({ where: { id: uId } }).catch(() => undefined);
    }
    for (const srv of servers) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    await rabbitClient?.close().catch(() => undefined);
    await Promise.all([appPrisma?.$disconnect(), examPrisma?.$disconnect()]).catch(() => undefined);
  });

  it('seeds 18 simulation centres idempotently across 10 Telangana districts, never alters real centres, and powers scheduler + manual allocation', async () => {
    // 1. Seed a real non-simulation centre and confirm re-seeding never overwrites or removes it
    const distRes = await request(appBaseUrl).get('/locations/districts');
    const districts = distRes.body.districts as Array<{ id: string; code: string; name: string }>;
    const byCode = new Map(districts.map((d) => [d.code, d]));

    const realRes = await request(examBaseUrl)
      .post('/centres')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({
        centreName: `Real Permanent Centre ${tag}`,
        centreCode: `REAL-${tag.toUpperCase()}`,
        districtId: byCode.get('TG-HYD')!.id,
        fullAddress: 'Abids Main Road, Hyderabad',
        totalSeatCapacity: 250,
        isSimulation: false,
        isTestData: false,
      });
    expect(realRes.status).toBe(201);
    createdCentreIds.push(realRes.body.centre.id);

    // Run idempotent seed twice
    const run1 = await seedSimulationCentresViaApi({
      applicationServiceUrl: appBaseUrl,
      examinationServiceUrl: examBaseUrl,
      adminSecret: ADMIN_SECRET,
    });
    const run2 = await seedSimulationCentresViaApi({
      applicationServiceUrl: appBaseUrl,
      examinationServiceUrl: examBaseUrl,
      adminSecret: ADMIN_SECRET,
    });

    expect(run1.totalSimulationCentresInDb).toBe(18);
    expect(run2.totalSimulationCentresInDb).toBe(18);
    expect(run2.createdCount).toBe(0);
    expect(run2.byDistrict).toHaveLength(10);

    // Verify Real Permanent Centre stayed untouched with isSimulation === false
    const realCheck = await request(examBaseUrl).get(`/centres/${realRes.body.centre.id}`);
    expect(realCheck.status).toBe(200);
    expect(realCheck.body.centre.isSimulation).toBe(false);
    expect(realCheck.body.centre.centreName).toBe(`Real Permanent Centre ${tag}`);

    // Verify capacities between 100 and 500, accessibility mix, sessions, and constrained Mahabubnagar
    const simListRes = await request(examBaseUrl).get('/centres?isSimulation=true');
    expect(simListRes.status).toBe(200);
    const simCentres = simListRes.body.centres as Array<{
      centreCode: string;
      districtName: string;
      totalSeatCapacity: number;
      isSimulation: boolean;
      accessibilityFacilities: {
        wheelchairAccess: boolean;
        groundFloorAvailable: boolean;
        scribeRoomSupport: boolean;
      };
      availableSessions: Array<{ examDate: string; shift: string; sessionKey: string }>;
    }>;
    expect(simCentres).toHaveLength(18);
    for (const c of simCentres) {
      expect(c.isSimulation).toBe(true);
      expect(c.totalSeatCapacity).toBeGreaterThanOrEqual(100);
      expect(c.totalSeatCapacity).toBeLessThanOrEqual(500);
      expect(c.availableSessions.length).toBeGreaterThanOrEqual(1);
    }
    const mbnTotal = simCentres
      .filter((c) => c.districtName === 'Mahabubnagar')
      .reduce((acc, c) => acc + c.totalSeatCapacity, 0);
    expect(mbnTotal).toBe(100);

    // 2. Verify AllocationDeadlineScheduler & manual allocation use the seeded simulation centres
    // Use an isolated isTestData=false exam cleaned up in afterAll, registering:
    //  - Candidate 1 (prefers Hyderabad, requires wheelchair + scribe -> allocated to SIM-HYD-01 / REAL)
    //  - Candidate 2 (prefers Rangareddy, standard -> allocated to SIM-RRD-01)
    //  - Candidate 3 (prefers Mahabubnagar ONLY across 3 slots, requires wheelchair -> UNALLOCATED because SIM-MBN-01 lacks wheelchair!)
    const recRes = await request(appBaseUrl)
      .post('/internal/recruitments')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({
        title: `Simulation Centre Allocation Exam ${tag}`,
        description: 'Verifies simulation centres with deadline scheduler',
        totalVacancies: 100,
        examinationFee: 500,
        status: RecruitmentStatus.OPEN,
        applicationStartDate: new Date(Date.now() - 86_400_000).toISOString(),
        applicationEndDate: new Date(Date.now() + 600_000).toISOString(),
        isTestData: false,
      });
    expect(recRes.status).toBe(201);
    const examId = recRes.body.recruitment.id as string;
    createdExamIds.push(examId);

    const submitCand = async (params: {
      label: string;
      prefs: [string, string, string];
      disabilityStatus: boolean;
      requiresScribe: boolean;
    }) => {
      const email = `simctr.${tag}.${params.label}@parikshahub.test`;
      const reg = await request(appBaseUrl).post('/auth/register').send({
        email,
        password: 'Password123!',
        fullName: params.label,
      });
      createdUserIds.push(reg.body.user.id);
      const login = await request(appBaseUrl)
        .post('/auth/login')
        .send({ email, password: 'Password123!' });
      const tok = login.body.accessToken as string;
      await request(appBaseUrl)
        .patch('/candidates/me')
        .set('Authorization', `Bearer ${tok}`)
        .send({ fullName: params.label, dateOfBirth: '1998-05-15' });
      const draft = await request(appBaseUrl)
        .post('/applications')
        .set('Authorization', `Bearer ${tok}`)
        .send({
          recruitmentId: examId,
          disabilityStatus: params.disabilityStatus,
          requiresScribe: params.requiresScribe,
          districtPreferences: [
            { districtId: params.prefs[0], preferenceRank: 1 },
            { districtId: params.prefs[1], preferenceRank: 2 },
            { districtId: params.prefs[2], preferenceRank: 3 },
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
      expect(sub.status).toBe(200);
      return appId;
    };

    const hydId = byCode.get('TG-HYD')!.id;
    const rrdId = byCode.get('TG-RRD')!.id;
    const mdlId = byCode.get('TG-MDL')!.id;
    const mbnId = byCode.get('TG-MBN')!.id;
    const nlgId = byCode.get('TG-NLG')!.id;
    const krmId = byCode.get('TG-KRM')!.id;

    const appHydPwbd = await submitCand({
      label: 'hyd-pwbd',
      prefs: [hydId, rrdId, mdlId],
      disabilityStatus: true,
      requiresScribe: true,
    });
    const appRrd = await submitCand({
      label: 'rrd-std',
      prefs: [rrdId, hydId, mdlId],
      disabilityStatus: false,
      requiresScribe: false,
    });
    const appMbnIncompat = await submitCand({
      label: 'mbn-pwbd-incompat',
      prefs: [mbnId, nlgId, krmId],
      disabilityStatus: true,
      requiresScribe: true,
    });

    // Advance closing deadline -> AllocationDeadlineScheduler tick triggers AllocationRunRequested.v1
    await request(appBaseUrl)
      .patch(`/internal/recruitments/${examId}`)
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ applicationEndDate: new Date(Date.now() - 5000).toISOString() });

    await request(examBaseUrl)
      .put(`/examinations/${examId}/schedule`)
      .set('x-admin-secret', ADMIN_SECRET)
      .send({
        examDate: '2026-10-18',
        shift: 'Forenoon (09:30 AM - 12:30 PM)',
      });

    const tick = await request(examBaseUrl)
      .post('/allocations/scheduler/tick')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ examId });
    expect(tick.status).toBe(200);
    expect(tick.body.triggeredExamIds).toEqual([examId]);

    const stateRow = await examPrisma.examinationAllocationState.findUnique({ where: { examId } });
    const outboxEvent = await examPrisma.outboxEvent.findUnique({
      where: { id: stateRow!.autoAllocationJobId! },
    });

    await handleAllocationRunRequestedEvent(
      outboxEvent!.payload as unknown as ReturnType<
        typeof createEventEnvelope<AllocationRunRequestedV1Payload>
      >,
      { routingKey: EVENT_ROUTING_KEYS.ALLOCATION_RUN_REQUESTED_V1 },
      logger,
      examPrisma,
      allocationService,
    );

    const [allocHyd, allocRrd, allocMbn] = await Promise.all([
      examPrisma.candidateAllocation.findUnique({
        where: { applicationId: appHydPwbd },
        include: { centre: true },
      }),
      examPrisma.candidateAllocation.findUnique({
        where: { applicationId: appRrd },
        include: { centre: true },
      }),
      examPrisma.candidateAllocation.findUnique({
        where: { applicationId: appMbnIncompat },
        include: { centre: true },
      }),
    ]);

    expect(allocHyd?.status).toBe('ALLOCATED');
    expect(allocHyd?.centre?.districtName).toBe('Hyderabad');
    expect(allocHyd?.accessibilitySatisfied).toBe(true);

    expect(allocRrd?.status).toBe('ALLOCATED');
    expect(allocRrd?.centre?.centreCode).toBe('SIM-RRD-01');

    // Candidate 3 prefers Mahabubnagar (SIM-MBN-01, no wheelchair/scribe), then Nalgonda (SIM-NLG-01, no scribe/wheelchair),
    // falls back to Rank 3 Karimnagar SIM-KRM-01 which DOES support wheelchair + scribe!
    expect(allocMbn?.status).toBe('ALLOCATED');
    expect(allocMbn?.centre?.centreCode).toBe('SIM-KRM-01');
    expect(allocMbn?.preferenceRankUsed).toBe(3);

    // Repeat manual POST /allocations/run idempotently -> 0 newly allocated, 3 already allocated
    const manualReplay = await request(examBaseUrl)
      .post('/allocations/run')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ examId });
    expect(manualReplay.status).toBe(200);
    expect(manualReplay.body.idempotentReplay).toBe(true);
    expect(SIMULATION_CENTRE_DEFINITIONS).toHaveLength(18);
  }, 45000);
});
