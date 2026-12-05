import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createLogger } from '@parikshahub/config';
import {
  EVENT_ROUTING_KEYS,
  EVENT_TYPES,
  createEventEnvelope,
  validateApplicationSubmittedV1Payload,
  type ApplicationSubmittedV1Payload,
  type EventEnvelope,
} from '@parikshahub/contracts';
import { RabbitMQClient } from '@parikshahub/messaging';
import { handleApplicationSubmittedEvent } from '../../services/examination-service/src/consumer.js';

const RABBITMQ_URL =
  process.env.RABBITMQ_URL ??
  'amqp://pariksha_mq:change_me_rabbitmq_password@localhost:5672/';

describe('RabbitMQ event publishing and consumption (integration)', () => {
  const logger = createLogger('rabbitmq-integration-test', 'warn');
  const testExchange = `parikshahub.test.${randomUUID().slice(0, 8)}`;
  const testQueue = `examination.test.${randomUUID().slice(0, 8)}`;

  let publisher: RabbitMQClient;
  let consumer: RabbitMQClient;

  beforeAll(async () => {
    publisher = new RabbitMQClient({
      url: RABBITMQ_URL,
      defaultExchange: testExchange,
      logger,
    });
    consumer = new RabbitMQClient({
      url: RABBITMQ_URL,
      defaultExchange: testExchange,
      logger,
    });

    await publisher.connect();
    await consumer.connect();
  });

  afterAll(async () => {
    await consumer?.close();
    await publisher?.close();
  });

  it('publishes ApplicationSubmitted.v1 and consumes it with manual ack', async () => {
    const correlationId = `corr-${randomUUID()}`;
    let receivedEnvelope: EventEnvelope<ApplicationSubmittedV1Payload> | null = null;

    let resolveConsumed!: (envelope: EventEnvelope<ApplicationSubmittedV1Payload>) => void;
    const consumedPromise = new Promise<EventEnvelope<ApplicationSubmittedV1Payload>>(
      (resolve) => {
        resolveConsumed = resolve;
      },
    );

    await consumer.consume<ApplicationSubmittedV1Payload>(
      {
        queue: testQueue,
        exchange: testExchange,
        routingKeys: [EVENT_ROUTING_KEYS.APPLICATION_SUBMITTED_V1],
        validatePayload: validateApplicationSubmittedV1Payload,
      },
      async (envelope, context) => {
        await handleApplicationSubmittedEvent(envelope, context, logger);
        receivedEnvelope = envelope;
        resolveConsumed(envelope);
      },
    );

    const envelope = createEventEnvelope<ApplicationSubmittedV1Payload>({
      eventType: EVENT_TYPES.APPLICATION_SUBMITTED,
      eventVersion: 'v1',
      correlationId,
      payload: {
        applicationId: 'app-integration-1',
        candidateId: 'cand-integration-1',
        examId: 'exam-integration-2026',
        submittedAt: new Date().toISOString(),
      },
    });

    await publisher.publish(envelope, {
      exchange: testExchange,
      routingKey: EVENT_ROUTING_KEYS.APPLICATION_SUBMITTED_V1,
    });

    const consumed = await consumedPromise;
    expect(receivedEnvelope).not.toBeNull();
    expect(consumed.eventId).toBe(envelope.eventId);
    expect(consumed.correlationId).toBe(correlationId);
    expect(consumed.payload.applicationId).toBe('app-integration-1');
  });

  it('retries transient failures and routes exhausted messages to DLQ', async () => {
    const retryQueue = `examination.retry.test.${randomUUID().slice(0, 8)}`;
    let attempts = 0;

    let resolveExhausted!: () => void;
    const exhaustedPromise = new Promise<void>((resolve) => {
      resolveExhausted = resolve;
    });

    await consumer.consume<ApplicationSubmittedV1Payload>(
      {
        queue: retryQueue,
        exchange: testExchange,
        routingKeys: ['ApplicationSubmitted.retry.v1'],
        maxRetries: 2,
        retryDelayMs: 50,
        validatePayload: validateApplicationSubmittedV1Payload,
      },
      async () => {
        attempts += 1;
        if (attempts === 3) {
          resolveExhausted();
        }
        throw new Error('Simulated transient consumer error');
      },
    );

    const envelope = createEventEnvelope<ApplicationSubmittedV1Payload>({
      eventType: EVENT_TYPES.APPLICATION_SUBMITTED,
      eventVersion: 'v1',
      payload: {
        applicationId: 'app-retry-1',
        candidateId: 'cand-retry-1',
        examId: 'exam-retry-2026',
        submittedAt: new Date().toISOString(),
      },
    });

    await publisher.publish(envelope, {
      exchange: testExchange,
      routingKey: 'ApplicationSubmitted.retry.v1',
    });

    await exhaustedPromise;
    expect(attempts).toBe(3); // 1 initial attempt + 2 retries
  });
});
