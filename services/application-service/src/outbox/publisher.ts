import { validateEventEnvelope, type EventEnvelope } from '@parikshahub/contracts';
import type { StructuredLogger } from '@parikshahub/config';
import type { PrismaClient } from '../../generated/prisma/index.js';

interface PendingOutboxRow {
  id: string;
  aggregateId: string;
  eventType: string;
  payload: unknown;
  createdAt: Date;
}

export interface OutboxPublisherOptions {
  prisma: PrismaClient;
  publishEvent: (envelope: EventEnvelope, routingKey: string) => Promise<void>;
  logger: StructuredLogger;
  pollIntervalMs?: number;
  batchSize?: number;
}

export class OutboxPublisher {
  private readonly prisma: PrismaClient;
  private readonly publishEvent: (envelope: EventEnvelope, routingKey: string) => Promise<void>;
  private readonly logger: StructuredLogger;
  private readonly pollIntervalMs: number;
  private readonly batchSize: number;

  private timer: NodeJS.Timeout | null = null;
  private activeCycle: Promise<number> | null = null;
  private stopped = true;

  constructor(options: OutboxPublisherOptions) {
    this.prisma = options.prisma;
    this.publishEvent = options.publishEvent;
    this.logger = options.logger;
    this.pollIntervalMs = options.pollIntervalMs ?? 2000;
    this.batchSize = options.batchSize ?? 10;
  }

  public start(): void {
    if (!this.stopped) {
      return;
    }
    this.stopped = false;
    this.timer = setInterval(() => {
      void this.flushPending();
    }, this.pollIntervalMs);
    this.timer.unref();
    this.logger.info('Outbox publisher started', {
      pollIntervalMs: this.pollIntervalMs,
      batchSize: this.batchSize,
    });
    void this.flushPending();
  }

  public trigger(): void {
    if (this.stopped) {
      return;
    }
    void this.flushPending();
  }

  public async flushPending(): Promise<number> {
    if (this.activeCycle) {
      return this.activeCycle;
    }

    const cycle = this.processBatch().finally(() => {
      if (this.activeCycle === cycle) {
        this.activeCycle = null;
      }
    });

    this.activeCycle = cycle;
    return cycle;
  }

  private async processBatch(): Promise<number> {
    let publishedCount = 0;

    for (let i = 0; i < this.batchSize; i += 1) {
      if (this.stopped && this.timer === null && i > 0) {
        break;
      }

      const processed = await this.publishNextPendingEvent();
      if (!processed) {
        break;
      }
      publishedCount += 1;
    }

    return publishedCount;
  }

  public async publishNextPendingEvent(): Promise<boolean> {
    try {
      return await this.prisma.$transaction(
        async (tx) => {
          const rows = await tx.$queryRaw<PendingOutboxRow[]>`
            SELECT id, "aggregateId", "eventType", payload, "createdAt"
            FROM "OutboxEvent"
            WHERE status = 'PENDING'
            ORDER BY "createdAt" ASC
            LIMIT 1
            FOR UPDATE SKIP LOCKED
          `;

          const row = rows[0];
          if (!row) {
            return false;
          }

          const envelope = validateEventEnvelope(row.payload);
          await this.publishEvent(envelope, row.eventType);

          await tx.$executeRaw`
            UPDATE "OutboxEvent"
            SET status = 'PUBLISHED', "publishedAt" = NOW()
            WHERE id = ${row.id}::uuid
          `;

          this.logger.info('Outbox event published and marked PUBLISHED', {
            outboxEventId: row.id,
            aggregateId: row.aggregateId,
            eventType: row.eventType,
            eventId: envelope.eventId,
            correlationId: envelope.correlationId,
          });

          return true;
        },
        {
          timeout: 10000,
        },
      );
    } catch (err) {
      this.logger.error('Failed to publish pending outbox event; keeping status PENDING', {
        error: err,
      });
      return false;
    }
  }

  public async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.activeCycle) {
      await this.activeCycle.catch(() => undefined);
    }
    this.logger.info('Outbox publisher stopped');
  }
}
