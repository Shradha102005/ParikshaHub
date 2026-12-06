import { randomUUID } from 'node:crypto';
import {
  EVENT_ROUTING_KEYS,
  EVENT_TYPES,
  createEventEnvelope,
  type PaymentEventV1Payload,
} from '@parikshahub/contracts';
import type { StructuredLogger } from '@parikshahub/config';
import {
  ApplicationStatus,
  CallbackProcessingStatus,
  OutboxStatus,
  PaymentAttemptStatus,
  PaymentStatus,
  Prisma,
  type PrismaClient,
} from '../../generated/prisma/index.js';
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
  isPrismaUniqueViolation,
} from '../errors.js';
import type { RazorpayGateway } from './razorpay.js';
import type { GatewayCallbackPayload, SimulatorStatusSnapshot } from './simulator.js';
import { hashWebhookPayload, verifyWebhookSignature } from './webhook-auth.js';

export interface PaymentServiceOptions {
  prisma: PrismaClient;
  logger: StructuredLogger;
  examinationFeePaise: number;
  webhookSecret: string;
  razorpayWebhookSecret?: string;
  razorpayGateway?: RazorpayGateway;
  querySimulatorStatus: (paymentId: string) => Promise<SimulatorStatusSnapshot>;
  hasSimulatorOverride?: (paymentId: string) => boolean;
  onOutboxCreated?: () => void;
  onPaymentSettled?: (payment: {
    id: string;
    applicationId: string;
    candidateId: string;
    status: PaymentStatus;
    amount: number;
  }) => Promise<void> | void;
}

const paymentWithDetailsInclude = {
  application: {
    select: {
      id: true,
      referenceNumber: true,
      status: true,
      recruitment: { select: { id: true, title: true, examinationFee: true } },
    },
  },
  attempts: { orderBy: { attemptNumber: 'asc' as const } },
  callbackEvents: { orderBy: { createdAt: 'asc' as const } },
};

function buildOutboxEnvelope(
  outboxId: string,
  eventType: string,
  correlationId: string,
  payload: PaymentEventV1Payload,
) {
  return createEventEnvelope<PaymentEventV1Payload>({
    eventId: outboxId,
    eventType,
    eventVersion: 'v1',
    timestamp: payload.occurredAt,
    correlationId,
    payload,
  });
}

export interface RazorpayWebhookPayload {
  event: string;
  payload?: {
    payment?: {
      entity?: {
        id?: string;
        order_id?: string | null;
        amount?: number;
        currency?: string;
        status?: string;
        error_description?: string | null;
      };
    };
    order?: {
      entity?: {
        id?: string;
        amount?: number;
        currency?: string;
        status?: string;
      };
    };
  };
}

export class PaymentService {
  private readonly prisma: PrismaClient;
  private readonly logger: StructuredLogger;
  private readonly examinationFeePaise: number;
  private readonly webhookSecret: string;
  private readonly razorpayWebhookSecret: string;
  private readonly razorpayGateway?: RazorpayGateway;
  private readonly querySimulatorStatus: PaymentServiceOptions['querySimulatorStatus'];
  private readonly hasSimulatorOverride?: (paymentId: string) => boolean;
  private readonly onOutboxCreated?: () => void;
  private readonly onPaymentSettled?: PaymentServiceOptions['onPaymentSettled'];

  constructor(options: PaymentServiceOptions) {
    this.prisma = options.prisma;
    this.logger = options.logger;
    this.examinationFeePaise = options.examinationFeePaise;
    this.webhookSecret = options.webhookSecret;
    this.razorpayWebhookSecret = options.razorpayWebhookSecret ?? options.webhookSecret;
    this.razorpayGateway = options.razorpayGateway;
    this.querySimulatorStatus = options.querySimulatorStatus;
    this.hasSimulatorOverride = options.hasSimulatorOverride;
    this.onOutboxCreated = options.onOutboxCreated;
    this.onPaymentSettled = options.onPaymentSettled;
  }

  private async notifyPaymentSettled(payment: {
    id: string;
    applicationId: string;
    candidateId: string;
    status: PaymentStatus;
    amount: number;
  }) {
    if (
      this.onPaymentSettled &&
      (payment.status === PaymentStatus.SUCCESS || payment.status === PaymentStatus.WAIVED)
    ) {
      try {
        await this.onPaymentSettled(payment);
      } catch (err) {
        this.logger.warn('Payment settled notification hook failed (non-fatal)', {
          paymentId: payment.id,
          error: err instanceof Error ? err.message : 'unknown',
        });
      }
    }
  }

  private buildCheckoutMetadata(payment: {
    provider: string;
    razorpayOrderId: string | null;
    amount: number;
    currency: string;
    status: PaymentStatus;
    application: {
      referenceNumber: string | null;
      recruitment: { title: string };
    };
  }) {
    if (
      payment.provider === 'RAZORPAY' &&
      payment.razorpayOrderId &&
      this.razorpayGateway &&
      (payment.status === PaymentStatus.PENDING ||
        payment.status === PaymentStatus.CREATED ||
        payment.status === PaymentStatus.RECONCILIATION_REQUIRED)
    ) {
      return {
        provider: 'RAZORPAY' as const,
        keyId: this.razorpayGateway.keyId,
        orderId: payment.razorpayOrderId,
        amount: payment.amount,
        currency: payment.currency,
        name: 'ParikshaHub',
        description: `Examination Fee - ${payment.application.recruitment.title}`,
        referenceNumber: payment.application.referenceNumber,
      };
    }
    return null;
  }

  private async queryAuthoritativeStatus(paymentId: string): Promise<SimulatorStatusSnapshot> {
    if (this.hasSimulatorOverride?.(paymentId)) {
      return this.querySimulatorStatus(paymentId);
    }

    const payment = await this.prisma.payment.findUnique({
      where: { id: paymentId },
    });

    if (
      payment &&
      payment.provider === 'RAZORPAY' &&
      payment.razorpayOrderId &&
      this.razorpayGateway
    ) {
      const [order, orderPayments] = await Promise.all([
        this.razorpayGateway.fetchOrder(payment.razorpayOrderId),
        this.razorpayGateway.fetchOrderPayments(payment.razorpayOrderId),
      ]);

      const captured = orderPayments.find(
        (p) => p.status === 'captured' || p.status === 'authorized',
      );
      const latestFailed = [...orderPayments]
        .reverse()
        .find((p) => p.status === 'failed');

      let status: SimulatorStatusSnapshot['status'] = 'PENDING';
      if (order.status === 'paid' || captured) {
        status = 'SUCCESS';
      } else if (latestFailed && orderPayments.every((p) => p.status === 'failed')) {
        status = 'FAILED';
      }

      return {
        paymentId: payment.id,
        gatewayOrderId: payment.gatewayOrderId,
        gatewayPaymentId: captured?.id ?? latestFailed?.id ?? payment.gatewayPaymentId,
        status,
        explicitConflictConfigured: status !== 'PENDING',
        failureReason: latestFailed?.error_description ?? undefined,
        queriedAt: new Date().toISOString(),
      };
    }

    return this.querySimulatorStatus(paymentId);
  }

  public async initiatePayment(input: {
    userId: string;
    applicationId: string;
    idempotencyKey: string;
    correlationId: string;
    requestedProvider?: 'RAZORPAY' | 'SIMULATOR';
  }) {
    // Phase A: Fast pre-check inside transaction before calling external Razorpay API
    const preCheck = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Application" WHERE id = ${input.applicationId}::uuid FOR UPDATE`;

      const application = await tx.application.findUnique({
        where: { id: input.applicationId },
        include: {
          candidate: { select: { id: true, userId: true } },
          recruitment: { select: { id: true, title: true, examinationFee: true } },
          feeWaiver: true,
        },
      });

      if (!application) {
        throw new NotFoundError('Application not found');
      }
      if (application.candidate.userId !== input.userId) {
        throw new ForbiddenError('You do not have access to this application');
      }
      if (application.status !== ApplicationStatus.SUBMITTED) {
        throw new BadRequestError('Application must be submitted before initiating payment');
      }

      const existingByIdempotency = await tx.payment.findUnique({
        where: { idempotencyKey: input.idempotencyKey },
        include: paymentWithDetailsInclude,
      });

      if (existingByIdempotency) {
        if (
          existingByIdempotency.applicationId !== application.id ||
          existingByIdempotency.candidateId !== application.candidateId
        ) {
          throw new ConflictError('Idempotency key is already bound to a different payment');
        }
        return { existing: existingByIdempotency, application };
      }

      if (application.feeWaiver) {
        throw new ConflictError('Examination fee has been waived for this application');
      }

      const settledPayment = await tx.payment.findFirst({
        where: {
          applicationId: application.id,
          status: { in: [PaymentStatus.SUCCESS, PaymentStatus.WAIVED] },
        },
      });
      if (settledPayment) {
        throw new ConflictError(
          settledPayment.status === PaymentStatus.WAIVED
            ? 'Examination fee has been waived for this application'
            : 'Examination fee has already been paid for this application',
        );
      }

      const activePayment = await tx.payment.findFirst({
        where: {
          applicationId: application.id,
          status: {
            in: [
              PaymentStatus.CREATED,
              PaymentStatus.PENDING,
              PaymentStatus.RECONCILIATION_REQUIRED,
            ],
          },
        },
        include: paymentWithDetailsInclude,
      });

      return { existing: activePayment, application };
    });

    if (preCheck.existing) {
      return {
        payment: preCheck.existing,
        checkout: this.buildCheckoutMetadata(preCheck.existing),
        created: false,
      };
    }

    const useRazorpay =
      Boolean(this.razorpayGateway) && input.requestedProvider !== 'SIMULATOR';

    const amountPaise = this.examinationFeePaise;
    let gatewayOrderId = `ord_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    let razorpayOrderId: string | null = null;
    const provider = useRazorpay ? 'RAZORPAY' : 'SIMULATOR';

    if (useRazorpay && this.razorpayGateway) {
      const receipt = (
        preCheck.application.referenceNumber ?? preCheck.application.id
      ).slice(0, 40);
      const rzpOrder = await this.razorpayGateway.createOrder({
        amount: amountPaise,
        currency: 'INR',
        receipt,
        notes: {
          applicationId: preCheck.application.id,
          candidateId: preCheck.application.candidateId,
          idempotencyKey: input.idempotencyKey,
        },
      });
      gatewayOrderId = rzpOrder.id;
      razorpayOrderId = rzpOrder.id;
    }

    // Phase B: Persist atomically inside transaction with re-checks for concurrency safety
    const result = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Application" WHERE id = ${input.applicationId}::uuid FOR UPDATE`;

      const existingByIdempotency = await tx.payment.findUnique({
        where: { idempotencyKey: input.idempotencyKey },
        include: paymentWithDetailsInclude,
      });
      if (existingByIdempotency) {
        return { payment: existingByIdempotency, created: false };
      }

      const settledPayment = await tx.payment.findFirst({
        where: {
          applicationId: input.applicationId,
          status: { in: [PaymentStatus.SUCCESS, PaymentStatus.WAIVED] },
        },
      });
      if (settledPayment) {
        throw new ConflictError('Examination fee has already been settled for this application');
      }

      const activePayment = await tx.payment.findFirst({
        where: {
          applicationId: input.applicationId,
          status: {
            in: [
              PaymentStatus.CREATED,
              PaymentStatus.PENDING,
              PaymentStatus.RECONCILIATION_REQUIRED,
            ],
          },
        },
        include: paymentWithDetailsInclude,
      });
      if (activePayment) {
        return { payment: activePayment, created: false };
      }

      const now = new Date();
      const createdPayment = await tx.payment.create({
        data: {
          applicationId: input.applicationId,
          candidateId: preCheck.application.candidateId,
          amount: amountPaise,
          currency: 'INR',
          status: PaymentStatus.CREATED,
          provider,
          gatewayOrderId,
          razorpayOrderId,
          idempotencyKey: input.idempotencyKey,
        },
      });

      await tx.paymentAttempt.create({
        data: {
          paymentId: createdPayment.id,
          gatewayReference: `${gatewayOrderId}-att-1`,
          attemptNumber: 1,
          status: PaymentAttemptStatus.PENDING,
        },
      });

      const pendingPayment = await tx.payment.update({
        where: { id: createdPayment.id },
        data: { status: PaymentStatus.PENDING },
        include: paymentWithDetailsInclude,
      });

      const outboxId = randomUUID();
      const envelope = buildOutboxEnvelope(
        outboxId,
        EVENT_TYPES.PAYMENT_INITIATED,
        input.correlationId,
        {
          paymentId: pendingPayment.id,
          applicationId: pendingPayment.applicationId,
          candidateId: pendingPayment.candidateId,
          amount: pendingPayment.amount,
          currency: pendingPayment.currency,
          status: pendingPayment.status,
          gatewayOrderId: pendingPayment.gatewayOrderId,
          occurredAt: now.toISOString(),
        },
      );

      await tx.outboxEvent.create({
        data: {
          id: outboxId,
          aggregateId: pendingPayment.id,
          eventType: EVENT_ROUTING_KEYS.PAYMENT_INITIATED_V1,
          payload: envelope as unknown as Prisma.InputJsonValue,
          status: OutboxStatus.PENDING,
        },
      });

      return { payment: pendingPayment, created: true };
    });

    if (result.created) {
      this.onOutboxCreated?.();
    }

    return {
      ...result,
      checkout: this.buildCheckoutMetadata(result.payment),
    };
  }

  public async verifyRazorpayCheckout(input: {
    userId: string;
    applicationId: string;
    razorpayOrderId: string;
    razorpayPaymentId: string;
    razorpaySignature: string;
    correlationId: string;
  }) {
    if (!this.razorpayGateway) {
      throw new BadRequestError('Razorpay gateway is not configured');
    }

    const existingApp = await this.prisma.application.findUnique({
      where: { id: input.applicationId },
      include: {
        candidate: { select: { id: true, userId: true } },
      },
    });
    if (!existingApp) {
      throw new NotFoundError('Application not found');
    }
    if (existingApp.candidate.userId !== input.userId) {
      throw new ForbiddenError('You do not have access to this application');
    }

    const validSignature = this.razorpayGateway.verifyCheckoutSignature({
      razorpayOrderId: input.razorpayOrderId,
      razorpayPaymentId: input.razorpayPaymentId,
      razorpaySignature: input.razorpaySignature,
    });

    if (!validSignature) {
      throw new UnauthorizedError('Invalid Razorpay payment signature');
    }

    const rzpPayment = await this.razorpayGateway.fetchPayment(input.razorpayPaymentId);
    if (rzpPayment.order_id && rzpPayment.order_id !== input.razorpayOrderId) {
      throw new BadRequestError('Razorpay payment does not belong to the provided order');
    }

    const result = await this.prisma.$transaction(async (tx) => {
      const paymentLookup = await tx.payment.findUnique({
        where: { razorpayOrderId: input.razorpayOrderId },
        select: { id: true },
      });

      if (!paymentLookup) {
        throw new NotFoundError('Payment record not found for Razorpay order');
      }

      await tx.$queryRaw`SELECT id FROM "Payment" WHERE id = ${paymentLookup.id}::uuid FOR UPDATE`;

      const payment = await tx.payment.findUnique({
        where: { id: paymentLookup.id },
        include: paymentWithDetailsInclude,
      });

      if (!payment || payment.applicationId !== input.applicationId) {
        throw new NotFoundError('Payment record not found for this application');
      }

      if (
        payment.status === PaymentStatus.SUCCESS ||
        payment.status === PaymentStatus.WAIVED
      ) {
        return { payment, outboxCreated: false, alreadySettled: true };
      }

      if (
        rzpPayment.amount !== payment.amount ||
        rzpPayment.currency.toUpperCase() !== payment.currency.toUpperCase()
      ) {
        throw new BadRequestError('Razorpay payment amount or currency mismatch');
      }

      const now = new Date();

      if (rzpPayment.status === 'captured' || rzpPayment.status === 'authorized') {
        const updated = await tx.payment.update({
          where: { id: payment.id },
          data: {
            status: PaymentStatus.SUCCESS,
            gatewayPaymentId: rzpPayment.id,
            razorpayPaymentId: rzpPayment.id,
            razorpaySignatureVerified: true,
            paidAt: now,
            reconciliationNote: null,
          },
          include: paymentWithDetailsInclude,
        });

        const attemptCount = await tx.paymentAttempt.count({ where: { paymentId: payment.id } });
        await tx.paymentAttempt.create({
          data: {
            paymentId: payment.id,
            gatewayReference: rzpPayment.id,
            attemptNumber: attemptCount + 1,
            status: PaymentAttemptStatus.SUCCESS,
          },
        });

        const outboxId = randomUUID();
        const envelope = buildOutboxEnvelope(
          outboxId,
          EVENT_TYPES.PAYMENT_SUCCEEDED,
          input.correlationId,
          {
            paymentId: updated.id,
            applicationId: updated.applicationId,
            candidateId: updated.candidateId,
            amount: updated.amount,
            currency: updated.currency,
            status: updated.status,
            gatewayOrderId: updated.gatewayOrderId,
            gatewayPaymentId: updated.gatewayPaymentId,
            occurredAt: now.toISOString(),
          },
        );

        await tx.outboxEvent.create({
          data: {
            id: outboxId,
            aggregateId: updated.id,
            eventType: EVENT_ROUTING_KEYS.PAYMENT_SUCCEEDED_V1,
            payload: envelope as unknown as Prisma.InputJsonValue,
            status: OutboxStatus.PENDING,
          },
        });

        return { payment: updated, outboxCreated: true, alreadySettled: false };
      }

      if (rzpPayment.status === 'failed') {
        const note = `Checkout signature verified, yet Razorpay API reports status=failed (${rzpPayment.error_description ?? 'unknown'})`;
        const updated = await tx.payment.update({
          where: { id: payment.id },
          data: {
            status: PaymentStatus.RECONCILIATION_REQUIRED,
            gatewayPaymentId: rzpPayment.id,
            razorpayPaymentId: rzpPayment.id,
            razorpaySignatureVerified: true,
            reconciliationNote: note,
          },
          include: paymentWithDetailsInclude,
        });

        const outboxId = randomUUID();
        const envelope = buildOutboxEnvelope(
          outboxId,
          EVENT_TYPES.PAYMENT_RECONCILIATION_REQUIRED,
          input.correlationId,
          {
            paymentId: updated.id,
            applicationId: updated.applicationId,
            candidateId: updated.candidateId,
            amount: updated.amount,
            currency: updated.currency,
            status: updated.status,
            gatewayOrderId: updated.gatewayOrderId,
            gatewayPaymentId: updated.gatewayPaymentId,
            reason: note,
            occurredAt: now.toISOString(),
          },
        );

        await tx.outboxEvent.create({
          data: {
            id: outboxId,
            aggregateId: updated.id,
            eventType: EVENT_ROUTING_KEYS.PAYMENT_RECONCILIATION_REQUIRED_V1,
            payload: envelope as unknown as Prisma.InputJsonValue,
            status: OutboxStatus.PENDING,
          },
        });

        return { payment: updated, outboxCreated: true, alreadySettled: false };
      }

      return { payment, outboxCreated: false, alreadySettled: false };
    });

    if (result.outboxCreated) {
      this.onOutboxCreated?.();
      await this.notifyPaymentSettled(result.payment);
    }

    return {
      payment: result.payment,
      alreadySettled: result.alreadySettled,
      checkout: this.buildCheckoutMetadata(result.payment),
    };
  }

  public async processRazorpayWebhook(input: {
    rawBody: string;
    signatureHeader: string | undefined;
    eventIdHeader: string | undefined;
    body: RazorpayWebhookPayload;
    correlationId: string;
  }) {
    if (
      !verifyWebhookSignature(
        input.rawBody,
        input.signatureHeader,
        this.razorpayWebhookSecret,
      )
    ) {
      throw new UnauthorizedError('Invalid Razorpay webhook signature');
    }

    const rzpPaymentEntity = input.body.payload?.payment?.entity;
    const rzpOrderEntity = input.body.payload?.order?.entity;

    const razorpayOrderId = rzpPaymentEntity?.order_id ?? rzpOrderEntity?.id;
    const razorpayPaymentId = rzpPaymentEntity?.id ?? null;

    if (!razorpayOrderId) {
      throw new BadRequestError('Razorpay webhook payload missing order_id');
    }

    const paymentRecord = await this.prisma.payment.findFirst({
      where: {
        OR: [{ razorpayOrderId }, { gatewayOrderId: razorpayOrderId }],
      },
    });

    if (!paymentRecord) {
      throw new NotFoundError('Payment not found for Razorpay order');
    }

    const eventName = input.body.event;
    let normalizedStatus: 'SUCCESS' | 'FAILED' | null = null;
    if (eventName === 'payment.captured' || eventName === 'order.paid') {
      normalizedStatus = 'SUCCESS';
    } else if (eventName === 'payment.failed') {
      normalizedStatus = 'FAILED';
    }

    if (!normalizedStatus) {
      return {
        outcome: 'EVENT_IGNORED' as const,
        payment: paymentRecord,
      };
    }

    const payloadHash = hashWebhookPayload(input.rawBody);
    const gatewayEventId =
      input.eventIdHeader?.trim() ||
      `rzp_${eventName}_${razorpayPaymentId ?? razorpayOrderId}_${payloadHash.slice(0, 12)}`;

    const amount = rzpPaymentEntity?.amount ?? rzpOrderEntity?.amount ?? paymentRecord.amount;
    const currency =
      (rzpPaymentEntity?.currency ?? rzpOrderEntity?.currency ?? paymentRecord.currency).toUpperCase();

    return this.applyCallbackTransition({
      paymentId: paymentRecord.id,
      gatewayEventId,
      gatewayOrderId: paymentRecord.gatewayOrderId,
      gatewayPaymentId: razorpayPaymentId ?? `rzp_pay_${razorpayOrderId}`,
      status: normalizedStatus,
      amount,
      currency,
      failureReason: rzpPaymentEntity?.error_description ?? undefined,
      payloadHash,
      correlationId: input.correlationId,
      markRazorpayPayment: true,
    });
  }

  public async getApplicationPayment(input: {
    userId: string;
    applicationId: string;
    refresh?: boolean;
    correlationId: string;
  }) {
    const application = await this.prisma.application.findUnique({
      where: { id: input.applicationId },
      include: {
        candidate: { select: { id: true, userId: true } },
        recruitment: { select: { id: true, title: true, examinationFee: true } },
        feeWaiver: true,
        payments: {
          orderBy: { createdAt: 'desc' },
          take: 1,
          include: paymentWithDetailsInclude,
        },
      },
    });

    if (!application) {
      throw new NotFoundError('Application not found');
    }
    if (application.candidate.userId !== input.userId) {
      throw new ForbiddenError('You do not have access to this application');
    }

    let latestPayment = application.payments[0] ?? null;

    if (
      input.refresh &&
      latestPayment &&
      (latestPayment.status === PaymentStatus.PENDING ||
        latestPayment.status === PaymentStatus.RECONCILIATION_REQUIRED)
    ) {
      latestPayment = await this.reconcileWithAuthoritativeStatus(
        latestPayment.id,
        input.correlationId,
      );
    }

    return {
      applicationId: application.id,
      applicationReference: application.referenceNumber,
      applicationStatus: application.status,
      feeAmount: this.examinationFeePaise,
      currency: 'INR',
      waived: Boolean(application.feeWaiver || latestPayment?.status === PaymentStatus.WAIVED),
      feeWaiver: application.feeWaiver,
      payment: latestPayment,
      checkout: latestPayment ? this.buildCheckoutMetadata(latestPayment) : null,
    };
  }

  public async reconcileWithAuthoritativeStatus(paymentId: string, correlationId: string) {
    const gatewaySnapshot = await this.queryAuthoritativeStatus(paymentId);

    const reconciled = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Payment" WHERE id = ${paymentId}::uuid FOR UPDATE`;

      const payment = await tx.payment.findUnique({
        where: { id: paymentId },
        include: paymentWithDetailsInclude,
      });

      if (!payment) {
        throw new NotFoundError('Payment not found');
      }

      if (
        payment.status === PaymentStatus.SUCCESS ||
        payment.status === PaymentStatus.WAIVED ||
        payment.status === PaymentStatus.FAILED
      ) {
        return { payment, outboxCreated: false };
      }

      const now = new Date();

      if (gatewaySnapshot.status === 'SUCCESS') {
        const resolvedGatewayPaymentId =
          gatewaySnapshot.gatewayPaymentId ?? payment.gatewayPaymentId;

        const updated = await tx.payment.update({
          where: { id: payment.id },
          data: {
            status: PaymentStatus.SUCCESS,
            gatewayPaymentId: resolvedGatewayPaymentId,
            ...(payment.provider === 'RAZORPAY' && resolvedGatewayPaymentId
              ? { razorpayPaymentId: resolvedGatewayPaymentId }
              : {}),
            paidAt: now,
            reconciliationNote:
              payment.status === PaymentStatus.RECONCILIATION_REQUIRED
                ? 'Resolved to SUCCESS via authoritative gateway status query'
                : null,
          },
          include: paymentWithDetailsInclude,
        });

        const attemptCount = await tx.paymentAttempt.count({ where: { paymentId: payment.id } });
        await tx.paymentAttempt.create({
          data: {
            paymentId: payment.id,
            gatewayReference: `${payment.gatewayOrderId}-reconcile-${attemptCount + 1}`,
            attemptNumber: attemptCount + 1,
            status: PaymentAttemptStatus.SUCCESS,
          },
        });

        const outboxId = randomUUID();
        const envelope = buildOutboxEnvelope(
          outboxId,
          EVENT_TYPES.PAYMENT_SUCCEEDED,
          correlationId,
          {
            paymentId: updated.id,
            applicationId: updated.applicationId,
            candidateId: updated.candidateId,
            amount: updated.amount,
            currency: updated.currency,
            status: updated.status,
            gatewayOrderId: updated.gatewayOrderId,
            gatewayPaymentId: updated.gatewayPaymentId,
            occurredAt: now.toISOString(),
          },
        );

        await tx.outboxEvent.create({
          data: {
            id: outboxId,
            aggregateId: updated.id,
            eventType: EVENT_ROUTING_KEYS.PAYMENT_SUCCEEDED_V1,
            payload: envelope as unknown as Prisma.InputJsonValue,
            status: OutboxStatus.PENDING,
          },
        });

        return { payment: updated, outboxCreated: true };
      }

      if (gatewaySnapshot.status === 'FAILED' && payment.status === PaymentStatus.PENDING) {
        const updated = await tx.payment.update({
          where: { id: payment.id },
          data: {
            status: PaymentStatus.FAILED,
            reconciliationNote: gatewaySnapshot.failureReason ?? 'Gateway reported FAILED',
          },
          include: paymentWithDetailsInclude,
        });

        const attemptCount = await tx.paymentAttempt.count({ where: { paymentId: payment.id } });
        await tx.paymentAttempt.create({
          data: {
            paymentId: payment.id,
            gatewayReference: `${payment.gatewayOrderId}-status-${attemptCount + 1}`,
            attemptNumber: attemptCount + 1,
            status: PaymentAttemptStatus.FAILED,
            failureReason: gatewaySnapshot.failureReason ?? 'Gateway reported FAILED',
          },
        });

        const outboxId = randomUUID();
        const envelope = buildOutboxEnvelope(
          outboxId,
          EVENT_TYPES.PAYMENT_FAILED,
          correlationId,
          {
            paymentId: updated.id,
            applicationId: updated.applicationId,
            candidateId: updated.candidateId,
            amount: updated.amount,
            currency: updated.currency,
            status: updated.status,
            gatewayOrderId: updated.gatewayOrderId,
            reason: updated.reconciliationNote,
            occurredAt: now.toISOString(),
          },
        );

        await tx.outboxEvent.create({
          data: {
            id: outboxId,
            aggregateId: updated.id,
            eventType: EVENT_ROUTING_KEYS.PAYMENT_FAILED_V1,
            payload: envelope as unknown as Prisma.InputJsonValue,
            status: OutboxStatus.PENDING,
          },
        });

        return { payment: updated, outboxCreated: true };
      }

      return { payment, outboxCreated: false };
    });

    if (reconciled.outboxCreated) {
      this.onOutboxCreated?.();
      await this.notifyPaymentSettled(reconciled.payment);
    }

    return reconciled.payment;
  }

  public async listCandidatePayments(userId: string) {
    const profile = await this.prisma.candidateProfile.findUnique({
      where: { userId },
      select: { id: true },
    });
    if (!profile) {
      throw new NotFoundError('Candidate profile not found');
    }

    return this.prisma.payment.findMany({
      where: { candidateId: profile.id },
      include: paymentWithDetailsInclude,
      orderBy: { createdAt: 'desc' },
    });
  }

  public async approveFeeWaiver(input: {
    applicationId: string;
    reason: string;
    correlationId: string;
  }) {
    const result = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Application" WHERE id = ${input.applicationId}::uuid FOR UPDATE`;

      const application = await tx.application.findUnique({
        where: { id: input.applicationId },
        include: {
          feeWaiver: true,
          payments: { orderBy: { createdAt: 'desc' } },
        },
      });

      if (!application) {
        throw new NotFoundError('Application not found');
      }
      if (application.feeWaiver) {
        throw new ConflictError('A fee waiver has already been approved for this application');
      }

      const settled = application.payments.find(
        (p) => p.status === PaymentStatus.SUCCESS || p.status === PaymentStatus.WAIVED,
      );
      if (settled) {
        throw new ConflictError('Application fee has already been settled or waived');
      }

      const now = new Date();
      const waiver = await tx.feeWaiver.create({
        data: {
          applicationId: application.id,
          candidateId: application.candidateId,
          eligibilityStatus: 'ELIGIBLE',
          reason: input.reason,
          approvedAt: now,
        },
      });

      const activePayment = application.payments.find(
        (p) =>
          p.status === PaymentStatus.CREATED ||
          p.status === PaymentStatus.PENDING ||
          p.status === PaymentStatus.RECONCILIATION_REQUIRED,
      );

      const waivedPayment = activePayment
        ? await tx.payment.update({
            where: { id: activePayment.id },
            data: {
              amount: 0,
              status: PaymentStatus.WAIVED,
              paidAt: now,
              reconciliationNote: `Waived: ${input.reason}`,
            },
            include: paymentWithDetailsInclude,
          })
        : await tx.payment.create({
            data: {
              applicationId: application.id,
              candidateId: application.candidateId,
              amount: 0,
              currency: 'INR',
              status: PaymentStatus.WAIVED,
              provider: 'WAIVER',
              gatewayOrderId: `waiver_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
              idempotencyKey: `waiver_${application.id}`,
              paidAt: now,
              reconciliationNote: `Waived: ${input.reason}`,
            },
            include: paymentWithDetailsInclude,
          });

      const outboxId = randomUUID();
      const envelope = buildOutboxEnvelope(
        outboxId,
        EVENT_TYPES.PAYMENT_WAIVED,
        input.correlationId,
        {
          paymentId: waivedPayment.id,
          applicationId: waivedPayment.applicationId,
          candidateId: waivedPayment.candidateId,
          amount: waivedPayment.amount,
          currency: waivedPayment.currency,
          status: waivedPayment.status,
          gatewayOrderId: waivedPayment.gatewayOrderId,
          reason: input.reason,
          occurredAt: now.toISOString(),
        },
      );

      await tx.outboxEvent.create({
        data: {
          id: outboxId,
          aggregateId: waivedPayment.id,
          eventType: EVENT_ROUTING_KEYS.PAYMENT_WAIVED_V1,
          payload: envelope as unknown as Prisma.InputJsonValue,
          status: OutboxStatus.PENDING,
        },
      });

      return { feeWaiver: waiver, payment: waivedPayment };
    });

    this.onOutboxCreated?.();
    await this.notifyPaymentSettled(result.payment);
    return result;
  }

  public async processGatewayCallback(input: {
    rawBody: string;
    signatureHeader: string | undefined;
    payload: GatewayCallbackPayload;
    correlationId: string;
  }) {
    if (!verifyWebhookSignature(input.rawBody, input.signatureHeader, this.webhookSecret)) {
      throw new UnauthorizedError('Invalid webhook signature');
    }

    const payloadHash = hashWebhookPayload(input.rawBody);

    return this.applyCallbackTransition({
      paymentId: input.payload.paymentId,
      gatewayEventId: input.payload.gatewayEventId,
      gatewayOrderId: input.payload.gatewayOrderId,
      gatewayPaymentId: input.payload.gatewayPaymentId,
      status: input.payload.status,
      amount: input.payload.amount,
      currency: input.payload.currency,
      failureReason: input.payload.failureReason,
      payloadHash,
      correlationId: input.correlationId,
      markRazorpayPayment: false,
    });
  }

  private async applyCallbackTransition(input: {
    paymentId: string;
    gatewayEventId: string;
    gatewayOrderId: string;
    gatewayPaymentId: string;
    status: 'SUCCESS' | 'FAILED';
    amount: number;
    currency: string;
    failureReason?: string;
    payloadHash: string;
    correlationId: string;
    markRazorpayPayment: boolean;
  }) {
    const gatewaySnapshot = await this.queryAuthoritativeStatus(input.paymentId);

    const outcome = await this.prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM "Payment" WHERE id = ${input.paymentId}::uuid FOR UPDATE
      `;
      if (locked.length === 0) {
        throw new NotFoundError('Payment not found for callback');
      }

      const existingCallback = await tx.paymentCallbackEvent.findUnique({
        where: { gatewayEventId: input.gatewayEventId },
      });

      const payment = await tx.payment.findUnique({
        where: { id: input.paymentId },
        include: paymentWithDetailsInclude,
      });
      if (!payment) {
        throw new NotFoundError('Payment not found');
      }

      if (existingCallback) {
        this.logger.info('Ignoring duplicate gateway callback event', {
          gatewayEventId: input.gatewayEventId,
          paymentId: payment.id,
        });
        return {
          outcome: 'DUPLICATE_IGNORED' as const,
          callbackEvent: existingCallback,
          payment,
          outboxCreated: false,
        };
      }

      if (
        input.amount !== payment.amount ||
        input.currency !== payment.currency ||
        input.gatewayOrderId !== payment.gatewayOrderId
      ) {
        throw new BadRequestError(
          'Callback amount, currency, or gatewayOrderId does not match stored payment',
        );
      }

      let callbackEvent;
      try {
        callbackEvent = await tx.paymentCallbackEvent.create({
          data: {
            gatewayEventId: input.gatewayEventId,
            gatewayPaymentId: input.gatewayPaymentId,
            paymentId: payment.id,
            receivedStatus: input.status,
            processingStatus: CallbackProcessingStatus.RECEIVED,
            payloadHash: input.payloadHash,
          },
        });
      } catch (err) {
        if (isPrismaUniqueViolation(err)) {
          const dup = await tx.paymentCallbackEvent.findUnique({
            where: { gatewayEventId: input.gatewayEventId },
          });
          return {
            outcome: 'DUPLICATE_IGNORED' as const,
            callbackEvent: dup,
            payment,
            outboxCreated: false,
          };
        }
        throw err;
      }

      const now = new Date();

      if (
        payment.status === PaymentStatus.SUCCESS ||
        payment.status === PaymentStatus.WAIVED
      ) {
        const processingStatus =
          input.status === 'FAILED'
            ? CallbackProcessingStatus.REJECTED_DOWNGRADE
            : CallbackProcessingStatus.LATE_AFTER_SUCCESS;

        const updatedCallback = await tx.paymentCallbackEvent.update({
          where: { id: callbackEvent.id },
          data: { processingStatus, processedAt: now },
        });

        return {
          outcome: processingStatus,
          callbackEvent: updatedCallback,
          payment,
          outboxCreated: false,
        };
      }

      const hasDisagreement =
        gatewaySnapshot.explicitConflictConfigured &&
        gatewaySnapshot.status !== input.status;

      if (hasDisagreement) {
        const conflictNote = `Conflicting evidence: callback=${input.status}, statusQuery=${gatewaySnapshot.status}`;
        const updatedPayment = await tx.payment.update({
          where: { id: payment.id },
          data: {
            status: PaymentStatus.RECONCILIATION_REQUIRED,
            gatewayPaymentId: input.gatewayPaymentId,
            ...(input.markRazorpayPayment ? { razorpayPaymentId: input.gatewayPaymentId } : {}),
            reconciliationNote: conflictNote,
          },
          include: paymentWithDetailsInclude,
        });

        const updatedCallback = await tx.paymentCallbackEvent.update({
          where: { id: callbackEvent.id },
          data: {
            processingStatus: CallbackProcessingStatus.CONFLICT_RECONCILIATION,
            processedAt: now,
          },
        });

        const outboxId = randomUUID();
        const envelope = buildOutboxEnvelope(
          outboxId,
          EVENT_TYPES.PAYMENT_RECONCILIATION_REQUIRED,
          input.correlationId,
          {
            paymentId: updatedPayment.id,
            applicationId: updatedPayment.applicationId,
            candidateId: updatedPayment.candidateId,
            amount: updatedPayment.amount,
            currency: updatedPayment.currency,
            status: updatedPayment.status,
            gatewayOrderId: updatedPayment.gatewayOrderId,
            gatewayPaymentId: updatedPayment.gatewayPaymentId,
            reason: conflictNote,
            occurredAt: now.toISOString(),
          },
        );

        await tx.outboxEvent.create({
          data: {
            id: outboxId,
            aggregateId: updatedPayment.id,
            eventType: EVENT_ROUTING_KEYS.PAYMENT_RECONCILIATION_REQUIRED_V1,
            payload: envelope as unknown as Prisma.InputJsonValue,
            status: OutboxStatus.PENDING,
          },
        });

        return {
          outcome: 'CONFLICT_RECONCILIATION' as const,
          callbackEvent: updatedCallback,
          payment: updatedPayment,
          outboxCreated: true,
        };
      }

      if (payment.status === PaymentStatus.FAILED && input.status === 'SUCCESS') {
        const conflictNote = 'Late SUCCESS callback received after payment was marked FAILED';
        const updatedPayment = await tx.payment.update({
          where: { id: payment.id },
          data: {
            status: PaymentStatus.RECONCILIATION_REQUIRED,
            gatewayPaymentId: input.gatewayPaymentId,
            ...(input.markRazorpayPayment ? { razorpayPaymentId: input.gatewayPaymentId } : {}),
            reconciliationNote: conflictNote,
          },
          include: paymentWithDetailsInclude,
        });

        const updatedCallback = await tx.paymentCallbackEvent.update({
          where: { id: callbackEvent.id },
          data: {
            processingStatus: CallbackProcessingStatus.CONFLICT_RECONCILIATION,
            processedAt: now,
          },
        });

        const outboxId = randomUUID();
        const envelope = buildOutboxEnvelope(
          outboxId,
          EVENT_TYPES.PAYMENT_RECONCILIATION_REQUIRED,
          input.correlationId,
          {
            paymentId: updatedPayment.id,
            applicationId: updatedPayment.applicationId,
            candidateId: updatedPayment.candidateId,
            amount: updatedPayment.amount,
            currency: updatedPayment.currency,
            status: updatedPayment.status,
            gatewayOrderId: updatedPayment.gatewayOrderId,
            gatewayPaymentId: updatedPayment.gatewayPaymentId,
            reason: conflictNote,
            occurredAt: now.toISOString(),
          },
        );

        await tx.outboxEvent.create({
          data: {
            id: outboxId,
            aggregateId: updatedPayment.id,
            eventType: EVENT_ROUTING_KEYS.PAYMENT_RECONCILIATION_REQUIRED_V1,
            payload: envelope as unknown as Prisma.InputJsonValue,
            status: OutboxStatus.PENDING,
          },
        });

        return {
          outcome: 'CONFLICT_RECONCILIATION' as const,
          callbackEvent: updatedCallback,
          payment: updatedPayment,
          outboxCreated: true,
        };
      }

      if (input.status === 'SUCCESS') {
        const updatedPayment = await tx.payment.update({
          where: { id: payment.id },
          data: {
            status: PaymentStatus.SUCCESS,
            gatewayPaymentId: input.gatewayPaymentId,
            ...(input.markRazorpayPayment ? { razorpayPaymentId: input.gatewayPaymentId } : {}),
            paidAt: now,
            reconciliationNote: null,
          },
          include: paymentWithDetailsInclude,
        });

        const attemptCount = await tx.paymentAttempt.count({
          where: { paymentId: payment.id },
        });
        await tx.paymentAttempt.create({
          data: {
            paymentId: payment.id,
            gatewayReference: input.gatewayPaymentId,
            attemptNumber: attemptCount + 1,
            status: PaymentAttemptStatus.SUCCESS,
          },
        });

        const updatedCallback = await tx.paymentCallbackEvent.update({
          where: { id: callbackEvent.id },
          data: { processingStatus: CallbackProcessingStatus.PROCESSED, processedAt: now },
        });

        const outboxId = randomUUID();
        const envelope = buildOutboxEnvelope(
          outboxId,
          EVENT_TYPES.PAYMENT_SUCCEEDED,
          input.correlationId,
          {
            paymentId: updatedPayment.id,
            applicationId: updatedPayment.applicationId,
            candidateId: updatedPayment.candidateId,
            amount: updatedPayment.amount,
            currency: updatedPayment.currency,
            status: updatedPayment.status,
            gatewayOrderId: updatedPayment.gatewayOrderId,
            gatewayPaymentId: updatedPayment.gatewayPaymentId,
            occurredAt: now.toISOString(),
          },
        );

        await tx.outboxEvent.create({
          data: {
            id: outboxId,
            aggregateId: updatedPayment.id,
            eventType: EVENT_ROUTING_KEYS.PAYMENT_SUCCEEDED_V1,
            payload: envelope as unknown as Prisma.InputJsonValue,
            status: OutboxStatus.PENDING,
          },
        });

        return {
          outcome: 'PROCESSED' as const,
          callbackEvent: updatedCallback,
          payment: updatedPayment,
          outboxCreated: true,
        };
      }

      const failureReason = input.failureReason ?? 'Gateway reported payment failure';
      const updatedPayment = await tx.payment.update({
        where: { id: payment.id },
        data: {
          status: PaymentStatus.FAILED,
          gatewayPaymentId: input.gatewayPaymentId,
          ...(input.markRazorpayPayment ? { razorpayPaymentId: input.gatewayPaymentId } : {}),
          reconciliationNote: failureReason,
        },
        include: paymentWithDetailsInclude,
      });

      const attemptCount = await tx.paymentAttempt.count({
        where: { paymentId: payment.id },
      });
      await tx.paymentAttempt.create({
        data: {
          paymentId: payment.id,
          gatewayReference: input.gatewayPaymentId,
          attemptNumber: attemptCount + 1,
          status: PaymentAttemptStatus.FAILED,
          failureReason,
        },
      });

      const updatedCallback = await tx.paymentCallbackEvent.update({
        where: { id: callbackEvent.id },
        data: { processingStatus: CallbackProcessingStatus.PROCESSED, processedAt: now },
      });

      const outboxId = randomUUID();
      const envelope = buildOutboxEnvelope(
        outboxId,
        EVENT_TYPES.PAYMENT_FAILED,
        input.correlationId,
        {
          paymentId: updatedPayment.id,
          applicationId: updatedPayment.applicationId,
          candidateId: updatedPayment.candidateId,
          amount: updatedPayment.amount,
          currency: updatedPayment.currency,
          status: updatedPayment.status,
          gatewayOrderId: updatedPayment.gatewayOrderId,
          gatewayPaymentId: updatedPayment.gatewayPaymentId,
          reason: failureReason,
          occurredAt: now.toISOString(),
        },
      );

      await tx.outboxEvent.create({
        data: {
          id: outboxId,
          aggregateId: updatedPayment.id,
          eventType: EVENT_ROUTING_KEYS.PAYMENT_FAILED_V1,
          payload: envelope as unknown as Prisma.InputJsonValue,
          status: OutboxStatus.PENDING,
        },
      });

      return {
        outcome: 'PROCESSED' as const,
        callbackEvent: updatedCallback,
        payment: updatedPayment,
        outboxCreated: true,
      };
    });

    if (outcome.outboxCreated) {
      this.onOutboxCreated?.();
      if (outcome.payment) {
        await this.notifyPaymentSettled(outcome.payment);
      }
    }

    return outcome;
  }
}
