import type {
  EventEnvelope,
  ScoringJobRequestedV1Payload,
} from '@parikshahub/contracts';
import type { StructuredLogger } from '@parikshahub/config';
import type { MessageContext } from '@parikshahub/messaging';
import type { EvaluationWorkerApi } from './clients.js';
import { evaluateSheetResponses } from './scoring.js';
import type { WorkerSheetStorage } from './storage.js';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface ProcessScoringJobDeps {
  workerId: string;
  evalClient: EvaluationWorkerApi;
  storage: WorkerSheetStorage;
  logger: StructuredLogger;
  maxRetries: number;
  jobDelayMs?: number;
}

export async function processScoringJob(
  envelope: EventEnvelope<ScoringJobRequestedV1Payload>,
  context: MessageContext,
  deps: ProcessScoringJobDeps,
): Promise<void> {
  const { jobId, batchId, answerSheetId, answerKeyVersion, jobKind } = envelope.payload;

  const claim = await deps.evalClient.claimJob(jobId, deps.workerId, context.redelivered);

  if (claim.alreadyCompleted) {
    deps.logger.info('Scoring job already completed; skipping duplicate delivery', {
      jobId,
      batchId,
      answerSheetId,
      answerKeyVersion,
      jobKind,
    });
    return;
  }

  if (claim.exhausted || !claim.answerSheet || !claim.answerKeyPaper) {
    deps.logger.error('Scoring job cannot proceed (exhausted or missing details)', {
      jobId,
      batchId,
      answerSheetId,
      error: claim.error,
    });
    return;
  }

  try {
    if (deps.jobDelayMs && deps.jobDelayMs > 0) {
      await delay(deps.jobDelayMs);
    }

    const integrityOk = await deps.storage.verifyObjectSha256(
      claim.answerSheet.bucket,
      claim.answerSheet.objectKey,
      claim.answerSheet.fileSha256,
    );
    if (!integrityOk) {
      throw new Error(
        `MinIO answer sheet object checksum verification failed for ${claim.answerSheet.objectKey}`,
      );
    }

    const scored = evaluateSheetResponses(
      claim.answerKeyPaper.questions,
      claim.answerSheet.responses,
    );

    await deps.evalClient.completeJob(jobId, {
      workerId: deps.workerId,
      ...scored,
    });

    deps.logger.info('Completed scoring job', {
      jobId,
      batchId,
      jobKind,
      answerSheetId,
      answerKeyVersion,
      rawMarks: scored.rawMarks,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unexpected scoring error';
    const canRetry = context.retryCount < deps.maxRetries;

    await deps.evalClient
      .failJob(jobId, message, canRetry, deps.workerId)
      .catch((failErr) => {
        deps.logger.error('Failed to report scoring job failure', {
          jobId,
          error: failErr,
        });
      });

    throw err;
  }
}
