import {
  EVENT_ROUTING_KEYS,
  validateApplicationSubmittedV1Payload,
  type ApplicationSubmittedV1Payload,
  type EventEnvelope,
} from '@parikshahub/contracts';
import type { StructuredLogger } from '@parikshahub/config';
import type { MessageContext, RabbitMQClient } from '@parikshahub/messaging';

export async function handleApplicationSubmittedEvent(
  envelope: EventEnvelope<ApplicationSubmittedV1Payload>,
  context: MessageContext,
  logger: StructuredLogger,
): Promise<void> {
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
): Promise<{ consumerTag: string }> {
  return rabbitClient.consume<ApplicationSubmittedV1Payload>(
    {
      queue: options.queue,
      exchange: options.exchange,
      routingKeys: [EVENT_ROUTING_KEYS.APPLICATION_SUBMITTED_V1],
      validatePayload: validateApplicationSubmittedV1Payload,
    },
    (envelope, context) => handleApplicationSubmittedEvent(envelope, context, logger),
  );
}
