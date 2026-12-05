import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkMinioConnectivity, checkRedisConnectivity, createLogger } from '@parikshahub/config';
import { EVENT_ROUTING_KEYS } from '@parikshahub/contracts';
import { RabbitMQClient } from '@parikshahub/messaging';
import { createApplicationApp } from '../../services/application-service/src/app.js';
import {
  RazorpayClient,
  computeRazorpayCheckoutSignature,
  verifyRazorpayCheckoutSignature,
  type CreateRazorpayOrderInput,
  type RazorpayGateway,
  type RazorpayOrder,
  type RazorpayPaymentEntity,
} from '../../services/application-service/src/payments/razorpay.js';
import { computeWebhookSignature } from '../../services/application-service/src/payments/webhook-auth.js';
import { checkDatabaseHealth, createPrismaClient } from '../../services/application-service/src/prisma.js';
import { MinioStorageService } from '../../services/application-service/src/storage/minio.js';
import {
  RecruitmentStatus,
  type PrismaClient,
} from '../../services/application-service/generated/prisma/index.js';

function readEnvFallback(name: string): string | undefined {
  if (process.env[name]) return process.env[name];
  try {
    const envText = fs.readFileSync(path.resolve(process.cwd(), '.env'), 'utf8');
    const match = envText.match(new RegExp(`^${name}=(.+)$`, 'm'));
    return match?.[1]?.trim();
  } catch {
    return undefined;
  }
}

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
const RAZORPAY_WEBHOOK_SECRET = 'test_razorpay_webhook_secret';

class FakeRazorpayGateway implements RazorpayGateway {
  public readonly keyId = 'rzp_test_fake_key';
  public readonly keySecret = 'fake_razorpay_secret_key';
  public orders = new Map<string, RazorpayOrder>();
  public payments = new Map<string, RazorpayPaymentEntity>();

  public async createOrder(input: CreateRazorpayOrderInput): Promise<RazorpayOrder> {
    const id = `order_sim_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const order: RazorpayOrder = {
      id,
      entity: 'order',
      amount: input.amount,
      amount_paid: 0,
      amount_due: input.amount,
      currency: input.currency,
      receipt: input.receipt,
      status: 'created',
      attempts: 0,
      created_at: Math.floor(Date.now() / 1000),
    };
    this.orders.set(id, order);
    return order;
  }

  public async fetchOrder(orderId: string): Promise<RazorpayOrder> {
    const order = this.orders.get(orderId);
    if (!order) {
      throw new Error(`Order ${orderId} not found`);
    }
    return order;
  }

  public async fetchOrderPayments(orderId: string): Promise<RazorpayPaymentEntity[]> {
    return [...this.payments.values()].filter((p) => p.order_id === orderId);
  }

  public async fetchPayment(paymentId: string): Promise<RazorpayPaymentEntity> {
    const payment = this.payments.get(paymentId);
    if (!payment) {
      throw new Error(`Payment ${paymentId} not found`);
    }
    return payment;
  }

  public verifyCheckoutSignature(input: {
    razorpayOrderId: string;
    razorpayPaymentId: string;
    razorpaySignature: string;
  }): boolean {
    return verifyRazorpayCheckoutSignature(
      input.razorpayOrderId,
      input.razorpayPaymentId,
      input.razorpaySignature,
      this.keySecret,
    );
  }
}

describe('Razorpay Test Mode Integration', () => {
  const logger = createLogger('razorpay-integration-test', 'error');
  let prisma: PrismaClient;
  let rabbitClient: RabbitMQClient;
  let storage: MinioStorageService;
  let fakeGateway: FakeRazorpayGateway;
  let app: ReturnType<typeof createApplicationApp>;

  const createdUserIds: string[] = [];
  const createdRecruitmentIds: string[] = [];
  const createdObjectKeys: string[] = [];
  const tag = randomUUID().slice(0, 8);
  let openRecruitmentId = '';
  let districtIds: string[] = [];

  async function createSubmittedApp(label: string, targetApp = app) {
    const email = `rzp.${label}.${tag}@example.com`;
    const reg = await request(targetApp).post('/auth/register').send({
      email,
      password: 'CandidatePass#2026',
      fullName: `Razorpay ${label}`,
    });
    expect(reg.status).toBe(201);
    createdUserIds.push(reg.body.user.id);

    const login = await request(targetApp).post('/auth/login').send({
      email,
      password: 'CandidatePass#2026',
    });
    const token = login.body.accessToken as string;

    await request(targetApp)
      .patch('/candidates/me')
      .set('Authorization', `Bearer ${token}`)
      .send({ fullName: `Razorpay ${label}`, dateOfBirth: '1999-05-10' });

    const draft = await request(targetApp)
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
    const applicationId = draft.body.application.id as string;

    const pRes = await request(targetApp)
      .post(`/applications/${applicationId}/documents`)
      .set('Authorization', `Bearer ${token}`)
      .field('documentType', 'PHOTOGRAPH')
      .attach('file', Buffer.from([0xff, 0xd8, 0xff, 0xe0]), {
        filename: 'photo.jpg',
        contentType: 'image/jpeg',
      });
    createdObjectKeys.push(pRes.body.document.objectKey);

    const idRes = await request(targetApp)
      .post(`/applications/${applicationId}/documents`)
      .set('Authorization', `Bearer ${token}`)
      .field('documentType', 'IDENTITY_PROOF')
      .attach('file', Buffer.from('%PDF-1.4\n'), {
        filename: 'id.pdf',
        contentType: 'application/pdf',
      });
    createdObjectKeys.push(idRes.body.document.objectKey);

    const submitRes = await request(targetApp)
      .post(`/applications/${applicationId}/submit`)
      .set('Authorization', `Bearer ${token}`);
    expect(submitRes.status).toBe(200);

    return { token, applicationId };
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

    fakeGateway = new FakeRazorpayGateway();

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
      razorpayWebhookSecret: RAZORPAY_WEBHOOK_SECRET,
      razorpayGateway: fakeGateway,
      enablePaymentSimulator: true,
    });

    const now = new Date();
    const rec = await prisma.recruitment.create({
      data: {
        title: `Razorpay Test Recruitment ${tag}`,
        description: 'Razorpay integration test recruitment',
        totalVacancies: 20,
        applicationStartDate: new Date(now.getTime() - 3600_000),
        applicationEndDate: new Date(now.getTime() + 86400_000),
        examinationFee: 500,
        status: RecruitmentStatus.OPEN,
      },
    });
    openRecruitmentId = rec.id;
    createdRecruitmentIds.push(rec.id);

    const distRes = await request(app).get('/locations/districts');
    districtIds = distRes.body.districts.slice(0, 3).map((d: { id: string }) => d.id);
  });

  afterAll(async () => {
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

  it('creates real Razorpay Test Mode order via API without exposing keySecret', async () => {
    const rzpKeyId = readEnvFallback('RAZORPAY_KEY_ID');
    const rzpKeySecret = readEnvFallback('RAZORPAY_KEY_SECRET');
    if (!rzpKeyId || !rzpKeySecret) {
      return;
    }

    const liveRzpApp = createApplicationApp({
      serviceName: 'application-service',
      corsOrigin: '*',
      logger,
      checkDatabase: () => checkDatabaseHealth(prisma),
      checkRabbitMQ: () => rabbitClient.checkHealth(),
      checkRedis: () => checkRedisConnectivity(REDIS_URL),
      publishEvent: async () => undefined,
      prisma,
      jwtSecret: JWT_SECRET,
      jwtExpiresIn: '1h',
      storage,
      examinationFeePaise: 50000,
      paymentWebhookSecret: WEBHOOK_SECRET,
      razorpayWebhookSecret: RAZORPAY_WEBHOOK_SECRET,
      razorpayGateway: new RazorpayClient({ keyId: rzpKeyId, keySecret: rzpKeySecret }),
    });

    const cand = await createSubmittedApp('liveOrder', liveRzpApp);

    const res = await request(liveRzpApp)
      .post(`/applications/${cand.applicationId}/payments`)
      .set('Authorization', `Bearer ${cand.token}`)
      .set('Idempotency-Key', `rzp-live-${tag}`)
      .send({});

    expect(res.status).toBe(201);
    expect(res.body.payment.provider).toBe('RAZORPAY');
    expect(res.body.payment.razorpayOrderId).toMatch(/^order_/);
    expect(res.body.payment.gatewayOrderId).toBe(res.body.payment.razorpayOrderId);
    expect(res.body.payment.amount).toBe(50000);
    expect(res.body.checkout.keyId).toBe(rzpKeyId);
    expect(JSON.stringify(res.body)).not.toContain(rzpKeySecret);

    // Second call returns the exact same Razorpay order idempotently
    const replay = await request(liveRzpApp)
      .post(`/applications/${cand.applicationId}/payments`)
      .set('Authorization', `Bearer ${cand.token}`)
      .set('Idempotency-Key', `rzp-live-other-${tag}`)
      .send({});
    expect(replay.status).toBe(200);
    expect(replay.body.payment.id).toBe(res.body.payment.id);
    expect(replay.body.payment.razorpayOrderId).toBe(res.body.payment.razorpayOrderId);
  });

  it('verifies valid Razorpay Checkout signature and rejects invalid signature', async () => {
    const cand = await createSubmittedApp('checkoutVerify');

    const init = await request(app)
      .post(`/applications/${cand.applicationId}/payments`)
      .set('Authorization', `Bearer ${cand.token}`)
      .set('Idempotency-Key', `rzp-verify-${tag}`)
      .send({});

    expect(init.status).toBe(201);
    const rzpOrderId = init.body.payment.razorpayOrderId as string;
    const rzpPaymentId = `pay_sim_${randomUUID().replace(/-/g, '').slice(0, 12)}`;

    fakeGateway.payments.set(rzpPaymentId, {
      id: rzpPaymentId,
      entity: 'payment',
      amount: 50000,
      currency: 'INR',
      status: 'captured',
      order_id: rzpOrderId,
      created_at: Math.floor(Date.now() / 1000),
    });

    // Invalid signature must be rejected and payment stays PENDING
    const badVerify = await request(app)
      .post(`/applications/${cand.applicationId}/payments/verify`)
      .set('Authorization', `Bearer ${cand.token}`)
      .send({
        razorpayOrderId: rzpOrderId,
        razorpayPaymentId: rzpPaymentId,
        razorpaySignature: 'invalid_hmac_signature',
      });
    expect(badVerify.status).toBe(401);

    const stillPending = await request(app)
      .get(`/applications/${cand.applicationId}/payment`)
      .set('Authorization', `Bearer ${cand.token}`);
    expect(stillPending.body.payment.status).toBe('PENDING');

    // Valid signature verifies and marks SUCCESS
    const validSig = computeRazorpayCheckoutSignature(
      rzpOrderId,
      rzpPaymentId,
      fakeGateway.keySecret,
    );
    const okVerify = await request(app)
      .post(`/applications/${cand.applicationId}/payments/verify`)
      .set('Authorization', `Bearer ${cand.token}`)
      .send({
        razorpayOrderId: rzpOrderId,
        razorpayPaymentId: rzpPaymentId,
        razorpaySignature: validSig,
      });

    expect(okVerify.status).toBe(200);
    expect(okVerify.body.payment.status).toBe('SUCCESS');
    expect(okVerify.body.payment.razorpayPaymentId).toBe(rzpPaymentId);
    expect(okVerify.body.payment.razorpaySignatureVerified).toBe(true);

    const outbox = await prisma.outboxEvent.findMany({
      where: {
        aggregateId: init.body.payment.id,
        eventType: EVENT_ROUTING_KEYS.PAYMENT_SUCCEEDED_V1,
      },
    });
    expect(outbox).toHaveLength(1);
  });

  it('handles Razorpay raw-body webhooks idempotently and never downgrades SUCCESS', async () => {
    const cand = await createSubmittedApp('webhook');

    const init = await request(app)
      .post(`/applications/${cand.applicationId}/payments`)
      .set('Authorization', `Bearer ${cand.token}`)
      .set('Idempotency-Key', `rzp-wh-${tag}`)
      .send({});

    const paymentId = init.body.payment.id as string;
    const rzpOrderId = init.body.payment.razorpayOrderId as string;
    const rzpPaymentId = `pay_wh_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const eventId = `evt_wh_${randomUUID()}`;

    const webhookBody = JSON.stringify({
      event: 'payment.captured',
      payload: {
        payment: {
          entity: {
            id: rzpPaymentId,
            order_id: rzpOrderId,
            amount: 50000,
            currency: 'INR',
            status: 'captured',
          },
        },
      },
    });
    const sig = computeWebhookSignature(webhookBody, RAZORPAY_WEBHOOK_SECRET);

    // Invalid webhook signature rejected
    const badWh = await request(app)
      .post('/payments/webhooks/razorpay')
      .set('x-razorpay-signature', 'bad-sig')
      .set('x-razorpay-event-id', eventId)
      .set('Content-Type', 'application/json')
      .send(webhookBody);
    expect(badWh.status).toBe(401);

    // First valid webhook -> PROCESSED
    const wh1 = await request(app)
      .post('/payments/webhooks/razorpay')
      .set('x-razorpay-signature', sig)
      .set('x-razorpay-event-id', eventId)
      .set('Content-Type', 'application/json')
      .send(webhookBody);
    expect(wh1.status).toBe(200);
    expect(wh1.body.status).toBe('PROCESSED');
    expect(wh1.body.payment.status).toBe('SUCCESS');

    // Duplicate webhook -> DUPLICATE_IGNORED
    const wh2 = await request(app)
      .post('/payments/webhooks/razorpay')
      .set('x-razorpay-signature', sig)
      .set('x-razorpay-event-id', eventId)
      .set('Content-Type', 'application/json')
      .send(webhookBody);
    expect(wh2.status).toBe(200);
    expect(wh2.body.status).toBe('DUPLICATE_IGNORED');

    // Late failed webhook must NEVER downgrade SUCCESS
    const failBody = JSON.stringify({
      event: 'payment.failed',
      payload: {
        payment: {
          entity: {
            id: rzpPaymentId,
            order_id: rzpOrderId,
            amount: 50000,
            currency: 'INR',
            status: 'failed',
            error_description: 'Late failure webhook',
          },
        },
      },
    });
    const failSig = computeWebhookSignature(failBody, RAZORPAY_WEBHOOK_SECRET);
    const lateFail = await request(app)
      .post('/payments/webhooks/razorpay')
      .set('x-razorpay-signature', failSig)
      .set('x-razorpay-event-id', `evt_fail_${randomUUID()}`)
      .set('Content-Type', 'application/json')
      .send(failBody);
    expect(lateFail.status).toBe(200);
    expect(lateFail.body.status).toBe('REJECTED_DOWNGRADE');
    expect(lateFail.body.payment.status).toBe('SUCCESS');

    const succeededEvents = await prisma.outboxEvent.findMany({
      where: {
        aggregateId: paymentId,
        eventType: EVENT_ROUTING_KEYS.PAYMENT_SUCCEEDED_V1,
      },
    });
    expect(succeededEvents).toHaveLength(1);
  });

  it('reconciles pending Razorpay payment via status API on refresh=true', async () => {
    const cand = await createSubmittedApp('reconcile');

    const init = await request(app)
      .post(`/applications/${cand.applicationId}/payments`)
      .set('Authorization', `Bearer ${cand.token}`)
      .set('Idempotency-Key', `rzp-rec-${tag}`)
      .send({});

    const rzpOrderId = init.body.payment.razorpayOrderId as string;
    const rzpPaymentId = `pay_rec_${randomUUID().replace(/-/g, '').slice(0, 12)}`;

    // Simulate checkout completing on Razorpay side without client callback reaching backend
    const existingOrder = fakeGateway.orders.get(rzpOrderId)!;
    fakeGateway.orders.set(rzpOrderId, {
      ...existingOrder,
      status: 'paid',
      amount_paid: 50000,
      amount_due: 0,
    });
    fakeGateway.payments.set(rzpPaymentId, {
      id: rzpPaymentId,
      entity: 'payment',
      amount: 50000,
      currency: 'INR',
      status: 'captured',
      order_id: rzpOrderId,
      created_at: Math.floor(Date.now() / 1000),
    });

    const refreshed = await request(app)
      .get(`/applications/${cand.applicationId}/payment?refresh=true`)
      .set('Authorization', `Bearer ${cand.token}`);

    expect(refreshed.status).toBe(200);
    expect(refreshed.body.payment.status).toBe('SUCCESS');
    expect(refreshed.body.payment.razorpayPaymentId).toBe(rzpPaymentId);
  });
});
