import { randomUUID } from 'node:crypto';
import {
  EVENT_ROUTING_KEYS,
  EVENT_TYPES,
  createEventEnvelope,
  type AnswerKeyRevisedV1Payload,
  type NormalisationCompletedV1Payload,
  type ResultPublishedV1Payload,
  type ScoringJobRequestedV1Payload,
  type SheetScoredV1Payload,
} from '@parikshahub/contracts';
import type { StructuredLogger } from '@parikshahub/config';
import {
  AnswerKeyRevisionStatus,
  AnswerKeyType,
  AnswerSheetProcessingStatus,
  OutboxStatus,
  Prisma,
  ResultPublicationStatus,
  ResultVersionStatus,
  ScanBatchStatus,
  ScanSheetIngestionStatus,
  ScoringBatchStatus,
  ScoringBatchType,
  ScoringJobStatus,
  type PrismaClient,
} from '../../generated/prisma/index.js';
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  isPrismaUniqueViolation,
} from '../errors.js';
import {
  computeShiftAndOverallNormalisation,
  describeEvaluationDelta,
  diffAnswerKeyPapers,
  normalizeShiftCode,
  round2,
  scoreAnswerSheet,
  validateAnswerKeyPaperQuestions,
  type AnswerKeyQuestionDiff,
  type AnswerKeyQuestionRule,
  type QuestionBreakdownItem,
} from './scoring-engine.js';

export interface ShiftPaperInput {
  shiftCode: string;
  totalQuestions?: number;
  questions: Array<{
    questionNumber: number;
    correctOptions: string[];
    isDropped?: boolean;
    marksCorrect?: number;
    marksWrong?: number;
    changeReason?: string;
  }>;
}

export class EvaluationService {
  private readonly prisma: PrismaClient;
  private readonly logger: StructuredLogger;
  private readonly onOutboxCreated?: () => void;
  private readonly keyPaperDiffCache = new Map<string, AnswerKeyQuestionDiff[]>();

  constructor(options: {
    prisma: PrismaClient;
    logger: StructuredLogger;
    onOutboxCreated?: () => void;
  }) {
    this.prisma = options.prisma;
    this.logger = options.logger;
    this.onOutboxCreated = options.onOutboxCreated;
  }

  private async acquireExamLifecycleLock(
    tx: Prisma.TransactionClient,
    examId: string,
  ): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('parikshahub:exam:' || ${examId}))`;
  }

  private async syncBatchProgress(
    tx: Prisma.TransactionClient,
    batchId: string,
  ): Promise<ScoringBatchStatus> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('parikshahub:scoringbatch:' || ${batchId}))`;

    const counts = await tx.scoringJob.groupBy({
      by: ['status'],
      where: { batchId },
      _count: { _all: true },
    });

    let pending = 0;
    let processing = 0;
    let completed = 0;
    let failed = 0;

    for (const row of counts) {
      if (row.status === ScoringJobStatus.PENDING) pending = row._count._all;
      else if (row.status === ScoringJobStatus.PROCESSING) processing = row._count._all;
      else if (row.status === ScoringJobStatus.COMPLETED) completed = row._count._all;
      else if (row.status === ScoringJobStatus.FAILED) failed = row._count._all;
    }

    const totalJobs = pending + processing + completed + failed;
    const now = new Date();
    let status: ScoringBatchStatus;
    let completedAt: Date | null = null;

    if (pending === 0 && processing === 0) {
      completedAt = now;
      if (failed > 0 && completed > 0) status = ScoringBatchStatus.COMPLETED_WITH_FAILURES;
      else if (failed > 0 && completed === 0) status = ScoringBatchStatus.FAILED;
      else status = ScoringBatchStatus.COMPLETED;
    } else if (processing > 0 || completed > 0 || failed > 0) {
      status = ScoringBatchStatus.PROCESSING;
    } else {
      status = ScoringBatchStatus.QUEUED;
    }

    await tx.scoringBatch.update({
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

  public async publishProvisionalAnswerKey(input: {
    examId: string;
    changeSummary?: string;
    publishedBy?: string;
    papers: ShiftPaperInput[];
  }) {
    const validatedPapers = input.papers.map((p) => {
      const totalQ = p.totalQuestions ?? 150;
      return {
        shiftCode: normalizeShiftCode(p.shiftCode),
        totalQuestions: totalQ,
        questions: validateAnswerKeyPaperQuestions(
          totalQ,
          p.questions.map((q) => ({
            questionNumber: q.questionNumber,
            correctOptions: q.correctOptions,
            isDropped: Boolean(q.isDropped),
            marksCorrect: q.marksCorrect ?? 1.0,
            marksWrong: q.marksWrong ?? -0.25,
            changeReason: q.changeReason ?? null,
          })),
        ),
      };
    });

    const shiftSet = new Set<string>();
    for (const p of validatedPapers) {
      if (shiftSet.has(p.shiftCode)) {
        throw new BadRequestError(`Duplicate shiftCode "${p.shiftCode}" in provisional answer key`);
      }
      shiftSet.add(p.shiftCode);
    }

    const result = await this.prisma.$transaction(
      async (tx) => {
        await this.acquireExamLifecycleLock(tx, input.examId);

        const existing = await tx.answerKeyRevision.findFirst({
          where: { examId: input.examId },
        });
      if (existing) {
        throw new ConflictError(
          `Answer key v${existing.versionNumber} already exists for exam ${input.examId}; publish a revision instead`,
        );
      }

      const now = new Date();
      const revision = await tx.answerKeyRevision.create({
        data: {
          examId: input.examId,
          versionNumber: 1,
          keyType: AnswerKeyType.PROVISIONAL,
          status: AnswerKeyRevisionStatus.PUBLISHED,
          changeSummary: input.changeSummary ?? 'Provisional answer key v1 published',
          publishedBy: input.publishedBy ?? 'admin',
          publishedAt: now,
        },
      });

      for (const paperInput of validatedPapers) {
        const paper = await tx.shiftAnswerKeyPaper.create({
          data: {
            revisionId: revision.id,
            examId: input.examId,
            shiftCode: paperInput.shiftCode,
            totalQuestions: paperInput.totalQuestions,
          },
        });
        await tx.answerKeyQuestion.createMany({
          data: paperInput.questions.map((q) => ({
            paperId: paper.id,
            questionNumber: q.questionNumber,
            correctOptions: q.correctOptions as unknown as Prisma.InputJsonValue,
            isDropped: q.isDropped,
            marksCorrect: q.marksCorrect,
            marksWrong: q.marksWrong,
            changeReason: q.changeReason ?? null,
          })),
        });
      }

      await tx.evaluationAuditHistory.create({
        data: {
          examId: input.examId,
          action: 'KEY_PUBLISHED',
          answerKeyVersion: 1,
          reason: revision.changeSummary,
          details: {
            shiftCodes: validatedPapers.map((p) => p.shiftCode),
          } as Prisma.InputJsonValue,
          occurredAt: now,
        },
      });

      // Queue scoring automatically for any already-ingested answer sheets matching these shifts
      const pendingSheets = await tx.answerSheet.findMany({
        where: {
          examId: input.examId,
          shiftCode: { in: validatedPapers.map((p) => p.shiftCode) },
        },
      });

      let scoringBatchId: string | null = null;
      let jobsQueued = 0;

      if (pendingSheets.length > 0) {
        const batch = await tx.scoringBatch.create({
          data: {
            examId: input.examId,
            batchType: ScoringBatchType.INITIAL,
            answerKeyRevisionId: revision.id,
            answerKeyVersion: 1,
            status: ScoringBatchStatus.QUEUED,
            totalJobs: pendingSheets.length,
            requestedAt: now,
          },
        });
        scoringBatchId = batch.id;

        const jobsData: Prisma.ScoringJobCreateManyInput[] = [];
        const outboxData: Prisma.OutboxEventCreateManyInput[] = [];

        for (const sheet of pendingSheets) {
          const jobId = randomUUID();
          jobsData.push({
            id: jobId,
            batchId: batch.id,
            examId: input.examId,
            shiftCode: sheet.shiftCode,
            jobKind: ScoringBatchType.INITIAL,
            answerSheetId: sheet.id,
            applicationId: sheet.applicationId,
            candidateId: sheet.candidateId,
            answerKeyRevisionId: revision.id,
            answerKeyVersion: 1,
            status: ScoringJobStatus.PENDING,
          });

          const outboxId = randomUUID();
          const env = createEventEnvelope<ScoringJobRequestedV1Payload>({
            eventId: outboxId,
            eventType: EVENT_TYPES.SCORING_REQUESTED,
            eventVersion: 'v1',
            timestamp: now.toISOString(),
            payload: {
              jobId,
              batchId: batch.id,
              jobKind: 'INITIAL',
              examId: input.examId,
              shiftCode: sheet.shiftCode,
              answerSheetId: sheet.id,
              applicationId: sheet.applicationId,
              candidateId: sheet.candidateId,
              answerKeyRevisionId: revision.id,
              answerKeyVersion: 1,
              requestedAt: now.toISOString(),
            },
          });
          outboxData.push({
            id: outboxId,
            aggregateId: jobId,
            eventType: EVENT_ROUTING_KEYS.SCORING_REQUESTED_V1,
            payload: env as unknown as Prisma.InputJsonValue,
            status: OutboxStatus.PENDING,
          });
          jobsQueued += 1;
        }

        if (jobsData.length > 0) {
          await tx.scoringJob.createMany({ data: jobsData });
          await tx.outboxEvent.createMany({ data: outboxData });
        }
      }

      return { revision, scoringBatchId, jobsQueued };
    },
    { timeout: 30000, maxWait: 10000 },
    );

    if (result.jobsQueued > 0) {
      this.onOutboxCreated?.();
    }

    return result;
  }

  public async reviseAnswerKey(input: {
    examId: string;
    changeSummary: string;
    publishedBy?: string;
    papers: ShiftPaperInput[];
    autoTriggerRescoring?: boolean;
  }) {
    const result = await this.prisma.$transaction(
      async (tx) => {
        await this.acquireExamLifecycleLock(tx, input.examId);

        const prevRevision = await tx.answerKeyRevision.findFirst({
        where: { examId: input.examId, status: AnswerKeyRevisionStatus.PUBLISHED },
        orderBy: { versionNumber: 'desc' },
        include: {
          papers: {
            include: { questions: { orderBy: { questionNumber: 'asc' } } },
          },
        },
      });
      if (!prevRevision) {
        throw new NotFoundError(
          `No published answer key found for exam ${input.examId}; publish provisional v1 first`,
        );
      }

      const activeBatch = await tx.scoringBatch.findFirst({
        where: {
          examId: input.examId,
          status: { in: [ScoringBatchStatus.QUEUED, ScoringBatchStatus.PROCESSING] },
        },
      });
      if (activeBatch) {
        throw new ConflictError(
          `Cannot revise answer key while scoring/rescoring batch ${activeBatch.id} is active`,
        );
      }

      const prevPaperByShift = new Map(
        prevRevision.papers.map((p) => [normalizeShiftCode(p.shiftCode), p]),
      );

      const inputByShift = new Map<string, ShiftPaperInput>();
      for (const p of input.papers) {
        const s = normalizeShiftCode(p.shiftCode);
        if (inputByShift.has(s)) {
          throw new BadRequestError(`Duplicate shiftCode "${s}" in revision request`);
        }
        inputByShift.set(s, { ...p, shiftCode: s });
      }

      const allShifts = new Set<string>([
        ...prevPaperByShift.keys(),
        ...inputByShift.keys(),
      ]);

      const now = new Date();
      const nextVersionNumber = prevRevision.versionNumber + 1;

      // Preserve prior revision immutably
      await tx.answerKeyRevision.update({
        where: { id: prevRevision.id },
        data: { status: AnswerKeyRevisionStatus.SUPERSEDED },
      });

      const nextRevision = await tx.answerKeyRevision.create({
        data: {
          examId: input.examId,
          versionNumber: nextVersionNumber,
          keyType: AnswerKeyType.REVISED,
          status: AnswerKeyRevisionStatus.PUBLISHED,
          changeSummary: input.changeSummary,
          publishedBy: input.publishedBy ?? 'admin',
          publishedAt: now,
        },
      });

      const diffsByShift: Record<string, AnswerKeyQuestionDiff[]> = {};
      const changedShiftCodes: string[] = [];
      const nextQuestionsByShift = new Map<string, AnswerKeyQuestionRule[]>();

      for (const shiftCode of allShifts) {
        const prevPaper = prevPaperByShift.get(shiftCode);
        const shiftOverride = inputByShift.get(shiftCode);

        const prevRules: AnswerKeyQuestionRule[] = prevPaper
          ? prevPaper.questions.map((q) => ({
              questionNumber: q.questionNumber,
              correctOptions: Array.isArray(q.correctOptions)
                ? (q.correctOptions as string[])
                : [],
              isDropped: q.isDropped,
              marksCorrect: q.marksCorrect,
              marksWrong: q.marksWrong,
              changeReason: q.changeReason,
            }))
          : [];

        const totalQuestions = shiftOverride?.totalQuestions ?? prevPaper?.totalQuestions ?? 150;

        let mergedRules: AnswerKeyQuestionRule[];
        if (!shiftOverride) {
          // Carry forward untouched shift cleanly so all shifts stay on same version
          mergedRules = prevRules;
        } else if (prevRules.length > 0 && shiftOverride.questions.length < totalQuestions) {
          // Support partial question overrides merged on top of previous version
          const ruleMap = new Map(prevRules.map((q) => [q.questionNumber, q]));
          for (const upd of shiftOverride.questions) {
            const existingQ = ruleMap.get(upd.questionNumber);
            ruleMap.set(upd.questionNumber, {
              questionNumber: upd.questionNumber,
              correctOptions: upd.correctOptions,
              isDropped: Boolean(upd.isDropped),
              marksCorrect: upd.marksCorrect ?? existingQ?.marksCorrect ?? 1.0,
              marksWrong: upd.marksWrong ?? existingQ?.marksWrong ?? -0.25,
              changeReason: upd.changeReason ?? null,
            });
          }
          mergedRules = validateAnswerKeyPaperQuestions(
            totalQuestions,
            Array.from(ruleMap.values()),
          );
        } else {
          mergedRules = validateAnswerKeyPaperQuestions(
            totalQuestions,
            shiftOverride.questions.map((q) => ({
              questionNumber: q.questionNumber,
              correctOptions: q.correctOptions,
              isDropped: Boolean(q.isDropped),
              marksCorrect: q.marksCorrect ?? 1.0,
              marksWrong: q.marksWrong ?? -0.25,
              changeReason: q.changeReason ?? null,
            })),
          );
        }

        const nextPaper = await tx.shiftAnswerKeyPaper.create({
          data: {
            revisionId: nextRevision.id,
            examId: input.examId,
            shiftCode,
            totalQuestions,
            previousPaperId: prevPaper?.id ?? null,
          },
        });
        await tx.answerKeyQuestion.createMany({
          data: mergedRules.map((q) => ({
            paperId: nextPaper.id,
            questionNumber: q.questionNumber,
            correctOptions: q.correctOptions as unknown as Prisma.InputJsonValue,
            isDropped: q.isDropped,
            marksCorrect: q.marksCorrect,
            marksWrong: q.marksWrong,
            changeReason: q.changeReason ?? null,
          })),
        });

        nextQuestionsByShift.set(shiftCode, mergedRules);
        const diffs = prevPaper ? diffAnswerKeyPapers(prevRules, mergedRules) : [];
        diffsByShift[shiftCode] = diffs;
        if (diffs.length > 0 || !prevPaper) {
          changedShiftCodes.push(shiftCode);
        }
      }

      // Identify affected answer sheets + all exam sheets needing version alignment to vNext
      const allExamSheets = await tx.answerSheet.findMany({
        where: { examId: input.examId },
        orderBy: [{ shiftCode: 'asc' }, { applicationId: 'asc' }],
      });

      const prevEvaluations = await tx.candidateEvaluation.findMany({
        where: {
          examId: input.examId,
          answerKeyVersion: prevRevision.versionNumber,
        },
      });
      const prevEvalBySheetId = new Map(prevEvaluations.map((e) => [e.answerSheetId, e]));

      let affectedSheetCount = 0;
      const sheetsToRescore: typeof allExamSheets = [];

      for (const sheet of allExamSheets) {
        const nextRules = nextQuestionsByShift.get(normalizeShiftCode(sheet.shiftCode));
        if (!nextRules) continue;

        const diffs = diffsByShift[normalizeShiftCode(sheet.shiftCode)] ?? [];
        const prevEval = prevEvalBySheetId.get(sheet.id);
        const rawResponses =
          sheet.responses && typeof sheet.responses === 'object' && !Array.isArray(sheet.responses)
            ? (sheet.responses as Record<string, string>)
            : {};

        if (diffs.length > 0) {
          if (!prevEval) {
            affectedSheetCount += 1;
          } else {
            const simulated = scoreAnswerSheet(nextRules, rawResponses);
            const prevBreakdown = Array.isArray(prevEval.questionBreakdown)
              ? (prevEval.questionBreakdown as unknown as QuestionBreakdownItem[])
              : [];
            const deltaInfo = describeEvaluationDelta(
              prevBreakdown,
              simulated.questionBreakdown,
              diffs,
            );
            if (deltaInfo.changed || simulated.rawMarks !== prevEval.rawMarks) {
              affectedSheetCount += 1;
            }
          }
        }

        sheetsToRescore.push(sheet);
      }

      // Preserve already-published active results (do NOT reset PUBLISHED -> UNPUBLISHED).
      // Only cancel an un-promoted pending schedule if no active version is live yet.
      const existingPub = await tx.examResultPublication.findUnique({
        where: { examId: input.examId },
      });
      if (existingPub) {
        if (existingPub.activeResultVersion == null) {
          await tx.examResultPublication.update({
            where: { examId: input.examId },
            data: {
              status: ResultPublicationStatus.UNPUBLISHED,
              pendingResultVersion: null,
              scheduledPublishAt: null,
            },
          });
        } else {
          await tx.examResultPublication.update({
            where: { examId: input.examId },
            data: {
              pendingResultVersion: null,
              status: ResultPublicationStatus.PUBLISHED,
            },
          });
        }
      }

      await tx.evaluationAuditHistory.create({
        data: {
          examId: input.examId,
          action: 'KEY_REVISED',
          answerKeyVersion: nextVersionNumber,
          reason: input.changeSummary,
          details: {
            previousVersionNumber: prevRevision.versionNumber,
            changedShiftCodes,
            diffsByShift,
            affectedSheetCount,
          } as unknown as Prisma.InputJsonValue,
          occurredAt: now,
        },
      });

      const keyRevisedOutboxId = randomUUID();
      const keyRevisedEnv = createEventEnvelope<AnswerKeyRevisedV1Payload>({
        eventId: keyRevisedOutboxId,
        eventType: EVENT_TYPES.ANSWER_KEY_REVISED,
        eventVersion: 'v1',
        timestamp: now.toISOString(),
        payload: {
          revisionId: nextRevision.id,
          examId: input.examId,
          versionNumber: nextVersionNumber,
          previousVersionNumber: prevRevision.versionNumber,
          changedShiftCodes,
          affectedSheetCount,
          changeSummary: input.changeSummary,
          publishedAt: now.toISOString(),
        },
      });
      await tx.outboxEvent.create({
        data: {
          id: keyRevisedOutboxId,
          aggregateId: nextRevision.id,
          eventType: EVENT_ROUTING_KEYS.ANSWER_KEY_REVISED_V1,
          payload: keyRevisedEnv as unknown as Prisma.InputJsonValue,
          status: OutboxStatus.PENDING,
        },
      });

      let rescoringBatch: { id: string; totalJobs: number; status: ScoringBatchStatus } | null =
        null;

      if (input.autoTriggerRescoring !== false && sheetsToRescore.length > 0) {
        const batch = await tx.scoringBatch.create({
          data: {
            examId: input.examId,
            batchType: ScoringBatchType.RESCORING,
            answerKeyRevisionId: nextRevision.id,
            answerKeyVersion: nextVersionNumber,
            status: ScoringBatchStatus.QUEUED,
            totalJobs: sheetsToRescore.length,
            completedJobs: 0,
            failedJobs: 0,
            requestedAt: now,
          },
        });
        rescoringBatch = { id: batch.id, totalJobs: batch.totalJobs, status: batch.status };

        await tx.answerSheet.updateMany({
          where: { id: { in: sheetsToRescore.map((s) => s.id) } },
          data: { processingStatus: AnswerSheetProcessingStatus.RESCORING },
        });

        const rescoreJobsData: Prisma.ScoringJobCreateManyInput[] = [];
        const rescoreOutboxData: Prisma.OutboxEventCreateManyInput[] = [];

        for (const sheet of sheetsToRescore) {
          const jobId = randomUUID();
          rescoreJobsData.push({
            id: jobId,
            batchId: batch.id,
            examId: input.examId,
            shiftCode: sheet.shiftCode,
            jobKind: ScoringBatchType.RESCORING,
            answerSheetId: sheet.id,
            applicationId: sheet.applicationId,
            candidateId: sheet.candidateId,
            answerKeyRevisionId: nextRevision.id,
            answerKeyVersion: nextVersionNumber,
            status: ScoringJobStatus.PENDING,
          });

          const outboxId = randomUUID();
          const jobEnv = createEventEnvelope<ScoringJobRequestedV1Payload>({
            eventId: outboxId,
            eventType: EVENT_TYPES.RESCORING_REQUESTED,
            eventVersion: 'v1',
            timestamp: now.toISOString(),
            payload: {
              jobId,
              batchId: batch.id,
              jobKind: 'RESCORING',
              examId: input.examId,
              shiftCode: sheet.shiftCode,
              answerSheetId: sheet.id,
              applicationId: sheet.applicationId,
              candidateId: sheet.candidateId,
              answerKeyRevisionId: nextRevision.id,
              answerKeyVersion: nextVersionNumber,
              requestedAt: now.toISOString(),
            },
          });
          rescoreOutboxData.push({
            id: outboxId,
            aggregateId: jobId,
            eventType: EVENT_ROUTING_KEYS.RESCORING_REQUESTED_V1,
            payload: jobEnv as unknown as Prisma.InputJsonValue,
            status: OutboxStatus.PENDING,
          });
        }

        await tx.scoringJob.createMany({ data: rescoreJobsData });
        await tx.outboxEvent.createMany({ data: rescoreOutboxData });
      }

      return {
        revision: nextRevision,
        previousVersionNumber: prevRevision.versionNumber,
        changedShiftCodes,
        diffsByShift,
        affectedSheetCount,
        totalSheetsQueued: sheetsToRescore.length,
        rescoringBatch,
      };
    },
    { timeout: 30000, maxWait: 10000 },
    );

    this.onOutboxCreated?.();
    return result;
  }

  public async listAnswerKeyVersions(examId: string) {
    return this.prisma.answerKeyRevision.findMany({
      where: { examId },
      orderBy: [{ versionNumber: 'asc' }],
      include: {
        papers: {
          orderBy: [{ shiftCode: 'asc' }],
          include: {
            questions: { orderBy: [{ questionNumber: 'asc' }] },
          },
        },
      },
    });
  }

  public async triggerScoringBatch(
    examId: string,
    batchType: ScoringBatchType = ScoringBatchType.INITIAL,
  ) {
    const outcome = await this.prisma.$transaction(
      async (tx) => {
        await this.acquireExamLifecycleLock(tx, examId);

        const activeKey = await tx.answerKeyRevision.findFirst({
        where: { examId, status: AnswerKeyRevisionStatus.PUBLISHED },
        orderBy: { versionNumber: 'desc' },
        include: { papers: { select: { shiftCode: true } } },
      });
      if (!activeKey) {
        throw new BadRequestError(`No published answer key exists for exam ${examId}`);
      }

      const activeBatch = await tx.scoringBatch.findFirst({
        where: {
          examId,
          answerKeyRevisionId: activeKey.id,
          status: { in: [ScoringBatchStatus.QUEUED, ScoringBatchStatus.PROCESSING] },
        },
        orderBy: { requestedAt: 'desc' },
      });
      if (activeBatch) {
        return { batch: activeBatch, jobsCreated: 0, idempotentReplay: true };
      }

      const supportedShifts = new Set(activeKey.papers.map((p) => normalizeShiftCode(p.shiftCode)));
      const allSheets = await tx.answerSheet.findMany({
        where: { examId },
        orderBy: [{ shiftCode: 'asc' }, { applicationId: 'asc' }],
      });

      const alreadyEvaluated = await tx.candidateEvaluation.findMany({
        where: { examId, answerKeyVersion: activeKey.versionNumber },
        select: { answerSheetId: true },
      });
      const doneSet = new Set(alreadyEvaluated.map((e) => e.answerSheetId));

      const targets = allSheets.filter(
        (s) => supportedShifts.has(normalizeShiftCode(s.shiftCode)) && !doneSet.has(s.id),
      );

      if (targets.length === 0) {
        const latest = await tx.scoringBatch.findFirst({
          where: { examId, answerKeyRevisionId: activeKey.id },
          orderBy: { requestedAt: 'desc' },
        });
        if (latest) {
          return { batch: latest, jobsCreated: 0, idempotentReplay: true };
        }
        throw new BadRequestError(
          `No unscored answer sheets found for exam ${examId} under key v${activeKey.versionNumber}`,
        );
      }

      const now = new Date();
      const batch = await tx.scoringBatch.create({
        data: {
          examId,
          batchType,
          answerKeyRevisionId: activeKey.id,
          answerKeyVersion: activeKey.versionNumber,
          status: ScoringBatchStatus.QUEUED,
          totalJobs: targets.length,
          requestedAt: now,
        },
      });

      const triggerJobsData: Prisma.ScoringJobCreateManyInput[] = [];
      const triggerOutboxData: Prisma.OutboxEventCreateManyInput[] = [];

      for (const sheet of targets) {
        const jobId = randomUUID();
        triggerJobsData.push({
          id: jobId,
          batchId: batch.id,
          examId,
          shiftCode: sheet.shiftCode,
          jobKind: batchType,
          answerSheetId: sheet.id,
          applicationId: sheet.applicationId,
          candidateId: sheet.candidateId,
          answerKeyRevisionId: activeKey.id,
          answerKeyVersion: activeKey.versionNumber,
          status: ScoringJobStatus.PENDING,
        });

        const outboxId = randomUUID();
        const isRescore = batchType === ScoringBatchType.RESCORING;
        const env = createEventEnvelope<ScoringJobRequestedV1Payload>({
          eventId: outboxId,
          eventType: isRescore ? EVENT_TYPES.RESCORING_REQUESTED : EVENT_TYPES.SCORING_REQUESTED,
          eventVersion: 'v1',
          timestamp: now.toISOString(),
          payload: {
            jobId,
            batchId: batch.id,
            jobKind: isRescore ? 'RESCORING' : 'INITIAL',
            examId,
            shiftCode: sheet.shiftCode,
            answerSheetId: sheet.id,
            applicationId: sheet.applicationId,
            candidateId: sheet.candidateId,
            answerKeyRevisionId: activeKey.id,
            answerKeyVersion: activeKey.versionNumber,
            requestedAt: now.toISOString(),
          },
        });
        triggerOutboxData.push({
          id: outboxId,
          aggregateId: jobId,
          eventType: isRescore
            ? EVENT_ROUTING_KEYS.RESCORING_REQUESTED_V1
            : EVENT_ROUTING_KEYS.SCORING_REQUESTED_V1,
          payload: env as unknown as Prisma.InputJsonValue,
          status: OutboxStatus.PENDING,
        });
      }

      await tx.scoringJob.createMany({ data: triggerJobsData });
      await tx.outboxEvent.createMany({ data: triggerOutboxData });

      return { batch, jobsCreated: targets.length, idempotentReplay: false };
    },
    { timeout: 30000, maxWait: 10000 },
    );

    if (!outcome.idempotentReplay && outcome.jobsCreated > 0) {
      this.onOutboxCreated?.();
    }
    return outcome;
  }

  public async claimScoringJob(
    jobId: string,
    input: { workerId: string; redelivered?: boolean },
  ) {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "ScoringJob" WHERE id = ${jobId}::uuid FOR UPDATE`;

      const job = await tx.scoringJob.findUnique({ where: { id: jobId } });
      if (!job) {
        throw new NotFoundError(`Scoring job ${jobId} not found`);
      }

      const existingEval = await tx.candidateEvaluation.findUnique({
        where: {
          answerSheetId_answerKeyVersion: {
            answerSheetId: job.answerSheetId,
            answerKeyVersion: job.answerKeyVersion,
          },
        },
      });
      if (existingEval) {
        if (job.status !== ScoringJobStatus.COMPLETED) {
          await tx.scoringJob.update({
            where: { id: job.id },
            data: {
              status: ScoringJobStatus.COMPLETED,
              completedAt: job.completedAt ?? existingEval.evaluatedAt,
              lastError: null,
            },
          });
          await this.syncBatchProgress(tx, job.batchId);
        }
        return {
          alreadyCompleted: true as const,
          exhausted: false as const,
          evaluationId: existingEval.id,
        };
      }

      if (job.status === ScoringJobStatus.FAILED && job.attempts >= job.maxAttempts) {
        return {
          alreadyCompleted: false as const,
          exhausted: true as const,
          error: job.lastError ?? 'Maximum retry attempts exceeded',
        };
      }

      const sheet = await tx.answerSheet.findUniqueOrThrow({
        where: { id: job.answerSheetId },
      });
      const paper = await tx.shiftAnswerKeyPaper.findUnique({
        where: {
          revisionId_shiftCode: {
            revisionId: job.answerKeyRevisionId,
            shiftCode: normalizeShiftCode(job.shiftCode),
          },
        },
        include: { questions: { orderBy: { questionNumber: 'asc' } } },
      });
      if (!paper) {
        throw new BadRequestError(
          `Answer key paper not found for revision ${job.answerKeyRevisionId} shift "${job.shiftCode}"`,
        );
      }

      const now = new Date();
      await tx.scoringJob.update({
        where: { id: job.id },
        data: {
          status: ScoringJobStatus.PROCESSING,
          attempts: { increment: 1 },
          lockedByWorker: input.workerId,
          startedAt: job.startedAt ?? now,
        },
      });
      await tx.scoringBatch.updateMany({
        where: { id: job.batchId, status: ScoringBatchStatus.QUEUED },
        data: {
          status: ScoringBatchStatus.PROCESSING,
          startedAt: now,
        },
      });

      return {
        alreadyCompleted: false as const,
        exhausted: false as const,
        job: {
          id: job.id,
          batchId: job.batchId,
          jobKind: job.jobKind,
          examId: job.examId,
          shiftCode: job.shiftCode,
          answerSheetId: job.answerSheetId,
          applicationId: job.applicationId,
          candidateId: job.candidateId,
          answerKeyRevisionId: job.answerKeyRevisionId,
          answerKeyVersion: job.answerKeyVersion,
        },
        answerSheet: {
          id: sheet.id,
          bucket: sheet.bucket,
          objectKey: sheet.objectKey,
          fileSha256: sheet.fileSha256,
          responses: sheet.responses as Record<string, string>,
        },
        answerKeyPaper: {
          id: paper.id,
          totalQuestions: paper.totalQuestions,
          questions: paper.questions.map((q) => ({
            questionNumber: q.questionNumber,
            correctOptions: Array.isArray(q.correctOptions) ? (q.correctOptions as string[]) : [],
            isDropped: q.isDropped,
            marksCorrect: q.marksCorrect,
            marksWrong: q.marksWrong,
            changeReason: q.changeReason,
          })),
        },
      };
    });
  }

  public async completeScoringJob(
    jobId: string,
    input: {
      workerId: string;
      rawMarks: number;
      maxMarks: number;
      correctCount: number;
      wrongCount: number;
      blankCount: number;
      droppedAwardedCount: number;
      questionBreakdown: Array<Record<string, unknown>>;
    },
  ) {
    const result = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "ScoringJob" WHERE id = ${jobId}::uuid FOR UPDATE`;

      const job = await tx.scoringJob.findUnique({ where: { id: jobId } });
      if (!job) {
        throw new NotFoundError(`Scoring job ${jobId} not found`);
      }

      const existingEval = await tx.candidateEvaluation.findUnique({
        where: {
          answerSheetId_answerKeyVersion: {
            answerSheetId: job.answerSheetId,
            answerKeyVersion: job.answerKeyVersion,
          },
        },
      });
      if (existingEval) {
        if (job.status !== ScoringJobStatus.COMPLETED) {
          await tx.scoringJob.update({
            where: { id: job.id },
            data: {
              status: ScoringJobStatus.COMPLETED,
              completedAt: job.completedAt ?? existingEval.evaluatedAt,
              lastError: null,
            },
          });
        }
        const batchStatus = await this.syncBatchProgress(tx, job.batchId);
        return {
          alreadyCompleted: true,
          evaluation: existingEval,
          batchCompleted: batchStatus === ScoringBatchStatus.COMPLETED,
          examId: job.examId,
          outboxCreated: false,
        };
      }

      const sheet = await tx.answerSheet.findUniqueOrThrow({
        where: { id: job.answerSheetId },
      });

      const previousEval = await tx.candidateEvaluation.findFirst({
        where: {
          answerSheetId: job.answerSheetId,
          answerKeyVersion: { lt: job.answerKeyVersion },
        },
        orderBy: { answerKeyVersion: 'desc' },
      });

      const now = new Date();
      let evaluation;
      try {
        evaluation = await tx.candidateEvaluation.create({
          data: {
            examId: job.examId,
            shiftCode: job.shiftCode,
            answerSheetId: job.answerSheetId,
            applicationId: job.applicationId,
            candidateId: job.candidateId,
            userId: sheet.userId,
            referenceNumber: sheet.referenceNumber,
            answerKeyRevisionId: job.answerKeyRevisionId,
            answerKeyVersion: job.answerKeyVersion,
            jobId: job.id,
            batchId: job.batchId,
            rawMarks: round2(input.rawMarks),
            maxMarks: round2(input.maxMarks),
            correctCount: input.correctCount,
            wrongCount: input.wrongCount,
            blankCount: input.blankCount,
            droppedAwardedCount: input.droppedAwardedCount,
            questionBreakdown: input.questionBreakdown as unknown as Prisma.InputJsonValue,
            evaluatedAt: now,
          },
        });
      } catch (err) {
        if (isPrismaUniqueViolation(err)) {
          const raced = await tx.candidateEvaluation.findUniqueOrThrow({
            where: {
              answerSheetId_answerKeyVersion: {
                answerSheetId: job.answerSheetId,
                answerKeyVersion: job.answerKeyVersion,
              },
            },
          });
          await tx.scoringJob.update({
            where: { id: job.id },
            data: {
              status: ScoringJobStatus.COMPLETED,
              completedAt: raced.evaluatedAt,
              lastError: null,
            },
          });
          const batchStatus = await this.syncBatchProgress(tx, job.batchId);
          return {
            alreadyCompleted: true,
            evaluation: raced,
            batchCompleted: batchStatus === ScoringBatchStatus.COMPLETED,
            examId: job.examId,
            outboxCreated: false,
          };
        }
        throw err;
      }

      await tx.answerSheet.update({
        where: { id: sheet.id },
        data: { processingStatus: AnswerSheetProcessingStatus.SCORED },
      });

      await tx.scoringJob.update({
        where: { id: job.id },
        data: {
          status: ScoringJobStatus.COMPLETED,
          lockedByWorker: input.workerId,
          lastError: null,
          completedAt: now,
        },
      });

      let deltaReason = `Scored under answer key v${job.answerKeyVersion}`;
      if (previousEval) {
        const normShift = normalizeShiftCode(job.shiftCode);
        const diffCacheKey = `${job.examId}:${previousEval.answerKeyVersion}:${job.answerKeyRevisionId}:${normShift}`;
        let diffs = this.keyPaperDiffCache.get(diffCacheKey);
        if (!diffs) {
          const prevPaper = await tx.shiftAnswerKeyPaper.findFirst({
            where: {
              examId: job.examId,
              shiftCode: normShift,
              revision: { versionNumber: previousEval.answerKeyVersion },
            },
            include: { questions: true },
          });
          const currPaper = await tx.shiftAnswerKeyPaper.findFirst({
            where: {
              revisionId: job.answerKeyRevisionId,
              shiftCode: normShift,
            },
            include: { questions: true },
          });
          diffs =
            prevPaper && currPaper
              ? diffAnswerKeyPapers(
                  prevPaper.questions.map((q) => ({
                    questionNumber: q.questionNumber,
                    correctOptions: q.correctOptions as string[],
                    isDropped: q.isDropped,
                    marksCorrect: q.marksCorrect,
                    marksWrong: q.marksWrong,
                    changeReason: q.changeReason,
                  })),
                  currPaper.questions.map((q) => ({
                    questionNumber: q.questionNumber,
                    correctOptions: q.correctOptions as string[],
                    isDropped: q.isDropped,
                    marksCorrect: q.marksCorrect,
                    marksWrong: q.marksWrong,
                    changeReason: q.changeReason,
                  })),
                )
              : [];
          this.keyPaperDiffCache.set(diffCacheKey, diffs);
        }

        const delta = describeEvaluationDelta(
          previousEval.questionBreakdown as unknown as QuestionBreakdownItem[],
          input.questionBreakdown as unknown as QuestionBreakdownItem[],
          diffs,
        );
        deltaReason = delta.reasonSummary;
      }

      await tx.evaluationAuditHistory.create({
        data: {
          examId: job.examId,
          shiftCode: job.shiftCode,
          answerSheetId: job.answerSheetId,
          applicationId: job.applicationId,
          candidateId: job.candidateId,
          action: previousEval ? 'RESCORED' : 'INITIAL_SCORED',
          answerKeyVersion: job.answerKeyVersion,
          previousRawMarks: previousEval?.rawMarks ?? null,
          newRawMarks: evaluation.rawMarks,
          reason: deltaReason,
          occurredAt: now,
        },
      });

      const batchStatus = await this.syncBatchProgress(tx, job.batchId);

      const outboxId = randomUUID();
      const isRescore = job.jobKind === ScoringBatchType.RESCORING;
      const env = createEventEnvelope<SheetScoredV1Payload>({
        eventId: outboxId,
        eventType: isRescore ? EVENT_TYPES.SHEET_RESCORED : EVENT_TYPES.SHEET_SCORED,
        eventVersion: 'v1',
        timestamp: now.toISOString(),
        payload: {
          evaluationId: evaluation.id,
          jobId: job.id,
          batchId: job.batchId,
          jobKind: isRescore ? 'RESCORING' : 'INITIAL',
          examId: job.examId,
          shiftCode: job.shiftCode,
          answerSheetId: job.answerSheetId,
          applicationId: job.applicationId,
          candidateId: job.candidateId,
          answerKeyVersion: job.answerKeyVersion,
          rawMarks: evaluation.rawMarks,
          previousRawMarks: previousEval?.rawMarks ?? null,
          scoredAt: now.toISOString(),
        },
      });
      await tx.outboxEvent.create({
        data: {
          id: outboxId,
          aggregateId: evaluation.id,
          eventType: isRescore ? EVENT_ROUTING_KEYS.SHEET_RESCORED_V1 : EVENT_ROUTING_KEYS.SHEET_SCORED_V1,
          payload: env as unknown as Prisma.InputJsonValue,
          status: OutboxStatus.PENDING,
        },
      });

      return {
        alreadyCompleted: false,
        evaluation,
        batchCompleted: batchStatus === ScoringBatchStatus.COMPLETED,
        examId: job.examId,
        outboxCreated: true,
      };
    });

    if (result.outboxCreated) {
      this.onOutboxCreated?.();
    }

    if (result.batchCompleted) {
      // Check if all ingested sheets for this exam are scored under the latest key; if so, compute normalisation!
      await this.tryComputeNormalisationIfReady(result.examId).catch((err) => {
        this.logger.warn('Deferred normalisation after batch completion', {
          examId: result.examId,
          reason: err instanceof Error ? err.message : 'not ready',
        });
      });
    }

    return result;
  }

  public async failScoringJob(
    jobId: string,
    input: { error: string; retryable?: boolean; workerId?: string },
  ) {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "ScoringJob" WHERE id = ${jobId}::uuid FOR UPDATE`;

      const job = await tx.scoringJob.findUnique({ where: { id: jobId } });
      if (!job) {
        throw new NotFoundError(`Scoring job ${jobId} not found`);
      }

      if (job.status === ScoringJobStatus.COMPLETED) {
        return { status: ScoringJobStatus.COMPLETED, willRetry: false };
      }

      const willRetry = input.retryable !== false && job.attempts < job.maxAttempts;
      if (willRetry) {
        await tx.scoringJob.update({
          where: { id: job.id },
          data: {
            status: ScoringJobStatus.PENDING,
            lockedByWorker: null,
            lastError: input.error.slice(0, 1000),
          },
        });
        await this.syncBatchProgress(tx, job.batchId);
        return { status: ScoringJobStatus.PENDING, willRetry: true };
      }

      await tx.scoringJob.update({
        where: { id: job.id },
        data: {
          status: ScoringJobStatus.FAILED,
          lockedByWorker: input.workerId ?? job.lockedByWorker,
          lastError: input.error.slice(0, 1000),
        },
      });
      await tx.answerSheet.update({
        where: { id: job.answerSheetId },
        data: { processingStatus: AnswerSheetProcessingStatus.FAILED },
      });
      await this.syncBatchProgress(tx, job.batchId);
      return { status: ScoringJobStatus.FAILED, willRetry: false };
    });
  }

  public async recoverIncompleteJobs(options: { batchId?: string; examId?: string } = {}) {
    const recovered = await this.prisma.$transaction(async (tx) => {
      const jobs = await tx.scoringJob.findMany({
        where: {
          ...(options.batchId ? { batchId: options.batchId } : {}),
          ...(options.examId ? { examId: options.examId } : {}),
          status: { in: [ScoringJobStatus.PENDING, ScoringJobStatus.PROCESSING] },
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      });

      const now = new Date();
      let enqueuedCount = 0;

      for (const job of jobs) {
        const existingEval = await tx.candidateEvaluation.findUnique({
          where: {
            answerSheetId_answerKeyVersion: {
              answerSheetId: job.answerSheetId,
              answerKeyVersion: job.answerKeyVersion,
            },
          },
        });

        if (existingEval) {
          await tx.scoringJob.update({
            where: { id: job.id },
            data: {
              status: ScoringJobStatus.COMPLETED,
              completedAt: existingEval.evaluatedAt,
              lastError: null,
            },
          });
          await this.syncBatchProgress(tx, job.batchId);
          continue;
        }

        await tx.scoringJob.update({
          where: { id: job.id },
          data: {
            status: ScoringJobStatus.PENDING,
            lockedByWorker: null,
          },
        });

        const pendingOutbox = await tx.outboxEvent.findFirst({
          where: { aggregateId: job.id, status: OutboxStatus.PENDING },
        });

        if (!pendingOutbox) {
          const outboxId = randomUUID();
          const isRescore = job.jobKind === ScoringBatchType.RESCORING;
          const env = createEventEnvelope<ScoringJobRequestedV1Payload>({
            eventId: outboxId,
            eventType: isRescore ? EVENT_TYPES.RESCORING_REQUESTED : EVENT_TYPES.SCORING_REQUESTED,
            eventVersion: 'v1',
            timestamp: now.toISOString(),
            payload: {
              jobId: job.id,
              batchId: job.batchId,
              jobKind: isRescore ? 'RESCORING' : 'INITIAL',
              examId: job.examId,
              shiftCode: job.shiftCode,
              answerSheetId: job.answerSheetId,
              applicationId: job.applicationId,
              candidateId: job.candidateId,
              answerKeyRevisionId: job.answerKeyRevisionId,
              answerKeyVersion: job.answerKeyVersion,
              requestedAt: now.toISOString(),
            },
          });
          await tx.outboxEvent.create({
            data: {
              id: outboxId,
              aggregateId: job.id,
              eventType: isRescore
                ? EVENT_ROUTING_KEYS.RESCORING_REQUESTED_V1
                : EVENT_ROUTING_KEYS.SCORING_REQUESTED_V1,
              payload: env as unknown as Prisma.InputJsonValue,
              status: OutboxStatus.PENDING,
            },
          });
          enqueuedCount += 1;
        }
      }

      return { incompleteJobsFound: jobs.length, enqueuedCount };
    });

    if (recovered.enqueuedCount > 0) {
      this.onOutboxCreated?.();
    }
    return recovered;
  }

  private async tryComputeNormalisationIfReady(examId: string) {
    const activeBatch = await this.prisma.scoringBatch.findFirst({
      where: {
        examId,
        status: { in: [ScoringBatchStatus.QUEUED, ScoringBatchStatus.PROCESSING] },
      },
    });
    if (activeBatch) {
      return null;
    }
    return this.computeAndPersistNormalisation(examId);
  }

  public async computeAndPersistNormalisation(examId: string) {
    const outcome = await this.prisma.$transaction(
      async (tx) => {
        await this.acquireExamLifecycleLock(tx, examId);
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('parikshahub:normalisation:' || ${examId}))`;

        const activeKey = await tx.answerKeyRevision.findFirst({
          where: { examId, status: AnswerKeyRevisionStatus.PUBLISHED },
          orderBy: { versionNumber: 'desc' },
          include: { papers: { select: { shiftCode: true } } },
        });
        if (!activeKey) {
          throw new BadRequestError(`No published answer key exists for exam ${examId}`);
        }

        const incompleteBatches = await tx.scoringBatch.count({
          where: {
            examId,
            status: {
              in: [
                ScoringBatchStatus.QUEUED,
                ScoringBatchStatus.PROCESSING,
              ],
            },
          },
        });
        if (incompleteBatches > 0) {
          throw new ConflictError(
            `Cannot compute normalisation while ${incompleteBatches} scoring/rescoring batch(es) remain active`,
          );
        }

        const incompleteJobs = await tx.scoringJob.count({
          where: {
            examId,
            answerKeyRevisionId: activeKey.id,
            status: { in: [ScoringJobStatus.PENDING, ScoringJobStatus.PROCESSING] },
          },
        });
        if (incompleteJobs > 0) {
          throw new ConflictError(
            `Cannot compute normalisation while ${incompleteJobs} scoring/rescoring job(s) remain incomplete`,
          );
        }

        const evaluations = await tx.candidateEvaluation.findMany({
          where: { examId, answerKeyVersion: activeKey.versionNumber },
          orderBy: [{ shiftCode: 'asc' }, { applicationId: 'asc' }],
        });
        if (evaluations.length === 0) {
          throw new BadRequestError(
            `No evaluated answer sheets found under answer key v${activeKey.versionNumber}`,
          );
        }

        const totalSheets = await tx.answerSheet.count({ where: { examId } });
        if (evaluations.length < totalSheets) {
          throw new ConflictError(
            `Only ${evaluations.length}/${totalSheets} ingested sheets evaluated on key v${activeKey.versionNumber}; score all sheets before normalisation`,
          );
        }

        const normStats = computeShiftAndOverallNormalisation(
          evaluations.map((e) => ({
            applicationId: e.applicationId,
            shiftCode: e.shiftCode,
            rawMarks: e.rawMarks,
          })),
        );

        const lastRun = await tx.normalisationRun.findFirst({
          where: { examId },
          orderBy: { normalisationVersion: 'desc' },
        });
        const nextNormVersion = (lastRun?.normalisationVersion ?? 0) + 1;
        const now = new Date();

        const normRun = await tx.normalisationRun.create({
          data: {
            examId,
            normalisationVersion: nextNormVersion,
            answerKeyVersion: activeKey.versionNumber,
            totalCandidates: normStats.totalCandidates,
            overallMean: normStats.overallMean,
            overallStdDev: normStats.overallStdDev,
            shiftStatsJson: normStats.shiftStats as unknown as Prisma.InputJsonValue,
            createdAt: now,
          },
        });

        const existingPub = await tx.examResultPublication.findUnique({ where: { examId } });
        const lastResultVersion = await tx.examResultVersion.findFirst({
          where: { examId },
          orderBy: { resultVersion: 'desc' },
        });
        const nextResultVersion = (lastResultVersion?.resultVersion ?? 0) + 1;

        const baselineVersionNum =
          existingPub?.activeResultVersion ?? lastResultVersion?.resultVersion ?? null;
        const baselineSnapshots = baselineVersionNum
          ? await tx.candidateResultSnapshot.findMany({
              where: { examId, resultVersion: baselineVersionNum },
            })
          : [];
        const baselineByApp = new Map(baselineSnapshots.map((s) => [s.applicationId, s]));

        // Fallback comparison to CandidateResult if an exam predates snapshots
        const existingResults =
          baselineSnapshots.length === 0
            ? await tx.candidateResult.findMany({ where: { examId } })
            : [];
        const existingByApp = new Map(existingResults.map((r) => [r.applicationId, r]));

        const allAuditEntries = await tx.evaluationAuditHistory.findMany({
          where: { examId },
          orderBy: [{ occurredAt: 'asc' }],
        });
        const auditByApp = new Map<string, typeof allAuditEntries>();
        const reasonByApp = new Map<string, string>();
        for (const item of allAuditEntries) {
          if (item.applicationId) {
            const list = auditByApp.get(item.applicationId) ?? [];
            list.push(item);
            auditByApp.set(item.applicationId, list);
            if (
              item.answerKeyVersion === activeKey.versionNumber &&
              (item.action === 'INITIAL_SCORED' || item.action === 'RESCORED') &&
              item.reason
            ) {
              reasonByApp.set(item.applicationId, item.reason);
            }
          }
        }

        const resultVersionRow = await tx.examResultVersion.create({
          data: {
            examId,
            resultVersion: nextResultVersion,
            answerKeyRevisionId: activeKey.id,
            answerKeyVersion: activeKey.versionNumber,
            normalisationRunId: normRun.id,
            normalisationVersion: nextNormVersion,
            totalCandidates: normStats.totalCandidates,
            overallMean: normStats.overallMean,
            overallStdDev: normStats.overallStdDev,
            status: ResultVersionStatus.PENDING,
            createdAt: now,
          },
        });

        const snapshotRows: Prisma.CandidateResultSnapshotCreateManyInput[] = [];
        const candidateResultRows: Prisma.CandidateResultCreateManyInput[] = [];

        for (const evalRow of evaluations) {
          const prevSnap = baselineByApp.get(evalRow.applicationId);
          const prevRes = prevSnap ?? existingByApp.get(evalRow.applicationId);
          const normalisedMarks = normStats.normalisedByApplicationId[evalRow.applicationId];

          const rawChanged = prevRes ? prevRes.rawMarks !== evalRow.rawMarks : false;
          const normChanged = prevRes ? prevRes.normalisedMarks !== normalisedMarks : false;
          const marksChanged = rawChanged || normChanged;

          const baseAuditReason = reasonByApp.get(evalRow.applicationId);
          let revisionDeltaReason: string | null = prevRes?.revisionDeltaReason ?? null;

          if (prevRes) {
            if (marksChanged) {
              const parts: string[] = [];
              if (rawChanged && baseAuditReason) {
                parts.push(baseAuditReason);
              } else if (!rawChanged && activeKey.versionNumber > prevRes.answerKeyVersion) {
                parts.push(
                  'Candidate raw marks unchanged; normalised score updated after key revision across shifts',
                );
              }
              if (normChanged) {
                parts.push(
                  `Normalised score recalculated (${prevRes.normalisedMarks} -> ${normalisedMarks}) under norm v${nextNormVersion}`,
                );
              }
              revisionDeltaReason = parts.join('; ');
            } else if (activeKey.versionNumber > prevRes.answerKeyVersion) {
              revisionDeltaReason = 'Re-verified under revised answer key; marks unchanged';
            }
          }

          const candHistory = (auditByApp.get(evalRow.applicationId) ?? []).map((h) => ({
            action: h.action,
            answerKeyVersion: h.answerKeyVersion,
            normalisationVersion: h.normalisationVersion,
            previousRawMarks: h.previousRawMarks,
            newRawMarks: h.newRawMarks,
            previousNormalisedMarks: h.previousNormalisedMarks,
            newNormalisedMarks: h.newNormalisedMarks,
            reason: h.reason,
            occurredAt: h.occurredAt.toISOString(),
          }));

          snapshotRows.push({
            resultVersionId: resultVersionRow.id,
            examId,
            resultVersion: nextResultVersion,
            shiftCode: evalRow.shiftCode,
            answerSheetId: evalRow.answerSheetId,
            applicationId: evalRow.applicationId,
            candidateId: evalRow.candidateId,
            userId: evalRow.userId,
            referenceNumber: evalRow.referenceNumber,
            answerKeyRevisionId: evalRow.answerKeyRevisionId,
            answerKeyVersion: evalRow.answerKeyVersion,
            normalisationRunId: normRun.id,
            normalisationVersion: nextNormVersion,
            evaluationId: evalRow.id,
            rawMarks: evalRow.rawMarks,
            maxMarks: evalRow.maxMarks,
            correctCount: evalRow.correctCount,
            wrongCount: evalRow.wrongCount,
            blankCount: evalRow.blankCount,
            droppedAwardedCount: evalRow.droppedAwardedCount,
            normalisedMarks,
            previousRawMarks: prevRes ? prevRes.rawMarks : null,
            previousNormalisedMarks: prevRes ? prevRes.normalisedMarks : null,
            marksChanged: prevRes ? marksChanged : false,
            revisionDeltaReason,
            revisionHistory: candHistory as unknown as Prisma.InputJsonValue,
            createdAt: now,
          });

          candidateResultRows.push({
            examId,
            shiftCode: evalRow.shiftCode,
            answerSheetId: evalRow.answerSheetId,
            applicationId: evalRow.applicationId,
            candidateId: evalRow.candidateId,
            userId: evalRow.userId,
            referenceNumber: evalRow.referenceNumber,
            answerKeyRevisionId: evalRow.answerKeyRevisionId,
            answerKeyVersion: evalRow.answerKeyVersion,
            normalisationRunId: normRun.id,
            normalisationVersion: nextNormVersion,
            evaluationId: evalRow.id,
            rawMarks: evalRow.rawMarks,
            normalisedMarks,
            previousRawMarks: prevRes ? prevRes.rawMarks : null,
            previousNormalisedMarks: prevRes ? prevRes.normalisedMarks : null,
            marksChanged: prevRes ? marksChanged : false,
            revisionDeltaReason,
          });
        }

        if (snapshotRows.length > 0) {
          await tx.candidateResultSnapshot.createMany({ data: snapshotRows });
          await tx.candidateResult.deleteMany({ where: { examId } });
          await tx.candidateResult.createMany({ data: candidateResultRows });
        }

        // Record pendingResultVersion WITHOUT disturbing already-published activeResultVersion
        await tx.examResultPublication.upsert({
          where: { examId },
          update: {
            pendingResultVersion: nextResultVersion,
          },
          create: {
            examId,
            resultVersion: 0,
            activeResultVersion: null,
            pendingResultVersion: nextResultVersion,
            status: ResultPublicationStatus.UNPUBLISHED,
          },
        });

        await tx.evaluationAuditHistory.create({
          data: {
            examId,
            action: 'NORMALISATION_COMPUTED',
            answerKeyVersion: activeKey.versionNumber,
            normalisationVersion: nextNormVersion,
            reason: `Computed normalisation v${nextNormVersion} & staged result v${nextResultVersion} under key v${activeKey.versionNumber} across ${normStats.totalCandidates} sheets`,
            details: {
              resultVersion: nextResultVersion,
              overallMean: normStats.overallMean,
              overallStdDev: normStats.overallStdDev,
              shiftStats: normStats.shiftStats,
            } as unknown as Prisma.InputJsonValue,
            occurredAt: now,
          },
        });

        const outboxId = randomUUID();
        const normEnv = createEventEnvelope<NormalisationCompletedV1Payload>({
          eventId: outboxId,
          eventType: EVENT_TYPES.NORMALISATION_COMPLETED,
          eventVersion: 'v1',
          timestamp: now.toISOString(),
          payload: {
            normalisationRunId: normRun.id,
            examId,
            normalisationVersion: nextNormVersion,
            answerKeyVersion: activeKey.versionNumber,
            totalCandidates: normStats.totalCandidates,
            overallMean: normStats.overallMean,
            overallStdDev: normStats.overallStdDev,
            completedAt: now.toISOString(),
          },
        });
        await tx.outboxEvent.create({
          data: {
            id: outboxId,
            aggregateId: normRun.id,
            eventType: EVENT_ROUTING_KEYS.NORMALISATION_COMPLETED_V1,
            payload: normEnv as unknown as Prisma.InputJsonValue,
            status: OutboxStatus.PENDING,
          },
        });

        return {
          normalisationRun: normRun,
          resultVersion: nextResultVersion,
          shiftStats: normStats.shiftStats,
        };
      },
      { timeout: 30000, maxWait: 10000 },
    );

    this.onOutboxCreated?.();
    return outcome;
  }

  private async getPublicationReadinessTx(
    tx: Prisma.TransactionClient | PrismaClient,
    examId: string,
  ) {
    const [
      activeKey,
      pendingScanBatches,
      pendingManualReviewSheets,
      failedSheets,
      totalSheets,
      unscoredAnswerSheets,
      incompleteScoringBatches,
      incompleteScoringJobs,
      latestNormRun,
      totalResults,
      publication,
    ] = await Promise.all([
      tx.answerKeyRevision.findFirst({
        where: { examId, status: AnswerKeyRevisionStatus.PUBLISHED },
        orderBy: { versionNumber: 'desc' },
        include: { papers: { select: { shiftCode: true } } },
      }),
      tx.scanBatch.count({
        where: {
          examId,
          status: { in: [ScanBatchStatus.UPLOADING, ScanBatchStatus.PARTIAL_REVIEW] },
        },
      }),
      tx.scanUploadSheet.count({
        where: {
          examId,
          ingestionStatus: {
            in: [
              ScanSheetIngestionStatus.PENDING,
              ScanSheetIngestionStatus.MANUAL_REVIEW_REQUIRED,
            ],
          },
        },
      }),
      tx.scanUploadSheet.count({
        where: { examId, ingestionStatus: ScanSheetIngestionStatus.FAILED },
      }),
      tx.answerSheet.count({ where: { examId } }),
      tx.answerSheet.count({
        where: {
          examId,
          processingStatus: {
            in: [
              AnswerSheetProcessingStatus.PENDING_SCORING,
              AnswerSheetProcessingStatus.SCORING,
              AnswerSheetProcessingStatus.RESCORING,
              AnswerSheetProcessingStatus.FAILED,
            ],
          },
        },
      }),
      tx.scoringBatch.count({
        where: {
          examId,
          status: {
            in: [
              ScoringBatchStatus.QUEUED,
              ScoringBatchStatus.PROCESSING,
              ScoringBatchStatus.FAILED,
              ScoringBatchStatus.COMPLETED_WITH_FAILURES,
            ],
          },
        },
      }),
      tx.scoringJob.count({
        where: {
          examId,
          status: { in: [ScoringJobStatus.PENDING, ScoringJobStatus.PROCESSING] },
        },
      }),
      tx.normalisationRun.findFirst({
        where: { examId },
        orderBy: { normalisationVersion: 'desc' },
      }),
      tx.candidateResult.count({ where: { examId } }),
      tx.examResultPublication.findUnique({ where: { examId } }),
    ]);

    const keyShifts = activeKey
      ? activeKey.papers.map((p) => normalizeShiftCode(p.shiftCode))
      : [];
    const shiftMismatchCount =
      activeKey && keyShifts.length > 0
        ? await tx.answerSheet.count({
            where: { examId, shiftCode: { notIn: keyShifts } },
          })
        : 0;

    const evaluatedForActiveKey = activeKey
      ? await tx.candidateEvaluation.count({
          where: { examId, answerKeyVersion: activeKey.versionNumber },
        })
      : 0;

    const targetVersion =
      activeKey && latestNormRun && latestNormRun.answerKeyVersion === activeKey.versionNumber
        ? await tx.examResultVersion.findFirst({
            where: {
              examId,
              answerKeyVersion: activeKey.versionNumber,
              normalisationVersion: latestNormRun.normalisationVersion,
            },
            orderBy: { resultVersion: 'desc' },
          })
        : null;

    let snapshotCount = 0;
    let distinctSnapshotCount = 0;
    let mismatchedSnapshotCount = 0;
    if (targetVersion && activeKey && latestNormRun) {
      const [snapTotal, distinctApps, mismatchedSnaps] = await Promise.all([
        tx.candidateResultSnapshot.count({
          where: { examId, resultVersion: targetVersion.resultVersion },
        }),
        tx.candidateResultSnapshot.groupBy({
          by: ['applicationId'],
          where: { examId, resultVersion: targetVersion.resultVersion },
        }),
        tx.candidateResultSnapshot.count({
          where: {
            examId,
            resultVersion: targetVersion.resultVersion,
            OR: [
              { answerKeyVersion: { not: activeKey.versionNumber } },
              { normalisationVersion: { not: latestNormRun.normalisationVersion } },
            ],
          },
        }),
      ]);
      snapshotCount = snapTotal;
      distinctSnapshotCount = distinctApps.length;
      mismatchedSnapshotCount = mismatchedSnaps;
    }

    const blockers: string[] = [];
    if (!activeKey) blockers.push('No published answer key version');
    if (totalSheets === 0) blockers.push('No eligible ingested answer sheets found');
    if (pendingScanBatches > 0) {
      blockers.push(`${pendingScanBatches} scan batch(es) still uploading or awaiting review`);
    }
    if (pendingManualReviewSheets > 0) {
      blockers.push(`${pendingManualReviewSheets} sheet(s) pending or awaiting manual review`);
    }
    if (unscoredAnswerSheets > 0) {
      blockers.push(`${unscoredAnswerSheets} answer sheet(s) not in SCORED state`);
    }
    if (shiftMismatchCount > 0) {
      blockers.push(`${shiftMismatchCount} sheet(s) belong to shifts missing from final answer key`);
    }
    if (incompleteScoringBatches > 0) {
      blockers.push(`${incompleteScoringBatches} scoring/rescoring batch(es) incomplete or failed`);
    }
    if (incompleteScoringJobs > 0) {
      blockers.push(`${incompleteScoringJobs} scoring/rescoring job(s) still unfinished`);
    }
    if (activeKey && totalSheets > 0 && evaluatedForActiveKey !== totalSheets) {
      blockers.push(
        `Evaluated sheets (${evaluatedForActiveKey}) do not match expected sheet count (${totalSheets}) on key v${activeKey.versionNumber}`,
      );
    }
    if (!latestNormRun || (activeKey && latestNormRun.answerKeyVersion !== activeKey.versionNumber)) {
      blockers.push('Normalisation has not been computed for the latest published answer key version');
    }
    if (!targetVersion) {
      blockers.push('No immutable result snapshot version staged for current answer key & normalisation');
    } else {
      if (snapshotCount !== totalSheets || distinctSnapshotCount !== totalSheets) {
        blockers.push(
          `Snapshot count (${snapshotCount}, distinct ${distinctSnapshotCount}) does not match eligible sheet count (${totalSheets})`,
        );
      }
      if (mismatchedSnapshotCount > 0) {
        blockers.push(`${mismatchedSnapshotCount} snapshot(s) have mismatched key or normalisation version`);
      }
    }

    return {
      ready: blockers.length === 0,
      blockers,
      activeKeyVersion: activeKey?.versionNumber ?? null,
      normalisationVersion: latestNormRun?.normalisationVersion ?? null,
      targetResultVersion: targetVersion?.resultVersion ?? null,
      targetVersion,
      totalResults: totalResults > 0 ? totalResults : snapshotCount,
      failedSheetsCount: failedSheets,
      publication,
    };
  }

  public async getPublicationReadiness(examId: string) {
    const r = await this.getPublicationReadinessTx(this.prisma, examId);
    return {
      ready: r.ready,
      blockers: r.blockers,
      activeKeyVersion: r.activeKeyVersion,
      normalisationVersion: r.normalisationVersion,
      pendingResultVersion: r.publication?.pendingResultVersion ?? r.targetResultVersion,
      activeResultVersion: r.publication?.activeResultVersion ?? null,
      totalResults: r.totalResults,
      failedSheetsCount: r.failedSheetsCount,
      publication: r.publication,
    };
  }

  private async promoteResultVersionTx(
    tx: Prisma.TransactionClient,
    examId: string,
    targetVersion: {
      id: string;
      resultVersion: number;
      answerKeyVersion: number;
      normalisationVersion: number;
    },
    effectiveNow: Date,
    scheduledPublishAt: Date,
  ) {
    await tx.examResultVersion.updateMany({
      where: { examId, status: ResultVersionStatus.ACTIVE },
      data: { status: ResultVersionStatus.SUPERSEDED },
    });

    await tx.examResultVersion.update({
      where: { id: targetVersion.id },
      data: {
        status: ResultVersionStatus.ACTIVE,
        scheduledPublishAt,
        publishedAt: effectiveNow,
      },
    });

    const saved = await tx.examResultPublication.upsert({
      where: { examId },
      update: {
        resultVersion: targetVersion.resultVersion,
        activeResultVersion: targetVersion.resultVersion,
        pendingResultVersion: null,
        status: ResultPublicationStatus.PUBLISHED,
        answerKeyVersion: targetVersion.answerKeyVersion,
        normalisationVersion: targetVersion.normalisationVersion,
        scheduledPublishAt,
        publishedAt: effectiveNow,
      },
      create: {
        examId,
        resultVersion: targetVersion.resultVersion,
        activeResultVersion: targetVersion.resultVersion,
        pendingResultVersion: null,
        status: ResultPublicationStatus.PUBLISHED,
        answerKeyVersion: targetVersion.answerKeyVersion,
        normalisationVersion: targetVersion.normalisationVersion,
        scheduledPublishAt,
        publishedAt: effectiveNow,
      },
    });

    await tx.evaluationAuditHistory.create({
      data: {
        examId,
        action: 'RESULT_PUBLISHED',
        answerKeyVersion: targetVersion.answerKeyVersion,
        normalisationVersion: targetVersion.normalisationVersion,
        reason: `Atomically promoted result v${targetVersion.resultVersion} (key v${targetVersion.answerKeyVersion}, norm v${targetVersion.normalisationVersion})`,
        occurredAt: effectiveNow,
      },
    });

    const outboxId = randomUUID();
    const env = createEventEnvelope<ResultPublishedV1Payload>({
      eventId: outboxId,
      eventType: EVENT_TYPES.RESULT_PUBLISHED,
      eventVersion: 'v1',
      timestamp: effectiveNow.toISOString(),
      payload: {
        publicationId: saved.id,
        examId,
        resultVersion: targetVersion.resultVersion,
        answerKeyVersion: targetVersion.answerKeyVersion,
        normalisationVersion: targetVersion.normalisationVersion,
        publishedAt: effectiveNow.toISOString(),
      },
    });
    await tx.outboxEvent.create({
      data: {
        id: outboxId,
        aggregateId: saved.id,
        eventType: EVENT_ROUTING_KEYS.RESULT_PUBLISHED_V1,
        payload: env as unknown as Prisma.InputJsonValue,
        status: OutboxStatus.PENDING,
      },
    });

    return saved;
  }

  public async publishOrScheduleResults(
    examId: string,
    input: { publishAt?: string; nowOverride?: Date } = {},
  ) {
    const effectiveNow = input.nowOverride ?? new Date();
    const targetPublishAt = input.publishAt ? new Date(input.publishAt) : effectiveNow;
    if (Number.isNaN(targetPublishAt.getTime())) {
      throw new BadRequestError('publishAt must be a valid ISO-8601 timestamp');
    }

    const immediate = targetPublishAt.getTime() <= effectiveNow.getTime();

    const publication = await this.prisma.$transaction(
      async (tx) => {
        await this.acquireExamLifecycleLock(tx, examId);
        await tx.$queryRaw`SELECT id FROM "ExamResultPublication" WHERE "examId" = ${examId}::uuid FOR UPDATE`;

        const readiness = await this.getPublicationReadinessTx(tx, examId);
        if (!readiness.ready || !readiness.targetVersion) {
          throw new ConflictError(
            `Cannot publish results: ${readiness.blockers.join('; ')}`,
            { blockers: readiness.blockers },
          );
        }

        const targetVersion = readiness.targetVersion;

        if (immediate) {
          return this.promoteResultVersionTx(
            tx,
            examId,
            targetVersion,
            effectiveNow,
            targetPublishAt,
          );
        }

        await tx.examResultVersion.update({
          where: { id: targetVersion.id },
          data: {
            status: ResultVersionStatus.SCHEDULED,
            scheduledPublishAt: targetPublishAt,
          },
        });

        const existing = readiness.publication;
        const saved = await tx.examResultPublication.upsert({
          where: { examId },
          update: {
            pendingResultVersion: targetVersion.resultVersion,
            scheduledPublishAt: targetPublishAt,
            // Preserve PUBLISHED status if an earlier version is currently active!
            status:
              existing?.activeResultVersion != null
                ? ResultPublicationStatus.PUBLISHED
                : ResultPublicationStatus.SCHEDULED,
            ...(existing?.activeResultVersion == null
              ? {
                  answerKeyVersion: targetVersion.answerKeyVersion,
                  normalisationVersion: targetVersion.normalisationVersion,
                }
              : {}),
          },
          create: {
            examId,
            resultVersion: 0,
            activeResultVersion: null,
            pendingResultVersion: targetVersion.resultVersion,
            status: ResultPublicationStatus.SCHEDULED,
            answerKeyVersion: targetVersion.answerKeyVersion,
            normalisationVersion: targetVersion.normalisationVersion,
            scheduledPublishAt: targetPublishAt,
            publishedAt: null,
          },
        });

        await tx.evaluationAuditHistory.create({
          data: {
            examId,
            action: 'RESULT_SCHEDULED',
            answerKeyVersion: targetVersion.answerKeyVersion,
            normalisationVersion: targetVersion.normalisationVersion,
            reason: `Scheduled result v${targetVersion.resultVersion} for ${targetPublishAt.toISOString()}`,
            occurredAt: effectiveNow,
          },
        });

        return saved;
      },
      { timeout: 30000, maxWait: 10000 },
    );

    if (immediate) {
      this.onOutboxCreated?.();
    }
    return publication;
  }

  public async evaluateScheduledPublication(examId: string, currentTimeIso?: string) {
    const asOf = currentTimeIso ? new Date(currentTimeIso) : new Date();
    if (Number.isNaN(asOf.getTime())) {
      throw new BadRequestError('currentTime must be a valid ISO-8601 timestamp');
    }
    const result = await this.resolveEffectivePublicationInternal(examId, asOf, true);
    if (!result.publication) {
      throw new NotFoundError(`No publication record found for exam ${examId}`);
    }
    if (result.promoted) {
      this.onOutboxCreated?.();
    }
    return result.publication;
  }

  private async resolveEffectivePublication(examId: string, nowOverride?: Date) {
    const effectiveNow = nowOverride ?? new Date();
    const res = await this.resolveEffectivePublicationInternal(examId, effectiveNow, false);
    if (res.promoted) {
      this.onOutboxCreated?.();
    }
    return res.publication;
  }

  private async resolveEffectivePublicationInternal(
    examId: string,
    effectiveNow: Date,
    strictOnNotReady: boolean,
  ) {
    const pub = await this.prisma.examResultPublication.findUnique({ where: { examId } });
    if (!pub) return { publication: null, promoted: false };

    const dueForPromotion =
      pub.pendingResultVersion != null &&
      pub.scheduledPublishAt != null &&
      effectiveNow.getTime() >= pub.scheduledPublishAt.getTime() &&
      (pub.status === ResultPublicationStatus.SCHEDULED ||
        pub.activeResultVersion !== pub.pendingResultVersion);

    if (!dueForPromotion) {
      return { publication: pub, promoted: false };
    }

    return this.prisma.$transaction(
      async (tx) => {
        await this.acquireExamLifecycleLock(tx, examId);
        await tx.$queryRaw`SELECT id FROM "ExamResultPublication" WHERE "examId" = ${examId}::uuid FOR UPDATE`;

        const lockedPub = await tx.examResultPublication.findUnique({ where: { examId } });
        if (
          !lockedPub ||
          lockedPub.pendingResultVersion == null ||
          !lockedPub.scheduledPublishAt ||
          effectiveNow.getTime() < lockedPub.scheduledPublishAt.getTime()
        ) {
          return { publication: lockedPub, promoted: false };
        }

        const readiness = await this.getPublicationReadinessTx(tx, examId);
        if (
          !readiness.ready ||
          !readiness.targetVersion ||
          readiness.targetVersion.resultVersion !== lockedPub.pendingResultVersion
        ) {
          if (strictOnNotReady) {
            throw new ConflictError(
              `Scheduled result v${lockedPub.pendingResultVersion} is not ready for promotion: ${readiness.blockers.join('; ')}`,
              { blockers: readiness.blockers },
            );
          }
          return { publication: lockedPub, promoted: false };
        }

        const saved = await this.promoteResultVersionTx(
          tx,
          examId,
          readiness.targetVersion,
          lockedPub.scheduledPublishAt,
          lockedPub.scheduledPublishAt,
        );
        return { publication: saved, promoted: true };
      },
      { timeout: 30000, maxWait: 10000 },
    );
  }

  public async getBatchStatus(batchId: string) {
    const batch = await this.prisma.scoringBatch.findUnique({
      where: { id: batchId },
      include: {
        jobs: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] },
      },
    });
    if (!batch) {
      throw new NotFoundError('Scoring batch not found');
    }
    return { batch, jobs: batch.jobs };
  }

  public async listScoringBatches(examId: string) {
    return this.prisma.scoringBatch.findMany({
      where: { examId },
      orderBy: [{ requestedAt: 'desc' }],
    });
  }

  public async getAdminResultsOverview(examId: string) {
    const [publication, readiness, normRun, versions, results, auditHistory] = await Promise.all([
      this.resolveEffectivePublication(examId),
      this.getPublicationReadiness(examId),
      this.prisma.normalisationRun.findFirst({
        where: { examId },
        orderBy: { normalisationVersion: 'desc' },
      }),
      this.prisma.examResultVersion.findMany({
        where: { examId },
        orderBy: [{ resultVersion: 'asc' }],
      }),
      this.prisma.candidateResult.findMany({
        where: { examId },
        orderBy: [{ normalisedMarks: 'desc' }, { applicationId: 'asc' }],
      }),
      this.prisma.evaluationAuditHistory.findMany({
        where: { examId },
        orderBy: [{ occurredAt: 'desc' }],
        take: 100,
      }),
    ]);

    return {
      examId,
      publication,
      readiness,
      normalisationRun: normRun,
      resultVersions: versions,
      results,
      auditHistory,
    };
  }

  public async getCandidateResultByApplicationId(
    applicationId: string,
    caller: { userId?: string; isAdmin?: boolean; asOf?: Date },
  ) {
    const sheet = await this.prisma.answerSheet.findFirst({
      where: { applicationId },
    });
    if (!sheet) {
      throw new NotFoundError('Answer sheet or evaluation record not found for application');
    }
    if (!caller.isAdmin && (!sheet.userId || sheet.userId !== caller.userId)) {
      throw new ForbiddenError('You do not have access to this evaluation or result');
    }

    const publication = await this.resolveEffectivePublication(
      sheet.examId,
      caller.isAdmin ? caller.asOf : undefined,
    );

    if (!caller.isAdmin) {
      const activeVersionNum = publication?.activeResultVersion ?? null;
      if (activeVersionNum == null) {
        return {
          applicationId,
          examId: sheet.examId,
          shiftCode: sheet.shiftCode,
          processingStatus: sheet.processingStatus,
          published: false,
          publicationStatus: publication?.status ?? ResultPublicationStatus.UNPUBLISHED,
          scheduledPublishAt: publication?.scheduledPublishAt?.toISOString() ?? null,
          resultVersion: null,
          result: null,
          history: [],
        };
      }

      const [activeVersion, snapshot] = await Promise.all([
        this.prisma.examResultVersion.findUnique({
          where: {
            examId_resultVersion: {
              examId: sheet.examId,
              resultVersion: activeVersionNum,
            },
          },
        }),
        this.prisma.candidateResultSnapshot.findUnique({
          where: {
            examId_resultVersion_applicationId: {
              examId: sheet.examId,
              resultVersion: activeVersionNum,
              applicationId,
            },
          },
        }),
      ]);

      if (!activeVersion || !snapshot) {
        return {
          applicationId,
          examId: sheet.examId,
          shiftCode: sheet.shiftCode,
          processingStatus: sheet.processingStatus,
          published: false,
          publicationStatus: publication?.status ?? ResultPublicationStatus.UNPUBLISHED,
          scheduledPublishAt: publication?.scheduledPublishAt?.toISOString() ?? null,
          resultVersion: null,
          result: null,
          history: [],
        };
      }

      const snapshotHistory = Array.isArray(snapshot.revisionHistory)
        ? (snapshot.revisionHistory as Array<{
            action: string;
            answerKeyVersion: number | null;
            normalisationVersion: number | null;
            previousRawMarks: number | null;
            newRawMarks: number | null;
            previousNormalisedMarks: number | null;
            newNormalisedMarks: number | null;
            reason: string | null;
            occurredAt: string;
          }>)
        : [];

      return {
        applicationId,
        examId: sheet.examId,
        shiftCode: snapshot.shiftCode,
        processingStatus: AnswerSheetProcessingStatus.SCORED,
        published: true,
        publicationStatus: ResultPublicationStatus.PUBLISHED,
        scheduledPublishAt: publication?.scheduledPublishAt?.toISOString() ?? null,
        publishedAt: (activeVersion.publishedAt ?? publication?.publishedAt)?.toISOString() ?? null,
        resultVersion: activeVersion.resultVersion,
        result: {
          rawMarks: snapshot.rawMarks,
          normalisedMarks: snapshot.normalisedMarks,
          previousRawMarks: snapshot.previousRawMarks,
          previousNormalisedMarks: snapshot.previousNormalisedMarks,
          marksChanged: snapshot.marksChanged,
          revisionDeltaReason: snapshot.revisionDeltaReason,
          answerKeyVersion: snapshot.answerKeyVersion,
          normalisationVersion: snapshot.normalisationVersion,
          correctCount: snapshot.correctCount,
          wrongCount: snapshot.wrongCount,
          blankCount: snapshot.blankCount,
          droppedAwardedCount: snapshot.droppedAwardedCount,
          maxMarks: snapshot.maxMarks,
          overallMean: activeVersion.overallMean,
          overallStdDev: activeVersion.overallStdDev,
        },
        history: snapshotHistory,
      };
    }

    // Admin inspection view (may view active snapshot or latest staged result)
    const isPublished =
      Boolean(
        publication &&
          publication.activeResultVersion != null &&
          publication.status === ResultPublicationStatus.PUBLISHED,
      );

    const [resultRow, evaluationRow, normRun, history] = await Promise.all([
      this.prisma.candidateResult.findUnique({
        where: {
          examId_applicationId: {
            examId: sheet.examId,
            applicationId,
          },
        },
      }),
      this.prisma.candidateEvaluation.findFirst({
        where: { answerSheetId: sheet.id },
        orderBy: { answerKeyVersion: 'desc' },
      }),
      this.prisma.normalisationRun.findFirst({
        where: { examId: sheet.examId },
        orderBy: { normalisationVersion: 'desc' },
      }),
      this.prisma.evaluationAuditHistory.findMany({
        where: { examId: sheet.examId, applicationId },
        orderBy: [{ occurredAt: 'asc' }],
      }),
    ]);

    return {
      applicationId,
      examId: sheet.examId,
      shiftCode: sheet.shiftCode,
      processingStatus: sheet.processingStatus,
      published: isPublished,
      publicationStatus: publication?.status ?? ResultPublicationStatus.UNPUBLISHED,
      scheduledPublishAt: publication?.scheduledPublishAt?.toISOString() ?? null,
      publishedAt: publication?.publishedAt?.toISOString() ?? null,
      resultVersion: publication?.activeResultVersion ?? publication?.resultVersion ?? null,
      pendingResultVersion: publication?.pendingResultVersion ?? null,
      result: resultRow
        ? {
            rawMarks: resultRow.rawMarks,
            normalisedMarks: resultRow.normalisedMarks,
            previousRawMarks: resultRow.previousRawMarks,
            previousNormalisedMarks: resultRow.previousNormalisedMarks,
            marksChanged: resultRow.marksChanged,
            revisionDeltaReason: resultRow.revisionDeltaReason,
            answerKeyVersion: resultRow.answerKeyVersion,
            normalisationVersion: resultRow.normalisationVersion,
            correctCount: evaluationRow?.correctCount ?? null,
            wrongCount: evaluationRow?.wrongCount ?? null,
            blankCount: evaluationRow?.blankCount ?? null,
            droppedAwardedCount: evaluationRow?.droppedAwardedCount ?? null,
            maxMarks: evaluationRow?.maxMarks ?? null,
            overallMean: normRun?.overallMean ?? null,
            overallStdDev: normRun?.overallStdDev ?? null,
          }
        : null,
      history: history.map((h) => ({
        action: h.action,
        answerKeyVersion: h.answerKeyVersion,
        normalisationVersion: h.normalisationVersion,
        previousRawMarks: h.previousRawMarks,
        newRawMarks: h.newRawMarks,
        previousNormalisedMarks: h.previousNormalisedMarks,
        newNormalisedMarks: h.newNormalisedMarks,
        reason: h.reason,
        occurredAt: h.occurredAt.toISOString(),
      })),
    };
  }

  public async listMyResults(userId: string) {
    const sheets = await this.prisma.answerSheet.findMany({
      where: { userId },
      orderBy: [{ ingestedAt: 'desc' }],
    });
    const items = [];
    for (const s of sheets) {
      items.push(
        await this.getCandidateResultByApplicationId(s.applicationId, {
          userId,
          isAdmin: false,
        }),
      );
    }
    return items;
  }
}
