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

export interface EvaluationOutboxPublisherOptions {
  prisma: PrismaClient;
  publishEvent: (envelope: EventEnvelope, routingKey: string) => Promise<void>;
  logger: StructuredLogger;
  pollIntervalMs?: number;
  batchSize?: number;
}

export class EvaluationOutboxPublisher {
  private readonly prisma: PrismaClient;
  private readonly publishEvent: (envelope: EventEnvelope, routingKey: string) => Promise<void>;
  private readonly logger: StructuredLogger;
  private readonly pollIntervalMs: number;
  private readonly batchSize: number;

  private timer: NodeJS.Timeout | null = null;
  private activeCycle: Promise<number> | null = null;
  private stopped = true;

  constructor(options: EvaluationOutboxPublisherOptions) {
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
    this.logger.info('Evaluation outbox publisher started', {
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
      const processedInIteration = await this.publishPendingBatch();
      publishedTotal += processedInIteration;
      if (processedInIteration === 0 || processedInIteration < this.batchSize) {
        break;
      }
      if (this.stopped && this.timer === null) {
        return publishedTotal;
      }
    }

    return publishedTotal;
  }

  public async publishPendingBatch(): Promise<number> {
    const now = new Date();
    const limit = Math.max(1, this.batchSize);
    return this.prisma.$transaction(
      async (tx) => {
        const rows = await tx.$queryRaw<PendingOutboxRow[]>`
          SELECT id, "aggregateId", "eventType", payload, "createdAt"
          FROM "OutboxEvent"
          WHERE status = 'PENDING'
            AND ("nextAttemptAt" IS NULL OR "nextAttemptAt" <= ${now})
          ORDER BY "createdAt" ASC
          LIMIT ${limit}
          FOR UPDATE SKIP LOCKED
        `;

        if (rows.length === 0) {
          return 0;
        }

        const publishedIds: string[] = [];
        for (const row of rows) {
          try {
            const envelope = validateEventEnvelope(row.payload);
            await this.publishEvent(envelope, row.eventType);
            publishedIds.push(row.id);
          } catch (err) {
            const message = err instanceof Error ? err.message : 'Unknown outbox publish error';
            await tx.outboxEvent.update({
              where: { id: row.id },
              data: {
                retryCount: { increment: 1 },
                nextAttemptAt: new Date(Date.now() + 2000),
                lastError: message.slice(0, 500),
              },
            });
            this.logger.error('Failed to publish evaluation outbox event; keeping PENDING', {
              outboxId: row.id,
              eventType: row.eventType,
              error: err,
            });
          }
        }

        if (publishedIds.length > 0) {
          await tx.outboxEvent.updateMany({
            where: { id: { in: publishedIds } },
            data: {
              status: 'PUBLISHED',
              publishedAt: new Date(),
              lastError: null,
            },
          });
        }

        return publishedIds.length;
      },
      { timeout: 30000, maxWait: 10000 },
    );
  }

  public async publishNextPendingEvent(): Promise<boolean> {
    const now = new Date();
    return this.prisma.$transaction(
      async (tx) => {
        const rows = await tx.$queryRaw<PendingOutboxRow[]>`
          SELECT id, "aggregateId", "eventType", payload, "createdAt"
          FROM "OutboxEvent"
          WHERE status = 'PENDING'
            AND ("nextAttemptAt" IS NULL OR "nextAttemptAt" <= ${now})
          ORDER BY "createdAt" ASC
          LIMIT 1
          FOR UPDATE SKIP LOCKED
        `;

        const row = rows[0];
        if (!row) {
          return false;
        }

        try {
          const envelope = validateEventEnvelope(row.payload);
          await this.publishEvent(envelope, row.eventType);

          await tx.outboxEvent.update({
            where: { id: row.id },
            data: {
              status: 'PUBLISHED',
              publishedAt: new Date(),
              lastError: null,
            },
          });
          return true;
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Unknown outbox publish error';
          await tx.outboxEvent.update({
            where: { id: row.id },
            data: {
              retryCount: { increment: 1 },
              nextAttemptAt: new Date(Date.now() + 2000),
              lastError: message.slice(0, 500),
            },
          });
          this.logger.error('Failed to publish evaluation outbox event; keeping PENDING', {
            outboxId: row.id,
            eventType: row.eventType,
            error: err,
          });
          return false;
        }
      },
      { timeout: 15000 },
    );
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
