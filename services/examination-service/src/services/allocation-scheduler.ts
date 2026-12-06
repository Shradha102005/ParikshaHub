import { randomUUID } from 'node:crypto';
import {
  EVENT_ROUTING_KEYS,
  EVENT_TYPES,
  createEventEnvelope,
  type AllocationRunRequestedV1Payload,
} from '@parikshahub/contracts';
import type { StructuredLogger } from '@parikshahub/config';
import {
  ExaminationLifecycleStatus,
  OutboxStatus,
  Prisma,
  type PrismaClient,
} from '../../generated/prisma/index.js';
import type { ApplicationServiceClient } from '../application-client.js';

export interface AllocationDeadlineSchedulerOptions {
  prisma: PrismaClient;
  applicationClient: ApplicationServiceClient;
  logger: StructuredLogger;
  defaultRequirePaymentSettlement?: boolean;
  onOutboxCreated?: () => void;
  intervalMs?: number;
}

export class AllocationDeadlineScheduler {
  private readonly prisma: PrismaClient;
  private readonly applicationClient: ApplicationServiceClient;
  private readonly logger: StructuredLogger;
  private readonly defaultRequirePaymentSettlement: boolean;
  private readonly onOutboxCreated?: () => void;
  private readonly intervalMs: number;
  private timer: NodeJS.Timeout | null = null;
  private runningTick: Promise<{ triggeredExamIds: string[]; checkedCount: number }> | null = null;

  constructor(options: AllocationDeadlineSchedulerOptions) {
    this.prisma = options.prisma;
    this.applicationClient = options.applicationClient;
    this.logger = options.logger;
    this.defaultRequirePaymentSettlement = options.defaultRequirePaymentSettlement ?? false;
    this.onOutboxCreated = options.onOutboxCreated;
    this.intervalMs = options.intervalMs ?? 15000;
  }

  public start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.runTick().catch((err) => {
        this.logger.warn('Periodic allocation deadline tick failed', { error: err });
      });
    }, this.intervalMs);
    this.timer.unref();
    this.logger.info('Allocation deadline scheduler started', { intervalMs: this.intervalMs });
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * Synchronizes non-test recruitment application deadlines from application-service
   * and atomically schedules at most one AllocationRunRequested.v1 job per due exam.
   */
  public async runTick(options: {
    nowOverride?: Date;
    examIdFilter?: string;
    includeTest?: boolean;
  } = {}): Promise<{ triggeredExamIds: string[]; checkedCount: number }> {
    if (this.runningTick && !options.nowOverride && !options.examIdFilter) {
      return this.runningTick;
    }

    const work = this.executeTick(options).finally(() => {
      if (this.runningTick === work) {
        this.runningTick = null;
      }
    });
    if (!options.nowOverride && !options.examIdFilter) {
      this.runningTick = work;
    }
    return work;
  }

  private async executeTick(options: {
    nowOverride?: Date;
    examIdFilter?: string;
    includeTest?: boolean;
  }): Promise<{ triggeredExamIds: string[]; checkedCount: number }> {
    const now = options.nowOverride ?? new Date();

    // Sync deadlines from application-service (best-effort so local DB-seeded exams still work)
    if (this.applicationClient.listRecruitments) {
      try {
        const recruitments = await this.applicationClient.listRecruitments(
          Boolean(options.includeTest),
        );
        for (const rec of recruitments) {
          if (options.examIdFilter && rec.id !== options.examIdFilter) continue;
          if (!rec.applicationEndDate) continue;
          const deadline = new Date(rec.applicationEndDate);
          if (Number.isNaN(deadline.getTime())) continue;

          await this.prisma.examinationAllocationState.upsert({
            where: { examId: rec.id },
            update: { applicationDeadline: deadline },
            create: {
              examId: rec.id,
              lifecycleStatus: ExaminationLifecycleStatus.NOT_STARTED,
              requirePaymentSettlement: this.defaultRequirePaymentSettlement,
              applicationDeadline: deadline,
            },
          });
        }
      } catch (err) {
        this.logger.debug('Skipped recruitment deadline sync from application-service', {
          error: err instanceof Error ? err.message : 'unavailable',
        });
      }
    }

    const dueStates = await this.prisma.examinationAllocationState.findMany({
      where: {
        ...(options.examIdFilter ? { examId: options.examIdFilter } : {}),
        lifecycleStatus: ExaminationLifecycleStatus.NOT_STARTED,
        autoAllocationScheduledAt: null,
        applicationDeadline: { lte: now },
      },
      orderBy: { applicationDeadline: 'asc' },
    });

    const triggeredExamIds: string[] = [];

    for (const candidateState of dueStates) {
      const triggered = await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('parikshahub:allocation:scheduler:' || ${candidateState.examId}))`;

        const locked = await tx.examinationAllocationState.findUnique({
          where: { examId: candidateState.examId },
        });
        if (
          !locked ||
          locked.lifecycleStatus !== ExaminationLifecycleStatus.NOT_STARTED ||
          locked.autoAllocationScheduledAt !== null ||
          !locked.applicationDeadline ||
          locked.applicationDeadline.getTime() > now.getTime()
        ) {
          return false;
        }

        const outboxId = randomUUID();
        const envelope = createEventEnvelope<AllocationRunRequestedV1Payload>({
          eventId: outboxId,
          eventType: EVENT_TYPES.ALLOCATION_RUN_REQUESTED,
          eventVersion: 'v1',
          timestamp: now.toISOString(),
          payload: {
            examId: locked.examId,
            triggeredBy: 'DEADLINE_SCHEDULER',
            deadlineAt: locked.applicationDeadline.toISOString(),
            requestedAt: now.toISOString(),
          },
        });

        await tx.outboxEvent.create({
          data: {
            id: outboxId,
            aggregateId: locked.examId,
            eventType: EVENT_ROUTING_KEYS.ALLOCATION_RUN_REQUESTED_V1,
            payload: envelope as unknown as Prisma.InputJsonValue,
            status: OutboxStatus.PENDING,
          },
        });

        await tx.examinationAllocationState.update({
          where: { examId: locked.examId },
          data: {
            autoAllocationScheduledAt: now,
            autoAllocationJobId: outboxId,
          },
        });

        return true;
      });

      if (triggered) {
        triggeredExamIds.push(candidateState.examId);
      }
    }

    if (triggeredExamIds.length > 0) {
      this.onOutboxCreated?.();
      this.logger.info('Scheduled automatic deadline-triggered allocation job(s)', {
        triggeredExamIds,
        effectiveTime: now.toISOString(),
      });
    }

    return {
      triggeredExamIds,
      checkedCount: dueStates.length,
    };
  }

  public async listStates() {
    return this.prisma.examinationAllocationState.findMany({
      orderBy: [{ applicationDeadline: 'asc' }, { updatedAt: 'desc' }],
    });
  }
}
