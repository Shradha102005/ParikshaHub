import {
  EVENT_ROUTING_KEYS,
  validateAllocationRunRequestedV1Payload,
  validateApplicationSubmittedV1Payload,
  validateCandidatePhotoUpdatedV1Payload,
  validatePaymentEventV1Payload,
  type AllocationRunRequestedV1Payload,
  type ApplicationSubmittedV1Payload,
  type CandidatePhotoUpdatedV1Payload,
  type EventEnvelope,
  type PaymentEventV1Payload,
} from '@parikshahub/contracts';
import type { StructuredLogger } from '@parikshahub/config';
import type { MessageContext, RabbitMQClient } from '@parikshahub/messaging';
import { Prisma, type PrismaClient } from '../generated/prisma/index.js';
import type {
  ApplicationServiceClient,
  SubmittedApplicationSnapshot,
} from './application-client.js';
import type { AdmitCardService } from './services/admit-card.service.js';
import type { AllocationService } from './services/allocation.service.js';
import { isPrismaUniqueViolation } from './errors.js';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function buildSnapshotFromPayload(
  payload: ApplicationSubmittedV1Payload,
): SubmittedApplicationSnapshot | null {
  if (!Array.isArray(payload.districtPreferences) || payload.districtPreferences.length === 0) {
    return null;
  }

  return {
    applicationId: payload.applicationId,
    candidateId: payload.candidateId,
    userId: payload.userId,
    examId: payload.examId,
    referenceNumber: payload.referenceNumber ?? null,
    submittedAt: payload.submittedAt,
    disabilityStatus: payload.disabilityStatus ?? false,
    requiresScribe: payload.requiresScribe ?? false,
    isTestData: payload.isTestData ?? false,
    districtPreferences: payload.districtPreferences,
  };
}

export async function handleApplicationSubmittedEvent(
  envelope: EventEnvelope<ApplicationSubmittedV1Payload>,
  context: MessageContext,
  logger: StructuredLogger,
  prisma?: PrismaClient,
  applicationClient?: ApplicationServiceClient,
): Promise<void> {
  if (prisma) {
    let snapshot = buildSnapshotFromPayload(envelope.payload);
    if (!snapshot && applicationClient && UUID_REGEX.test(envelope.payload.applicationId)) {
      snapshot = await applicationClient.getSubmittedApplication(envelope.payload.applicationId);
    }

    const processed = await prisma.$transaction(async (tx) => {
      const existing = await tx.processedEvent.findUnique({
        where: { eventId: envelope.eventId },
        select: { eventId: true },
      });
      if (existing) {
        return false;
      }

      try {
        await tx.processedEvent.create({
          data: {
            eventId: envelope.eventId,
            eventType: `${envelope.eventType}.${envelope.eventVersion}`,
          },
        });
      } catch (err) {
        if (isPrismaUniqueViolation(err)) {
          return false;
        }
        throw err;
      }

      if (snapshot) {
        const sortedPrefs = [...snapshot.districtPreferences].sort(
          (a, b) => a.preferenceRank - b.preferenceRank,
        );
        const submittedDate = new Date(snapshot.submittedAt);

        await tx.submittedApplication.upsert({
          where: { applicationId: snapshot.applicationId },
          update: {
            candidateId: snapshot.candidateId,
            ...(snapshot.userId ? { userId: snapshot.userId } : {}),
            examId: snapshot.examId,
            ...(snapshot.referenceNumber !== undefined
              ? { referenceNumber: snapshot.referenceNumber }
              : {}),
            submittedAt: submittedDate,
            disabilityStatus: Boolean(snapshot.disabilityStatus),
            requiresScribe: Boolean(snapshot.requiresScribe),
            isTestData: Boolean(snapshot.isTestData),
            ...(snapshot.paymentSettled
              ? {
                  paymentStatus: snapshot.paymentStatus ?? 'SUCCESS',
                  paymentSettled: true,
                }
              : {}),
            districtPreferences: sortedPrefs as unknown as Prisma.InputJsonValue,
            sourceEventId: envelope.eventId,
          },
          create: {
            applicationId: snapshot.applicationId,
            candidateId: snapshot.candidateId,
            userId: snapshot.userId ?? null,
            examId: snapshot.examId,
            referenceNumber: snapshot.referenceNumber ?? null,
            submittedAt: submittedDate,
            disabilityStatus: Boolean(snapshot.disabilityStatus),
            requiresScribe: Boolean(snapshot.requiresScribe),
            isTestData: Boolean(snapshot.isTestData),
            paymentStatus: snapshot.paymentStatus ?? 'UNPAID',
            paymentSettled: Boolean(snapshot.paymentSettled),
            districtPreferences: sortedPrefs as unknown as Prisma.InputJsonValue,
            sourceEventId: envelope.eventId,
          },
        });
      }

      return true;
    });

    if (!processed) {
      logger.info('Duplicate event ignored by examination-service consumer', {
        eventId: envelope.eventId,
        correlationId: envelope.correlationId,
        eventType: envelope.eventType,
        applicationId: envelope.payload.applicationId,
      });
      return;
    }
  }

  logger.info('Consumed ApplicationSubmitted.v1 event', {
    eventId: envelope.eventId,
    correlationId: envelope.correlationId,
    eventType: envelope.eventType,
    eventVersion: envelope.eventVersion,
    routingKey: context.routingKey,
    retryCount: context.retryCount,
    applicationId: envelope.payload.applicationId,
    examId: envelope.payload.examId,
  });
}

export async function handlePaymentEvent(
  envelope: EventEnvelope<PaymentEventV1Payload>,
  context: MessageContext,
  logger: StructuredLogger,
  prisma?: PrismaClient,
  applicationClient?: ApplicationServiceClient,
): Promise<void> {
  if (prisma) {
    const isSettledEvent =
      envelope.payload.status === 'SUCCESS' || envelope.payload.status === 'WAIVED';

    const txResult = await prisma.$transaction(async (tx) => {
      const existing = await tx.processedEvent.findUnique({
        where: { eventId: envelope.eventId },
        select: { eventId: true },
      });
      if (existing) {
        return { processed: false, missingApp: false };
      }

      try {
        await tx.processedEvent.create({
          data: {
            eventId: envelope.eventId,
            eventType: `${envelope.eventType}.${envelope.eventVersion}`,
          },
        });
      } catch (err) {
        if (isPrismaUniqueViolation(err)) {
          return { processed: false, missingApp: false };
        }
        throw err;
      }

      const app = await tx.submittedApplication.findUnique({
        where: { applicationId: envelope.payload.applicationId },
        select: { applicationId: true, paymentSettled: true },
      });

      if (app) {
        // Never downgrade a previously settled payment/waiver on out-of-order event delivery.
        if (isSettledEvent || !app.paymentSettled) {
          await tx.submittedApplication.update({
            where: { applicationId: envelope.payload.applicationId },
            data: {
              paymentStatus: envelope.payload.status,
              paymentSettled: app.paymentSettled || isSettledEvent,
            },
          });
        }
        return { processed: true, missingApp: false };
      }

      return { processed: true, missingApp: true };
    });

    if (!txResult.processed) {
      logger.info('Duplicate payment event ignored by examination-service consumer', {
        eventId: envelope.eventId,
        correlationId: envelope.correlationId,
        eventType: envelope.eventType,
        applicationId: envelope.payload.applicationId,
      });
      return;
    }

    if (
      txResult.missingApp &&
      applicationClient &&
      UUID_REGEX.test(envelope.payload.applicationId)
    ) {
      const snapshot = await applicationClient.getSubmittedApplication(
        envelope.payload.applicationId,
      );
      if (snapshot) {
        const sortedPrefs = [...snapshot.districtPreferences].sort(
          (a, b) => a.preferenceRank - b.preferenceRank,
        );
        const submittedDate = new Date(snapshot.submittedAt);
        const settled = isSettledEvent || Boolean(snapshot.paymentSettled);
        const paymentStatus = isSettledEvent
          ? envelope.payload.status
          : (snapshot.paymentStatus ?? envelope.payload.status);

        await prisma.submittedApplication.upsert({
          where: { applicationId: snapshot.applicationId },
          update: {
            isTestData: Boolean(snapshot.isTestData),
            ...(settled
              ? {
                  paymentStatus,
                  paymentSettled: true,
                }
              : {}),
          },
          create: {
            applicationId: snapshot.applicationId,
            candidateId: snapshot.candidateId,
            userId: snapshot.userId ?? null,
            examId: snapshot.examId,
            referenceNumber: snapshot.referenceNumber ?? null,
            submittedAt: submittedDate,
            disabilityStatus: Boolean(snapshot.disabilityStatus),
            requiresScribe: Boolean(snapshot.requiresScribe),
            isTestData: Boolean(snapshot.isTestData),
            paymentStatus,
            paymentSettled: settled,
            districtPreferences: sortedPrefs as unknown as Prisma.InputJsonValue,
            sourceEventId: envelope.eventId,
          },
        });
      }
    }
  }

  logger.info('Consumed payment event in examination-service', {
    eventId: envelope.eventId,
    correlationId: envelope.correlationId,
    eventType: envelope.eventType,
    routingKey: context.routingKey,
    applicationId: envelope.payload.applicationId,
    status: envelope.payload.status,
  });
}

export async function handleAllocationRunRequestedEvent(
  envelope: EventEnvelope<AllocationRunRequestedV1Payload>,
  context: MessageContext,
  logger: StructuredLogger,
  prisma?: PrismaClient,
  allocationService?: AllocationService,
): Promise<void> {
  if (prisma && allocationService) {
    const existing = await prisma.processedEvent.findUnique({
      where: { eventId: envelope.eventId },
      select: { eventId: true },
    });
    if (existing) {
      logger.debug('Skipped duplicate AllocationRunRequested.v1 event', {
        eventId: envelope.eventId,
        examId: envelope.payload.examId,
      });
      return;
    }

    await allocationService.runAllocation(envelope.payload.examId, {
      syncFromApplicationService: true,
    });

    try {
      await prisma.processedEvent.create({
        data: {
          eventId: envelope.eventId,
          eventType: `${envelope.eventType}.${envelope.eventVersion}`,
        },
      });
    } catch (err) {
      if (!isPrismaUniqueViolation(err)) throw err;
    }
  }

  logger.info('Processed AllocationRunRequested.v1 event', {
    eventId: envelope.eventId,
    examId: envelope.payload.examId,
    triggeredBy: envelope.payload.triggeredBy,
    routingKey: context.routingKey,
  });
}

export async function handleCandidatePhotoUpdatedEvent(
  envelope: EventEnvelope<CandidatePhotoUpdatedV1Payload>,
  context: MessageContext,
  logger: StructuredLogger,
  prisma?: PrismaClient,
  admitCardService?: AdmitCardService,
): Promise<void> {
  if (prisma && admitCardService) {
    const existing = await prisma.processedEvent.findUnique({
      where: { eventId: envelope.eventId },
      select: { eventId: true },
    });
    if (existing) {
      logger.debug('Skipped duplicate CandidatePhotoUpdated.v1 event', {
        eventId: envelope.eventId,
        applicationId: envelope.payload.applicationId,
      });
      return;
    }

    await admitCardService.invalidateAndRegenerateForPhotoUpdate(envelope.payload.applicationId);

    try {
      await prisma.processedEvent.create({
        data: {
          eventId: envelope.eventId,
          eventType: `${envelope.eventType}.${envelope.eventVersion}`,
        },
      });
    } catch (err) {
      if (!isPrismaUniqueViolation(err)) throw err;
    }
  }

  logger.info('Processed CandidatePhotoUpdated.v1 event', {
    eventId: envelope.eventId,
    applicationId: envelope.payload.applicationId,
    candidateId: envelope.payload.candidateId,
    routingKey: context.routingKey,
  });
}

export async function startApplicationSubmittedConsumer(
  rabbitClient: RabbitMQClient,
  options: { queue: string; exchange: string },
  logger: StructuredLogger,
  prisma?: PrismaClient,
  applicationClient?: ApplicationServiceClient,
): Promise<{ consumerTag: string }> {
  return rabbitClient.consume<ApplicationSubmittedV1Payload>(
    {
      queue: options.queue,
      exchange: options.exchange,
      routingKeys: [EVENT_ROUTING_KEYS.APPLICATION_SUBMITTED_V1],
      validatePayload: validateApplicationSubmittedV1Payload,
    },
    (envelope, context) =>
      handleApplicationSubmittedEvent(envelope, context, logger, prisma, applicationClient),
  );
}

export async function startExaminationEventConsumers(
  rabbitClient: RabbitMQClient,
  options: {
    queue: string;
    paymentQueue?: string;
    autoAllocationQueue?: string;
    photoUpdateQueue?: string;
    exchange: string;
    allocationService?: AllocationService;
    admitCardService?: AdmitCardService;
  },
  logger: StructuredLogger,
  prisma?: PrismaClient,
  applicationClient?: ApplicationServiceClient,
): Promise<{
  applicationConsumerTag: string;
  paymentConsumerTag: string;
  autoAllocationConsumerTag?: string;
  photoUpdateConsumerTag?: string;
}> {
  const { consumerTag: applicationConsumerTag } = await startApplicationSubmittedConsumer(
    rabbitClient,
    { queue: options.queue, exchange: options.exchange },
    logger,
    prisma,
    applicationClient,
  );

  const { consumerTag: paymentConsumerTag } =
    await rabbitClient.consume<PaymentEventV1Payload>(
      {
        queue: options.paymentQueue ?? 'examination-service.payment-events',
        exchange: options.exchange,
        routingKeys: [
          EVENT_ROUTING_KEYS.PAYMENT_INITIATED_V1,
          EVENT_ROUTING_KEYS.PAYMENT_SUCCEEDED_V1,
          EVENT_ROUTING_KEYS.PAYMENT_FAILED_V1,
          EVENT_ROUTING_KEYS.PAYMENT_WAIVED_V1,
        ],
        validatePayload: validatePaymentEventV1Payload,
      },
      (envelope, context) =>
        handlePaymentEvent(envelope, context, logger, prisma, applicationClient),
    );

  let autoAllocationConsumerTag: string | undefined;
  if (options.allocationService) {
    const autoAlloc = await rabbitClient.consume<AllocationRunRequestedV1Payload>(
      {
        queue: options.autoAllocationQueue ?? 'examination-service.auto-allocation',
        exchange: options.exchange,
        routingKeys: [EVENT_ROUTING_KEYS.ALLOCATION_RUN_REQUESTED_V1],
        validatePayload: validateAllocationRunRequestedV1Payload,
      },
      (envelope, context) =>
        handleAllocationRunRequestedEvent(
          envelope,
          context,
          logger,
          prisma,
          options.allocationService,
        ),
    );
    autoAllocationConsumerTag = autoAlloc.consumerTag;
  }

  let photoUpdateConsumerTag: string | undefined;
  if (options.admitCardService) {
    const photoConsumer = await rabbitClient.consume<CandidatePhotoUpdatedV1Payload>(
      {
        queue: options.photoUpdateQueue ?? 'examination-service.photo-updates',
        exchange: options.exchange,
        routingKeys: [EVENT_ROUTING_KEYS.CANDIDATE_PHOTO_UPDATED_V1],
        validatePayload: validateCandidatePhotoUpdatedV1Payload,
      },
      (envelope, context) =>
        handleCandidatePhotoUpdatedEvent(
          envelope,
          context,
          logger,
          prisma,
          options.admitCardService,
        ),
    );
    photoUpdateConsumerTag = photoConsumer.consumerTag;
  }

  return {
    applicationConsumerTag,
    paymentConsumerTag,
    ...(autoAllocationConsumerTag ? { autoAllocationConsumerTag } : {}),
    ...(photoUpdateConsumerTag ? { photoUpdateConsumerTag } : {}),
  };
}
