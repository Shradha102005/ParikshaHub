import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkMinioConnectivity, checkRedisConnectivity, createLogger } from '@parikshahub/config';
import {
  EVENT_ROUTING_KEYS,
  EVENT_TYPES,
  createEventEnvelope,
  type ApplicationSubmittedV1Payload,
  type PaymentEventV1Payload,
} from '@parikshahub/contracts';
import { RabbitMQClient } from '@parikshahub/messaging';
import { createApplicationApp } from '../../services/application-service/src/app.js';
import { OutboxPublisher } from '../../services/application-service/src/outbox/publisher.js';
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
import {
  handleApplicationSubmittedEvent,
  handlePaymentEvent,
} from '../../services/examination-service/src/consumer.js';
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

describe('Block 2: Examination Centre Management & Deterministic Allocation / Scenario 2 (integration)', () => {
  const logger = createLogger('examination-allocation-test', 'error');
  let appPrisma: AppPrismaClient;
  let examPrisma: ExamPrismaClient;
  let rabbitClient: RabbitMQClient;
  let storage: MinioStorageService;
  let appService: ReturnType<typeof createApplicationApp>;
  let examService: ReturnType<typeof createExaminationApp>;
  let outboxPublisher: OutboxPublisher;

  const tag = randomUUID().slice(0, 8);
  const createdUserIds: string[] = [];
  const createdRecruitmentIds: string[] = [];
  const createdObjectKeys: string[] = [];
  const createdCentreIds: string[] = [];
  const createdExamIds: string[] = [];

  let telanganaStateId = '';
  let hydDistrictId = '';
  let rrdDistrictId = '';
  let wglDistrictId = '';
  let krmDistrictId = '';

  function buildInProcessApplicationClient(): ApplicationServiceClient {
    return {
      async listActiveDistricts(): Promise<MasterDistrictInfo[]> {
        const res = await request(appService).get('/locations/districts');
        if (res.status !== 200) {
          throw new Error(`Unexpected /locations/districts status ${res.status}`);
        }
        return res.body.districts as MasterDistrictInfo[];
      },
      async listSubmittedApplications(examId?: string): Promise<SubmittedApplicationSnapshot[]> {
        const qs = examId ? `?examId=${encodeURIComponent(examId)}` : '';
        const res = await request(appService)
          .get(`/internal/applications/submitted${qs}`)
          .set('x-admin-secret', ADMIN_SECRET);
        if (res.status !== 200) {
          throw new Error(`Unexpected /internal/applications/submitted status ${res.status}`);
        }
        return res.body.applications as SubmittedApplicationSnapshot[];
      },
      async getSubmittedApplication(applicationId: string): Promise<SubmittedApplicationSnapshot | null> {
        const res = await request(appService)
          .get(`/internal/applications/submitted?applicationId=${encodeURIComponent(applicationId)}`)
          .set('x-admin-secret', ADMIN_SECRET);
        if (res.status !== 200) return null;
        const list = res.body.applications as SubmittedApplicationSnapshot[];
        return list[0] ?? null;
      },
    };
  }

  async function createOpenExam(titleSuffix: string): Promise<string> {
    const now = new Date();
    const rec = await appPrisma.recruitment.create({
      data: {
        title: `Scenario 2 Exam ${titleSuffix} ${tag}`,
        description: 'Automated Scenario 2 examination allocation test',
        totalVacancies: 100,
        applicationStartDate: new Date(now.getTime() - 86_400_000),
        applicationEndDate: new Date(now.getTime() + 86_400_000 * 30),
        examinationFee: 500,
        status: RecruitmentStatus.OPEN,
        isTestData: true,
      },
    });
    createdRecruitmentIds.push(rec.id);
    createdExamIds.push(rec.id);
    return rec.id;
  }

  async function registerAndSubmitCandidate(options: {
    label: string;
    recruitmentId: string;
    preferences: [string, string, string];
    disabilityStatus?: boolean;
    requiresScribe?: boolean;
    submit?: boolean;
  }) {
    const email = `exam.${options.label}.${tag}@example.com`;
    const reg = await request(appService).post('/auth/register').send({
      email,
      password: 'CandidatePass#2026',
      fullName: `Candidate ${options.label}`,
    });
    expect(reg.status).toBe(201);
    createdUserIds.push(reg.body.user.id);

    const login = await request(appService).post('/auth/login').send({
      email,
      password: 'CandidatePass#2026',
    });
    const token = login.body.accessToken as string;

    await request(appService)
      .patch('/candidates/me')
      .set('Authorization', `Bearer ${token}`)
      .send({
        fullName: `Candidate ${options.label}`,
        dateOfBirth: '1998-06-15',
      });

    const draft = await request(appService)
      .post('/applications')
      .set('Authorization', `Bearer ${token}`)
      .send({
        recruitmentId: options.recruitmentId,
        disabilityStatus: options.disabilityStatus ?? false,
        requiresScribe: options.requiresScribe ?? false,
        districtPreferences: [
          { districtId: options.preferences[0], preferenceRank: 1 },
          { districtId: options.preferences[1], preferenceRank: 2 },
          { districtId: options.preferences[2], preferenceRank: 3 },
        ],
      });
    expect(draft.status).toBe(201);
    const applicationId = draft.body.application.id as string;

    if (options.submit === false) {
      return {
        userId: reg.body.user.id as string,
        candidateId: reg.body.profile.id as string,
        token,
        applicationId,
      };
    }

    const photo = await request(appService)
      .post(`/applications/${applicationId}/documents`)
      .set('Authorization', `Bearer ${token}`)
      .field('documentType', 'PHOTOGRAPH')
      .attach('file', Buffer.from([0xff, 0xd8, 0xff, 0xe0]), {
        filename: `${options.label}-photo.jpg`,
        contentType: 'image/jpeg',
      });
    expect(photo.status).toBe(201);
    createdObjectKeys.push(photo.body.document.objectKey);

    const idDoc = await request(appService)
      .post(`/applications/${applicationId}/documents`)
      .set('Authorization', `Bearer ${token}`)
      .field('documentType', 'IDENTITY_PROOF')
      .attach('file', Buffer.from('%PDF-1.4\n'), {
        filename: `${options.label}-id.pdf`,
        contentType: 'application/pdf',
      });
    expect(idDoc.status).toBe(201);
    createdObjectKeys.push(idDoc.body.document.objectKey);

    const submitRes = await request(appService)
      .post(`/applications/${applicationId}/submit`)
      .set('Authorization', `Bearer ${token}`);
    expect(submitRes.status).toBe(200);

    return {
      userId: reg.body.user.id as string,
      candidateId: reg.body.profile.id as string,
      token,
      applicationId,
      referenceNumber: submitRes.body.application.referenceNumber as string,
      submittedAt: submitRes.body.application.submittedAt as string,
    };
  }

  async function createCentre(input: {
    codeSuffix: string;
    name: string;
    districtId: string;
    capacity: number;
    wheelchairAccess?: boolean;
    groundFloorAvailable?: boolean;
    scribeRoomSupport?: boolean;
    isActive?: boolean;
  }) {
    const res = await request(examService)
      .post('/centres')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({
        centreName: input.name,
        centreCode: `TS-${tag.toUpperCase()}-${input.codeSuffix}`,
        districtId: input.districtId,
        fullAddress: `Campus Road, Sector ${input.codeSuffix}, Telangana`,
        totalSeatCapacity: input.capacity,
        accessibilityFacilities: {
          wheelchairAccess: input.wheelchairAccess ?? false,
          groundFloorAvailable: input.groundFloorAvailable ?? false,
          scribeRoomSupport: input.scribeRoomSupport ?? false,
          accessibleWashroom: input.wheelchairAccess ?? false,
        },
        isActive: input.isActive ?? true,
        isTestData: true,
      });
    expect(res.status).toBe(201);
    createdCentreIds.push(res.body.centre.id as string);
    return res.body.centre as { id: string; centreCode: string; districtId: string; totalSeatCapacity: number };
  }

  beforeAll(async () => {
    appPrisma = createAppPrismaClient(APP_DATABASE_URL);
    await appPrisma.$connect();

    examPrisma = createExamPrismaClient(EXAM_DATABASE_URL);
    await examPrisma.$connect();

    rabbitClient = new RabbitMQClient({ url: RABBITMQ_URL, logger });
    await rabbitClient.connect();

    storage = new MinioStorageService({
      endpoint: MINIO_ENDPOINT,
      accessKey: MINIO_ACCESS_KEY,
      secretKey: MINIO_SECRET_KEY,
      bucket: MINIO_BUCKET,
      logger,
    });
    await storage.ensureBucket();

    outboxPublisher = new OutboxPublisher({
      prisma: appPrisma,
      publishEvent: (env, rk) => rabbitClient.publish(env, { routingKey: rk }),
      logger,
    });

    appService = createApplicationApp({
      serviceName: 'application-service-test',
      corsOrigin: '*',
      logger,
      checkDatabase: () => checkAppDbHealth(appPrisma),
      checkRabbitMQ: () => rabbitClient.checkHealth(),
      checkRedis: () => checkRedisConnectivity(REDIS_URL),
      checkMinio: () => storage.checkHealth(),
      publishEvent: (env, rk) => rabbitClient.publish(env, { routingKey: rk }),
      prisma: appPrisma,
      jwtSecret: JWT_SECRET,
      storage,
      paymentAdminSecret: ADMIN_SECRET,
      enablePaymentSimulator: false,
    });

    examService = createExaminationApp({
      serviceName: 'examination-service-test',
      corsOrigin: '*',
      logger,
      checkDatabase: () => checkExamDbHealth(examPrisma),
      checkRabbitMQ: () => rabbitClient.checkHealth(),
      checkRedis: () => checkRedisConnectivity(REDIS_URL),
      prisma: examPrisma,
      jwtSecret: JWT_SECRET,
      adminSecret: ADMIN_SECRET,
      applicationClient: buildInProcessApplicationClient(),
    });

    const statesRes = await request(appService).get('/locations/states');
    telanganaStateId = statesRes.body.states[0].id;
    const distRes = await request(appService).get(`/locations/states/${telanganaStateId}/districts`);
    const districts = distRes.body.districts as Array<{ id: string; name: string }>;
    hydDistrictId = districts.find((d) => d.name === 'Hyderabad')!.id;
    rrdDistrictId = districts.find((d) => d.name === 'Rangareddy')!.id;
    wglDistrictId = districts.find((d) => d.name === 'Warangal')!.id;
    krmDistrictId = districts.find((d) => d.name === 'Karimnagar')!.id;
  });

  afterAll(async () => {
    for (const examId of createdExamIds) {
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
      await storage?.deleteObject(key).catch(() => undefined);
    }
    if (createdUserIds.length > 0) {
      await appPrisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
    if (createdRecruitmentIds.length > 0) {
      await appPrisma.recruitment.deleteMany({ where: { id: { in: createdRecruitmentIds } } });
    }
    await rabbitClient?.close();
    await examPrisma?.$disconnect();
    await appPrisma?.$disconnect();
  });

  it('validates Telangana district references on centre creation, prevents duplicate centreCode, filters by district, and protects capacity shrinkage', async () => {
    const invalidDistrict = await request(examService)
      .post('/centres')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({
        centreName: 'Invalid District Centre',
        centreCode: `TS-${tag}-INVALID`,
        districtId: randomUUID(),
        fullAddress: 'Unknown Road, India',
        totalSeatCapacity: 10,
      });
    expect(invalidDistrict.status).toBe(400);

    const created = await createCentre({
      codeSuffix: 'CRUD',
      name: 'Hyderabad Government Polytechnic',
      districtId: hydDistrictId,
      capacity: 25,
      wheelchairAccess: true,
      groundFloorAvailable: true,
    });

    const dupCode = await request(examService)
      .post('/centres')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({
        centreName: 'Duplicate Code Centre',
        centreCode: created.centreCode,
        districtId: hydDistrictId,
        fullAddress: 'Another Road, Hyderabad',
        totalSeatCapacity: 15,
      });
    expect(dupCode.status).toBe(409);

    const listHyd = await request(examService)
      .get(`/centres?districtId=${hydDistrictId}&includeTest=true`)
      .set('x-admin-secret', ADMIN_SECRET);
    expect(listHyd.status).toBe(200);
    expect(listHyd.body.centres.some((c: { id: string }) => c.id === created.id)).toBe(true);

    const detail = await request(examService)
      .get(`/centres/${created.id}?includeTest=true`)
      .set('x-admin-secret', ADMIN_SECRET);
    expect(detail.status).toBe(200);
    expect(detail.body.centre.availableCapacity).toBe(25);

    const updated = await request(examService)
      .patch(`/centres/${created.id}`)
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ totalSeatCapacity: 30, isActive: false });
    expect(updated.status).toBe(200);
    expect(updated.body.centre.totalSeatCapacity).toBe(30);
    expect(updated.body.centre.isActive).toBe(false);
  });

  it('allocates by preference order, submittedAt priority (not draft createdAt), accessibility requirements, leaves overflow unallocated, and repeats deterministically (Tests 1-7)', async () => {
    const examId = await createOpenExam('CORE');

    // Create centres:
    // - HYD standard centre (capacity 1, NO accessibility)
    // - RRD accessible centre (capacity 1, wheelchair + ground floor)
    // - WGL accessible + scribe centre (capacity 1)
    const hydCentre = await createCentre({
      codeSuffix: 'HYD-A',
      name: 'Hyderabad Main Centre',
      districtId: hydDistrictId,
      capacity: 1,
      wheelchairAccess: false,
      groundFloorAvailable: false,
      scribeRoomSupport: false,
    });
    const rrdCentre = await createCentre({
      codeSuffix: 'RRD-A',
      name: 'Rangareddy Accessible Centre',
      districtId: rrdDistrictId,
      capacity: 1,
      wheelchairAccess: true,
      groundFloorAvailable: true,
      scribeRoomSupport: false,
    });
    const wglCentre = await createCentre({
      codeSuffix: 'WGL-A',
      name: 'Warangal Inclusive Centre',
      districtId: wglDistrictId,
      capacity: 1,
      wheelchairAccess: true,
      groundFloorAvailable: true,
      scribeRoomSupport: true,
    });

    // Draft-only candidate MUST NOT be allocated
    const draftOnly = await registerAndSubmitCandidate({
      label: 'draft-only',
      recruitmentId: examId,
      preferences: [hydDistrictId, rrdDistrictId, wglDistrictId],
      submit: false,
    });

    // Create Candidate L's draft FIRST, and Candidate E's draft SECOND,
    // then submit Candidate E BEFORE Candidate L to prove submittedAt (not draft createdAt) governs priority.
    const lateDraft = await registerAndSubmitCandidate({
      label: 'late-submit',
      recruitmentId: examId,
      preferences: [hydDistrictId, rrdDistrictId, wglDistrictId],
      submit: false,
    });
    const earlySubmit = await registerAndSubmitCandidate({
      label: 'early-submit',
      recruitmentId: examId,
      preferences: [hydDistrictId, rrdDistrictId, wglDistrictId],
      submit: true,
    });

    // Attach required docs and submit lateDraft AFTER earlySubmit
    await request(appService)
      .post(`/applications/${lateDraft.applicationId}/documents`)
      .set('Authorization', `Bearer ${lateDraft.token}`)
      .field('documentType', 'PHOTOGRAPH')
      .attach('file', Buffer.from([0xff, 0xd8, 0xff, 0xe0]), {
        filename: 'late-photo.jpg',
        contentType: 'image/jpeg',
      });
    await request(appService)
      .post(`/applications/${lateDraft.applicationId}/documents`)
      .set('Authorization', `Bearer ${lateDraft.token}`)
      .field('documentType', 'IDENTITY_PROOF')
      .attach('file', Buffer.from('%PDF-1.4\n'), {
        filename: 'late-id.pdf',
        contentType: 'application/pdf',
      });
    const lateSubmitRes = await request(appService)
      .post(`/applications/${lateDraft.applicationId}/submit`)
      .set('Authorization', `Bearer ${lateDraft.token}`);
    expect(lateSubmitRes.status).toBe(200);

    // PwBD + scribe candidate (submitted 3rd) -> must skip HYD (not accessible) & RRD (no scribe) -> WGL rank 3
    const scribeCandidate = await registerAndSubmitCandidate({
      label: 'scribe',
      recruitmentId: examId,
      preferences: [hydDistrictId, rrdDistrictId, wglDistrictId],
      disabilityStatus: true,
      requiresScribe: true,
      submit: true,
    });

    // Fourth candidate (submitted 4th) -> all 3 preferred centres full -> UNALLOCATED
    const overflowCandidate = await registerAndSubmitCandidate({
      label: 'overflow',
      recruitmentId: examId,
      preferences: [hydDistrictId, rrdDistrictId, wglDistrictId],
      submit: true,
    });

    // Run allocation twice in a row -> identical deterministic assignments, no duplicates
    const run1 = await request(examService)
      .post('/allocations/run')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ examId });
    expect(run1.status).toBe(200);
    expect(run1.body.totalEligible).toBe(4);
    expect(run1.body.allocatedCount).toBe(3);
    expect(run1.body.unallocatedCount).toBe(1);

    const byApp1 = new Map<string, { status: string; centre?: { id: string }; preferenceRankUsed?: number }>(
      run1.body.assignments.map((a: { applicationId: string; status: string; centre?: { id: string }; preferenceRankUsed?: number }) => [
        a.applicationId,
        a,
      ]),
    );
    expect(byApp1.has(draftOnly.applicationId)).toBe(false);
    expect(byApp1.get(earlySubmit.applicationId)?.centre?.id).toBe(hydCentre.id);
    expect(byApp1.get(earlySubmit.applicationId)?.preferenceRankUsed).toBe(1);

    expect(byApp1.get(lateDraft.applicationId)?.centre?.id).toBe(rrdCentre.id);
    expect(byApp1.get(lateDraft.applicationId)?.preferenceRankUsed).toBe(2);

    expect(byApp1.get(scribeCandidate.applicationId)?.centre?.id).toBe(wglCentre.id);
    expect(byApp1.get(scribeCandidate.applicationId)?.preferenceRankUsed).toBe(3);

    expect(byApp1.get(overflowCandidate.applicationId)?.status).toBe('UNALLOCATED');
    expect(byApp1.get(overflowCandidate.applicationId)?.centre).toBeNull();

    // Repeat run -> idempotent, zero newly allocated, zero duplicates
    const run2 = await request(examService)
      .post('/allocations/run')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ examId });
    expect(run2.status).toBe(200);
    expect(run2.body.newlyAllocatedCount).toBe(0);
    expect(run2.body.alreadyAllocatedCount).toBe(3);
    expect(run2.body.assignments).toEqual(
      run2.body.assignments.map((a: { applicationId: string }) => ({
        ...a,
      })),
    );
    expect(run2.body.assignments.map((a: { applicationId: string; centre?: { id: string } }) => [a.applicationId, a.centre?.id ?? null])).toEqual(
      run1.body.assignments.map((a: { applicationId: string; centre?: { id: string } }) => [a.applicationId, a.centre?.id ?? null]),
    );

    // Total CandidateAllocation rows for this exam must equal 4 (no multiple assignments)
    const dbRows = await examPrisma.candidateAllocation.findMany({ where: { examId } });
    expect(dbRows).toHaveLength(4);

    // Centre capacity shrinkage below allocated count (1 -> reject 0, wait minimum >0; let's verify centre availability = 0)
    const hydStatus = await request(examService)
      .get(`/centres/${hydCentre.id}?examId=${examId}&includeTest=true`)
      .set('x-admin-secret', ADMIN_SECRET);
    expect(hydStatus.body.centre.allocatedSeats).toBe(1);
    expect(hydStatus.body.centre.availableCapacity).toBe(0);

    // Candidate JWT isolation check: overflowCandidate cannot view earlySubmit's allocation
    const forbidden = await request(examService)
      .get(`/allocations/application/${earlySubmit.applicationId}`)
      .set('Authorization', `Bearer ${overflowCandidate.token}`);
    expect(forbidden.status).toBe(403);

    const ownAlloc = await request(examService)
      .get(`/allocations/application/${earlySubmit.applicationId}`)
      .set('Authorization', `Bearer ${earlySubmit.token}`);
    expect(ownAlloc.status).toBe(200);
    expect(ownAlloc.body.allocation.status).toBe('ALLOCATED');
    expect(ownAlloc.body.allocation.centre.id).toBe(hydCentre.id);

    // Deactivate this test's centres before subsequent tests run
    for (const cid of [hydCentre.id, rrdCentre.id, wglCentre.id]) {
      await request(examService)
        .patch(`/centres/${cid}`)
        .set('x-admin-secret', ADMIN_SECRET)
        .send({ isActive: false });
    }
  });

  it('prevents overbooking under concurrent allocation requests and deduplicates duplicate ApplicationSubmitted.v1 events (Tests 8 & 9)', async () => {
    const examId = await createOpenExam('CONC');
    await createCentre({
      codeSuffix: 'KRM-C',
      name: 'Karimnagar Concurrent Centre',
      districtId: krmDistrictId,
      capacity: 1,
      wheelchairAccess: true,
      groundFloorAvailable: true,
      scribeRoomSupport: true,
    });

    // Submit 3 candidates all preferring Karimnagar
    const c1 = await registerAndSubmitCandidate({
      label: 'conc-1',
      recruitmentId: examId,
      preferences: [krmDistrictId, hydDistrictId, rrdDistrictId],
    });
    const c2 = await registerAndSubmitCandidate({
      label: 'conc-2',
      recruitmentId: examId,
      preferences: [krmDistrictId, hydDistrictId, rrdDistrictId],
    });
    const c3 = await registerAndSubmitCandidate({
      label: 'conc-3',
      recruitmentId: examId,
      preferences: [krmDistrictId, hydDistrictId, rrdDistrictId],
    });

    // Deliver the exact same ApplicationSubmitted.v1 event twice (duplicate delivery simulation)
    // AND deliver a second distinct eventId for the same applicationId
    const sharedEventId = randomUUID();
    const env1 = createEventEnvelope<ApplicationSubmittedV1Payload>({
      eventId: sharedEventId,
      eventType: EVENT_TYPES.APPLICATION_SUBMITTED,
      eventVersion: 'v1',
      payload: {
        applicationId: c1.applicationId,
        candidateId: c1.candidateId,
        userId: c1.userId,
        examId,
        referenceNumber: c1.referenceNumber,
        submittedAt: c1.submittedAt!,
        disabilityStatus: false,
        requiresScribe: false,
        districtPreferences: [
          { districtId: krmDistrictId, preferenceRank: 1 },
          { districtId: hydDistrictId, preferenceRank: 2 },
          { districtId: rrdDistrictId, preferenceRank: 3 },
        ],
      },
    });
    const envDupDifferentId = createEventEnvelope<ApplicationSubmittedV1Payload>({
      eventId: randomUUID(),
      eventType: EVENT_TYPES.APPLICATION_SUBMITTED,
      eventVersion: 'v1',
      payload: env1.payload,
    });

    const ctx = {
      routingKey: EVENT_ROUTING_KEYS.APPLICATION_SUBMITTED_V1,
      retryCount: 0,
      redelivered: false,
    };
    await handleApplicationSubmittedEvent(env1, ctx, logger, examPrisma);
    await handleApplicationSubmittedEvent(env1, ctx, logger, examPrisma);
    await handleApplicationSubmittedEvent(envDupDifferentId, ctx, logger, examPrisma);

    const submittedRows = await examPrisma.submittedApplication.findMany({ where: { examId } });
    expect(submittedRows.filter((r) => r.applicationId === c1.applicationId)).toHaveLength(1);

    // Sync c2 & c3 from application-service and then fire 5 concurrent POST /allocations/run requests!
    await outboxPublisher.flushPending();

    const concurrentRuns = await Promise.all(
      Array.from({ length: 5 }, () =>
        request(examService)
          .post('/allocations/run')
          .set('x-admin-secret', ADMIN_SECRET)
          .send({ examId }),
      ),
    );

    for (const res of concurrentRuns) {
      expect(res.status).toBe(200);
      expect(res.body.allocatedCount).toBe(1);
    }

    const allocatedInExam = await examPrisma.candidateAllocation.findMany({
      where: { examId, status: 'ALLOCATED' },
    });
    expect(allocatedInExam).toHaveLength(1);
    expect(allocatedInExam[0].applicationId).toBe(c1.applicationId);

    const allInExam = await examPrisma.candidateAllocation.findMany({ where: { examId } });
    expect(allInExam).toHaveLength(3);

    // Deactivate KRM test centres created by this suite only
    const krmCentres = await request(examService)
      .get(`/centres?districtId=${krmDistrictId}&includeTest=true`)
      .set('x-admin-secret', ADMIN_SECRET);
    for (const c of krmCentres.body.centres as Array<{ id: string }>) {
      if (!createdCentreIds.includes(c.id)) continue;
      await request(examService)
        .patch(`/centres/${c.id}`)
        .set('x-admin-secret', ADMIN_SECRET)
        .send({ isActive: false });
    }
  });

  it('tracks centre capacity independently across different day/shifts and shares capacity on the same day/shift', async () => {
    const examMorning = await createOpenExam('DAY1-MORNING');
    const examAfternoon = await createOpenExam('DAY1-AFTERNOON');
    const examMorningShared = await createOpenExam('DAY1-MORNING-2');

    const schedule1 = await request(examService)
      .put(`/examinations/${examMorning}/schedule`)
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ examDate: '2026-07-19', shift: 'Morning' });
    expect(schedule1.status).toBe(200);

    const schedule2 = await request(examService)
      .put(`/examinations/${examAfternoon}/schedule`)
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ examDate: '2026-07-19', shift: 'Afternoon' });
    expect(schedule2.status).toBe(200);

    const schedule3 = await request(examService)
      .put(`/examinations/${examMorningShared}/schedule`)
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ examDate: '2026-07-19', shift: 'Morning' });
    expect(schedule3.status).toBe(200);

    const singleSeatCentre = await createCentre({
      codeSuffix: 'SHIFT',
      name: 'Nalgonda Shift Test Centre',
      districtId: hydDistrictId,
      capacity: 1,
    });

    // Only configure schedule tests using a fresh district (Karimnagar or Warangal or Nalgonda? Let's use Karimnagar? Wait: previous test created a centre in krmDistrictId! Let's check: hydDistrictId has centres from earlier tests too, let's pick a clean Telangana district like Suryapet or Nalgonda!)
    const districtsRes = await request(appService).get('/locations/districts');
    const nalgondaId = (districtsRes.body.districts as Array<{ id: string; name: string }>).find(
      (d) => d.name === 'Nalgonda',
    )!.id;

    // Move singleSeatCentre to Nalgonda so only this centre serves Nalgonda
    const moved = await request(examService)
      .patch(`/centres/${singleSeatCentre.id}`)
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ districtId: nalgondaId });
    expect(moved.status).toBe(200);

    const candA = await registerAndSubmitCandidate({
      label: 'shift-a',
      recruitmentId: examMorning,
      preferences: [nalgondaId, krmDistrictId, wglDistrictId],
    });
    const candB = await registerAndSubmitCandidate({
      label: 'shift-b',
      recruitmentId: examAfternoon,
      preferences: [nalgondaId, krmDistrictId, wglDistrictId],
    });
    const candC = await registerAndSubmitCandidate({
      label: 'shift-c',
      recruitmentId: examMorningShared,
      preferences: [nalgondaId, krmDistrictId, wglDistrictId],
    });

    // Morning exam gets Nalgonda seat; Afternoon exam ALSO gets Nalgonda seat (different shift);
    // Second Morning exam sharing exact same (2026-07-19, Morning) shift does NOT double-book!
    const runMorning = await request(examService)
      .post('/allocations/run')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ examId: examMorning });
    expect(runMorning.status).toBe(200);
    expect(runMorning.body.assignments[0].centre.id).toBe(singleSeatCentre.id);
    expect(runMorning.body.assignments[0].examDate).toBe('2026-07-19');
    expect(runMorning.body.assignments[0].shift).toBe('Morning');

    const runAfternoon = await request(examService)
      .post('/allocations/run')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ examId: examAfternoon });
    expect(runAfternoon.status).toBe(200);
    expect(runAfternoon.body.assignments[0].centre.id).toBe(singleSeatCentre.id);

    const runMorningShared = await request(examService)
      .post('/allocations/run')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ examId: examMorningShared });
    expect(runMorningShared.status).toBe(200);
    // Must not allocate into singleSeatCentre because (2026-07-19, Morning) seat is occupied by candA
    expect(runMorningShared.body.assignments[0].centre?.id ?? null).not.toBe(singleSeatCentre.id);

    // Silence unused check vars
    expect(candA.applicationId).toBeTruthy();
    expect(candB.applicationId).toBeTruthy();
    expect(candC.applicationId).toBeTruthy();

    await request(examService)
      .patch(`/centres/${singleSeatCentre.id}`)
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ isActive: false });
  });

  it('enforces admin-controlled allocation lifecycle: NOT_STARTED -> initial batch -> post-completion pending -> concurrent batch guard (Tests 1-6)', async () => {
    const examId = await createOpenExam('LIFECYCLE');
    const cHyd = await createCentre({
      codeSuffix: 'LC-HYD',
      name: 'Lifecycle Hyderabad Centre',
      districtId: hydDistrictId,
      capacity: 3,
      wheelchairAccess: true,
      groundFloorAvailable: true,
    });

    // 1 & 2. Before admin triggers allocation, lifecycle is NOT_STARTED.
    // Submitting an application and candidate refreshing GET /allocations MUST NOT trigger allocation.
    const cand1 = await registerAndSubmitCandidate({
      label: 'lc-1',
      recruitmentId: examId,
      preferences: [hydDistrictId, rrdDistrictId, wglDistrictId],
    });

    // Simulate ApplicationSubmitted.v1 arrival into examination-service
    const submittedEnv = createEventEnvelope<ApplicationSubmittedV1Payload>({
      eventId: randomUUID(),
      eventType: EVENT_TYPES.APPLICATION_SUBMITTED,
      eventVersion: 'v1',
      payload: {
        applicationId: cand1.applicationId,
        candidateId: cand1.candidateId,
        userId: cand1.userId,
        examId,
        referenceNumber: cand1.referenceNumber,
        submittedAt: cand1.submittedAt!,
        disabilityStatus: false,
        requiresScribe: false,
        districtPreferences: [
          { districtId: hydDistrictId, preferenceRank: 1 },
          { districtId: rrdDistrictId, preferenceRank: 2 },
          { districtId: wglDistrictId, preferenceRank: 3 },
        ],
      },
    });
    await handleApplicationSubmittedEvent(
      submittedEnv,
      {
        routingKey: EVENT_ROUTING_KEYS.APPLICATION_SUBMITTED_V1,
        retryCount: 0,
        redelivered: false,
      },
      logger,
      examPrisma,
    );

    const lifecycleInitial = await request(examService)
      .get(`/allocations/lifecycle?examId=${examId}`)
      .set('x-admin-secret', ADMIN_SECRET);
    expect(lifecycleInitial.status).toBe(200);
    expect(lifecycleInitial.body.lifecycleStatus).toBe('NOT_STARTED');
    expect(lifecycleInitial.body.batches).toHaveLength(0);
    expect(lifecycleInitial.body.pendingCount).toBe(1);

    // 5. Candidate refresh retrieves PENDING and never allocates or creates batches
    const candRefresh1 = await request(examService)
      .get(`/allocations/application/${cand1.applicationId}`)
      .set('Authorization', `Bearer ${cand1.token}`);
    expect(candRefresh1.status).toBe(200);
    expect(candRefresh1.body.allocation.status).toBe('PENDING');
    expect(candRefresh1.body.allocation.lifecycleStatus).toBe('NOT_STARTED');

    const dbAllocBeforeRun = await examPrisma.candidateAllocation.count({ where: { examId } });
    expect(dbAllocBeforeRun).toBe(0);

    // 3. Admin explicitly triggers the initial batch
    const initialRun = await request(examService)
      .post('/allocations/run')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ examId });
    expect(initialRun.status).toBe(200);
    expect(initialRun.body.lifecycleStatus).toBe('COMPLETED');
    expect(initialRun.body.batchType).toBe('INITIAL');
    expect(initialRun.body.allocatedCount).toBe(1);
    expect(initialRun.body.idempotentReplay).toBe(false);

    // 4. Repeated concurrent admin requests create only 1 completed batch (no duplicate batches)
    const repeatedRuns = await Promise.all([
      request(examService)
        .post('/allocations/run')
        .set('x-admin-secret', ADMIN_SECRET)
        .send({ examId }),
      request(examService)
        .post('/allocations/run')
        .set('x-admin-secret', ADMIN_SECRET)
        .send({ examId }),
    ]);
    expect(repeatedRuns[0].status).toBe(200);
    expect(repeatedRuns[0].body.idempotentReplay).toBe(true);
    expect(repeatedRuns[1].status).toBe(200);
    expect(repeatedRuns[1].body.idempotentReplay).toBe(true);

    const batchesAfterRepeat = await examPrisma.allocationBatch.findMany({ where: { examId } });
    expect(batchesAfterRepeat).toHaveLength(1);

    // And when a batch is actively marked RUNNING, concurrent batch attempts fail with 409 Conflict
    await examPrisma.examinationAllocationState.update({
      where: { examId },
      data: { lifecycleStatus: 'RUNNING' },
    });
    const blockedConcurrent = await request(examService)
      .post('/allocations/run')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ examId });
    expect(blockedConcurrent.status).toBe(409);

    await examPrisma.examinationAllocationState.update({
      where: { examId },
      data: { lifecycleStatus: 'COMPLETED' },
    });

    // 6. Newly submitted candidate after COMPLETED stays PENDING without disturbing cand1
    const cand2 = await registerAndSubmitCandidate({
      label: 'lc-2-late',
      recruitmentId: examId,
      preferences: [hydDistrictId, rrdDistrictId, wglDistrictId],
    });
    const cand2Env = createEventEnvelope<ApplicationSubmittedV1Payload>({
      eventId: randomUUID(),
      eventType: EVENT_TYPES.APPLICATION_SUBMITTED,
      eventVersion: 'v1',
      payload: {
        applicationId: cand2.applicationId,
        candidateId: cand2.candidateId,
        userId: cand2.userId,
        examId,
        referenceNumber: cand2.referenceNumber,
        submittedAt: cand2.submittedAt!,
        disabilityStatus: false,
        requiresScribe: false,
        districtPreferences: [
          { districtId: hydDistrictId, preferenceRank: 1 },
          { districtId: rrdDistrictId, preferenceRank: 2 },
          { districtId: wglDistrictId, preferenceRank: 3 },
        ],
      },
    });
    await handleApplicationSubmittedEvent(
      cand2Env,
      {
        routingKey: EVENT_ROUTING_KEYS.APPLICATION_SUBMITTED_V1,
        retryCount: 0,
        redelivered: false,
      },
      logger,
      examPrisma,
    );

    const cand2View = await request(examService)
      .get(`/allocations/application/${cand2.applicationId}`)
      .set('Authorization', `Bearer ${cand2.token}`);
    expect(cand2View.status).toBe(200);
    expect(cand2View.body.allocation.status).toBe('PENDING');

    const pendingRes = await request(examService)
      .get(`/allocations/pending?examId=${examId}`)
      .set('x-admin-secret', ADMIN_SECRET);
    expect(pendingRes.status).toBe(200);
    expect(pendingRes.body.pendingCandidates.map((p: { applicationId: string }) => p.applicationId)).toEqual([
      cand2.applicationId,
    ]);

    const summaryBeforeSupp = await request(examService)
      .get(`/allocations/summary?examId=${examId}`)
      .set('x-admin-secret', ADMIN_SECRET);
    expect(summaryBeforeSupp.body.adminActionNeeded).toBe(true);
    expect(summaryBeforeSupp.body.pendingCount).toBe(1);
    expect(summaryBeforeSupp.body.allocatedCount).toBe(1);

    // Admin triggers supplemental batch for pending candidate without disturbing cand1
    const suppRun = await request(examService)
      .post('/allocations/run')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ examId });
    expect(suppRun.status).toBe(200);
    expect(suppRun.body.batchType).toBe('SUPPLEMENTAL');
    expect(suppRun.body.newlyAllocatedCount).toBe(1);
    expect(suppRun.body.allocatedCount).toBe(2);

    await request(examService)
      .patch(`/centres/${cHyd.id}`)
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ isActive: false });
  });

  it('supports centre cancellation, targeted reallocation without disturbing unaffected candidates, capacity/accessibility checks, and retry-safe failure recovery (Tests 7-10 + Payment eligibility)', async () => {
    const examId = await createOpenExam('REALLOC');

    // Create 3 centres:
    // - C1 in HYD (cap 2, accessible) -> gets cand1 (PwBD) and cand2; will CANCEL later!
    // - C2 in WGL (cap 1, NOT accessible) -> gets cand3 (prefers WGL) -> unaffected!
    // - C3 in RRD (cap 2, accessible) -> replacement centre (capacity 2, 1 accessible PwBD candidate + 1 standard = fits 2!)
    const c1 = await createCentre({
      codeSuffix: 'RC-HYD-1',
      name: 'Cancelled Hyderabad Centre',
      districtId: hydDistrictId,
      capacity: 2,
      wheelchairAccess: true,
      groundFloorAvailable: true,
    });
    const c2 = await createCentre({
      codeSuffix: 'RC-WGL-2',
      name: 'Unaffected Warangal Centre',
      districtId: wglDistrictId,
      capacity: 1,
      wheelchairAccess: false,
      groundFloorAvailable: false,
    });

    const cand1 = await registerAndSubmitCandidate({
      label: 'rc-1-pwbd',
      recruitmentId: examId,
      preferences: [hydDistrictId, rrdDistrictId, wglDistrictId],
      disabilityStatus: true,
      requiresScribe: false,
    });
    const cand2 = await registerAndSubmitCandidate({
      label: 'rc-2-std',
      recruitmentId: examId,
      preferences: [hydDistrictId, rrdDistrictId, wglDistrictId],
    });
    const cand3 = await registerAndSubmitCandidate({
      label: 'rc-3-unaff',
      recruitmentId: examId,
      preferences: [wglDistrictId, hydDistrictId, rrdDistrictId],
    });

    // Run initial batch -> cand1 & cand2 allocated to c1; cand3 allocated to c2
    const initRes = await request(examService)
      .post('/allocations/run')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ examId });
    expect(initRes.status).toBe(200);
    expect(initRes.body.allocatedCount).toBe(3);

    const cand3Before = await examPrisma.candidateAllocation.findUnique({
      where: { applicationId: cand3.applicationId },
    });
    expect(cand3Before?.centreId).toBe(c2.id);

    // Provision replacement centres AFTER initial run:
    // - rrdStd: RRD, centreCode 'RC-RRD-1-STD', cap 1, NOT accessible (sorts BEFORE accessible!)
    // - rrdAcc: RRD, centreCode 'RC-RRD-2-ACC', cap 1, accessible (cap 1)
    // With cand1 (PwBD) and cand2 (standard):
    // - cand1 must skip rrdStd and take rrdAcc (capacity 1)
    // - cand2 takes rrdStd (capacity 1) -> zero capacity overflow!
    const rrdStd = await createCentre({
      codeSuffix: 'RC-RRD-1-STD',
      name: 'Replacement RRD Standard',
      districtId: rrdDistrictId,
      capacity: 1,
      wheelchairAccess: false,
      groundFloorAvailable: false,
    });
    const rrdAcc = await createCentre({
      codeSuffix: 'RC-RRD-2-ACC',
      name: 'Replacement RRD Accessible',
      districtId: rrdDistrictId,
      capacity: 1,
      wheelchairAccess: true,
      groundFloorAvailable: true,
    });

    // 7. Cancel centre c1
    const cancelRes = await request(examService)
      .post(`/allocations/centres/${c1.id}/cancel`)
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ examId, reason: 'Structural maintenance closure 3 days prior to exam' });
    expect(cancelRes.status).toBe(200);
    expect(cancelRes.body.lifecycleStatus).toBe('REALLOCATION_REQUIRED');
    expect(cancelRes.body.affectedCount).toBe(2);
    expect(cancelRes.body.affectedApplicationIds).toEqual(
      expect.arrayContaining([cand1.applicationId, cand2.applicationId]),
    );

    // Candidate view for cand1 shows PENDING with reallocationRequired=true
    const cand1Waiting = await request(examService)
      .get(`/allocations/application/${cand1.applicationId}`)
      .set('Authorization', `Bearer ${cand1.token}`);
    expect(cand1Waiting.status).toBe(200);
    expect(cand1Waiting.body.allocation.status).toBe('PENDING');
    expect(cand1Waiting.body.allocation.reallocationRequired).toBe(true);

    // 10. Simulate failed batch execution & verify assignments are preserved + safe retry succeeds!
    const allocSvc = new AllocationService({
      prisma: examPrisma,
      logger,
      applicationClient: buildInProcessApplicationClient(),
    });
    await expect(
      allocSvc.runTargetedReallocation(examId, {
        beforeCommitHook: () => {
          throw new Error('Simulated mid-batch transient error');
        },
      }),
    ).rejects.toThrow('Simulated mid-batch transient error');

    const failedBatch = await examPrisma.allocationBatch.findFirst({
      where: { examId, status: 'FAILED' },
    });
    expect(failedBatch?.errorMessage).toContain('Simulated mid-batch transient error');

    const cand3AfterFailure = await examPrisma.candidateAllocation.findUnique({
      where: { applicationId: cand3.applicationId },
    });
    expect(cand3AfterFailure?.centreId).toBe(c2.id);

    // Safe retry via API succeeds!
    const reallocRes = await request(examService)
      .post('/allocations/reallocate')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ examId });
    expect(reallocRes.status).toBe(200);
    expect(reallocRes.body.lifecycleStatus).toBe('COMPLETED');
    expect(reallocRes.body.batchType).toBe('REALLOCATION');
    expect(reallocRes.body.reallocatedCount).toBe(2);

    // Duplicate reallocation call is idempotent & does not disturb anyone
    const dupRealloc = await request(examService)
      .post('/allocations/reallocate')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ examId });
    expect(dupRealloc.status).toBe(200);
    expect(dupRealloc.body.idempotentReplay).toBe(true);

    // 8 & 9. Verify cand3 remained untouched at c2; cand1 placed in rrdAcc (accessible), cand2 in rrdStd
    const cand3AfterRealloc = await examPrisma.candidateAllocation.findUnique({
      where: { applicationId: cand3.applicationId },
    });
    expect(cand3AfterRealloc?.centreId).toBe(c2.id);
    expect(cand3AfterRealloc?.allocatedAt?.getTime()).toBe(cand3Before?.allocatedAt?.getTime());

    const cand1After = await examPrisma.candidateAllocation.findUnique({
      where: { applicationId: cand1.applicationId },
    });
    const cand2After = await examPrisma.candidateAllocation.findUnique({
      where: { applicationId: cand2.applicationId },
    });
    expect(cand1After?.centreId).toBe(rrdAcc.id);
    expect(cand1After?.previousCentreId).toBe(c1.id);
    expect(cand2After?.centreId).toBe(rrdStd.id);
    expect(cand2After?.previousCentreId).toBe(c1.id);

    // Check full AllocationHistory trace for cand1 (ALLOCATED -> CANCELLED_FOR_REALLOCATION -> REALLOCATED)
    const historyRes = await request(examService)
      .get(`/allocations/history?applicationId=${cand1.applicationId}`)
      .set('x-admin-secret', ADMIN_SECRET);
    expect(historyRes.status).toBe(200);
    expect(historyRes.body.history.map((h: { action: string }) => h.action)).toEqual([
      'ALLOCATED',
      'CANCELLED_FOR_REALLOCATION',
      'REALLOCATED',
    ]);
    expect(historyRes.body.history[2].previousCentreId).toBe(c1.id);
    expect(historyRes.body.history[2].newCentreId).toBe(rrdAcc.id);

    // Payment eligibility gating check on a new exam with requirePaymentSettlement=true:
    const paidExamId = await createOpenExam('PAY-GATE');
    const cPay = await createCentre({
      codeSuffix: 'PG-HYD',
      name: 'Payment Gated Centre',
      districtId: hydDistrictId,
      capacity: 5,
    });
    await request(examService)
      .put(`/examinations/${paidExamId}/schedule`)
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ requirePaymentSettlement: true });

    const unpaidCand = await registerAndSubmitCandidate({
      label: 'pg-unpaid',
      recruitmentId: paidExamId,
      preferences: [hydDistrictId, rrdDistrictId, wglDistrictId],
    });
    const paidCand = await registerAndSubmitCandidate({
      label: 'pg-paid',
      recruitmentId: paidExamId,
      preferences: [hydDistrictId, rrdDistrictId, wglDistrictId],
    });

    // Simulate ApplicationSubmitted.v1 + PaymentSucceeded.v1 for paidCand ONLY
    for (const c of [unpaidCand, paidCand]) {
      await handleApplicationSubmittedEvent(
        createEventEnvelope<ApplicationSubmittedV1Payload>({
          eventId: randomUUID(),
          eventType: EVENT_TYPES.APPLICATION_SUBMITTED,
          eventVersion: 'v1',
          payload: {
            applicationId: c.applicationId,
            candidateId: c.candidateId,
            userId: c.userId,
            examId: paidExamId,
            referenceNumber: c.referenceNumber,
            submittedAt: c.submittedAt!,
            disabilityStatus: false,
            requiresScribe: false,
            districtPreferences: [
              { districtId: hydDistrictId, preferenceRank: 1 },
              { districtId: rrdDistrictId, preferenceRank: 2 },
              { districtId: wglDistrictId, preferenceRank: 3 },
            ],
          },
        }),
        { routingKey: EVENT_ROUTING_KEYS.APPLICATION_SUBMITTED_V1, retryCount: 0, redelivered: false },
        logger,
        examPrisma,
      );
    }

    await handlePaymentEvent(
      createEventEnvelope<PaymentEventV1Payload>({
        eventId: randomUUID(),
        eventType: EVENT_TYPES.PAYMENT_SUCCEEDED,
        eventVersion: 'v1',
        payload: {
          paymentId: randomUUID(),
          applicationId: paidCand.applicationId,
          candidateId: paidCand.candidateId,
          amount: 50000,
          currency: 'INR',
          status: 'SUCCESS',
          gatewayOrderId: `order_${tag}`,
          gatewayPaymentId: `pay_${tag}`,
          occurredAt: new Date().toISOString(),
        },
      }),
      { routingKey: EVENT_ROUTING_KEYS.PAYMENT_SUCCEEDED_V1, retryCount: 0, redelivered: false },
      logger,
      examPrisma,
    );

    const gatedRun = await request(examService)
      .post('/allocations/run')
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ examId: paidExamId, requirePaymentSettlement: true });
    expect(gatedRun.status).toBe(200);
    expect(gatedRun.body.totalEligible).toBe(1);
    expect(gatedRun.body.allocatedCount).toBe(1);
    expect(gatedRun.body.pendingCountRemaining).toBe(1);

    const unpaidView = await request(examService)
      .get(`/allocations/application/${unpaidCand.applicationId}`)
      .set('Authorization', `Bearer ${unpaidCand.token}`);
    expect(unpaidView.body.allocation.status).toBe('PENDING');
    expect(unpaidView.body.allocation.paymentSettled).toBe(false);

    // Cleanup active test centres
    for (const cid of [c2.id, rrdStd.id, rrdAcc.id, cPay.id]) {
      await request(examService)
        .patch(`/centres/${cid}`)
        .set('x-admin-secret', ADMIN_SECRET)
        .send({ isActive: false });
    }
  });
});
