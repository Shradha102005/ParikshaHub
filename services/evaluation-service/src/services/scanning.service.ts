import { randomUUID } from 'node:crypto';
import {
  EVENT_ROUTING_KEYS,
  EVENT_TYPES,
  createEventEnvelope,
  type AnswerSheetIngestedV1Payload,
  type ScanBatchCompletedV1Payload,
  type ScoringJobRequestedV1Payload,
} from '@parikshahub/contracts';
import type { StructuredLogger } from '@parikshahub/config';
import {
  AnswerKeyRevisionStatus,
  AnswerSheetProcessingStatus,
  OutboxStatus,
  Prisma,
  ScanBatchStatus,
  ScanSheetIngestionStatus,
  ScanSheetUploadStatus,
  ScoringBatchStatus,
  ScoringBatchType,
  ScoringJobStatus,
  type PrismaClient,
} from '../../generated/prisma/index.js';
import { generateHubApiKey } from '../auth.js';
import type { CandidateAllocationContext, ExaminationLookupClient } from '../clients.js';
import {
  BadGatewayError,
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  isPrismaUniqueViolation,
} from '../errors.js';
import type { EvaluationStorage } from '../storage/minio.js';
import {
  extractResponsesFromScanBuffer,
  hasValidScanSignature,
  normalizeCandidateResponsesMap,
  normalizeShiftCode,
  sha256Hex,
} from './scoring-engine.js';

export interface UploadSingleSheetInput {
  clientSheetId: string;
  sheetSequence: number;
  applicationId?: string;
  referenceNumber?: string;
  omrBookletCode?: string;
  fileName: string;
  mimeType: string;
  fileBuffer: Buffer;
  expectedSha256: string;
  explicitResponses?: unknown;
  machineReadable?: boolean;
  unreadableReason?: string;
}

export interface ScanningHubDto {
  id: string;
  hubCode: string;
  hubName: string;
  districtId: string | null;
  districtName: string | null;
  isActive: boolean;
  apiKeyPrefix: string | null;
  lastRotatedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

const DEFAULT_INGEST_CONCURRENCY = 12;

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  const worker = async (): Promise<void> => {
    while (true) {
      const current = nextIndex;
      nextIndex += 1;
      if (current >= items.length) {
        return;
      }
      results[current] = await fn(items[current], current);
    }
  };

  await Promise.all(Array.from({ length: limit }, () => worker()));
  return results;
}

export class ScanningService {
  private readonly prisma: PrismaClient;
  private readonly storage: EvaluationStorage;
  private readonly examClient: ExaminationLookupClient;
  private readonly logger: StructuredLogger;
  private readonly hubKeyPepper: string;
  private readonly onOutboxCreated?: () => void;

  constructor(options: {
    prisma: PrismaClient;
    storage: EvaluationStorage;
    examClient: ExaminationLookupClient;
    logger: StructuredLogger;
    hubKeyPepper?: string;
    onOutboxCreated?: () => void;
  }) {
    this.prisma = options.prisma;
    this.storage = options.storage;
    this.examClient = options.examClient;
    this.logger = options.logger;
    this.hubKeyPepper = options.hubKeyPepper ?? 'change_me_payment_admin_secret';
    this.onOutboxCreated = options.onOutboxCreated;
  }

  private toSafeHubDto(hub: {
    id: string;
    hubCode: string;
    hubName: string;
    districtId: string | null;
    districtName: string | null;
    isActive: boolean;
    apiKeyPrefix: string | null;
    lastRotatedAt: Date | null;
    revokedAt: Date | null;
    createdAt: Date;
    updatedAt: Date;
  }): ScanningHubDto {
    return {
      id: hub.id,
      hubCode: hub.hubCode,
      hubName: hub.hubName,
      districtId: hub.districtId,
      districtName: hub.districtName,
      isActive: hub.isActive,
      apiKeyPrefix: hub.apiKeyPrefix,
      lastRotatedAt: hub.lastRotatedAt ? hub.lastRotatedAt.toISOString() : null,
      revokedAt: hub.revokedAt ? hub.revokedAt.toISOString() : null,
      createdAt: hub.createdAt.toISOString(),
      updatedAt: hub.updatedAt.toISOString(),
    };
  }

  private assertHubOwnership(resourceHubId: string, callerHubId?: string): void {
    if (callerHubId && resourceHubId !== callerHubId) {
      throw new ForbiddenError('Authenticated scanning hub does not own this resource');
    }
  }

  public async registerHub(input: {
    hubCode: string;
    hubName: string;
    districtId?: string;
    districtName?: string;
    isActive?: boolean;
  }) {
    const existing = await this.prisma.scanningHub.findUnique({
      where: { hubCode: input.hubCode },
    });
    if (existing) {
      return { hub: this.toSafeHubDto(existing), apiKey: null, alreadyExists: true };
    }

    const generated = generateHubApiKey(this.hubKeyPepper);
    const now = new Date();
    const hub = await this.prisma.scanningHub.create({
      data: {
        hubCode: input.hubCode,
        hubName: input.hubName,
        districtId: input.districtId ?? null,
        districtName: input.districtName ?? null,
        isActive: input.isActive ?? true,
        apiKeyPrefix: generated.apiKeyPrefix,
        apiKeyHash: generated.apiKeyHash,
        lastRotatedAt: now,
        revokedAt: input.isActive === false ? now : null,
      },
    });
    return { hub: this.toSafeHubDto(hub), apiKey: generated.apiKey, alreadyExists: false };
  }

  public async rotateHubKey(hubIdOrCode: string) {
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      hubIdOrCode,
    );
    const existing = await this.prisma.scanningHub.findFirst({
      where: isUuid ? { id: hubIdOrCode } : { hubCode: hubIdOrCode.toUpperCase() },
    });
    if (!existing) {
      throw new NotFoundError(`Scanning hub "${hubIdOrCode}" not found`);
    }

    const generated = generateHubApiKey(this.hubKeyPepper);
    const now = new Date();
    const updated = await this.prisma.scanningHub.update({
      where: { id: existing.id },
      data: {
        apiKeyPrefix: generated.apiKeyPrefix,
        apiKeyHash: generated.apiKeyHash,
        lastRotatedAt: now,
        revokedAt: null,
        isActive: true,
      },
    });
    return { hub: this.toSafeHubDto(updated), apiKey: generated.apiKey };
  }

  public async revokeHub(hubIdOrCode: string) {
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      hubIdOrCode,
    );
    const existing = await this.prisma.scanningHub.findFirst({
      where: isUuid ? { id: hubIdOrCode } : { hubCode: hubIdOrCode.toUpperCase() },
    });
    if (!existing) {
      throw new NotFoundError(`Scanning hub "${hubIdOrCode}" not found`);
    }

    const updated = await this.prisma.scanningHub.update({
      where: { id: existing.id },
      data: {
        isActive: false,
        revokedAt: new Date(),
      },
    });
    return { hub: this.toSafeHubDto(updated) };
  }

  public async listHubs() {
    const hubs = await this.prisma.scanningHub.findMany({
      orderBy: [{ hubCode: 'asc' }],
    });
    return hubs.map((h) => this.toSafeHubDto(h));
  }

  private toBatchDto(batch: {
    id: string;
    hubId: string;
    hub?: { hubCode: string; hubName: string };
    examId: string;
    shiftCode: string;
    idempotencyKey: string;
    clientBatchRef: string | null;
    expectedSheetCount: number;
    uploadedSheetCount: number;
    verifiedSheetCount: number;
    ingestedSheetCount: number;
    manualReviewCount: number;
    failedSheetCount: number;
    status: ScanBatchStatus;
    batchChecksumSha256: string | null;
    isTestData: boolean;
    duplicateSubmissionCount: number;
    lastDuplicateAt: Date | null;
    completedAt: Date | null;
    ingestedAt: Date | null;
    createdAt: Date;
    updatedAt: Date;
  }) {
    return {
      id: batch.id,
      hubId: batch.hubId,
      ...(batch.hub ? { hubCode: batch.hub.hubCode, hubName: batch.hub.hubName } : {}),
      examId: batch.examId,
      shiftCode: batch.shiftCode,
      idempotencyKey: batch.idempotencyKey,
      clientBatchRef: batch.clientBatchRef,
      expectedSheetCount: batch.expectedSheetCount,
      uploadedSheetCount: batch.uploadedSheetCount,
      verifiedSheetCount: batch.verifiedSheetCount,
      ingestedSheetCount: batch.ingestedSheetCount,
      manualReviewCount: batch.manualReviewCount,
      failedSheetCount: batch.failedSheetCount,
      status: batch.status,
      batchChecksumSha256: batch.batchChecksumSha256,
      isTestData: batch.isTestData,
      duplicateSubmissionCount: batch.duplicateSubmissionCount,
      lastDuplicateAt: batch.lastDuplicateAt ? batch.lastDuplicateAt.toISOString() : null,
      completedAt: batch.completedAt ? batch.completedAt.toISOString() : null,
      ingestedAt: batch.ingestedAt ? batch.ingestedAt.toISOString() : null,
      createdAt: batch.createdAt.toISOString(),
      updatedAt: batch.updatedAt.toISOString(),
    };
  }

  private computeSequenceProgress(
    expectedSheetCount: number,
    sheets: Array<{ sheetSequence: number; uploadStatus: ScanSheetUploadStatus }>,
  ) {
    const uploadedSequences = sheets
      .filter((s) => s.uploadStatus === ScanSheetUploadStatus.UPLOADED)
      .map((s) => s.sheetSequence)
      .sort((a, b) => a - b);
    const uploadedSet = new Set(uploadedSequences);
    const missingSequences: number[] = [];
    for (let seq = 1; seq <= expectedSheetCount; seq += 1) {
      if (!uploadedSet.has(seq)) {
        missingSequences.push(seq);
      }
    }
    return { uploadedSequences, missingSequences };
  }

  private async recalcBatchCounters(
    tx: Prisma.TransactionClient,
    batchId: string,
    overrideStatus?: ScanBatchStatus,
  ) {
    const [uploadedSheetCount, verifiedSheetCount, ingestedSheetCount, manualReviewCount, failedSheetCount] =
      await Promise.all([
        tx.scanUploadSheet.count({
          where: { batchId, uploadStatus: ScanSheetUploadStatus.UPLOADED },
        }),
        tx.scanUploadSheet.count({
          where: {
            batchId,
            uploadStatus: ScanSheetUploadStatus.UPLOADED,
            ingestionStatus: {
              in: [
                ScanSheetIngestionStatus.VERIFIED,
                ScanSheetIngestionStatus.INGESTED,
                ScanSheetIngestionStatus.MANUAL_REVIEW_REQUIRED,
              ],
            },
          },
        }),
        tx.scanUploadSheet.count({
          where: { batchId, ingestionStatus: ScanSheetIngestionStatus.INGESTED },
        }),
        tx.scanUploadSheet.count({
          where: { batchId, ingestionStatus: ScanSheetIngestionStatus.MANUAL_REVIEW_REQUIRED },
        }),
        tx.scanUploadSheet.count({
          where: {
            batchId,
            OR: [
              {
                uploadStatus: {
                  in: [ScanSheetUploadStatus.CHECKSUM_MISMATCH, ScanSheetUploadStatus.CORRUPTED],
                },
              },
              { ingestionStatus: ScanSheetIngestionStatus.FAILED },
            ],
          },
        }),
      ]);

    return tx.scanBatch.update({
      where: { id: batchId },
      data: {
        uploadedSheetCount,
        verifiedSheetCount,
        ingestedSheetCount,
        manualReviewCount,
        failedSheetCount,
        ...(overrideStatus ? { status: overrideStatus } : {}),
      },
      include: { hub: { select: { hubCode: true, hubName: true } } },
    });
  }

  public async createOrResumeBatch(
    input: {
      hubCode?: string;
      examId: string;
      shiftCode: string;
      idempotencyKey: string;
      clientBatchRef?: string;
      expectedSheetCount: number;
      isTestData?: boolean;
      metadata?: Record<string, unknown>;
    },
    authenticatedHub?: { hubId: string; hubCode: string },
  ) {
    const hub = authenticatedHub
      ? await this.prisma.scanningHub.findUnique({ where: { id: authenticatedHub.hubId } })
      : input.hubCode
        ? await this.prisma.scanningHub.findUnique({ where: { hubCode: input.hubCode } })
        : null;

    if (!hub || !hub.isActive || hub.revokedAt !== null) {
      throw new ForbiddenError('Active, non-revoked scanning hub credentials are required');
    }

    if (
      authenticatedHub &&
      input.hubCode &&
      input.hubCode.trim().toUpperCase() !== hub.hubCode.toUpperCase()
    ) {
      throw new ForbiddenError(
        `Hub "${hub.hubCode}" is not allowed to create batches on behalf of "${input.hubCode}"`,
      );
    }

    const normalizedShift = normalizeShiftCode(input.shiftCode);

    return this.prisma.$transaction(async (tx) => {
      const existing = await tx.scanBatch.findUnique({
        where: {
          hubId_idempotencyKey: {
            hubId: hub.id,
            idempotencyKey: input.idempotencyKey,
          },
        },
        include: {
          hub: { select: { hubCode: true, hubName: true } },
          sheets: {
            orderBy: [{ sheetSequence: 'asc' }],
            include: { chunks: { orderBy: [{ chunkIndex: 'asc' }] } },
          },
        },
      });

      if (existing) {
        if (
          existing.examId !== input.examId ||
          normalizeShiftCode(existing.shiftCode) !== normalizedShift ||
          existing.expectedSheetCount !== input.expectedSheetCount
        ) {
          throw new ConflictError(
            'Idempotency key already used by a different batch configuration',
            {
              existingBatchId: existing.id,
              existingExamId: existing.examId,
              existingShiftCode: existing.shiftCode,
              existingExpectedSheetCount: existing.expectedSheetCount,
            },
          );
        }

        const updated = await tx.scanBatch.update({
          where: { id: existing.id },
          data: {
            duplicateSubmissionCount: { increment: 1 },
            lastDuplicateAt: new Date(),
          },
          include: { hub: { select: { hubCode: true, hubName: true } } },
        });

        const progress = this.computeSequenceProgress(existing.expectedSheetCount, existing.sheets);

        return {
          batch: this.toBatchDto(updated),
          duplicateBatch: true,
          message:
            existing.status === ScanBatchStatus.UPLOADING
              ? 'Resuming existing batch upload without losing previously uploaded sheets'
              : `Duplicate batch submission detected (${existing.status}); preserved existing batch and processing state`,
          ...progress,
          sheets: existing.sheets.map((s) => ({
            id: s.id,
            clientSheetId: s.clientSheetId,
            sheetSequence: s.sheetSequence,
            uploadStatus: s.uploadStatus,
            ingestionStatus: s.ingestionStatus,
            uploadedChunkIndices: s.chunks.map((c) => c.chunkIndex),
            totalChunks: s.totalChunks,
          })),
        };
      }

      try {
        const created = await tx.scanBatch.create({
          data: {
            hubId: hub.id,
            examId: input.examId,
            shiftCode: normalizedShift,
            idempotencyKey: input.idempotencyKey,
            clientBatchRef: input.clientBatchRef ?? null,
            expectedSheetCount: input.expectedSheetCount,
            isTestData: input.isTestData ?? false,
            metadata: (input.metadata ?? {}) as Prisma.InputJsonValue,
            status: ScanBatchStatus.UPLOADING,
          },
          include: { hub: { select: { hubCode: true, hubName: true } } },
        });

        const missingSequences = Array.from(
          { length: input.expectedSheetCount },
          (_, i) => i + 1,
        );

        return {
          batch: this.toBatchDto(created),
          duplicateBatch: false,
          message: 'Created new scanning batch ready for sheet uploads',
          uploadedSequences: [] as number[],
          missingSequences,
          sheets: [],
        };
      } catch (err) {
        if (isPrismaUniqueViolation(err)) {
          throw new ConflictError('Concurrent duplicate batch creation detected; retry to resume');
        }
        throw err;
      }
    });
  }

  public async getBatchDetails(batchId: string, callerHubId?: string) {
    const batch = await this.prisma.scanBatch.findUnique({
      where: { id: batchId },
      include: {
        hub: { select: { hubCode: true, hubName: true } },
        sheets: {
          orderBy: [{ sheetSequence: 'asc' }],
          include: {
            chunks: { orderBy: [{ chunkIndex: 'asc' }] },
          },
        },
      },
    });
    if (!batch) {
      throw new NotFoundError('Scanning batch not found');
    }
    this.assertHubOwnership(batch.hubId, callerHubId);
    const progress = this.computeSequenceProgress(batch.expectedSheetCount, batch.sheets);
    return {
      batch: this.toBatchDto(batch),
      ...progress,
      sheets: batch.sheets.map((s) => ({
        id: s.id,
        clientSheetId: s.clientSheetId,
        sheetSequence: s.sheetSequence,
        applicationId: s.applicationId,
        referenceNumber: s.referenceNumber,
        fileName: s.fileName,
        fileSize: s.fileSize,
        expectedSha256: s.expectedSha256,
        actualSha256: s.actualSha256,
        totalChunks: s.totalChunks,
        uploadedChunks: s.uploadedChunks,
        uploadedChunkIndices: s.chunks.map((c) => c.chunkIndex),
        uploadStatus: s.uploadStatus,
        ingestionStatus: s.ingestionStatus,
        validationError: s.validationError,
        manualReviewReason: s.manualReviewReason,
        updatedAt: s.updatedAt.toISOString(),
      })),
    };
  }

  public async listBatches(
    filter: { examId?: string; includeTest?: boolean; hubId?: string } = {},
  ) {
    const batches = await this.prisma.scanBatch.findMany({
      where: {
        ...(filter.examId ? { examId: filter.examId } : {}),
        ...(filter.hubId ? { hubId: filter.hubId } : {}),
        ...(filter.includeTest ? {} : { isTestData: false }),
      },
      include: { hub: { select: { hubCode: true, hubName: true } } },
      orderBy: [{ createdAt: 'desc' }],
    });
    return batches.map((b) => this.toBatchDto(b));
  }

  public async listSheetsByStatus(filter: {
    examId?: string;
    batchId?: string;
    hubId?: string;
    ingestionStatus?: ScanSheetIngestionStatus;
  }) {
    if (filter.batchId && filter.hubId) {
      const batch = await this.prisma.scanBatch.findUnique({
        where: { id: filter.batchId },
        select: { hubId: true },
      });
      if (!batch) {
        throw new NotFoundError('Scanning batch not found');
      }
      this.assertHubOwnership(batch.hubId, filter.hubId);
    }
    const sheets = await this.prisma.scanUploadSheet.findMany({
      where: {
        ...(filter.examId ? { examId: filter.examId } : {}),
        ...(filter.batchId ? { batchId: filter.batchId } : {}),
        ...(filter.hubId ? { hubId: filter.hubId } : {}),
        ...(filter.ingestionStatus ? { ingestionStatus: filter.ingestionStatus } : {}),
      },
      orderBy: [{ updatedAt: 'desc' }],
    });
    return sheets;
  }

  public async uploadSingleSheet(
    batchId: string,
    input: UploadSingleSheetInput,
    callerHubId?: string,
  ) {
    const batch = await this.prisma.scanBatch.findUnique({ where: { id: batchId } });
    if (!batch) {
      throw new NotFoundError('Scanning batch not found');
    }
    this.assertHubOwnership(batch.hubId, callerHubId);

    const expectedSha = input.expectedSha256.trim().toLowerCase();
    const actualSha = sha256Hex(input.fileBuffer);

    const existing = await this.prisma.scanUploadSheet.findUnique({
      where: {
        batchId_clientSheetId: {
          batchId,
          clientSheetId: input.clientSheetId,
        },
      },
    });

    if (existing && existing.uploadStatus === ScanSheetUploadStatus.UPLOADED) {
      if (existing.actualSha256 === actualSha) {
        const refreshedBatch = await this.prisma.scanBatch.findUnique({
          where: { id: batchId },
          include: { hub: { select: { hubCode: true, hubName: true } } },
        });
        return {
          sheet: existing,
          duplicateSheet: true,
          resumedSkipped: true,
          batch: refreshedBatch ? this.toBatchDto(refreshedBatch) : null,
        };
      }
      throw new ConflictError(
        `Sheet "${input.clientSheetId}" already uploaded with different checksum (${existing.actualSha256})`,
      );
    }

    if (
      batch.status === ScanBatchStatus.INGESTED ||
      batch.status === ScanBatchStatus.PARTIAL_REVIEW
    ) {
      throw new ConflictError(
        `Scanning batch ${batchId} is already ${batch.status}; new sheets cannot be added`,
      );
    }

    const validSignature = hasValidScanSignature(input.fileBuffer, input.mimeType);
    if (!validSignature) {
      const sheet = await this.prisma.$transaction(async (tx) => {
        const record = await tx.scanUploadSheet.upsert({
          where: {
            batchId_clientSheetId: { batchId, clientSheetId: input.clientSheetId },
          },
          update: {
            fileSize: input.fileBuffer.length,
            actualSha256: actualSha,
            uploadStatus: ScanSheetUploadStatus.CORRUPTED,
            ingestionStatus: ScanSheetIngestionStatus.FAILED,
            validationError: 'Corrupted or invalid scan file binary format',
          },
          create: {
            batchId,
            hubId: batch.hubId,
            examId: batch.examId,
            shiftCode: batch.shiftCode,
            clientSheetId: input.clientSheetId,
            sheetSequence: input.sheetSequence,
            applicationId: input.applicationId ?? null,
            referenceNumber: input.referenceNumber?.trim().toUpperCase() ?? null,
            omrBookletCode: input.omrBookletCode ?? null,
            fileName: input.fileName,
            mimeType: input.mimeType,
            fileSize: input.fileBuffer.length,
            expectedSha256: expectedSha,
            actualSha256: actualSha,
            uploadStatus: ScanSheetUploadStatus.CORRUPTED,
            ingestionStatus: ScanSheetIngestionStatus.FAILED,
            validationError: 'Corrupted or invalid scan file binary format',
          },
        });
        await this.recalcBatchCounters(tx, batchId);
        return record;
      });
      throw new BadRequestError('Uploaded scan file failed binary integrity check (corrupted)', {
        sheetId: sheet.id,
        uploadStatus: sheet.uploadStatus,
      });
    }

    if (actualSha !== expectedSha) {
      const sheet = await this.prisma.$transaction(async (tx) => {
        const record = await tx.scanUploadSheet.upsert({
          where: {
            batchId_clientSheetId: { batchId, clientSheetId: input.clientSheetId },
          },
          update: {
            fileSize: input.fileBuffer.length,
            expectedSha256: expectedSha,
            actualSha256: actualSha,
            uploadStatus: ScanSheetUploadStatus.CHECKSUM_MISMATCH,
            ingestionStatus: ScanSheetIngestionStatus.FAILED,
            validationError: `SHA-256 mismatch: expected ${expectedSha}, got ${actualSha}`,
          },
          create: {
            batchId,
            hubId: batch.hubId,
            examId: batch.examId,
            shiftCode: batch.shiftCode,
            clientSheetId: input.clientSheetId,
            sheetSequence: input.sheetSequence,
            applicationId: input.applicationId ?? null,
            referenceNumber: input.referenceNumber?.trim().toUpperCase() ?? null,
            omrBookletCode: input.omrBookletCode ?? null,
            fileName: input.fileName,
            mimeType: input.mimeType,
            fileSize: input.fileBuffer.length,
            expectedSha256: expectedSha,
            actualSha256: actualSha,
            uploadStatus: ScanSheetUploadStatus.CHECKSUM_MISMATCH,
            ingestionStatus: ScanSheetIngestionStatus.FAILED,
            validationError: `SHA-256 mismatch: expected ${expectedSha}, got ${actualSha}`,
          },
        });
        await this.recalcBatchCounters(tx, batchId);
        return record;
      });
      throw new BadRequestError('Uploaded scan file checksum verification failed', {
        sheetId: sheet.id,
        expectedSha256: expectedSha,
        actualSha256: actualSha,
      });
    }

    const safeFileName = input.fileName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120) || 'sheet.png';
    const objectKey = `scanning/${batch.examId}/${batch.shiftCode}/${batch.id}/${input.clientSheetId}_${safeFileName}`;

    try {
      await this.storage.uploadObject({
        key: objectKey,
        body: input.fileBuffer,
        contentType: input.mimeType || 'image/png',
      });
    } catch (err) {
      throw new BadGatewayError('Failed to persist scan image to object storage', {
        reason: err instanceof Error ? err.message : 'MinIO error',
      });
    }

    const extractedMeta = extractResponsesFromScanBuffer(input.fileBuffer, {
      mimeType: input.mimeType,
      explicitResponses:
        input.explicitResponses !== undefined
          ? normalizeCandidateResponsesMap(input.explicitResponses)
          : undefined,
      machineReadable: input.machineReadable,
      unreadableReason: input.unreadableReason,
    });

    const isRasterImage = extractedMeta.extractionSource === 'RASTER_OMR_IMAGE';
    const storedMetadata = {
      responses: extractedMeta.responses,
      machineReadable: extractedMeta.machineReadable,
      unreadableReason: extractedMeta.errorReason,
      omrProcessingVersion: extractedMeta.omrProcessingVersion,
      omrConfidence: extractedMeta.omrConfidence ?? null,
      omrFlags: (extractedMeta.omrFlags ?? []) as unknown as Prisma.InputJsonValue,
      extractedAtUpload: !isRasterImage,
      requiresMinioOmrRead: isRasterImage,
    } as Prisma.InputJsonValue;

    const result = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('parikshahub:scanbatch:' || ${batchId}))`;

      const sheet = await tx.scanUploadSheet.upsert({
        where: {
          batchId_clientSheetId: { batchId, clientSheetId: input.clientSheetId },
        },
        update: {
          sheetSequence: input.sheetSequence,
          applicationId: input.applicationId ?? null,
          referenceNumber: input.referenceNumber?.trim().toUpperCase() ?? null,
          omrBookletCode: input.omrBookletCode ?? null,
          fileName: safeFileName,
          mimeType: input.mimeType || 'image/png',
          fileSize: input.fileBuffer.length,
          expectedSha256: expectedSha,
          actualSha256: actualSha,
          bucket: this.storage.bucketName,
          objectKey,
          totalChunks: 1,
          uploadedChunks: 1,
          uploadStatus: ScanSheetUploadStatus.UPLOADED,
          ingestionStatus: ScanSheetIngestionStatus.PENDING,
          validationError: null,
          rawResponses: storedMetadata,
        },
        create: {
          batchId,
          hubId: batch.hubId,
          examId: batch.examId,
          shiftCode: batch.shiftCode,
          clientSheetId: input.clientSheetId,
          sheetSequence: input.sheetSequence,
          applicationId: input.applicationId ?? null,
          referenceNumber: input.referenceNumber?.trim().toUpperCase() ?? null,
          omrBookletCode: input.omrBookletCode ?? null,
          fileName: safeFileName,
          mimeType: input.mimeType || 'image/png',
          fileSize: input.fileBuffer.length,
          expectedSha256: expectedSha,
          actualSha256: actualSha,
          bucket: this.storage.bucketName,
          objectKey,
          totalChunks: 1,
          uploadedChunks: 1,
          uploadStatus: ScanSheetUploadStatus.UPLOADED,
          ingestionStatus: ScanSheetIngestionStatus.PENDING,
          rawResponses: storedMetadata,
        },
      });

      const updatedBatch = await this.recalcBatchCounters(tx, batchId);
      return {
        sheet,
        duplicateSheet: false,
        resumedSkipped: false,
        batch: this.toBatchDto(updatedBatch),
      };
    });

    return result;
  }

  public async initChunkedSheet(
    batchId: string,
    input: {
      clientSheetId: string;
      sheetSequence: number;
      applicationId?: string;
      referenceNumber?: string;
      omrBookletCode?: string;
      fileName: string;
      mimeType?: string;
      fileSize: number;
      expectedSha256: string;
      totalChunks: number;
    },
    callerHubId?: string,
  ) {
    const batch = await this.prisma.scanBatch.findUnique({ where: { id: batchId } });
    if (!batch) {
      throw new NotFoundError('Scanning batch not found');
    }
    this.assertHubOwnership(batch.hubId, callerHubId);

    const existing = await this.prisma.scanUploadSheet.findUnique({
      where: {
        batchId_clientSheetId: { batchId, clientSheetId: input.clientSheetId },
      },
      include: { chunks: { orderBy: [{ chunkIndex: 'asc' }] } },
    });

    if (existing) {
      const uploadedChunkIndices = existing.chunks.map((c) => c.chunkIndex);
      const missingChunkIndices: number[] = [];
      const uploadedSet = new Set(uploadedChunkIndices);
      for (let i = 0; i < existing.totalChunks; i += 1) {
        if (!uploadedSet.has(i)) missingChunkIndices.push(i);
      }

      return {
        sheet: existing,
        resumed: true,
        alreadyUploaded: existing.uploadStatus === ScanSheetUploadStatus.UPLOADED,
        uploadedChunkIndices,
        missingChunkIndices,
      };
    }

    const safeFileName = input.fileName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120) || 'sheet.png';
    const sheet = await this.prisma.scanUploadSheet.create({
      data: {
        batchId,
        hubId: batch.hubId,
        examId: batch.examId,
        shiftCode: batch.shiftCode,
        clientSheetId: input.clientSheetId,
        sheetSequence: input.sheetSequence,
        applicationId: input.applicationId ?? null,
        referenceNumber: input.referenceNumber?.trim().toUpperCase() ?? null,
        omrBookletCode: input.omrBookletCode ?? null,
        fileName: safeFileName,
        mimeType: input.mimeType ?? 'image/png',
        fileSize: input.fileSize,
        expectedSha256: input.expectedSha256.toLowerCase(),
        totalChunks: input.totalChunks,
        uploadedChunks: 0,
        uploadStatus: ScanSheetUploadStatus.UPLOADING_CHUNKS,
        ingestionStatus: ScanSheetIngestionStatus.PENDING,
      },
    });

    return {
      sheet,
      resumed: false,
      alreadyUploaded: false,
      uploadedChunkIndices: [] as number[],
      missingChunkIndices: Array.from({ length: input.totalChunks }, (_, i) => i),
    };
  }

  public async uploadSheetChunk(
    sheetId: string,
    chunkIndex: number,
    chunkBuffer: Buffer,
    expectedChunkSha256?: string,
    callerHubId?: string,
  ) {
    const sheet = await this.prisma.scanUploadSheet.findUnique({ where: { id: sheetId } });
    if (!sheet) {
      throw new NotFoundError('Upload sheet session not found');
    }
    this.assertHubOwnership(sheet.hubId, callerHubId);
    if (sheet.uploadStatus === ScanSheetUploadStatus.UPLOADED) {
      return { sheet, chunkIndex, duplicateChunk: true };
    }
    if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= sheet.totalChunks) {
      throw new BadRequestError(`chunkIndex must be between 0 and ${sheet.totalChunks - 1}`);
    }

    const actualChunkSha = sha256Hex(chunkBuffer);
    if (expectedChunkSha256 && expectedChunkSha256.trim().toLowerCase() !== actualChunkSha) {
      throw new BadRequestError('Chunk SHA-256 verification failed');
    }

    const existingChunk = await this.prisma.scanSheetChunk.findUnique({
      where: { sheetId_chunkIndex: { sheetId, chunkIndex } },
    });
    if (existingChunk) {
      if (existingChunk.chunkSha256 === actualChunkSha) {
        return { sheet, chunkIndex, duplicateChunk: true };
      }
      throw new ConflictError(`Chunk ${chunkIndex} already uploaded with different checksum`);
    }

    const chunkKey = `scanning-chunks/${sheet.examId}/${sheet.id}/${chunkIndex}.part`;
    await this.storage.uploadObject({
      key: chunkKey,
      body: chunkBuffer,
      contentType: 'application/octet-stream',
    });

    const updated = await this.prisma.$transaction(async (tx) => {
      try {
        await tx.scanSheetChunk.create({
          data: {
            sheetId,
            chunkIndex,
            chunkSize: chunkBuffer.length,
            chunkSha256: actualChunkSha,
            objectKey: chunkKey,
          },
        });
      } catch (err) {
        if (isPrismaUniqueViolation(err)) {
          return tx.scanUploadSheet.findUniqueOrThrow({ where: { id: sheetId } });
        }
        throw err;
      }

      const chunkCount = await tx.scanSheetChunk.count({ where: { sheetId } });
      return tx.scanUploadSheet.update({
        where: { id: sheetId },
        data: {
          uploadedChunks: chunkCount,
          uploadStatus: ScanSheetUploadStatus.UPLOADING_CHUNKS,
        },
      });
    });

    return { sheet: updated, chunkIndex, duplicateChunk: false };
  }

  public async commitChunkedSheet(
    sheetId: string,
    options: {
      explicitResponses?: unknown;
      machineReadable?: boolean;
      unreadableReason?: string;
    } = {},
    callerHubId?: string,
  ) {
    const sheet = await this.prisma.scanUploadSheet.findUnique({
      where: { id: sheetId },
      include: { chunks: { orderBy: [{ chunkIndex: 'asc' }] } },
    });
    if (!sheet) {
      throw new NotFoundError('Upload sheet session not found');
    }
    this.assertHubOwnership(sheet.hubId, callerHubId);
    if (sheet.uploadStatus === ScanSheetUploadStatus.UPLOADED) {
      return { sheet, duplicateCommit: true };
    }
    if (sheet.chunks.length !== sheet.totalChunks) {
      const present = new Set(sheet.chunks.map((c) => c.chunkIndex));
      const missing: number[] = [];
      for (let i = 0; i < sheet.totalChunks; i += 1) {
        if (!present.has(i)) missing.push(i);
      }
      throw new ConflictError('Cannot commit sheet until all chunks are uploaded', {
        uploadedChunks: sheet.chunks.length,
        totalChunks: sheet.totalChunks,
        missingChunkIndices: missing,
      });
    }

    const chunkBuffers = await mapWithConcurrency(
      sheet.chunks,
      DEFAULT_INGEST_CONCURRENCY,
      (chunk) => this.storage.getObjectBuffer(chunk.objectKey),
    );
    const assembled = Buffer.concat(chunkBuffers);
    const actualSha = sha256Hex(assembled);

    if (!hasValidScanSignature(assembled, sheet.mimeType)) {
      await this.prisma.$transaction(async (tx) => {
        await tx.scanUploadSheet.update({
          where: { id: sheetId },
          data: {
            actualSha256: actualSha,
            uploadStatus: ScanSheetUploadStatus.CORRUPTED,
            ingestionStatus: ScanSheetIngestionStatus.FAILED,
            validationError: 'Assembled scan binary failed file signature validation',
          },
        });
        await this.recalcBatchCounters(tx, sheet.batchId);
      });
      throw new BadRequestError('Assembled scan file is corrupted');
    }

    if (actualSha !== sheet.expectedSha256) {
      await this.prisma.$transaction(async (tx) => {
        await tx.scanUploadSheet.update({
          where: { id: sheetId },
          data: {
            actualSha256: actualSha,
            uploadStatus: ScanSheetUploadStatus.CHECKSUM_MISMATCH,
            ingestionStatus: ScanSheetIngestionStatus.FAILED,
            validationError: `Assembled checksum mismatch: expected ${sheet.expectedSha256}, got ${actualSha}`,
          },
        });
        await this.recalcBatchCounters(tx, sheet.batchId);
      });
      throw new BadRequestError('Assembled scan file checksum mismatch', {
        expectedSha256: sheet.expectedSha256,
        actualSha256: actualSha,
      });
    }

    const objectKey = `scanning/${sheet.examId}/${sheet.shiftCode}/${sheet.batchId}/${sheet.clientSheetId}_${sheet.fileName}`;
    await this.storage.uploadObject({
      key: objectKey,
      body: assembled,
      contentType: sheet.mimeType,
    });

    await mapWithConcurrency(
      sheet.chunks,
      DEFAULT_INGEST_CONCURRENCY,
      (chunk) => this.storage.deleteObject(chunk.objectKey).catch(() => undefined),
    );

    const extractedChunkMeta = extractResponsesFromScanBuffer(assembled, {
      mimeType: sheet.mimeType,
      explicitResponses:
        options.explicitResponses !== undefined
          ? normalizeCandidateResponsesMap(options.explicitResponses)
          : undefined,
      machineReadable: options.machineReadable,
      unreadableReason: options.unreadableReason,
    });

    const isChunkRaster = extractedChunkMeta.extractionSource === 'RASTER_OMR_IMAGE';
    const storedMetadata = {
      responses: extractedChunkMeta.responses,
      machineReadable: extractedChunkMeta.machineReadable,
      unreadableReason: extractedChunkMeta.errorReason,
      omrProcessingVersion: extractedChunkMeta.omrProcessingVersion,
      omrConfidence: extractedChunkMeta.omrConfidence ?? null,
      omrFlags: (extractedChunkMeta.omrFlags ?? []) as unknown as Prisma.InputJsonValue,
      extractedAtUpload: !isChunkRaster,
      requiresMinioOmrRead: isChunkRaster,
    } as Prisma.InputJsonValue;

    const updated = await this.prisma.$transaction(async (tx) => {
      const saved = await tx.scanUploadSheet.update({
        where: { id: sheetId },
        data: {
          fileSize: assembled.length,
          actualSha256: actualSha,
          bucket: this.storage.bucketName,
          objectKey,
          uploadStatus: ScanSheetUploadStatus.UPLOADED,
          ingestionStatus: ScanSheetIngestionStatus.PENDING,
          validationError: null,
          rawResponses: storedMetadata,
        },
      });
      await this.recalcBatchCounters(tx, sheet.batchId);
      return saved;
    });

    return { sheet: updated, duplicateCommit: false };
  }

  public async completeAndIngestBatch(batchId: string, callerHubId?: string) {
    const preCheck = await this.prisma.scanBatch.findUnique({
      where: { id: batchId },
      include: {
        hub: { select: { hubCode: true, hubName: true } },
        sheets: { orderBy: [{ sheetSequence: 'asc' }] },
      },
    });
    if (!preCheck) {
      throw new NotFoundError('Scanning batch not found');
    }
    this.assertHubOwnership(preCheck.hubId, callerHubId);

    if (
      preCheck.status === ScanBatchStatus.INGESTED ||
      preCheck.status === ScanBatchStatus.PARTIAL_REVIEW ||
      preCheck.status === ScanBatchStatus.COMPLETED
    ) {
      const updated = await this.prisma.scanBatch.update({
        where: { id: batchId },
        data: {
          duplicateSubmissionCount: { increment: 1 },
          lastDuplicateAt: new Date(),
        },
        include: { hub: { select: { hubCode: true, hubName: true } } },
      });
      return {
        batch: this.toBatchDto(updated),
        duplicateCompletion: true,
        message: 'Duplicate batch completion request detected; preserved original ingestion state',
        answerSheetsCreated: 0,
        scoringJobsQueued: 0,
      };
    }

    const progress = this.computeSequenceProgress(preCheck.expectedSheetCount, preCheck.sheets);
    const uploadedValidCount = progress.uploadedSequences.length;

    if (uploadedValidCount < preCheck.expectedSheetCount && progress.missingSequences.length > 0) {
      throw new ConflictError(
        `Cannot complete batch: uploaded ${uploadedValidCount}/${preCheck.expectedSheetCount} expected sheets`,
        {
          uploadedSequences: progress.uploadedSequences,
          missingSequences: progress.missingSequences,
        },
      );
    }

    // Coalesce repeated allocation lookups within the batch and enforce bounded concurrency
    const lookupCache = new Map<string, Promise<CandidateAllocationContext>>();
    const lookupWithCache = (sheet: (typeof preCheck.sheets)[number]) => {
      const cacheKey = `${preCheck.examId}:${sheet.applicationId ?? ''}:${sheet.referenceNumber ?? ''}`;
      let pending = lookupCache.get(cacheKey);
      if (!pending) {
        pending = this.examClient.lookupCandidateAllocation({
          applicationId: sheet.applicationId ?? undefined,
          referenceNumber: sheet.referenceNumber ?? undefined,
          examId: preCheck.examId,
        });
        lookupCache.set(cacheKey, pending);
      }
      return pending;
    };

    type PreparedSheetOutcome = {
      sheetId: string;
      status: 'INGEST_READY' | 'MANUAL_REVIEW' | 'FAILED';
      errorReason?: string;
      manualReviewReason?: string;
      responses?: Record<string, string>;
      omrProcessingVersion?: string;
      omrConfidence?: number | null;
      omrFlags?: unknown[];
      fileSha256?: string;
      applicationId?: string;
      candidateId?: string;
      userId?: string | null;
      referenceNumber?: string;
      centreId?: string | null;
    };

    // Bounded concurrent verification (HEAD MinIO check when simulator-extracted at upload; MinIO download + raster OMR read for image scans) & lookup
    const preparedSheets: PreparedSheetOutcome[] = await mapWithConcurrency(
      preCheck.sheets,
      DEFAULT_INGEST_CONCURRENCY,
      async (sheet): Promise<PreparedSheetOutcome> => {
        if (sheet.uploadStatus !== ScanSheetUploadStatus.UPLOADED || !sheet.objectKey) {
          return {
            sheetId: sheet.id,
            status: 'FAILED',
            errorReason: sheet.validationError ?? `Sheet upload status is ${sheet.uploadStatus}`,
          };
        }

        const rawMeta =
          sheet.rawResponses &&
          typeof sheet.rawResponses === 'object' &&
          !Array.isArray(sheet.rawResponses)
            ? (sheet.rawResponses as {
                responses?: Record<string, string>;
                machineReadable?: boolean;
                unreadableReason?: string;
                omrProcessingVersion?: string;
                omrConfidence?: number | null;
                omrFlags?: unknown[];
                extractedAtUpload?: boolean;
                requiresMinioOmrRead?: boolean;
              })
            : {};

        let actualSha = sheet.actualSha256 ?? '';
        let extractedResponses = rawMeta.responses;
        let machineReadable = rawMeta.machineReadable !== false;
        let unreadableReason = rawMeta.unreadableReason;
        let omrProcessingVersion = rawMeta.omrProcessingVersion;
        let omrConfidence = rawMeta.omrConfidence ?? null;
        let omrFlags = rawMeta.omrFlags ?? [];
        let validBinary = true;

        const canTrustUploadMetadata =
          rawMeta.extractedAtUpload === true &&
          rawMeta.requiresMinioOmrRead !== true &&
          actualSha === sheet.expectedSha256 &&
          extractedResponses !== undefined;

        if (canTrustUploadMetadata) {
          try {
            const head = await this.storage.headObject(sheet.objectKey);
            if (!head.exists) {
              return {
                sheetId: sheet.id,
                status: 'FAILED',
                errorReason: `Missing object in MinIO storage (${sheet.objectKey})`,
              };
            }
            if (
              head.contentLength !== undefined &&
              sheet.fileSize > 0 &&
              head.contentLength !== sheet.fileSize
            ) {
              return {
                sheetId: sheet.id,
                status: 'FAILED',
                errorReason: `MinIO stored object size mismatch (expected ${sheet.fileSize}, got ${head.contentLength})`,
              };
            }
          } catch (err) {
            return {
              sheetId: sheet.id,
              status: 'FAILED',
              errorReason: `MinIO verification error (${sheet.objectKey}): ${err instanceof Error ? err.message : 'error'}`,
            };
          }
        } else {
          let fileBuffer: Buffer;
          try {
            fileBuffer = await this.storage.getObjectBuffer(sheet.objectKey);
          } catch (err) {
            return {
              sheetId: sheet.id,
              status: 'FAILED',
              errorReason: `Missing object in MinIO storage (${sheet.objectKey}): ${err instanceof Error ? err.message : 'error'}`,
            };
          }

          actualSha = sha256Hex(fileBuffer);
          if (actualSha !== sheet.expectedSha256) {
            return {
              sheetId: sheet.id,
              status: 'FAILED',
              errorReason: `Stored file SHA-256 mismatch at ingestion time (expected ${sheet.expectedSha256}, got ${actualSha})`,
            };
          }

          // Run image-based OMR processor directly against stored MinIO binary when raster sheet
          const extracted = extractResponsesFromScanBuffer(fileBuffer, {
            mimeType: sheet.mimeType,
            explicitResponses: rawMeta.requiresMinioOmrRead ? undefined : rawMeta.responses,
            machineReadable: rawMeta.requiresMinioOmrRead ? undefined : rawMeta.machineReadable,
            unreadableReason: rawMeta.requiresMinioOmrRead ? undefined : rawMeta.unreadableReason,
          });
          validBinary = extracted.validBinary;
          extractedResponses = extracted.responses;
          machineReadable = extracted.machineReadable;
          unreadableReason = extracted.errorReason ?? undefined;
          omrProcessingVersion = extracted.omrProcessingVersion;
          omrConfidence = extracted.omrConfidence ?? null;
          omrFlags = extracted.omrFlags ?? [];
        }

        if (!validBinary) {
          return {
            sheetId: sheet.id,
            status: 'FAILED',
            errorReason: unreadableReason ?? 'Corrupted binary file',
          };
        }

        if (!sheet.applicationId && !sheet.referenceNumber) {
          return {
            sheetId: sheet.id,
            status: 'FAILED',
            errorReason: 'Missing candidate applicationId and referenceNumber on answer sheet',
          };
        }

        const lookup = await lookupWithCache(sheet);
        if (!lookup.found || !lookup.applicationId || !lookup.candidateId) {
          return {
            sheetId: sheet.id,
            status: 'FAILED',
            errorReason: 'Candidate application is not found or submitted for this examination',
          };
        }

        if (lookup.allocationStatus !== 'ALLOCATED') {
          return {
            sheetId: sheet.id,
            status: 'FAILED',
            errorReason: `Candidate allocation status is ${lookup.allocationStatus} (expected ALLOCATED)`,
          };
        }

        if (
          lookup.shift &&
          normalizeShiftCode(lookup.shift) !== normalizeShiftCode(preCheck.shiftCode)
        ) {
          return {
            sheetId: sheet.id,
            status: 'FAILED',
            errorReason: `Candidate allocated shift "${lookup.shift}" does not match batch shift "${preCheck.shiftCode}"`,
          };
        }

        if (!machineReadable) {
          return {
            sheetId: sheet.id,
            status: 'MANUAL_REVIEW',
            manualReviewReason: unreadableReason ?? 'Answer sheet requires manual review',
            responses: extractedResponses ?? {},
            omrProcessingVersion,
            omrConfidence,
            omrFlags,
            fileSha256: actualSha,
            applicationId: lookup.applicationId,
            candidateId: lookup.candidateId,
            userId: lookup.userId ?? null,
            referenceNumber: lookup.referenceNumber ?? sheet.referenceNumber ?? lookup.applicationId,
            centreId: lookup.centreId ?? null,
          };
        }

        return {
          sheetId: sheet.id,
          status: 'INGEST_READY',
          responses: extractedResponses ?? {},
          omrProcessingVersion,
          omrConfidence,
          omrFlags,
          fileSha256: actualSha,
          applicationId: lookup.applicationId,
          candidateId: lookup.candidateId,
          userId: lookup.userId ?? null,
          referenceNumber: lookup.referenceNumber ?? sheet.referenceNumber ?? lookup.applicationId,
          centreId: lookup.centreId ?? null,
        };
      },
    );

    const sheetById = new Map(preCheck.sheets.map((s) => [s.id, s]));

    const txResult = await this.prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM "ScanBatch" WHERE id = ${batchId}::uuid FOR UPDATE`;

        const current = await tx.scanBatch.findUniqueOrThrow({
          where: { id: batchId },
          include: { hub: { select: { hubCode: true, hubName: true } } },
        });

        if (
          current.status === ScanBatchStatus.INGESTED ||
          current.status === ScanBatchStatus.PARTIAL_REVIEW ||
          current.status === ScanBatchStatus.COMPLETED
        ) {
          const updated = await tx.scanBatch.update({
            where: { id: batchId },
            data: {
              duplicateSubmissionCount: { increment: 1 },
              lastDuplicateAt: new Date(),
            },
            include: { hub: { select: { hubCode: true, hubName: true } } },
          });
          return {
            batch: this.toBatchDto(updated),
            duplicateCompletion: true,
            answerSheetsCreated: 0,
            scoringJobsQueued: 0,
            outboxCreated: false,
          };
        }

        const now = new Date();
        let outboxCreated = false;
        const newlyIngestedAnswerSheets: Array<{
          id: string;
          applicationId: string;
          candidateId: string;
          shiftCode: string;
        }> = [];

        const readyAppIds = Array.from(
          new Set(
            preparedSheets
              .filter((p) => p.status === 'INGEST_READY' && p.applicationId)
              .map((p) => p.applicationId!),
          ),
        );
        const existingAnswerSheets =
          readyAppIds.length > 0
            ? await tx.answerSheet.findMany({
                where: {
                  examId: current.examId,
                  applicationId: { in: readyAppIds },
                },
                select: { applicationId: true, batchId: true },
              })
            : [];
        const existingAppBatchMap = new Map(
          existingAnswerSheets.map((s) => [s.applicationId, s.batchId]),
        );

        const sheetChecksums: string[] = [];
        const answerSheetsToCreate: Prisma.AnswerSheetCreateManyInput[] = [];
        const ingestOutboxToCreate: Prisma.OutboxEventCreateManyInput[] = [];
        const sheetUpdates: Array<() => Promise<unknown>> = [];

        for (const item of preparedSheets) {
          const sheetRecord = sheetById.get(item.sheetId);
          if (sheetRecord?.actualSha256) {
            sheetChecksums.push(sheetRecord.actualSha256);
          }

          if (item.status === 'FAILED') {
            sheetUpdates.push(() =>
              tx.scanUploadSheet.update({
                where: { id: item.sheetId },
                data: {
                  ingestionStatus: ScanSheetIngestionStatus.FAILED,
                  validationError: item.errorReason,
                },
              }),
            );
            continue;
          }

          if (item.status === 'MANUAL_REVIEW') {
            sheetUpdates.push(() =>
              tx.scanUploadSheet.update({
                where: { id: item.sheetId },
                data: {
                  applicationId: item.applicationId,
                  candidateId: item.candidateId,
                  userId: item.userId,
                  referenceNumber: item.referenceNumber,
                  centreId: item.centreId,
                  ingestionStatus: ScanSheetIngestionStatus.MANUAL_REVIEW_REQUIRED,
                  manualReviewReason: item.manualReviewReason,
                  rawResponses: {
                    responses: item.responses ?? {},
                    omrProcessingVersion: item.omrProcessingVersion ?? null,
                    omrConfidence: item.omrConfidence ?? null,
                    omrFlags: item.omrFlags ?? [],
                  } as Prisma.InputJsonValue,
                },
              }),
            );
            continue;
          }

          const existingBatchForApp = existingAppBatchMap.get(item.applicationId!);
          if (existingBatchForApp) {
            sheetUpdates.push(() =>
              tx.scanUploadSheet.update({
                where: { id: item.sheetId },
                data: {
                  applicationId: item.applicationId,
                  candidateId: item.candidateId,
                  userId: item.userId,
                  referenceNumber: item.referenceNumber,
                  centreId: item.centreId,
                  ingestionStatus: ScanSheetIngestionStatus.VERIFIED,
                  validationError: `Duplicate logical answer sheet already ingested in batch ${existingBatchForApp}; skipped duplicate processing`,
                },
              }),
            );
            continue;
          }

          // Mark as claimed within this batch too so intra-batch duplicates for same appId are prevented
          existingAppBatchMap.set(item.applicationId!, current.id);

          const answerSheetId = randomUUID();
          const objectKey = sheetRecord?.objectKey ?? '';
          const bucket = sheetRecord?.bucket ?? this.storage.bucketName;

          answerSheetsToCreate.push({
            id: answerSheetId,
            examId: current.examId,
            shiftCode: current.shiftCode,
            applicationId: item.applicationId!,
            candidateId: item.candidateId!,
            userId: item.userId,
            referenceNumber: item.referenceNumber!,
            centreId: item.centreId,
            hubId: current.hubId,
            batchId: current.id,
            uploadSheetId: item.sheetId,
            bucket,
            objectKey,
            fileSha256: item.fileSha256!,
            responses: (item.responses ?? {}) as Prisma.InputJsonValue,
            omrProcessingVersion: item.omrProcessingVersion ?? null,
            omrConfidence: item.omrConfidence ?? null,
            omrFlags: (item.omrFlags ?? []) as Prisma.InputJsonValue,
            imageProcessedAt: now,
            processingStatus: AnswerSheetProcessingStatus.PENDING_SCORING,
            ingestedAt: now,
          });

          sheetUpdates.push(() =>
            tx.scanUploadSheet.update({
              where: { id: item.sheetId },
              data: {
                applicationId: item.applicationId,
                candidateId: item.candidateId,
                userId: item.userId,
                referenceNumber: item.referenceNumber,
                centreId: item.centreId,
                ingestionStatus: ScanSheetIngestionStatus.INGESTED,
                validationError: null,
                rawResponses: (item.responses ?? {}) as Prisma.InputJsonValue,
              },
            }),
          );

          const ingestOutboxId = randomUUID();
          const ingestEnvelope = createEventEnvelope<AnswerSheetIngestedV1Payload>({
            eventId: ingestOutboxId,
            eventType: EVENT_TYPES.ANSWER_SHEET_INGESTED,
            eventVersion: 'v1',
            timestamp: now.toISOString(),
            payload: {
              answerSheetId,
              uploadSheetId: item.sheetId,
              scanBatchId: current.id,
              hubId: current.hubId,
              examId: current.examId,
              shiftCode: current.shiftCode,
              applicationId: item.applicationId!,
              candidateId: item.candidateId!,
              objectKey,
              fileSha256: item.fileSha256!,
              ingestedAt: now.toISOString(),
            },
          });

          ingestOutboxToCreate.push({
            id: ingestOutboxId,
            aggregateId: answerSheetId,
            eventType: EVENT_ROUTING_KEYS.ANSWER_SHEET_INGESTED_V1,
            payload: ingestEnvelope as unknown as Prisma.InputJsonValue,
            status: OutboxStatus.PENDING,
          });
          outboxCreated = true;

          newlyIngestedAnswerSheets.push({
            id: answerSheetId,
            applicationId: item.applicationId!,
            candidateId: item.candidateId!,
            shiftCode: current.shiftCode,
          });
        }

        if (answerSheetsToCreate.length > 0) {
          await tx.answerSheet.createMany({ data: answerSheetsToCreate });
        }
        // Apply ScanUploadSheet metadata updates sequentially inside tx cleanly (chunked Promises on single pg tx could race Prisma connection, sequential on single pg pool client is safe — or bounded sequentially!)
        for (const runUpdate of sheetUpdates) {
          await runUpdate();
        }
        if (ingestOutboxToCreate.length > 0) {
          await tx.outboxEvent.createMany({ data: ingestOutboxToCreate });
        }

        const countsBatch = await this.recalcBatchCounters(tx, batchId);
        const nextStatus =
          countsBatch.manualReviewCount > 0
            ? ScanBatchStatus.PARTIAL_REVIEW
            : countsBatch.ingestedSheetCount === 0 && countsBatch.failedSheetCount > 0
              ? ScanBatchStatus.FAILED
              : ScanBatchStatus.INGESTED;

        const batchDigest = sha256Hex(Buffer.from(sheetChecksums.sort().join('|'), 'utf8'));

        const finalBatch = await tx.scanBatch.update({
          where: { id: batchId },
          data: {
            status: nextStatus,
            batchChecksumSha256: batchDigest,
            completedAt: now,
            ingestedAt: now,
          },
          include: { hub: { select: { hubCode: true, hubName: true } } },
        });

        const batchOutboxId = randomUUID();
        const batchEnvelope = createEventEnvelope<ScanBatchCompletedV1Payload>({
          eventId: batchOutboxId,
          eventType: EVENT_TYPES.SCAN_BATCH_COMPLETED,
          eventVersion: 'v1',
          timestamp: now.toISOString(),
          payload: {
            scanBatchId: finalBatch.id,
            hubId: finalBatch.hubId,
            examId: finalBatch.examId,
            shiftCode: finalBatch.shiftCode,
            expectedSheetCount: finalBatch.expectedSheetCount,
            ingestedSheetCount: finalBatch.ingestedSheetCount,
            manualReviewCount: finalBatch.manualReviewCount,
            failedSheetCount: finalBatch.failedSheetCount,
            completedAt: now.toISOString(),
          },
        });
        await tx.outboxEvent.create({
          data: {
            id: batchOutboxId,
            aggregateId: finalBatch.id,
            eventType: EVENT_ROUTING_KEYS.SCAN_BATCH_COMPLETED_V1,
            payload: batchEnvelope as unknown as Prisma.InputJsonValue,
            status: OutboxStatus.PENDING,
          },
        });
        outboxCreated = true;

        // Auto-queue background scoring jobs if a published answer key exists for this exam
        let scoringJobsQueued = 0;
        if (newlyIngestedAnswerSheets.length > 0) {
          const activeKey = await tx.answerKeyRevision.findFirst({
            where: {
              examId: current.examId,
              status: AnswerKeyRevisionStatus.PUBLISHED,
            },
            orderBy: { versionNumber: 'desc' },
            include: {
              papers: {
                where: { shiftCode: current.shiftCode },
                select: { id: true },
              },
            },
          });

          if (activeKey && activeKey.papers.length > 0) {
            const scoringBatch = await tx.scoringBatch.create({
              data: {
                examId: current.examId,
                batchType: ScoringBatchType.INITIAL,
                answerKeyRevisionId: activeKey.id,
                answerKeyVersion: activeKey.versionNumber,
                status: ScoringBatchStatus.QUEUED,
                totalJobs: newlyIngestedAnswerSheets.length,
                completedJobs: 0,
                failedJobs: 0,
                requestedAt: now,
              },
            });

            const jobsToCreate: Prisma.ScoringJobCreateManyInput[] = [];
            const jobOutboxToCreate: Prisma.OutboxEventCreateManyInput[] = [];

            for (const sheetItem of newlyIngestedAnswerSheets) {
              const jobId = randomUUID();
              jobsToCreate.push({
                id: jobId,
                batchId: scoringBatch.id,
                examId: current.examId,
                shiftCode: sheetItem.shiftCode,
                jobKind: ScoringBatchType.INITIAL,
                answerSheetId: sheetItem.id,
                applicationId: sheetItem.applicationId,
                candidateId: sheetItem.candidateId,
                answerKeyRevisionId: activeKey.id,
                answerKeyVersion: activeKey.versionNumber,
                status: ScoringJobStatus.PENDING,
              });

              const scoreOutboxId = randomUUID();
              const scoreEnv = createEventEnvelope<ScoringJobRequestedV1Payload>({
                eventId: scoreOutboxId,
                eventType: EVENT_TYPES.SCORING_REQUESTED,
                eventVersion: 'v1',
                timestamp: now.toISOString(),
                payload: {
                  jobId,
                  batchId: scoringBatch.id,
                  jobKind: 'INITIAL',
                  examId: current.examId,
                  shiftCode: sheetItem.shiftCode,
                  answerSheetId: sheetItem.id,
                  applicationId: sheetItem.applicationId,
                  candidateId: sheetItem.candidateId,
                  answerKeyRevisionId: activeKey.id,
                  answerKeyVersion: activeKey.versionNumber,
                  requestedAt: now.toISOString(),
                },
              });
              jobOutboxToCreate.push({
                id: scoreOutboxId,
                aggregateId: jobId,
                eventType: EVENT_ROUTING_KEYS.SCORING_REQUESTED_V1,
                payload: scoreEnv as unknown as Prisma.InputJsonValue,
                status: OutboxStatus.PENDING,
              });
              scoringJobsQueued += 1;
            }

            if (jobsToCreate.length > 0) {
              await tx.scoringJob.createMany({ data: jobsToCreate });
              await tx.outboxEvent.createMany({ data: jobOutboxToCreate });
            }
          }
        }

        return {
          batch: this.toBatchDto(finalBatch),
          duplicateCompletion: false,
          answerSheetsCreated: newlyIngestedAnswerSheets.length,
          scoringJobsQueued,
          outboxCreated,
        };
      },
      { timeout: 30000, maxWait: 10000 },
    );

    if (txResult.outboxCreated) {
      this.onOutboxCreated?.();
    }

    this.logger.info('Processed scanning batch completion request', {
      batchId,
      duplicateCompletion: txResult.duplicateCompletion,
      answerSheetsCreated: txResult.answerSheetsCreated,
      scoringJobsQueued: txResult.scoringJobsQueued,
    });

    return {
      batch: txResult.batch,
      duplicateCompletion: txResult.duplicateCompletion,
      message: txResult.duplicateCompletion
        ? 'Duplicate batch completion preserved original ingestion state'
        : 'Scanning batch completed and ingested',
      answerSheetsCreated: txResult.answerSheetsCreated,
      scoringJobsQueued: txResult.scoringJobsQueued,
    };
  }

  public async resolveManualReview(
    sheetId: string,
    input: {
      resolvedBy: string;
      notes?: string;
      applicationId?: string;
      referenceNumber?: string;
      responses: Record<string, string | null>;
    },
  ) {
    const sheet = await this.prisma.scanUploadSheet.findUnique({ where: { id: sheetId } });
    if (!sheet) {
      throw new NotFoundError('Upload sheet not found');
    }
    if (sheet.ingestionStatus !== ScanSheetIngestionStatus.MANUAL_REVIEW_REQUIRED) {
      throw new ConflictError(
        `Sheet is not awaiting manual review (current status: ${sheet.ingestionStatus})`,
      );
    }
    if (!sheet.objectKey || !sheet.actualSha256) {
      throw new BadRequestError('Sheet file is missing from MinIO storage');
    }

    const appId = input.applicationId ?? sheet.applicationId ?? undefined;
    const refNo = input.referenceNumber ?? sheet.referenceNumber ?? undefined;
    if (!appId && !refNo) {
      throw new BadRequestError('Provide applicationId or referenceNumber to resolve manual review');
    }

    const lookup = await this.examClient.lookupCandidateAllocation({
      applicationId: appId,
      referenceNumber: refNo,
      examId: sheet.examId,
    });
    if (!lookup.found || !lookup.applicationId || !lookup.candidateId) {
      throw new NotFoundError('Candidate allocation not found for manual review association');
    }
    if (lookup.allocationStatus !== 'ALLOCATED') {
      throw new ConflictError(`Candidate allocation status is ${lookup.allocationStatus}`);
    }
    if (lookup.shift && normalizeShiftCode(lookup.shift) !== normalizeShiftCode(sheet.shiftCode)) {
      throw new ConflictError(
        `Candidate shift "${lookup.shift}" does not match sheet shift "${sheet.shiftCode}"`,
      );
    }

    const normalizedResponses = normalizeCandidateResponsesMap(input.responses);

    const outcome = await this.prisma.$transaction(async (tx) => {
      const existingLogical = await tx.answerSheet.findUnique({
        where: {
          examId_applicationId: {
            examId: sheet.examId,
            applicationId: lookup.applicationId!,
          },
        },
      });
      if (existingLogical) {
        throw new ConflictError('An AnswerSheet for this candidate/application is already ingested');
      }

      const now = new Date();
      const answerSheet = await tx.answerSheet.create({
        data: {
          examId: sheet.examId,
          shiftCode: sheet.shiftCode,
          applicationId: lookup.applicationId!,
          candidateId: lookup.candidateId!,
          userId: lookup.userId ?? null,
          referenceNumber: lookup.referenceNumber ?? refNo ?? lookup.applicationId!,
          centreId: lookup.centreId ?? null,
          hubId: sheet.hubId,
          batchId: sheet.batchId,
          uploadSheetId: sheet.id,
          bucket: sheet.bucket ?? this.storage.bucketName,
          objectKey: sheet.objectKey!,
          fileSha256: sheet.actualSha256!,
          responses: normalizedResponses as Prisma.InputJsonValue,
          omrProcessingVersion: 'manual-review-override-v1',
          omrConfidence: 1.0,
          imageProcessedAt: now,
          processingStatus: AnswerSheetProcessingStatus.PENDING_SCORING,
          ingestedAt: now,
        },
      });

      const updatedSheet = await tx.scanUploadSheet.update({
        where: { id: sheet.id },
        data: {
          applicationId: lookup.applicationId!,
          candidateId: lookup.candidateId!,
          userId: lookup.userId ?? null,
          referenceNumber: lookup.referenceNumber ?? refNo ?? null,
          centreId: lookup.centreId ?? null,
          ingestionStatus: ScanSheetIngestionStatus.INGESTED,
          manualReviewResolvedBy: input.resolvedBy,
          manualReviewNotes: input.notes ?? null,
          rawResponses: normalizedResponses as Prisma.InputJsonValue,
        },
      });

      const countsBatch = await this.recalcBatchCounters(tx, sheet.batchId);
      if (countsBatch.manualReviewCount === 0 && countsBatch.status === ScanBatchStatus.PARTIAL_REVIEW) {
        await tx.scanBatch.update({
          where: { id: sheet.batchId },
          data: { status: ScanBatchStatus.INGESTED },
        });
      }

      const ingestOutboxId = randomUUID();
      const ingestEnvelope = createEventEnvelope<AnswerSheetIngestedV1Payload>({
        eventId: ingestOutboxId,
        eventType: EVENT_TYPES.ANSWER_SHEET_INGESTED,
        eventVersion: 'v1',
        timestamp: now.toISOString(),
        payload: {
          answerSheetId: answerSheet.id,
          uploadSheetId: sheet.id,
          scanBatchId: sheet.batchId,
          hubId: sheet.hubId,
          examId: sheet.examId,
          shiftCode: sheet.shiftCode,
          applicationId: answerSheet.applicationId,
          candidateId: answerSheet.candidateId,
          objectKey: answerSheet.objectKey,
          fileSha256: answerSheet.fileSha256,
          ingestedAt: now.toISOString(),
        },
      });

      await tx.outboxEvent.create({
        data: {
          id: ingestOutboxId,
          aggregateId: answerSheet.id,
          eventType: EVENT_ROUTING_KEYS.ANSWER_SHEET_INGESTED_V1,
          payload: ingestEnvelope as unknown as Prisma.InputJsonValue,
          status: OutboxStatus.PENDING,
        },
      });

      const activeKey = await tx.answerKeyRevision.findFirst({
        where: { examId: sheet.examId, status: AnswerKeyRevisionStatus.PUBLISHED },
        orderBy: { versionNumber: 'desc' },
        include: { papers: { where: { shiftCode: sheet.shiftCode }, select: { id: true } } },
      });

      let scoringJobId: string | null = null;
      if (activeKey && activeKey.papers.length > 0) {
        const scoringBatch = await tx.scoringBatch.create({
          data: {
            examId: sheet.examId,
            batchType: ScoringBatchType.INITIAL,
            answerKeyRevisionId: activeKey.id,
            answerKeyVersion: activeKey.versionNumber,
            status: ScoringBatchStatus.QUEUED,
            totalJobs: 1,
            requestedAt: now,
          },
        });
        const job = await tx.scoringJob.create({
          data: {
            batchId: scoringBatch.id,
            examId: sheet.examId,
            shiftCode: sheet.shiftCode,
            jobKind: ScoringBatchType.INITIAL,
            answerSheetId: answerSheet.id,
            applicationId: answerSheet.applicationId,
            candidateId: answerSheet.candidateId,
            answerKeyRevisionId: activeKey.id,
            answerKeyVersion: activeKey.versionNumber,
            status: ScoringJobStatus.PENDING,
          },
        });
        scoringJobId = job.id;

        const scoreOutboxId = randomUUID();
        const scoreEnv = createEventEnvelope<ScoringJobRequestedV1Payload>({
          eventId: scoreOutboxId,
          eventType: EVENT_TYPES.SCORING_REQUESTED,
          eventVersion: 'v1',
          timestamp: now.toISOString(),
          payload: {
            jobId: job.id,
            batchId: scoringBatch.id,
            jobKind: 'INITIAL',
            examId: sheet.examId,
            shiftCode: sheet.shiftCode,
            answerSheetId: answerSheet.id,
            applicationId: answerSheet.applicationId,
            candidateId: answerSheet.candidateId,
            answerKeyRevisionId: activeKey.id,
            answerKeyVersion: activeKey.versionNumber,
            requestedAt: now.toISOString(),
          },
        });
        await tx.outboxEvent.create({
          data: {
            id: scoreOutboxId,
            aggregateId: job.id,
            eventType: EVENT_ROUTING_KEYS.SCORING_REQUESTED_V1,
            payload: scoreEnv as unknown as Prisma.InputJsonValue,
            status: OutboxStatus.PENDING,
          },
        });
      }

      return { sheet: updatedSheet, answerSheet, scoringJobId };
    });

    this.onOutboxCreated?.();
    return outcome;
  }
}
