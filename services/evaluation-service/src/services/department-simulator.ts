import type { StructuredLogger } from '@parikshahub/config';
import { Prisma, ResultVersionStatus, type PrismaClient } from '../../generated/prisma/index.js';
import type {
  ApplicationJobPostSummary,
  ApplicationSummaryLookupClient,
} from '../clients.js';
import { NotFoundError } from '../errors.js';

export class DepartmentSimulatorService {
  private readonly prisma: PrismaClient;
  private readonly applicationClient?: ApplicationSummaryLookupClient;
  private readonly logger: StructuredLogger;

  constructor(options: {
    prisma: PrismaClient;
    applicationClient?: ApplicationSummaryLookupClient;
    logger: StructuredLogger;
  }) {
    this.prisma = options.prisma;
    this.applicationClient = options.applicationClient;
    this.logger = options.logger;
  }

  public async getConfig() {
    return this.prisma.departmentSimulatorState.upsert({
      where: { id: 'default' },
      update: {},
      create: { id: 'default', failNextRequests: 0 },
    });
  }

  public async updateConfig(input: { failNextRequests: number }) {
    return this.prisma.departmentSimulatorState.upsert({
      where: { id: 'default' },
      update: { failNextRequests: Math.max(0, input.failNextRequests) },
      create: {
        id: 'default',
        failNextRequests: Math.max(0, input.failNextRequests),
      },
    });
  }

  public async submitSingleRecord(input: {
    examId: string;
    resultVersion: number;
    applicationId: string;
    candidateId: string;
    referenceNumber: string;
    rawMarks: number;
    normalisedMarks: number;
    selectedJobPosts: ApplicationJobPostSummary[];
  }) {
    return this.prisma.$transaction(async (tx) => {
      const existing = await tx.departmentMeritSubmission.findUnique({
        where: {
          examId_resultVersion_applicationId: {
            examId: input.examId,
            resultVersion: input.resultVersion,
            applicationId: input.applicationId,
          },
        },
      });

      if (existing && existing.deliveryStatus === 'DELIVERED') {
        return {
          delivered: true,
          duplicateSkipped: true,
          statusCode: 200,
          submission: existing,
        };
      }

      const state = await tx.departmentSimulatorState.upsert({
        where: { id: 'default' },
        update: {},
        create: { id: 'default', failNextRequests: 0 },
      });

      const shouldFail = state.failNextRequests > 0;
      if (shouldFail) {
        await tx.departmentSimulatorState.update({
          where: { id: 'default' },
          data: { failNextRequests: state.failNextRequests - 1 },
        });
      }

      const now = new Date();
      const failureReason = shouldFail
        ? 'Simulated 503 Department endpoint temporary unavailability'
        : null;

      const submission = existing
        ? await tx.departmentMeritSubmission.update({
            where: { id: existing.id },
            data: {
              selectedJobPosts: input.selectedJobPosts as unknown as Prisma.InputJsonValue,
              rawMarks: input.rawMarks,
              normalisedMarks: input.normalisedMarks,
              deliveryStatus: shouldFail ? 'FAILED' : 'DELIVERED',
              attempts: existing.attempts + 1,
              lastError: failureReason,
              deliveredAt: shouldFail ? null : now,
            },
          })
        : await tx.departmentMeritSubmission.create({
            data: {
              examId: input.examId,
              resultVersion: input.resultVersion,
              applicationId: input.applicationId,
              candidateId: input.candidateId,
              referenceNumber: input.referenceNumber,
              rawMarks: input.rawMarks,
              normalisedMarks: input.normalisedMarks,
              selectedJobPosts: input.selectedJobPosts as unknown as Prisma.InputJsonValue,
              deliveryStatus: shouldFail ? 'FAILED' : 'DELIVERED',
              attempts: 1,
              lastError: failureReason,
              deliveredAt: shouldFail ? null : now,
            },
          });

      this.logger.info('Simulated Department merit handoff attempt', {
        examId: input.examId,
        resultVersion: input.resultVersion,
        applicationId: input.applicationId,
        deliveryStatus: submission.deliveryStatus,
        attempts: submission.attempts,
      });

      return {
        delivered: !shouldFail,
        duplicateSkipped: false,
        statusCode: shouldFail ? 503 : 200,
        submission,
      };
    });
  }

  public async handoffExamMeritList(
    examId: string,
    options: { resultVersion?: number } = {},
  ) {
    const versionRecord = options.resultVersion
      ? await this.prisma.examResultVersion.findUnique({
          where: {
            examId_resultVersion: {
              examId,
              resultVersion: options.resultVersion,
            },
          },
          include: {
            snapshots: {
              orderBy: [{ normalisedMarks: 'desc' }, { rawMarks: 'desc' }],
            },
          },
        })
      : await this.prisma.examResultVersion.findFirst({
          where: { examId, status: ResultVersionStatus.ACTIVE },
          orderBy: { resultVersion: 'desc' },
          include: {
            snapshots: {
              orderBy: [{ normalisedMarks: 'desc' }, { rawMarks: 'desc' }],
            },
          },
        });

    if (!versionRecord || versionRecord.snapshots.length === 0) {
      throw new NotFoundError(
        `No published result snapshots found for exam ${examId} to hand off`,
      );
    }

    const outcomes = [];
    for (const snap of versionRecord.snapshots) {
      let selectedJobPosts: ApplicationJobPostSummary[] = [];
      if (this.applicationClient) {
        const summary = await this.applicationClient.getApplicationSummary(snap.applicationId);
        if (summary?.selectedJobPosts) {
          selectedJobPosts = summary.selectedJobPosts;
        }
      }

      const outcome = await this.submitSingleRecord({
        examId,
        resultVersion: versionRecord.resultVersion,
        applicationId: snap.applicationId,
        candidateId: snap.candidateId,
        referenceNumber: snap.referenceNumber,
        rawMarks: snap.rawMarks,
        normalisedMarks: snap.normalisedMarks,
        selectedJobPosts,
      });
      outcomes.push(outcome);
    }

    const deliveredCount = outcomes.filter((o) => o.delivered).length;
    const failedCount = outcomes.filter((o) => !o.delivered).length;

    return {
      examId,
      resultVersion: versionRecord.resultVersion,
      totalCandidates: versionRecord.snapshots.length,
      deliveredCount,
      failedCount,
      submissions: outcomes.map((o) => o.submission),
    };
  }

  public async retryFailedSubmissions(examId?: string) {
    const failed = await this.prisma.departmentMeritSubmission.findMany({
      where: {
        deliveryStatus: 'FAILED',
        ...(examId ? { examId } : {}),
      },
      orderBy: { updatedAt: 'asc' },
    });

    const retried = [];
    for (const row of failed) {
      const posts = Array.isArray(row.selectedJobPosts)
        ? (row.selectedJobPosts as unknown as ApplicationJobPostSummary[])
        : [];
      const outcome = await this.submitSingleRecord({
        examId: row.examId,
        resultVersion: row.resultVersion,
        applicationId: row.applicationId,
        candidateId: row.candidateId,
        referenceNumber: row.referenceNumber,
        rawMarks: row.rawMarks,
        normalisedMarks: row.normalisedMarks,
        selectedJobPosts: posts,
      });
      retried.push(outcome);
    }

    return {
      retriedCount: retried.length,
      deliveredCount: retried.filter((o) => o.delivered).length,
      stillFailedCount: retried.filter((o) => !o.delivered).length,
      submissions: retried.map((o) => o.submission),
    };
  }

  public async listSubmissions(examId?: string) {
    return this.prisma.departmentMeritSubmission.findMany({
      where: examId ? { examId } : undefined,
      orderBy: [{ resultVersion: 'desc' }, { normalisedMarks: 'desc' }],
    });
  }
}
