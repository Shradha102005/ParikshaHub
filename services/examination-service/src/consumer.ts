import {
  EVENT_ROUTING_KEYS,
  validateApplicationSubmittedV1Payload,
  type ApplicationSubmittedV1Payload,
  type EventEnvelope,
} from '@parikshahub/contracts';
import type { StructuredLogger } from '@parikshahub/config';
import type { MessageContext, RabbitMQClient } from '@parikshahub/messaging';
import type { PrismaClient } from '../generated/prisma/index.js';

export async function handleApplicationSubmittedEvent(
  envelope: EventEnvelope<ApplicationSubmittedV1Payload>,
  context: MessageContext,
  logger: StructuredLogger,
  prisma?: PrismaClient,
): Promise<void> {
  if (prisma) {
    const existing = await prisma.processedEvent.findUnique({
      where: { eventId: envelope.eventId },
      select: { eventId: true },
    });
    if (existing) {
      logger.info('Duplicate event ignored by examination-service consumer', {
        eventId: envelope.eventId,
        correlationId: envelope.correlationId,
        eventType: envelope.eventType,
      });
      return;
    }

    await prisma.processedEvent.create({
      data: {
        eventId: envelope.eventId,
        eventType: `${envelope.eventType}.${envelope.eventVersion}`,
      },
    });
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

export async function startApplicationSubmittedConsumer(
  rabbitClient: RabbitMQClient,
  options: { queue: string; exchange: string },
  logger: StructuredLogger,
  prisma?: PrismaClient,
): Promise<{ consumerTag: string }> {
  return rabbitClient.consume<ApplicationSubmittedV1Payload>(
    {
      queue: options.queue,
      exchange: options.exchange,
      routingKeys: [EVENT_ROUTING_KEYS.APPLICATION_SUBMITTED_V1],
      validatePayload: validateApplicationSubmittedV1Payload,
    },
    (envelope, context) => handleApplicationSubmittedEvent(envelope, context, logger, prisma),
  );
}
