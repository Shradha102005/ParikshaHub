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

export interface ExamOutboxPublisherOptions {
  prisma: PrismaClient;
  publishEvent: (envelope: EventEnvelope, routingKey: string) => Promise<void>;
  logger: StructuredLogger;
  pollIntervalMs?: number;
  batchSize?: number;
}

export class ExamOutboxPublisher {
  private readonly prisma: PrismaClient;
  private readonly publishEvent: (envelope: EventEnvelope, routingKey: string) => Promise<void>;
  private readonly logger: StructuredLogger;
  private readonly pollIntervalMs: number;
  private readonly batchSize: number;

  private timer: NodeJS.Timeout | null = null;
  private activeCycle: Promise<number> | null = null;
  private stopped = true;

  constructor(options: ExamOutboxPublisherOptions) {
    this.prisma = options.prisma;
    this.publishEvent = options.publishEvent;
    this.logger = options.logger;
    this.pollIntervalMs = options.pollIntervalMs ?? 1000;
    this.batchSize = options.batchSize ?? 25;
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
    this.logger.info('Examination outbox publisher started', {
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
    let publishedTotal = 0;

    while (true) {
      let processedInIteration = 0;
      for (let i = 0; i < this.batchSize; i += 1) {
        if (this.stopped && this.timer === null && i > 0) {
          return publishedTotal;
        }
        const processed = await this.publishNextPendingEvent();
        if (!processed) {
          return publishedTotal;
        }
        processedInIteration += 1;
        publishedTotal += 1;
      }
      if (processedInIteration < this.batchSize) {
        break;
      }
    }

    return publishedTotal;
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

          this.logger.info('Examination outbox event published', {
            outboxEventId: row.id,
            aggregateId: row.aggregateId,
            eventType: row.eventType,
            eventId: envelope.eventId,
          });

          return true;
        },
        {
          timeout: 10000,
        },
      );
    } catch (err) {
      this.logger.error('Failed to publish examination outbox event; keeping PENDING', {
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
  }
}
