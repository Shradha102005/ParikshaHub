import { randomUUID } from 'node:crypto';
import {
  EVENT_ROUTING_KEYS,
  EVENT_TYPES,
  createEventEnvelope,
  type AdmitCardGeneratedV1Payload,
  type AdmitCardGenerationFailedV1Payload,
  type AdmitCardGenerationRequestedV1Payload,
} from '@parikshahub/contracts';
import type { StructuredLogger } from '@parikshahub/config';
import {
  AdmitCardBatchStatus,
  AdmitCardJobStatus,
  AllocationStatus,
  OutboxStatus,
  Prisma,
  type PrismaClient,
} from '../../generated/prisma/index.js';
import type { ApplicationServiceClient } from '../application-client.js';
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  isPrismaUniqueViolation,
} from '../errors.js';

export function isAdmitCardCurrentForAllocation(
  card: {
    isValid: boolean;
    centreId: string;
    examDate: string | null;
    shift: string | null;
  },
  allocation:
    | {
        status: AllocationStatus;
        centreId: string | null;
        examDate: string | null;
        shift: string | null;
      }
    | null
    | undefined,
): boolean {
  if (!card.isValid || !allocation) {
    return false;
  }
  if (allocation.status !== AllocationStatus.ALLOCATED) {
    return false;
  }
  if (allocation.centreId !== card.centreId) {
    return false;
  }
  if ((allocation.examDate ?? null) !== (card.examDate ?? null)) {
    return false;
  }
  if ((allocation.shift ?? null) !== (card.shift ?? null)) {
    return false;
  }
  return true;
}

export function buildAdmitCardNumber(params: {
  examId: string;
  applicationId: string;
  referenceNumber?: string | null;
}): string {
  const ref = params.referenceNumber?.trim();
  if (ref) {
    return `AC-${ref.toUpperCase()}`;
  }
  return `AC-${params.examId.slice(0, 6).toUpperCase()}-${params.applicationId.slice(0, 8).toUpperCase()}`;
}

export function buildAdmitCardObjectKey(examId: string, applicationId: string): string {
  return `admit-cards/${examId}/${applicationId}.pdf`;
}

export function buildQrPayload(params: {
  admitCardNumber: string;
  applicationId: string;
  examId: string;
  candidateId: string;
}): string {
  return JSON.stringify({
    admitCardNumber: params.admitCardNumber,
    applicationId: params.applicationId,
    examId: params.examId,
    candidateId: params.candidateId,
  });
}

export class AdmitCardService {
  private readonly prisma: PrismaClient;
  private readonly logger: StructuredLogger;
  private readonly bucket: string;
  private readonly onOutboxCreated?: () => void;
  private readonly applicationClient?: ApplicationServiceClient;

  constructor(options: {
    prisma: PrismaClient;
    logger: StructuredLogger;
    bucket: string;
    onOutboxCreated?: () => void;
    applicationClient?: ApplicationServiceClient;
  }) {
    this.prisma = options.prisma;
    this.logger = options.logger;
    this.bucket = options.bucket;
    this.onOutboxCreated = options.onOutboxCreated;
    this.applicationClient = options.applicationClient;
  }

  private toBatchDto(batch: {
    id: string;
    examId: string;
    batchKind?: string;
    priority?: number;
    status: AdmitCardBatchStatus;
    totalJobs: number;
    completedJobs: number;
    failedJobs: number;
    requestedAt: Date;
    startedAt: Date | null;
    completedAt: Date | null;
  }) {
    const pendingJobs = Math.max(
      0,
      batch.totalJobs - batch.completedJobs - batch.failedJobs,
    );
    return {
      id: batch.id,
      examId: batch.examId,
      batchKind: batch.batchKind ?? 'BULK',
      priority: batch.priority ?? 1,
      status: batch.status,
      totalJobs: batch.totalJobs,
      completedJobs: batch.completedJobs,
      failedJobs: batch.failedJobs,
      pendingJobs,
      requestedAt: batch.requestedAt.toISOString(),
      startedAt: batch.startedAt ? batch.startedAt.toISOString() : null,
      completedAt: batch.completedAt ? batch.completedAt.toISOString() : null,
    };
  }

  private toAdmitCardDto(card: {
    id: string;
    admitCardNumber: string;
    applicationId: string;
    candidateId: string;
    examId: string;
    jobId: string;
    batchId: string;
    bucket: string;
    objectKey: string;
    fileName: string;
    mimeType: string;
    fileSize: number;
    checksumSha256: string;
    qrCodePayload: string;
    centreId: string;
    centreCode: string;
    centreName: string;
    districtName: string | null;
    fullAddress: string;
    examDate: string | null;
    shift: string | null;
    isValid: boolean;
    generatedAt: Date;
  }) {
    return {
      id: card.id,
      admitCardNumber: card.admitCardNumber,
      applicationId: card.applicationId,
      candidateId: card.candidateId,
      examId: card.examId,
      jobId: card.jobId,
      batchId: card.batchId,
      bucket: card.bucket,
      objectKey: card.objectKey,
      fileName: card.fileName,
      mimeType: card.mimeType,
      fileSize: card.fileSize,
      checksumSha256: card.checksumSha256,
      qrCodePayload: card.qrCodePayload,
      centreId: card.centreId,
      centreCode: card.centreCode,
      centreName: card.centreName,
      districtName: card.districtName,
      fullAddress: card.fullAddress,
      examDate: card.examDate,
      shift: card.shift,
      isValid: card.isValid,
      generatedAt: card.generatedAt.toISOString(),
    };
  }

  private toCandidateAdmitCardDto(card: {
    id: string;
    admitCardNumber: string;
    applicationId: string;
    candidateId: string;
    examId: string;
    jobId: string;
    batchId: string;
    fileName: string;
    mimeType: string;
    fileSize: number;
    checksumSha256: string;
    qrCodePayload: string;
    centreId: string;
    centreCode: string;
    centreName: string;
    districtName: string | null;
    fullAddress: string;
    examDate: string | null;
    shift: string | null;
    isValid: boolean;
    generatedAt: Date;
  }) {
    return {
      id: card.id,
      admitCardNumber: card.admitCardNumber,
      applicationId: card.applicationId,
      candidateId: card.candidateId,
      examId: card.examId,
      jobId: card.jobId,
      batchId: card.batchId,
      fileName: card.fileName,
      mimeType: card.mimeType,
      fileSize: card.fileSize,
      checksumSha256: card.checksumSha256,
      qrCodePayload: card.qrCodePayload,
      centreId: card.centreId,
      centreCode: card.centreCode,
      centreName: card.centreName,
      districtName: card.districtName,
      fullAddress: card.fullAddress,
      examDate: card.examDate,
      shift: card.shift,
      isValid: card.isValid,
      generatedAt: card.generatedAt.toISOString(),
    };
  }

  private async syncBatchProgress(
    tx: Prisma.TransactionClient,
    batchId: string,
  ): Promise<AdmitCardBatchStatus> {
    const counts = await tx.admitCardJob.groupBy({
      by: ['status'],
      where: { batchId },
      _count: { _all: true },
    });

    let pending = 0;
    let processing = 0;
    let completed = 0;
    let failed = 0;

    for (const row of counts) {
      if (row.status === AdmitCardJobStatus.PENDING) pending = row._count._all;
      else if (row.status === AdmitCardJobStatus.PROCESSING) processing = row._count._all;
      else if (row.status === AdmitCardJobStatus.COMPLETED) completed = row._count._all;
      else if (row.status === AdmitCardJobStatus.FAILED) failed = row._count._all;
    }

    const totalJobs = pending + processing + completed + failed;
    const now = new Date();
    let status: AdmitCardBatchStatus;
    let completedAt: Date | null = null;

    if (pending === 0 && processing === 0) {
      completedAt = now;
      if (failed > 0 && completed > 0) {
        status = AdmitCardBatchStatus.COMPLETED_WITH_FAILURES;
      } else if (failed > 0 && completed === 0) {
        status = AdmitCardBatchStatus.FAILED;
      } else {
        status = AdmitCardBatchStatus.COMPLETED;
      }
    } else if (processing > 0 || completed > 0 || failed > 0) {
      status = AdmitCardBatchStatus.PROCESSING;
    } else {
      status = AdmitCardBatchStatus.QUEUED;
    }

    await tx.admitCardBatch.update({
      where: { id: batchId },
      data: {
        totalJobs,
        completedJobs: completed,
        failedJobs: failed,
        status,
        completedAt,
      },
    });

    return status;
  }

  public async triggerGenerationBatch(
    examId: string,
    options: {
      batchKind?: 'BULK' | 'REPLACEMENT';
      priority?: number;
      onlyApplicationIds?: string[];
    } = {},
  ) {
    const batchKind = options.batchKind ?? 'BULK';
    const priority = options.priority ?? (batchKind === 'REPLACEMENT' ? 9 : 1);
    const routingKey =
      priority >= 5
        ? EVENT_ROUTING_KEYS.ADMIT_CARD_REPLACEMENT_REQUESTED_V1
        : EVENT_ROUTING_KEYS.ADMIT_CARD_GENERATION_REQUESTED_V1;
    const eventType =
      priority >= 5
        ? EVENT_TYPES.ADMIT_CARD_REPLACEMENT_REQUESTED
        : EVENT_TYPES.ADMIT_CARD_GENERATION_REQUESTED;

    const outcome = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('parikshahub:admit-cards:' || ${examId}))`;

      if (batchKind === 'BULK') {
        const activeBatch = await tx.admitCardBatch.findFirst({
          where: {
            examId,
            batchKind: 'BULK',
            status: { in: [AdmitCardBatchStatus.QUEUED, AdmitCardBatchStatus.PROCESSING] },
          },
          orderBy: { requestedAt: 'desc' },
        });

        if (activeBatch) {
          return {
            batch: this.toBatchDto(activeBatch),
            jobsCreated: 0,
            idempotentReplay: true,
          };
        }
      }

      const allocatedCandidates = await tx.candidateAllocation.findMany({
        where: {
          examId,
          status: AllocationStatus.ALLOCATED,
          centreId: { not: null },
          ...(options.onlyApplicationIds && options.onlyApplicationIds.length > 0
            ? { applicationId: { in: options.onlyApplicationIds } }
            : {}),
        },
        include: {
          submittedApplication: true,
        },
        orderBy: [{ allocatedAt: 'asc' }, { applicationId: 'asc' }],
      });

      if (allocatedCandidates.length === 0) {
        if (options.onlyApplicationIds && options.onlyApplicationIds.length > 0) {
          return {
            batch: null,
            jobsCreated: 0,
            idempotentReplay: false,
          };
        }
        throw new BadRequestError(
          `No ALLOCATED candidates found for exam ${examId}; run allocation before generating admit cards`,
        );
      }

      const existingCards = await tx.admitCard.findMany({
        where: { examId },
      });
      const existingCardByAppId = new Map(existingCards.map((c) => [c.applicationId, c]));

      const targets = allocatedCandidates.filter((alloc) => {
        const card = existingCardByAppId.get(alloc.applicationId);
        return !card || !isAdmitCardCurrentForAllocation(card, alloc);
      });

      if (targets.length === 0) {
        const latestCompleted = await tx.admitCardBatch.findFirst({
          where: { examId },
          orderBy: { requestedAt: 'desc' },
        });
        if (latestCompleted) {
          return {
            batch: this.toBatchDto(latestCompleted),
            jobsCreated: 0,
            idempotentReplay: true,
          };
        }
      }

      const now = new Date();
      const batch = await tx.admitCardBatch.create({
        data: {
          examId,
          batchKind,
          priority,
          status: AdmitCardBatchStatus.QUEUED,
          totalJobs: targets.length,
          completedJobs: 0,
          failedJobs: 0,
          requestedAt: now,
        },
      });

      for (const target of targets) {
        const job = await tx.admitCardJob.create({
          data: {
            batchId: batch.id,
            examId,
            applicationId: target.applicationId,
            candidateId: target.candidateId,
            userId: target.userId,
            status: AdmitCardJobStatus.PENDING,
          },
        });

        const outboxId = randomUUID();
        const envelope = createEventEnvelope<AdmitCardGenerationRequestedV1Payload>({
          eventId: outboxId,
          eventType,
          eventVersion: 'v1',
          timestamp: now.toISOString(),
          payload: {
            jobId: job.id,
            batchId: batch.id,
            examId,
            applicationId: target.applicationId,
            candidateId: target.candidateId,
            userId: target.userId,
            requestedAt: now.toISOString(),
          },
        });

        await tx.outboxEvent.create({
          data: {
            id: outboxId,
            aggregateId: job.id,
            eventType: routingKey,
            payload: envelope as unknown as Prisma.InputJsonValue,
            status: OutboxStatus.PENDING,
          },
        });
      }

      this.logger.info('Created admit-card generation batch and outbox jobs', {
        examId,
        batchId: batch.id,
        batchKind,
        priority,
        totalJobs: targets.length,
      });

      return {
        batch: this.toBatchDto(batch),
        jobsCreated: targets.length,
        idempotentReplay: false,
      };
    });

    if (!outcome.idempotentReplay && outcome.jobsCreated > 0) {
      this.onOutboxCreated?.();
    }

    return outcome;
  }

  public async claimJob(
    jobId: string,
    input: { workerId: string; redelivered?: boolean },
  ) {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "AdmitCardJob" WHERE id = ${jobId}::uuid FOR UPDATE`;

      const job = await tx.admitCardJob.findUnique({
        where: { id: jobId },
        include: { batch: true },
      });
      if (!job) {
        throw new NotFoundError(`Admit card job ${jobId} not found`);
      }

      const allocation = await tx.candidateAllocation.findUnique({
        where: { applicationId: job.applicationId },
        include: {
          centre: true,
          submittedApplication: true,
        },
      });

      const existingCard = await tx.admitCard.findUnique({
        where: { applicationId: job.applicationId },
      });

      if (existingCard && isAdmitCardCurrentForAllocation(existingCard, allocation)) {
        if (job.status !== AdmitCardJobStatus.COMPLETED) {
          await tx.admitCardJob.update({
            where: { id: job.id },
            data: {
              status: AdmitCardJobStatus.COMPLETED,
              completedAt: job.completedAt ?? existingCard.generatedAt,
              lastError: null,
            },
          });
          await this.syncBatchProgress(tx, job.batchId);
        }
        return {
          alreadyCompleted: true as const,
          exhausted: false as const,
          admitCard: this.toAdmitCardDto(existingCard),
        };
      }

      if (job.status === AdmitCardJobStatus.FAILED && job.attempts >= job.maxAttempts) {
        return {
          alreadyCompleted: false as const,
          exhausted: true as const,
          error: job.lastError ?? 'Maximum retry attempts exceeded',
        };
      }

      if (
        !allocation ||
        allocation.status !== AllocationStatus.ALLOCATED ||
        !allocation.centre
      ) {
        throw new BadRequestError(
          `Application ${job.applicationId} does not have a valid ALLOCATED examination centre`,
        );
      }

      const schedule = await tx.examinationSchedule.findUnique({
        where: { examId: job.examId },
      });

      const now = new Date();
      const updatedJob = await tx.admitCardJob.update({
        where: { id: job.id },
        data: {
          status: AdmitCardJobStatus.PROCESSING,
          attempts: { increment: 1 },
          lockedByWorker: input.workerId,
          startedAt: job.startedAt ?? now,
        },
      });

      if (job.batch.status === AdmitCardBatchStatus.QUEUED) {
        await tx.admitCardBatch.update({
          where: { id: job.batchId },
          data: {
            status: AdmitCardBatchStatus.PROCESSING,
            startedAt: job.batch.startedAt ?? now,
          },
        });
      }

      const baseCardNumber = buildAdmitCardNumber({
        examId: job.examId,
        applicationId: job.applicationId,
        referenceNumber: allocation.submittedApplication.referenceNumber,
      });
      let admitCardNumber = baseCardNumber;
      let objectKey = buildAdmitCardObjectKey(job.examId, job.applicationId);

      if (existingCard) {
        const revMatch = /-R(\d+)$/.exec(existingCard.admitCardNumber);
        const nextRev = revMatch ? Number(revMatch[1]) + 1 : 2;
        admitCardNumber = `${baseCardNumber}-R${nextRev}`;
        objectKey = `admit-cards/${job.examId}/${job.applicationId}-r${nextRev}.pdf`;
      }

      const qrCodePayload = buildQrPayload({
        admitCardNumber,
        applicationId: job.applicationId,
        examId: job.examId,
        candidateId: job.candidateId,
      });

      return {
        alreadyCompleted: false as const,
        exhausted: false as const,
        job: {
          id: updatedJob.id,
          batchId: updatedJob.batchId,
          examId: updatedJob.examId,
          applicationId: updatedJob.applicationId,
          candidateId: updatedJob.candidateId,
          userId: updatedJob.userId,
          attempts: updatedJob.attempts,
          maxAttempts: updatedJob.maxAttempts,
          redelivered: Boolean(input.redelivered),
        },
        admitCardSpec: {
          admitCardNumber,
          bucket: this.bucket,
          objectKey,
          fileName: `${admitCardNumber}.pdf`,
          qrCodePayload,
        },
        allocation: {
          referenceNumber: allocation.submittedApplication.referenceNumber,
          disabilityStatus: allocation.submittedApplication.disabilityStatus,
          requiresScribe: allocation.submittedApplication.requiresScribe,
          centreId: allocation.centre.id,
          centreCode: allocation.centre.centreCode,
          centreName: allocation.centre.centreName,
          districtName: allocation.centre.districtName,
          fullAddress: allocation.centre.fullAddress,
          examDate: allocation.examDate ?? schedule?.examDate ?? null,
          shift: allocation.shift ?? schedule?.shift ?? null,
        },
      };
    });
  }

  public async completeJob(
    jobId: string,
    input: {
      workerId: string;
      admitCardNumber: string;
      bucket: string;
      objectKey: string;
      fileName: string;
      fileSize: number;
      checksumSha256: string;
      qrCodePayload: string;
      centreId: string;
      centreCode: string;
      centreName: string;
      districtName?: string | null;
      fullAddress: string;
      examDate?: string | null;
      shift?: string | null;
    },
  ) {
    const result = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "AdmitCardJob" WHERE id = ${jobId}::uuid FOR UPDATE`;

      const job = await tx.admitCardJob.findUnique({ where: { id: jobId } });
      if (!job) {
        throw new NotFoundError(`Admit card job ${jobId} not found`);
      }

      const existingCard = await tx.admitCard.findUnique({
        where: { applicationId: job.applicationId },
      });

      const now = new Date();

      if (existingCard && existingCard.isValid && existingCard.admitCardNumber === input.admitCardNumber) {
        if (job.status !== AdmitCardJobStatus.COMPLETED) {
          await tx.admitCardJob.update({
            where: { id: job.id },
            data: {
              status: AdmitCardJobStatus.COMPLETED,
              completedAt: job.completedAt ?? existingCard.generatedAt,
              lastError: null,
            },
          });
        }
        await this.syncBatchProgress(tx, job.batchId);
        return {
          alreadyCompleted: true,
          admitCard: this.toAdmitCardDto(existingCard),
          outboxCreated: false,
        };
      }

      let createdCard;
      try {
        if (existingCard) {
          createdCard = await tx.admitCard.update({
            where: { id: existingCard.id },
            data: {
              admitCardNumber: input.admitCardNumber,
              jobId: job.id,
              batchId: job.batchId,
              bucket: input.bucket,
              objectKey: input.objectKey,
              fileName: input.fileName,
              mimeType: 'application/pdf',
              fileSize: input.fileSize,
              checksumSha256: input.checksumSha256,
              qrCodePayload: input.qrCodePayload,
              centreId: input.centreId,
              centreCode: input.centreCode,
              centreName: input.centreName,
              districtName: input.districtName ?? null,
              fullAddress: input.fullAddress,
              examDate: input.examDate ?? null,
              shift: input.shift ?? null,
              isValid: true,
              invalidatedAt: null,
              invalidationReason: null,
              generatedAt: now,
            },
          });
        } else {
          createdCard = await tx.admitCard.create({
            data: {
              admitCardNumber: input.admitCardNumber,
              applicationId: job.applicationId,
              candidateId: job.candidateId,
              userId: job.userId,
              examId: job.examId,
              jobId: job.id,
              batchId: job.batchId,
              bucket: input.bucket,
              objectKey: input.objectKey,
              fileName: input.fileName,
              mimeType: 'application/pdf',
              fileSize: input.fileSize,
              checksumSha256: input.checksumSha256,
              qrCodePayload: input.qrCodePayload,
              centreId: input.centreId,
              centreCode: input.centreCode,
              centreName: input.centreName,
              districtName: input.districtName ?? null,
              fullAddress: input.fullAddress,
              examDate: input.examDate ?? null,
              shift: input.shift ?? null,
              generatedAt: now,
            },
          });
        }
      } catch (err) {
        if (isPrismaUniqueViolation(err)) {
          const raced = await tx.admitCard.findUnique({
            where: { applicationId: job.applicationId },
          });
          if (raced) {
            await tx.admitCardJob.update({
              where: { id: job.id },
              data: {
                status: AdmitCardJobStatus.COMPLETED,
                completedAt: raced.generatedAt,
                lastError: null,
              },
            });
            await this.syncBatchProgress(tx, job.batchId);
            return {
              alreadyCompleted: true,
              admitCard: this.toAdmitCardDto(raced),
              outboxCreated: false,
            };
          }
        }
        throw err;
      }

      await tx.admitCardJob.update({
        where: { id: job.id },
        data: {
          status: AdmitCardJobStatus.COMPLETED,
          lockedByWorker: input.workerId,
          lastError: null,
          completedAt: now,
        },
      });

      const batchStatus = await this.syncBatchProgress(tx, job.batchId);

      const outboxId = randomUUID();
      const envelope = createEventEnvelope<AdmitCardGeneratedV1Payload>({
        eventId: outboxId,
        eventType: EVENT_TYPES.ADMIT_CARD_GENERATED,
        eventVersion: 'v1',
        timestamp: now.toISOString(),
        payload: {
          admitCardId: createdCard.id,
          admitCardNumber: createdCard.admitCardNumber,
          jobId: job.id,
          batchId: job.batchId,
          examId: job.examId,
          applicationId: job.applicationId,
          candidateId: job.candidateId,
          objectKey: createdCard.objectKey,
          generatedAt: now.toISOString(),
        },
      });

      await tx.outboxEvent.create({
        data: {
          id: outboxId,
          aggregateId: createdCard.id,
          eventType: EVENT_ROUTING_KEYS.ADMIT_CARD_GENERATED_V1,
          payload: envelope as unknown as Prisma.InputJsonValue,
          status: OutboxStatus.PENDING,
        },
      });

      this.logger.info('Completed admit card generation job', {
        jobId: job.id,
        batchId: job.batchId,
        applicationId: job.applicationId,
        admitCardNumber: createdCard.admitCardNumber,
        batchStatus,
      });

      return {
        alreadyCompleted: false,
        admitCard: this.toAdmitCardDto(createdCard),
        outboxCreated: true,
      };
    });

    if (result.outboxCreated) {
      this.onOutboxCreated?.();
    }

    if (
      !result.alreadyCompleted &&
      this.applicationClient?.getApplicationSummary &&
      this.applicationClient?.dispatchNotification
    ) {
      try {
        const contact = await this.applicationClient.getApplicationSummary(
          result.admitCard.applicationId,
        );
        await this.applicationClient.dispatchNotification({
          channel: 'SMS',
          idempotencyKey: `admit-card:${result.admitCard.admitCardNumber}`,
          recipient: contact?.mobile || contact?.email || result.admitCard.applicationId,
          candidateId: result.admitCard.candidateId,
          applicationId: result.admitCard.applicationId,
          eventType: 'ADMIT_CARD_GENERATED',
          messageBody: `Admit card ${result.admitCard.admitCardNumber} is ready for download (Centre ${result.admitCard.centreCode}).`,
        });
      } catch {
        // Non-fatal: simulator 503 or unreachable simulator must not fail card issuance
      }
    }

    return result;
  }

  public async failJob(
    jobId: string,
    input: { error: string; retryable?: boolean; workerId?: string },
  ) {
    const result = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "AdmitCardJob" WHERE id = ${jobId}::uuid FOR UPDATE`;

      const job = await tx.admitCardJob.findUnique({ where: { id: jobId } });
      if (!job) {
        throw new NotFoundError(`Admit card job ${jobId} not found`);
      }

      const existingCard = await tx.admitCard.findUnique({
        where: { applicationId: job.applicationId },
      });
      if ((existingCard && existingCard.isValid) || job.status === AdmitCardJobStatus.COMPLETED) {
        return {
          status: AdmitCardJobStatus.COMPLETED,
          willRetry: false,
          outboxCreated: false,
        };
      }

      const now = new Date();
      const exhausted = input.retryable === false || job.attempts >= job.maxAttempts;

      if (!exhausted) {
        await tx.admitCardJob.update({
          where: { id: job.id },
          data: {
            status: AdmitCardJobStatus.PENDING,
            lastError: input.error.slice(0, 1000),
            lockedByWorker: input.workerId ?? job.lockedByWorker,
          },
        });
        await this.syncBatchProgress(tx, job.batchId);
        return {
          status: AdmitCardJobStatus.PENDING,
          willRetry: true,
          outboxCreated: false,
        };
      }

      await tx.admitCardJob.update({
        where: { id: job.id },
        data: {
          status: AdmitCardJobStatus.FAILED,
          lastError: input.error.slice(0, 1000),
          lockedByWorker: input.workerId ?? job.lockedByWorker,
          completedAt: now,
        },
      });
      await this.syncBatchProgress(tx, job.batchId);

      const outboxId = randomUUID();
      const envelope = createEventEnvelope<AdmitCardGenerationFailedV1Payload>({
        eventId: outboxId,
        eventType: EVENT_TYPES.ADMIT_CARD_GENERATION_FAILED,
        eventVersion: 'v1',
        timestamp: now.toISOString(),
        payload: {
          jobId: job.id,
          batchId: job.batchId,
          examId: job.examId,
          applicationId: job.applicationId,
          candidateId: job.candidateId,
          attempt: job.attempts,
          error: input.error.slice(0, 500),
          failedAt: now.toISOString(),
        },
      });

      await tx.outboxEvent.create({
        data: {
          id: outboxId,
          aggregateId: job.id,
          eventType: EVENT_ROUTING_KEYS.ADMIT_CARD_GENERATION_FAILED_V1,
          payload: envelope as unknown as Prisma.InputJsonValue,
          status: OutboxStatus.PENDING,
        },
      });

      return {
        status: AdmitCardJobStatus.FAILED,
        willRetry: false,
        outboxCreated: true,
      };
    });

    if (result.outboxCreated) {
      this.onOutboxCreated?.();
    }

    return result;
  }

  public async recoverIncompleteJobs(options: { batchId?: string; examId?: string } = {}) {
    const recovered = await this.prisma.$transaction(async (tx) => {
      const jobs = await tx.admitCardJob.findMany({
        where: {
          ...(options.batchId ? { batchId: options.batchId } : {}),
          ...(options.examId ? { examId: options.examId } : {}),
          status: { in: [AdmitCardJobStatus.PENDING, AdmitCardJobStatus.PROCESSING] },
          admitCard: { is: null },
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      });

      const now = new Date();
      let enqueuedCount = 0;

      for (const job of jobs) {
        await tx.admitCardJob.update({
          where: { id: job.id },
          data: {
            status: AdmitCardJobStatus.PENDING,
            lockedByWorker: null,
          },
        });

        // Enqueue an outbox event if there is no active PENDING outbox message for this job yet
        const pendingOutbox = await tx.outboxEvent.findFirst({
          where: {
            aggregateId: job.id,
            status: OutboxStatus.PENDING,
          },
        });

        if (!pendingOutbox) {
          const outboxId = randomUUID();
          const envelope = createEventEnvelope<AdmitCardGenerationRequestedV1Payload>({
            eventId: outboxId,
            eventType: EVENT_TYPES.ADMIT_CARD_GENERATION_REQUESTED,
            eventVersion: 'v1',
            timestamp: now.toISOString(),
            payload: {
              jobId: job.id,
              batchId: job.batchId,
              examId: job.examId,
              applicationId: job.applicationId,
              candidateId: job.candidateId,
              userId: job.userId,
              requestedAt: now.toISOString(),
            },
          });

          await tx.outboxEvent.create({
            data: {
              id: outboxId,
              aggregateId: job.id,
              eventType: EVENT_ROUTING_KEYS.ADMIT_CARD_GENERATION_REQUESTED_V1,
              payload: envelope as unknown as Prisma.InputJsonValue,
              status: OutboxStatus.PENDING,
            },
          });
          enqueuedCount += 1;
        }
      }

      return {
        incompleteJobsFound: jobs.length,
        enqueuedCount,
      };
    });

    if (recovered.enqueuedCount > 0) {
      this.onOutboxCreated?.();
    }

    return recovered;
  }

  public async getBatchStatus(batchId: string) {
    const batch = await this.prisma.admitCardBatch.findUnique({
      where: { id: batchId },
      include: {
        jobs: {
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          include: {
            admitCard: {
              select: {
                id: true,
                admitCardNumber: true,
                objectKey: true,
                generatedAt: true,
              },
            },
          },
        },
      },
    });
    if (!batch) {
      throw new NotFoundError('Admit card generation batch not found');
    }

    return {
      batch: this.toBatchDto(batch),
      jobs: batch.jobs.map((j) => ({
        id: j.id,
        applicationId: j.applicationId,
        candidateId: j.candidateId,
        status: j.status,
        attempts: j.attempts,
        maxAttempts: j.maxAttempts,
        lastError: j.lastError,
        startedAt: j.startedAt ? j.startedAt.toISOString() : null,
        completedAt: j.completedAt ? j.completedAt.toISOString() : null,
        admitCardNumber: j.admitCard?.admitCardNumber ?? null,
      })),
    };
  }

  public async listExamBatches(examId: string) {
    const batches = await this.prisma.admitCardBatch.findMany({
      where: { examId },
      orderBy: { requestedAt: 'desc' },
    });
    return batches.map((b) => this.toBatchDto(b));
  }

  public async listFailures(filter: { batchId?: string; examId?: string }) {
    const failedJobs = await this.prisma.admitCardJob.findMany({
      where: {
        ...(filter.batchId ? { batchId: filter.batchId } : {}),
        ...(filter.examId ? { examId: filter.examId } : {}),
        OR: [
          { status: AdmitCardJobStatus.FAILED },
          { lastError: { not: null } },
        ],
      },
      orderBy: { updatedAt: 'desc' },
    });

    return failedJobs.map((j) => ({
      jobId: j.id,
      batchId: j.batchId,
      examId: j.examId,
      applicationId: j.applicationId,
      candidateId: j.candidateId,
      status: j.status,
      attempts: j.attempts,
      maxAttempts: j.maxAttempts,
      lastError: j.lastError,
      updatedAt: j.updatedAt.toISOString(),
    }));
  }

  public async getCandidateAdmitCardStatus(
    applicationId: string,
    caller: { userId?: string; isAdmin?: boolean },
  ) {
    const submittedApp = await this.prisma.submittedApplication.findUnique({
      where: { applicationId },
      include: { allocation: true },
    });
    if (!submittedApp) {
      throw new NotFoundError('Application record not found');
    }
    if (!caller.isAdmin && (!submittedApp.userId || submittedApp.userId !== caller.userId)) {
      throw new ForbiddenError('You do not have access to this admit card');
    }

    const card = await this.prisma.admitCard.findUnique({
      where: { applicationId },
    });
    if (card) {
      if (!isAdmitCardCurrentForAllocation(card, submittedApp.allocation)) {
        return {
          applicationId,
          examId: submittedApp.examId,
          status: 'INVALIDATED' as const,
          invalidationReason:
            card.invalidationReason ??
            'Examination centre allocation or schedule changed; prior admit card is invalidated.',
          admitCard: null,
          job: null,
        };
      }

      return {
        applicationId,
        examId: submittedApp.examId,
        status: 'READY' as const,
        invalidationReason: null,
        admitCard: caller.isAdmin
          ? this.toAdmitCardDto(card)
          : this.toCandidateAdmitCardDto(card),
        job: null,
      };
    }

    const latestJob = await this.prisma.admitCardJob.findFirst({
      where: { applicationId },
      orderBy: { createdAt: 'desc' },
    });

    if (!latestJob) {
      return {
        applicationId,
        examId: submittedApp.examId,
        status: 'NOT_GENERATED' as const,
        invalidationReason: null,
        admitCard: null,
        job: null,
      };
    }

    const mappedStatus =
      latestJob.status === AdmitCardJobStatus.PROCESSING
        ? ('PROCESSING' as const)
        : latestJob.status === AdmitCardJobStatus.FAILED
          ? ('FAILED' as const)
          : ('PENDING' as const);

    return {
      applicationId,
      examId: submittedApp.examId,
      status: mappedStatus,
      invalidationReason: null,
      admitCard: null,
      job: {
        id: latestJob.id,
        batchId: latestJob.batchId,
        status: latestJob.status,
        attempts: latestJob.attempts,
        lastError: latestJob.lastError,
      },
    };
  }

  public async getMyAdmitCardStatuses(userId: string) {
    const submittedApps = await this.prisma.submittedApplication.findMany({
      where: { userId },
      include: { allocation: true },
      orderBy: [{ submittedAt: 'desc' }],
    });

    if (submittedApps.length === 0) {
      return [];
    }

    const appIds = submittedApps.map((a) => a.applicationId);
    const [cards, jobs] = await Promise.all([
      this.prisma.admitCard.findMany({
        where: { applicationId: { in: appIds } },
      }),
      this.prisma.admitCardJob.findMany({
        where: { applicationId: { in: appIds } },
        orderBy: { createdAt: 'desc' },
      }),
    ]);

    const cardByAppId = new Map(cards.map((c) => [c.applicationId, c]));
    const latestJobByAppId = new Map<string, (typeof jobs)[number]>();
    for (const job of jobs) {
      if (!latestJobByAppId.has(job.applicationId)) {
        latestJobByAppId.set(job.applicationId, job);
      }
    }

    return submittedApps.map((submittedApp) => {
      const card = cardByAppId.get(submittedApp.applicationId);
      if (card) {
        if (!isAdmitCardCurrentForAllocation(card, submittedApp.allocation)) {
          return {
            applicationId: submittedApp.applicationId,
            examId: submittedApp.examId,
            status: 'INVALIDATED' as const,
            invalidationReason:
              card.invalidationReason ??
              'Examination centre allocation or schedule changed; prior admit card is invalidated.',
            admitCard: null,
            job: null,
          };
        }

        return {
          applicationId: submittedApp.applicationId,
          examId: submittedApp.examId,
          status: 'READY' as const,
          invalidationReason: null,
          admitCard: this.toCandidateAdmitCardDto(card),
          job: null,
        };
      }

      const latestJob = latestJobByAppId.get(submittedApp.applicationId);
      if (!latestJob) {
        return {
          applicationId: submittedApp.applicationId,
          examId: submittedApp.examId,
          status: 'NOT_GENERATED' as const,
          invalidationReason: null,
          admitCard: null,
          job: null,
        };
      }

      const mappedStatus =
        latestJob.status === AdmitCardJobStatus.PROCESSING
          ? ('PROCESSING' as const)
          : latestJob.status === AdmitCardJobStatus.FAILED
            ? ('FAILED' as const)
            : ('PENDING' as const);

      return {
        applicationId: submittedApp.applicationId,
        examId: submittedApp.examId,
        status: mappedStatus,
        invalidationReason: null,
        admitCard: null,
        job: {
          id: latestJob.id,
          batchId: latestJob.batchId,
          status: latestJob.status,
          attempts: latestJob.attempts,
          lastError: latestJob.lastError,
        },
      };
    });
  }

  public async getAdmitCardForDownload(
    applicationId: string,
    caller: { userId?: string; isAdmin?: boolean },
  ) {
    const [card, allocation] = await Promise.all([
      this.prisma.admitCard.findUnique({
        where: { applicationId },
      }),
      this.prisma.candidateAllocation.findUnique({
        where: { applicationId },
      }),
    ]);

    if (!card) {
      const submittedApp = await this.prisma.submittedApplication.findUnique({
        where: { applicationId },
        select: { userId: true },
      });
      if (!submittedApp) {
        throw new NotFoundError('Admit card not found');
      }
      if (!caller.isAdmin && (!submittedApp.userId || submittedApp.userId !== caller.userId)) {
        throw new ForbiddenError('You do not have access to this admit card');
      }
      throw new NotFoundError('Admit card has not been generated yet');
    }

    if (!caller.isAdmin && (!card.userId || card.userId !== caller.userId)) {
      throw new ForbiddenError('You do not have access to this admit card');
    }

    if (!isAdmitCardCurrentForAllocation(card, allocation)) {
      throw new ConflictError(
        card.invalidationReason ??
          'Admit card has been invalidated because the centre allocation or exam schedule changed',
      );
    }

    return this.toAdmitCardDto(card);
  }

  public async invalidateAndRegenerateForPhotoUpdate(applicationId: string) {
    const existingCard = await this.prisma.admitCard.findUnique({
      where: { applicationId },
    });
    if (!existingCard) {
      return { cardExisted: false, regenerated: false, batchId: null };
    }

    await this.prisma.admitCard.update({
      where: { id: existingCard.id },
      data: {
        isValid: false,
        invalidatedAt: new Date(),
        invalidationReason: 'Candidate photograph updated; regenerating replacement admit card',
      },
    });

    const regen = await this.triggerGenerationBatch(existingCard.examId, {
      batchKind: 'REPLACEMENT',
      priority: 9,
      onlyApplicationIds: [applicationId],
    });
    return {
      cardExisted: true,
      regenerated: regen.jobsCreated > 0,
      batchId: regen.batch?.id ?? null,
    };
  }

  public async verifyAdmitCardQr(input: {
    qrPayload?: string;
    admitCardNumber?: string;
    applicationId?: string;
  }) {
    let lookupAppId = input.applicationId;
    let lookupNumber = input.admitCardNumber;

    if (input.qrPayload) {
      try {
        const parsed = JSON.parse(input.qrPayload) as {
          admitCardNumber?: string;
          applicationId?: string;
        };
        if (parsed.applicationId && !lookupAppId) lookupAppId = parsed.applicationId;
        if (parsed.admitCardNumber && !lookupNumber) lookupNumber = parsed.admitCardNumber;
      } catch {
        // Fallback to raw card number match if non-JSON string passed
        if (!lookupNumber) lookupNumber = input.qrPayload.trim();
      }
    }

    if (!lookupAppId && !lookupNumber) {
      throw new BadRequestError('Provide qrPayload, admitCardNumber, or applicationId');
    }

    const card = lookupAppId
      ? await this.prisma.admitCard.findUnique({ where: { applicationId: lookupAppId } })
      : await this.prisma.admitCard.findUnique({ where: { admitCardNumber: lookupNumber! } });

    if (!card) {
      return {
        valid: false,
        status: 'NOT_FOUND' as const,
        reason: 'Admit card not found',
        admitCard: null,
      };
    }

    const allocation = await this.prisma.candidateAllocation.findUnique({
      where: { applicationId: card.applicationId },
    });

    if (!card.isValid || !isAdmitCardCurrentForAllocation(card, allocation)) {
      return {
        valid: false,
        status: 'INVALIDATED' as const,
        reason:
          card.invalidationReason ??
          'Examination centre allocation or schedule changed; admit card invalidated',
        currentCardNumber: card.admitCardNumber,
        admitCard: null,
      };
    }

    if (lookupNumber && lookupNumber !== card.admitCardNumber) {
      return {
        valid: false,
        status: 'INVALIDATED' as const,
        reason: `Presented QR (${lookupNumber}) has been superseded by replacement admit card ${card.admitCardNumber}`,
        currentCardNumber: card.admitCardNumber,
        admitCard: null,
      };
    }

    return {
      valid: true,
      status: 'VALID' as const,
      reason: null,
      admitCard: this.toAdmitCardDto(card),
    };
  }
}
