import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createLogger } from '@parikshahub/config';
import { createEventEnvelope } from '@parikshahub/contracts';
import { OutboxPublisher } from '../../services/application-service/src/outbox/publisher.js';
import type { PrismaClient } from '../../services/application-service/generated/prisma/index.js';

describe('OutboxPublisher unit behavior', () => {
  it('marks event PUBLISHED only after broker publish succeeds', async () => {
    const outboxId = randomUUID();
    const aggregateId = randomUUID();
    const envelope = createEventEnvelope({
      eventId: outboxId,
      eventType: 'ApplicationSubmitted',
      eventVersion: 'v1',
      payload: {
        applicationId: aggregateId,
        candidateId: randomUUID(),
        examId: randomUUID(),
        submittedAt: new Date().toISOString(),
      },
    });

    const executeRaw = vi.fn(async () => 1);
    const queryRaw = vi.fn(async () => [
      {
        id: outboxId,
        aggregateId,
        eventType: 'ApplicationSubmitted.v1',
        payload: envelope,
        createdAt: new Date(),
      },
    ]);

    const fakePrisma = {
      $transaction: vi.fn(async (cb: (tx: unknown) => Promise<boolean>) =>
        cb({
          $queryRaw: queryRaw,
          $executeRaw: executeRaw,
        }),
      ),
    } as unknown as PrismaClient;

    const publishEvent = vi.fn(async () => undefined);

    const publisher = new OutboxPublisher({
      prisma: fakePrisma,
      publishEvent,
      logger: createLogger('outbox-unit-test', 'error'),
    });

    const processed = await publisher.publishNextPendingEvent();
    expect(processed).toBe(true);
    expect(publishEvent).toHaveBeenCalledTimes(1);
    expect(executeRaw).toHaveBeenCalledTimes(1);
  });

  it('keeps event PENDING when RabbitMQ publish throws', async () => {
    const outboxId = randomUUID();
    const aggregateId = randomUUID();
    const envelope = createEventEnvelope({
      eventId: outboxId,
      eventType: 'ApplicationSubmitted',
      eventVersion: 'v1',
      payload: {
        applicationId: aggregateId,
        candidateId: randomUUID(),
        examId: randomUUID(),
        submittedAt: new Date().toISOString(),
      },
    });

    const executeRaw = vi.fn(async () => 1);
    const queryRaw = vi.fn(async () => [
      {
        id: outboxId,
        aggregateId,
        eventType: 'ApplicationSubmitted.v1',
        payload: envelope,
        createdAt: new Date(),
      },
    ]);

    const fakePrisma = {
      $transaction: vi.fn(async (cb: (tx: unknown) => Promise<boolean>) =>
        cb({
          $queryRaw: queryRaw,
          $executeRaw: executeRaw,
        }),
      ),
    } as unknown as PrismaClient;

    const publishEvent = vi.fn(async () => {
      throw new Error('Broker connection unavailable');
    });

    const publisher = new OutboxPublisher({
      prisma: fakePrisma,
      publishEvent,
      logger: createLogger('outbox-unit-test', 'error'),
    });

    const processed = await publisher.publishNextPendingEvent();
    expect(processed).toBe(false);
    expect(publishEvent).toHaveBeenCalledTimes(1);
    expect(executeRaw).not.toHaveBeenCalled();
  });
});
