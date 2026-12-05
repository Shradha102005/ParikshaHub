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
import type { GatewayCallbackPayload, SimulatorStatusSnapshot } from './simulator.js';
import { hashWebhookPayload, verifyWebhookSignature } from './webhook-auth.js';

export interface PaymentServiceOptions {
  prisma: PrismaClient;
  logger: StructuredLogger;
  examinationFeePaise: number;
  webhookSecret: string;
  queryGatewayStatus: (paymentId: string) => Promise<SimulatorStatusSnapshot>;
  onOutboxCreated?: () => void;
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

export class PaymentService {
  private readonly prisma: PrismaClient;
  private readonly logger: StructuredLogger;
  private readonly examinationFeePaise: number;
  private readonly webhookSecret: string;
  private readonly queryGatewayStatus: PaymentServiceOptions['queryGatewayStatus'];
  private readonly onOutboxCreated?: () => void;

  constructor(options: PaymentServiceOptions) {
    this.prisma = options.prisma;
    this.logger = options.logger;
    this.examinationFeePaise = options.examinationFeePaise;
    this.webhookSecret = options.webhookSecret;
    this.queryGatewayStatus = options.queryGatewayStatus;
    this.onOutboxCreated = options.onOutboxCreated;
  }

  public async initiatePayment(input: {
    userId: string;
    applicationId: string;
    idempotencyKey: string;
    correlationId: string;
  }) {
    const result = await this.prisma.$transaction(async (tx) => {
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

      // 1. Idempotency key match check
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
        return { payment: existingByIdempotency, created: false };
      }

      // 2. Fee waiver check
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

      // 3. Reuse active in-flight payment safely instead of creating a duplicate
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

      if (activePayment) {
        return { payment: activePayment, created: false };
      }

      const amountPaise = this.examinationFeePaise;
      const gatewayOrderId = `ord_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
      const now = new Date();

      // Explicit state progression: CREATED -> PENDING within transaction
      const createdPayment = await tx.payment.create({
        data: {
          applicationId: application.id,
          candidateId: application.candidateId,
          amount: amountPaise,
          currency: 'INR',
          status: PaymentStatus.CREATED,
          gatewayOrderId,
          idempotencyKey: input.idempotencyKey,
        },
      });

      const previousAttempts = await tx.paymentAttempt.count({
        where: { paymentId: createdPayment.id },
      });

      await tx.paymentAttempt.create({
        data: {
          paymentId: createdPayment.id,
          gatewayReference: `${gatewayOrderId}-att-${previousAttempts + 1}`,
          attemptNumber: previousAttempts + 1,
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

    return result;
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
    };
  }

  public async reconcileWithAuthoritativeStatus(paymentId: string, correlationId: string) {
    const gatewaySnapshot = await this.queryGatewayStatus(paymentId);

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
        const updated = await tx.payment.update({
          where: { id: payment.id },
          data: {
            status: PaymentStatus.SUCCESS,
            gatewayPaymentId: gatewaySnapshot.gatewayPaymentId ?? payment.gatewayPaymentId,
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

      if (
        gatewaySnapshot.status === 'FAILED' &&
        payment.status === PaymentStatus.PENDING
      ) {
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

    // Query authoritative gateway status before locking DB row
    const gatewaySnapshot = await this.queryGatewayStatus(input.payload.paymentId);

    const outcome = await this.prisma.$transaction(async (tx) => {
      // Lock the target payment row first to serialize concurrent callbacks
      const locked = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM "Payment" WHERE id = ${input.payload.paymentId}::uuid FOR UPDATE
      `;
      if (locked.length === 0) {
        throw new NotFoundError('Payment not found for callback');
      }

      const existingCallback = await tx.paymentCallbackEvent.findUnique({
        where: { gatewayEventId: input.payload.gatewayEventId },
      });

      const payment = await tx.payment.findUnique({
        where: { id: input.payload.paymentId },
        include: paymentWithDetailsInclude,
      });
      if (!payment) {
        throw new NotFoundError('Payment not found');
      }

      if (existingCallback) {
        this.logger.info('Ignoring duplicate gateway callback event', {
          gatewayEventId: input.payload.gatewayEventId,
          paymentId: payment.id,
        });
        return {
          outcome: 'DUPLICATE_IGNORED' as const,
          callbackEvent: existingCallback,
          payment,
          outboxCreated: false,
        };
      }

      // Never trust unverified callback amount, currency, or order reference
      if (
        input.payload.amount !== payment.amount ||
        input.payload.currency !== payment.currency ||
        input.payload.gatewayOrderId !== payment.gatewayOrderId
      ) {
        throw new BadRequestError(
          'Callback amount, currency, or gatewayOrderId does not match stored payment',
        );
      }

      let callbackEvent;
      try {
        callbackEvent = await tx.paymentCallbackEvent.create({
          data: {
            gatewayEventId: input.payload.gatewayEventId,
            gatewayPaymentId: input.payload.gatewayPaymentId,
            paymentId: payment.id,
            receivedStatus: input.payload.status,
            processingStatus: CallbackProcessingStatus.RECEIVED,
            payloadHash,
          },
        });
      } catch (err) {
        if (isPrismaUniqueViolation(err)) {
          const dup = await tx.paymentCallbackEvent.findUnique({
            where: { gatewayEventId: input.payload.gatewayEventId },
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

      // Already settled (SUCCESS or WAIVED): never downgrade and never double-charge
      if (
        payment.status === PaymentStatus.SUCCESS ||
        payment.status === PaymentStatus.WAIVED
      ) {
        const processingStatus =
          input.payload.status === 'FAILED'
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

      // Detect disagreement between callback and authoritative simulator status
      const hasDisagreement =
        gatewaySnapshot.explicitConflictConfigured &&
        gatewaySnapshot.status !== input.payload.status;

      if (hasDisagreement) {
        const conflictNote = `Conflicting evidence: callback=${input.payload.status}, statusQuery=${gatewaySnapshot.status}`;
        const updatedPayment = await tx.payment.update({
          where: { id: payment.id },
          data: {
            status: PaymentStatus.RECONCILIATION_REQUIRED,
            gatewayPaymentId: input.payload.gatewayPaymentId,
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

      // If payment had previously FAILED and a late SUCCESS callback arrives,
      // route to RECONCILIATION_REQUIRED if another payment exists, otherwise resolve cleanly.
      if (payment.status === PaymentStatus.FAILED && input.payload.status === 'SUCCESS') {
        const conflictNote = 'Late SUCCESS callback received after payment was marked FAILED';
        const updatedPayment = await tx.payment.update({
          where: { id: payment.id },
          data: {
            status: PaymentStatus.RECONCILIATION_REQUIRED,
            gatewayPaymentId: input.payload.gatewayPaymentId,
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

      // Normal PENDING / CREATED / RECONCILIATION_REQUIRED -> SUCCESS or FAILED
      if (input.payload.status === 'SUCCESS') {
        const updatedPayment = await tx.payment.update({
          where: { id: payment.id },
          data: {
            status: PaymentStatus.SUCCESS,
            gatewayPaymentId: input.payload.gatewayPaymentId,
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
            gatewayReference: input.payload.gatewayPaymentId,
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

      // Normal FAILED transition from CREATED / PENDING
      const failureReason =
        input.payload.failureReason ?? 'Gateway reported payment failure';
      const updatedPayment = await tx.payment.update({
        where: { id: payment.id },
        data: {
          status: PaymentStatus.FAILED,
          gatewayPaymentId: input.payload.gatewayPaymentId,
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
          gatewayReference: input.payload.gatewayPaymentId,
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
    }

    return outcome;
  }
}
