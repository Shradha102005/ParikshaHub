import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkMinioConnectivity, checkRedisConnectivity, createLogger } from '@parikshahub/config';
import { EVENT_ROUTING_KEYS } from '@parikshahub/contracts';
import { RabbitMQClient } from '@parikshahub/messaging';
import { createApplicationApp } from '../../services/application-service/src/app.js';
import { OutboxPublisher } from '../../services/application-service/src/outbox/publisher.js';
import { computeWebhookSignature } from '../../services/application-service/src/payments/webhook-auth.js';
import { checkDatabaseHealth, createPrismaClient } from '../../services/application-service/src/prisma.js';
import { MinioStorageService } from '../../services/application-service/src/storage/minio.js';
import {
  PaymentStatus,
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
const WEBHOOK_SECRET =
  process.env.PAYMENT_WEBHOOK_SECRET ?? 'change_me_payment_webhook_secret';
const ADMIN_SECRET =
  process.env.PAYMENT_ADMIN_SECRET ?? 'change_me_payment_admin_secret';

describe('Block 1: Payment Management & Mandatory Scenario 1 (integration)', () => {
  const logger = createLogger('payment-integration-test', 'error');
  let prisma: PrismaClient;
  let rabbitClient: RabbitMQClient;
  let storage: MinioStorageService;
  let app: ReturnType<typeof createApplicationApp>;
  let outboxPublisher: OutboxPublisher;

  let clockOffsetMs = 0;
  const createdUserIds: string[] = [];
  const createdRecruitmentIds: string[] = [];
  const createdObjectKeys: string[] = [];

  const tag = randomUUID().slice(0, 8);
  let openRecruitmentId = '';
  let districtIds: string[] = [];

  async function createSubmittedApplicationForCandidate(label: string) {
    const email = `pay.${label}.${tag}@example.com`;
    const reg = await request(app).post('/auth/register').send({
      email,
      password: 'CandidatePass#2026',
      fullName: `Candidate ${label}`,
    });
    expect(reg.status).toBe(201);
    createdUserIds.push(reg.body.user.id);

    const login = await request(app).post('/auth/login').send({
      email,
      password: 'CandidatePass#2026',
    });
    const token = login.body.accessToken as string;

    await request(app)
      .patch('/candidates/me')
      .set('Authorization', `Bearer ${token}`)
      .send({
        fullName: `Candidate ${label}`,
        dateOfBirth: '1999-05-10',
      });

    const draft = await request(app)
      .post('/applications')
      .set('Authorization', `Bearer ${token}`)
      .send({
        recruitmentId: openRecruitmentId,
        districtPreferences: [
          { districtId: districtIds[0], preferenceRank: 1 },
          { districtId: districtIds[1], preferenceRank: 2 },
          { districtId: districtIds[2], preferenceRank: 3 },
        ],
      });
    expect(draft.status).toBe(201);
    const applicationId = draft.body.application.id as string;

    const photo = await request(app)
      .post(`/applications/${applicationId}/documents`)
      .set('Authorization', `Bearer ${token}`)
      .field('documentType', 'PHOTOGRAPH')
      .attach('file', Buffer.from([0xff, 0xd8, 0xff, 0xe0]), {
        filename: `${label}-photo.jpg`,
        contentType: 'image/jpeg',
      });
    expect(photo.status).toBe(201);
    createdObjectKeys.push(photo.body.document.objectKey);

    const idDoc = await request(app)
      .post(`/applications/${applicationId}/documents`)
      .set('Authorization', `Bearer ${token}`)
      .field('documentType', 'IDENTITY_PROOF')
      .attach('file', Buffer.from('%PDF-1.4\n'), {
        filename: `${label}-id.pdf`,
        contentType: 'application/pdf',
      });
    expect(idDoc.status).toBe(201);
    createdObjectKeys.push(idDoc.body.document.objectKey);

    const submit = await request(app)
      .post(`/applications/${applicationId}/submit`)
      .set('Authorization', `Bearer ${token}`);
    expect(submit.status).toBe(200);

    return {
      userId: reg.body.user.id as string,
      token,
      applicationId,
      referenceNumber: submit.body.application.referenceNumber as string,
    };
  }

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

    outboxPublisher = new OutboxPublisher({
      prisma,
      publishEvent: (envelope, routingKey) =>
        rabbitClient.publish(envelope, { exchange: 'parikshahub.events', routingKey }),
      logger,
      batchSize: 50,
    });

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
      examinationFeePaise: 50000,
      paymentWebhookSecret: WEBHOOK_SECRET,
      paymentAdminSecret: ADMIN_SECRET,
      enablePaymentSimulator: true,
      simulatorNow: () => new Date(Date.now() + clockOffsetMs),
    });

    const now = new Date();
    const rec = await prisma.recruitment.create({
      data: {
        title: `Payment Test Recruitment ${tag}`,
        description: 'Payment integration test recruitment',
        totalVacancies: 25,
        applicationStartDate: new Date(now.getTime() - 3600_000),
        applicationEndDate: new Date(now.getTime() + 86400_000),
        examinationFee: 500,
        status: RecruitmentStatus.OPEN,
      },
    });
    openRecruitmentId = rec.id;
    createdRecruitmentIds.push(rec.id);

    const districtsRes = await request(app).get('/locations/districts');
    districtIds = districtsRes.body.districts.slice(0, 4).map((d: { id: string }) => d.id);
  });

  afterAll(async () => {
    await outboxPublisher?.flushPending().catch(() => undefined);
    for (const key of createdObjectKeys) {
      await storage?.deleteObject(key).catch(() => undefined);
    }
    if (createdUserIds.length > 0) {
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
    if (createdRecruitmentIds.length > 0) {
      await prisma.recruitment.deleteMany({ where: { id: { in: createdRecruitmentIds } } });
    }
    await rabbitClient?.close();
    await prisma?.$disconnect();
  });

  it('Test A: completes normal successful payment and creates single PaymentSucceeded.v1 outbox event', async () => {
    const cand = await createSubmittedApplicationForCandidate('testA');

    const initRes = await request(app)
      .post(`/applications/${cand.applicationId}/payments`)
      .set('Authorization', `Bearer ${cand.token}`)
      .set('Idempotency-Key', `idem-a-${tag}`)
      .send({});

    expect(initRes.status).toBe(201);
    expect(initRes.body.payment.amount).toBe(50000);
    expect(initRes.body.payment.currency).toBe('INR');
    expect(initRes.body.payment.status).toBe('PENDING');

    const paymentId = initRes.body.payment.id as string;

    const simRes = await request(app).post(`/simulator/payments/${paymentId}/success`).send({});
    expect(simRes.status).toBe(200);

    const statusRes = await request(app)
      .get(`/applications/${cand.applicationId}/payment`)
      .set('Authorization', `Bearer ${cand.token}`);
    expect(statusRes.status).toBe(200);
    expect(statusRes.body.payment.status).toBe('SUCCESS');
    expect(statusRes.body.payment.paidAt).toBeTruthy();

    const successPayments = await prisma.payment.findMany({
      where: { applicationId: cand.applicationId, status: PaymentStatus.SUCCESS },
    });
    expect(successPayments).toHaveLength(1);

    const succeededEvents = await prisma.outboxEvent.findMany({
      where: {
        aggregateId: paymentId,
        eventType: EVENT_ROUTING_KEYS.PAYMENT_SUCCEEDED_V1,
      },
    });
    expect(succeededEvents).toHaveLength(1);

    await outboxPublisher.flushPending();
  });

  it('Test B, C & D: handles gateway timeout, duplicate callback, and 1-hour delayed callback with only 1 charge', async () => {
    const cand = await createSubmittedApplicationForCandidate('scenario1');

    // 1. Initiate payment
    const initRes = await request(app)
      .post(`/applications/${cand.applicationId}/payments`)
      .set('Authorization', `Bearer ${cand.token}`)
      .set('Idempotency-Key', `idem-s1-${tag}`)
      .send({});
    expect(initRes.status).toBe(201);
    const paymentId = initRes.body.payment.id as string;

    // 2. Gateway times out -> payment remains PENDING (with TIMEOUT attempt)
    const timeoutRes = await request(app)
      .post(`/simulator/payments/${paymentId}/timeout`)
      .send({});
    expect(timeoutRes.status).toBe(200);
    expect(timeoutRes.body.paymentStatus).toBe('PENDING');
    expect(timeoutRes.body.attempt.status).toBe('TIMEOUT');

    const afterTimeoutStatus = await request(app)
      .get(`/applications/${cand.applicationId}/payment?refresh=true`)
      .set('Authorization', `Bearer ${cand.token}`);
    expect(afterTimeoutStatus.status).toBe(200);
    expect(afterTimeoutStatus.body.payment.status).toBe('PENDING');

    // 3. Gateway subsequently sends a successful callback
    const successRes = await request(app)
      .post(`/simulator/payments/${paymentId}/success`)
      .send({});
    expect(successRes.status).toBe(200);

    // 4. Success callback arrives a second time (exact duplicate gatewayEventId)
    const dupRes = await request(app)
      .post(`/simulator/payments/${paymentId}/duplicate-callback`)
      .send({ mode: 'EXACT_DUPLICATE' });
    expect(dupRes.status).toBe(200);
    expect(dupRes.body.webhookResult.outcome).toBe('DUPLICATE_IGNORED');

    // 5. Another callback arrives 1 hour late (simulated clock +3600s, new gatewayEventId)
    clockOffsetMs = 3600 * 1000;
    const delayedRes = await request(app)
      .post(`/simulator/payments/${paymentId}/duplicate-callback`)
      .send({ mode: 'NEW_EVENT_ID', status: 'SUCCESS', delayedSeconds: 3600 });
    expect(delayedRes.status).toBe(200);
    expect(delayedRes.body.webhookResult.outcome).toBe('LATE_AFTER_SUCCESS');
    clockOffsetMs = 0;

    // 6. Verify exactly ONE successful payment, ONE PaymentSucceeded.v1, and 2 stored callback events (exact dup ignored before insert)
    const settled = await prisma.payment.findMany({
      where: { applicationId: cand.applicationId, status: PaymentStatus.SUCCESS },
    });
    expect(settled).toHaveLength(1);

    const succeededEvents = await prisma.outboxEvent.findMany({
      where: {
        aggregateId: paymentId,
        eventType: EVENT_ROUTING_KEYS.PAYMENT_SUCCEEDED_V1,
      },
    });
    expect(succeededEvents).toHaveLength(1);

    const callbacks = await prisma.paymentCallbackEvent.findMany({
      where: { paymentId },
    });
    expect(callbacks).toHaveLength(2);
    expect(callbacks.map((c) => c.processingStatus)).toContain('PROCESSED');
    expect(callbacks.map((c) => c.processingStatus)).toContain('LATE_AFTER_SUCCESS');
  });

  it('Test E: handles concurrent identical success callbacks safely with only one transition', async () => {
    const cand = await createSubmittedApplicationForCandidate('testE');

    const initRes = await request(app)
      .post(`/applications/${cand.applicationId}/payments`)
      .set('Authorization', `Bearer ${cand.token}`)
      .set('Idempotency-Key', `idem-e-${tag}`)
      .send({});
    const payment = initRes.body.payment;

    const payload = {
      gatewayEventId: `conc_evt_${randomUUID()}`,
      paymentId: payment.id,
      gatewayOrderId: payment.gatewayOrderId,
      gatewayPaymentId: `sim_pay_conc_${tag}`,
      status: 'SUCCESS' as const,
      amount: 50000,
      currency: 'INR',
      occurredAt: new Date().toISOString(),
    };
    const rawBody = JSON.stringify(payload);
    const signature = computeWebhookSignature(rawBody, WEBHOOK_SECRET);

    const responses = await Promise.all(
      Array.from({ length: 5 }, () =>
        request(app)
          .post('/payments/webhooks/gateway')
          .set('x-webhook-signature', signature)
          .set('Content-Type', 'application/json')
          .send(rawBody),
      ),
    );

    for (const res of responses) {
      expect(res.status).toBe(200);
    }

    const statuses = responses.map((r) => r.body.status);
    expect(statuses.filter((s) => s === 'PROCESSED')).toHaveLength(1);
    expect(statuses.filter((s) => s === 'DUPLICATE_IGNORED')).toHaveLength(4);

    const succeededEvents = await prisma.outboxEvent.findMany({
      where: {
        aggregateId: payment.id,
        eventType: EVENT_ROUTING_KEYS.PAYMENT_SUCCEEDED_V1,
      },
    });
    expect(succeededEvents).toHaveLength(1);
  });

  it('Test F: detects callback vs status-query disagreement, reconciles safely, and never downgrades SUCCESS', async () => {
    const cand = await createSubmittedApplicationForCandidate('testF');

    const initRes = await request(app)
      .post(`/applications/${cand.applicationId}/payments`)
      .set('Authorization', `Bearer ${cand.token}`)
      .set('Idempotency-Key', `idem-f-${tag}`)
      .send({});
    const paymentId = initRes.body.payment.id as string;

    // 1. Callback reports FAILED while simulator authoritative status is SUCCESS -> RECONCILIATION_REQUIRED
    const conflictRes = await request(app)
      .post(`/simulator/payments/${paymentId}/failure`)
      .send({ authoritativeStatus: 'SUCCESS' });
    expect(conflictRes.status).toBe(200);

    const reconcileView = await request(app)
      .get(`/applications/${cand.applicationId}/payment`)
      .set('Authorization', `Bearer ${cand.token}`);
    expect(reconcileView.body.payment.status).toBe('RECONCILIATION_REQUIRED');

    // 2. Refresh queries authoritative simulator status (SUCCESS) -> resolves to SUCCESS
    const resolvedView = await request(app)
      .get(`/applications/${cand.applicationId}/payment?refresh=true`)
      .set('Authorization', `Bearer ${cand.token}`);
    expect(resolvedView.body.payment.status).toBe('SUCCESS');

    // 3. A subsequent FAILED callback MUST NEVER downgrade confirmed SUCCESS
    const lateFailureRes = await request(app)
      .post(`/simulator/payments/${paymentId}/failure`)
      .send({ authoritativeStatus: 'FAILED' });
    expect(lateFailureRes.status).toBe(200);
    expect(lateFailureRes.body.webhookResult.outcome).toBe('REJECTED_DOWNGRADE');

    const finalView = await request(app)
      .get(`/applications/${cand.applicationId}/payment`)
      .set('Authorization', `Bearer ${cand.token}`);
    expect(finalView.body.payment.status).toBe('SUCCESS');
  });

  it('Test G: returns existing payment for repeated initiation and rejects second charge after SUCCESS', async () => {
    const cand = await createSubmittedApplicationForCandidate('testG');
    const key = `idem-g-${tag}`;

    const first = await request(app)
      .post(`/applications/${cand.applicationId}/payments`)
      .set('Authorization', `Bearer ${cand.token}`)
      .set('Idempotency-Key', key)
      .send({});
    expect(first.status).toBe(201);

    const replaySameKey = await request(app)
      .post(`/applications/${cand.applicationId}/payments`)
      .set('Authorization', `Bearer ${cand.token}`)
      .set('Idempotency-Key', key)
      .send({});
    expect(replaySameKey.status).toBe(200);
    expect(replaySameKey.body.idempotentReplay).toBe(true);
    expect(replaySameKey.body.payment.id).toBe(first.body.payment.id);

    const replayDiffKeyWhilePending = await request(app)
      .post(`/applications/${cand.applicationId}/payments`)
      .set('Authorization', `Bearer ${cand.token}`)
      .set('Idempotency-Key', `idem-g-other-${tag}`)
      .send({});
    expect(replayDiffKeyWhilePending.status).toBe(200);
    expect(replayDiffKeyWhilePending.body.payment.id).toBe(first.body.payment.id);

    await request(app).post(`/simulator/payments/${first.body.payment.id}/success`).send({});

    const secondAfterSuccess = await request(app)
      .post(`/applications/${cand.applicationId}/payments`)
      .set('Authorization', `Bearer ${cand.token}`)
      .set('Idempotency-Key', `idem-g-second-${tag}`)
      .send({});
    expect(secondAfterSuccess.status).toBe(409);
  });

  it('Test H: approves fee waiver, creates WAIVED record, and blocks subsequent gateway payment', async () => {
    const cand = await createSubmittedApplicationForCandidate('testH');

    const waiverRes = await request(app)
      .post(`/applications/${cand.applicationId}/fee-waiver`)
      .set('x-admin-secret', ADMIN_SECRET)
      .send({ reason: 'Eligible SC/ST/PwBD full examination fee exemption' });

    expect(waiverRes.status).toBe(201);
    expect(waiverRes.body.feeWaiver.eligibilityStatus).toBe('ELIGIBLE');
    expect(waiverRes.body.payment.status).toBe('WAIVED');
    expect(waiverRes.body.payment.amount).toBe(0);

    const summary = await request(app)
      .get(`/applications/${cand.applicationId}/payment`)
      .set('Authorization', `Bearer ${cand.token}`);
    expect(summary.status).toBe(200);
    expect(summary.body.waived).toBe(true);
    expect(summary.body.payment.status).toBe('WAIVED');

    // Subsequent payment initiation blocked
    const payAttempt = await request(app)
      .post(`/applications/${cand.applicationId}/payments`)
      .set('Authorization', `Bearer ${cand.token}`)
      .set('Idempotency-Key', `idem-h-${tag}`)
      .send({});
    expect(payAttempt.status).toBe(409);

    const waivedEvents = await prisma.outboxEvent.findMany({
      where: {
        aggregateId: waiverRes.body.payment.id,
        eventType: EVENT_ROUTING_KEYS.PAYMENT_WAIVED_V1,
      },
    });
    expect(waivedEvents).toHaveLength(1);
  });

  it('Test I: enforces candidate ownership, webhook HMAC auth, admin secret, and fee amount validation', async () => {
    const candA = await createSubmittedApplicationForCandidate('testI_A');
    const candB = await createSubmittedApplicationForCandidate('testI_B');

    // Invalid payment amount rejected
    const badAmount = await request(app)
      .post(`/applications/${candA.applicationId}/payments`)
      .set('Authorization', `Bearer ${candA.token}`)
      .set('Idempotency-Key', `idem-bad-amt-${tag}`)
      .send({ amount: 100 });
    expect(badAmount.status).toBe(400);

    // Initiate valid payment for Candidate A
    const initA = await request(app)
      .post(`/applications/${candA.applicationId}/payments`)
      .set('Authorization', `Bearer ${candA.token}`)
      .set('Idempotency-Key', `idem-ia-${tag}`)
      .send({});
    expect(initA.status).toBe(201);

    // Candidate B cannot initiate or read Candidate A's payment
    const bInitOnA = await request(app)
      .post(`/applications/${candA.applicationId}/payments`)
      .set('Authorization', `Bearer ${candB.token}`)
      .set('Idempotency-Key', `idem-ib-${tag}`)
      .send({});
    expect(bInitOnA.status).toBe(403);

    const bGetA = await request(app)
      .get(`/applications/${candA.applicationId}/payment`)
      .set('Authorization', `Bearer ${candB.token}`);
    expect(bGetA.status).toBe(403);

    const bHistory = await request(app)
      .get('/payments')
      .set('Authorization', `Bearer ${candB.token}`);
    expect(bHistory.status).toBe(200);
    expect(bHistory.body.payments).toHaveLength(0);

    // Invalid webhook signature rejected
    const badWebhook = await request(app)
      .post('/payments/webhooks/gateway')
      .set('x-webhook-signature', 'invalid-sig')
      .send({
        gatewayEventId: `bad_evt_${randomUUID()}`,
        paymentId: initA.body.payment.id,
        gatewayOrderId: initA.body.payment.gatewayOrderId,
        gatewayPaymentId: 'sim_pay_bad',
        status: 'SUCCESS',
        amount: 50000,
        currency: 'INR',
        occurredAt: new Date().toISOString(),
      });
    expect(badWebhook.status).toBe(401);

    // Invalid admin secret rejected for fee waiver
    const badAdmin = await request(app)
      .post(`/applications/${candB.applicationId}/fee-waiver`)
      .set('x-admin-secret', 'wrong-admin-secret')
      .send({ reason: 'Unauthorized attempt' });
    expect(badAdmin.status).toBe(403);
  });
});
