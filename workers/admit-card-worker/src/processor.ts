import type {
  AdmitCardGenerationRequestedV1Payload,
  EventEnvelope,
} from '@parikshahub/contracts';
import type { StructuredLogger } from '@parikshahub/config';
import type { MessageContext } from '@parikshahub/messaging';
import type { ApplicationWorkerApi, ExaminationWorkerApi } from './clients.js';
import { generateAdmitCardPdf } from './pdf-generator.js';
import type { WorkerPdfStorage } from './storage.js';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface ProcessJobDeps {
  workerId: string;
  examClient: ExaminationWorkerApi;
  appClient: ApplicationWorkerApi;
  storage: WorkerPdfStorage;
  logger: StructuredLogger;
  maxRetries: number;
  jobDelayMs?: number;
}

export async function processAdmitCardGenerationJob(
  envelope: EventEnvelope<AdmitCardGenerationRequestedV1Payload>,
  context: MessageContext,
  deps: ProcessJobDeps,
): Promise<void> {
  const { jobId, batchId, applicationId } = envelope.payload;

  const claim = await deps.examClient.claimJob(jobId, deps.workerId, context.redelivered);

  if (claim.alreadyCompleted) {
    deps.logger.info('Admit card already generated; skipping duplicate delivery', {
      jobId,
      batchId,
      applicationId,
      workerId: deps.workerId,
    });
    return;
  }

  if (claim.exhausted || !claim.admitCardSpec || !claim.allocation) {
    deps.logger.error('Admit card job cannot proceed (exhausted or missing details)', {
      jobId,
      batchId,
      applicationId,
      error: claim.error,
    });
    return;
  }

  try {
    if (deps.jobDelayMs && deps.jobDelayMs > 0) {
      await delay(deps.jobDelayMs);
    }

    const candidateData = await deps.appClient.getCandidateData(applicationId);
    const photoBuffer = candidateData.photograph
      ? await deps.appClient.fetchPhotograph(applicationId)
      : null;

    const { pdfBuffer, checksumSha256 } = await generateAdmitCardPdf({
      admitCardNumber: claim.admitCardSpec.admitCardNumber,
      examTitle: candidateData.examTitle,
      examId: envelope.payload.examId,
      applicationId,
      referenceNumber: candidateData.referenceNumber ?? claim.allocation.referenceNumber,
      candidateName: candidateData.candidateName,
      dateOfBirth: candidateData.dateOfBirth,
      category: candidateData.category,
      disabilityStatus: candidateData.disabilityStatus,
      requiresScribe: candidateData.requiresScribe,
      centreCode: claim.allocation.centreCode,
      centreName: claim.allocation.centreName,
      districtName: claim.allocation.districtName,
      fullAddress: claim.allocation.fullAddress,
      examDate: claim.allocation.examDate,
      shift: claim.allocation.shift,
      qrCodePayload: claim.admitCardSpec.qrCodePayload,
      photographBuffer: photoBuffer,
    });

    await deps.storage.uploadPdf(claim.admitCardSpec.objectKey, pdfBuffer);

    await deps.examClient.completeJob(jobId, {
      workerId: deps.workerId,
      admitCardNumber: claim.admitCardSpec.admitCardNumber,
      bucket: claim.admitCardSpec.bucket,
      objectKey: claim.admitCardSpec.objectKey,
      fileName: claim.admitCardSpec.fileName,
      fileSize: pdfBuffer.length,
      checksumSha256,
      qrCodePayload: claim.admitCardSpec.qrCodePayload,
      centreId: claim.allocation.centreId,
      centreCode: claim.allocation.centreCode,
      centreName: claim.allocation.centreName,
      districtName: claim.allocation.districtName,
      fullAddress: claim.allocation.fullAddress,
      examDate: claim.allocation.examDate,
      shift: claim.allocation.shift,
    });

    deps.logger.info('Generated and persisted admit card PDF', {
      jobId,
      batchId,
      applicationId,
      admitCardNumber: claim.admitCardSpec.admitCardNumber,
      objectKey: claim.admitCardSpec.objectKey,
      fileSize: pdfBuffer.length,
      workerId: deps.workerId,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Admit card generation failed';
    const retryable = context.retryCount < deps.maxRetries;

    await deps.examClient
      .failJob(jobId, {
        error: message,
        retryable,
        workerId: deps.workerId,
      })
      .catch((failErr) => {
        deps.logger.error('Failed to report job failure to examination-service', {
          jobId,
          error: failErr,
        });
      });

    throw err;
  }
}
