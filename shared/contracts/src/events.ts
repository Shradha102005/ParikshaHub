import { randomUUID } from 'node:crypto';

export const EVENT_EXCHANGE_DEFAULT = 'parikshahub.events';

export const EVENT_TYPES = {
  APPLICATION_SUBMITTED: 'ApplicationSubmitted',
  PAYMENT_INITIATED: 'PaymentInitiated',
  PAYMENT_SUCCEEDED: 'PaymentSucceeded',
  PAYMENT_FAILED: 'PaymentFailed',
  PAYMENT_WAIVED: 'PaymentWaived',
  PAYMENT_RECONCILIATION_REQUIRED: 'PaymentReconciliationRequired',
  ALLOCATION_RUN_REQUESTED: 'AllocationRunRequested',
  SEAT_ALLOCATED: 'SeatAllocated',
  SEAT_REALLOCATED: 'SeatReallocated',
  ADMIT_CARD_GENERATION_REQUESTED: 'AdmitCardGenerationRequested',
  ADMIT_CARD_REPLACEMENT_REQUESTED: 'AdmitCardReplacementRequested',
  ADMIT_CARD_GENERATED: 'AdmitCardGenerated',
  ADMIT_CARD_GENERATION_FAILED: 'AdmitCardGenerationFailed',
  CANDIDATE_PHOTO_UPDATED: 'CandidatePhotoUpdated',
  SCAN_BATCH_COMPLETED: 'ScanBatchCompleted',
  ANSWER_SHEET_INGESTED: 'AnswerSheetIngested',
  SCORING_REQUESTED: 'ScoringRequested',
  SHEET_SCORED: 'SheetScored',
  ANSWER_KEY_REVISED: 'AnswerKeyRevised',
  RESCORING_REQUESTED: 'RescoringRequested',
  SHEET_RESCORED: 'SheetRescored',
  NORMALISATION_COMPLETED: 'NormalisationCompleted',
  RESULT_PUBLISHED: 'ResultPublished',
} as const;

export const EVENT_ROUTING_KEYS = {
  APPLICATION_SUBMITTED_V1: 'ApplicationSubmitted.v1',
  PAYMENT_INITIATED_V1: 'PaymentInitiated.v1',
  PAYMENT_SUCCEEDED_V1: 'PaymentSucceeded.v1',
  PAYMENT_FAILED_V1: 'PaymentFailed.v1',
  PAYMENT_WAIVED_V1: 'PaymentWaived.v1',
  PAYMENT_RECONCILIATION_REQUIRED_V1: 'PaymentReconciliationRequired.v1',
  ALLOCATION_RUN_REQUESTED_V1: 'examination.allocation.requested.v1',
  SEAT_ALLOCATED_V1: 'examination.seat.allocated.v1',
  SEAT_REALLOCATED_V1: 'examination.seat.reallocated.v1',
  ADMIT_CARD_GENERATION_REQUESTED_V1: 'AdmitCardGenerationRequested.v1',
  ADMIT_CARD_REPLACEMENT_REQUESTED_V1: 'examination.admit-card.replacement.requested.v1',
  ADMIT_CARD_GENERATED_V1: 'AdmitCardGenerated.v1',
  ADMIT_CARD_GENERATION_FAILED_V1: 'AdmitCardGenerationFailed.v1',
  CANDIDATE_PHOTO_UPDATED_V1: 'CandidatePhotoUpdated.v1',
  SCAN_BATCH_COMPLETED_V1: 'ScanBatchCompleted.v1',
  ANSWER_SHEET_INGESTED_V1: 'AnswerSheetIngested.v1',
  SCORING_REQUESTED_V1: 'ScoringRequested.v1',
  SHEET_SCORED_V1: 'SheetScored.v1',
  ANSWER_KEY_REVISED_V1: 'AnswerKeyRevised.v1',
  RESCORING_REQUESTED_V1: 'RescoringRequested.v1',
  SHEET_RESCORED_V1: 'SheetRescored.v1',
  NORMALISATION_COMPLETED_V1: 'NormalisationCompleted.v1',
  RESULT_PUBLISHED_V1: 'ResultPublished.v1',
} as const;

export interface EventEnvelope<TPayload = unknown> {
  eventId: string;
  eventType: string;
  eventVersion: string;
  timestamp: string;
  correlationId: string;
  payload: TPayload;
}

export interface ApplicationDistrictPreferencePayload {
  districtId: string;
  districtName?: string;
  preferenceRank: number;
}

export interface ApplicationJobPostSelectionPayload {
  jobPostId: string;
  postCode: string;
  postName: string;
  departmentName: string;
  preferenceOrder: number;
}

export interface ApplicationSubmittedV1Payload {
  applicationId: string;
  candidateId: string;
  userId?: string;
  examId: string;
  referenceNumber?: string;
  submittedAt: string;
  isTestData?: boolean;
  disabilityStatus?: boolean;
  requiresScribe?: boolean;
  districtPreferences?: ApplicationDistrictPreferencePayload[];
  selectedJobPosts?: ApplicationJobPostSelectionPayload[];
}

export interface AllocationRunRequestedV1Payload {
  examId: string;
  triggeredBy: 'DEADLINE_SCHEDULER' | 'MANUAL_RECOVERY';
  deadlineAt: string | null;
  requestedAt: string;
}

export interface SeatAllocationNotificationV1Payload {
  examId: string;
  applicationId: string;
  candidateId: string;
  userId?: string | null;
  centreId: string;
  centreCode: string;
  centreName: string;
  examDate?: string | null;
  shift?: string | null;
  reallocated: boolean;
  reason?: string | null;
  allocatedAt: string;
}

export interface CandidatePhotoUpdatedV1Payload {
  applicationId: string;
  candidateId: string;
  userId?: string | null;
  examId: string;
  objectKey: string;
  updatedAt: string;
}

export interface PaymentEventV1Payload {
  paymentId: string;
  applicationId: string;
  candidateId: string;
  amount: number;
  currency: string;
  status: string;
  gatewayOrderId: string;
  gatewayPaymentId?: string | null;
  reason?: string | null;
  occurredAt: string;
}

export interface AdmitCardGenerationRequestedV1Payload {
  jobId: string;
  batchId: string;
  examId: string;
  applicationId: string;
  candidateId: string;
  userId?: string | null;
  requestedAt: string;
}

export interface AdmitCardGeneratedV1Payload {
  admitCardId: string;
  admitCardNumber: string;
  jobId: string;
  batchId: string;
  examId: string;
  applicationId: string;
  candidateId: string;
  objectKey: string;
  generatedAt: string;
}

export interface AdmitCardGenerationFailedV1Payload {
  jobId: string;
  batchId: string;
  examId: string;
  applicationId: string;
  candidateId: string;
  attempt: number;
  error: string;
  failedAt: string;
}

export interface ScanBatchCompletedV1Payload {
  scanBatchId: string;
  hubId: string;
  examId: string;
  shiftCode: string;
  expectedSheetCount: number;
  ingestedSheetCount: number;
  manualReviewCount: number;
  failedSheetCount: number;
  completedAt: string;
}

export interface AnswerSheetIngestedV1Payload {
  answerSheetId: string;
  uploadSheetId: string;
  scanBatchId: string;
  hubId: string;
  examId: string;
  shiftCode: string;
  applicationId: string;
  candidateId: string;
  objectKey: string;
  fileSha256: string;
  ingestedAt: string;
}

export interface ScoringJobRequestedV1Payload {
  jobId: string;
  batchId: string;
  jobKind: 'INITIAL' | 'RESCORING';
  examId: string;
  shiftCode: string;
  answerSheetId: string;
  applicationId: string;
  candidateId: string;
  answerKeyRevisionId: string;
  answerKeyVersion: number;
  requestedAt: string;
}

export interface SheetScoredV1Payload {
  evaluationId: string;
  jobId: string;
  batchId: string;
  jobKind: 'INITIAL' | 'RESCORING';
  examId: string;
  shiftCode: string;
  answerSheetId: string;
  applicationId: string;
  candidateId: string;
  answerKeyVersion: number;
  rawMarks: number;
  previousRawMarks?: number | null;
  scoredAt: string;
}

export interface AnswerKeyRevisedV1Payload {
  revisionId: string;
  examId: string;
  versionNumber: number;
  previousVersionNumber: number;
  changedShiftCodes: string[];
  affectedSheetCount: number;
  changeSummary?: string | null;
  publishedAt: string;
}

export interface NormalisationCompletedV1Payload {
  normalisationRunId: string;
  examId: string;
  normalisationVersion: number;
  answerKeyVersion: number;
  totalCandidates: number;
  overallMean: number;
  overallStdDev: number;
  completedAt: string;
}

export interface ResultPublishedV1Payload {
  publicationId: string;
  examId: string;
  resultVersion: number;
  answerKeyVersion: number;
  normalisationVersion: number;
  publishedAt: string;
}

export class EventValidationError extends Error {
  public readonly details: string[];

  constructor(message: string, details: string[] = []) {
    super(message);
    this.name = 'EventValidationError';
    this.details = details;
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidIsoTimestamp(value: string): boolean {
  const parsed = Date.parse(value);
  return !Number.isNaN(parsed) && value.includes('T');
}

export function validateEventEnvelope<TPayload = unknown>(
  input: unknown,
): EventEnvelope<TPayload> {
  if (!isPlainObject(input)) {
    throw new EventValidationError('Event envelope must be a JSON object', [
      'envelope must be an object',
    ]);
  }

  const errors: string[] = [];

  if (!isNonEmptyString(input.eventId)) {
    errors.push('eventId must be a non-empty string');
  }

  if (!isNonEmptyString(input.eventType)) {
    errors.push('eventType must be a non-empty string');
  }

  if (!isNonEmptyString(input.eventVersion)) {
    errors.push('eventVersion must be a non-empty string (e.g. "v1")');
  }

  if (!isNonEmptyString(input.timestamp) || !isValidIsoTimestamp(input.timestamp)) {
    errors.push('timestamp must be a valid ISO-8601 string');
  }

  if (!isNonEmptyString(input.correlationId)) {
    errors.push('correlationId must be a non-empty string');
  }

  if (input.payload === undefined || input.payload === null || !isPlainObject(input.payload)) {
    errors.push('payload must be a non-null object');
  }

  if (errors.length > 0) {
    throw new EventValidationError(
      `Invalid event envelope: ${errors.join('; ')}`,
      errors,
    );
  }

  return {
    eventId: input.eventId as string,
    eventType: input.eventType as string,
    eventVersion: input.eventVersion as string,
    timestamp: input.timestamp as string,
    correlationId: input.correlationId as string,
    payload: input.payload as TPayload,
  };
}

export function validateApplicationSubmittedV1Payload(
  input: unknown,
): ApplicationSubmittedV1Payload {
  if (!isPlainObject(input)) {
    throw new EventValidationError('ApplicationSubmitted.v1 payload must be an object');
  }

  const errors: string[] = [];
  if (!isNonEmptyString(input.applicationId)) {
    errors.push('payload.applicationId must be a non-empty string');
  }
  if (!isNonEmptyString(input.candidateId)) {
    errors.push('payload.candidateId must be a non-empty string');
  }
  if (!isNonEmptyString(input.examId)) {
    errors.push('payload.examId must be a non-empty string');
  }
  if (!isNonEmptyString(input.submittedAt) || !isValidIsoTimestamp(input.submittedAt)) {
    errors.push('payload.submittedAt must be a valid ISO-8601 string');
  }

  if (input.userId !== undefined && !isNonEmptyString(input.userId)) {
    errors.push('payload.userId must be a non-empty string when provided');
  }
  if (input.referenceNumber !== undefined && !isNonEmptyString(input.referenceNumber)) {
    errors.push('payload.referenceNumber must be a non-empty string when provided');
  }
  if (input.isTestData !== undefined && typeof input.isTestData !== 'boolean') {
    errors.push('payload.isTestData must be a boolean when provided');
  }
  if (input.disabilityStatus !== undefined && typeof input.disabilityStatus !== 'boolean') {
    errors.push('payload.disabilityStatus must be a boolean when provided');
  }
  if (input.requiresScribe !== undefined && typeof input.requiresScribe !== 'boolean') {
    errors.push('payload.requiresScribe must be a boolean when provided');
  }

  let parsedPreferences: ApplicationDistrictPreferencePayload[] | undefined;
  if (input.districtPreferences !== undefined) {
    if (!Array.isArray(input.districtPreferences)) {
      errors.push('payload.districtPreferences must be an array when provided');
    } else {
      parsedPreferences = [];
      for (const item of input.districtPreferences) {
        if (!isPlainObject(item) || !isNonEmptyString(item.districtId) || typeof item.preferenceRank !== 'number') {
          errors.push('each districtPreference must have districtId and numeric preferenceRank');
          break;
        }
        parsedPreferences.push({
          districtId: item.districtId,
          ...(isNonEmptyString(item.districtName) ? { districtName: item.districtName } : {}),
          preferenceRank: item.preferenceRank,
        });
      }
    }
  }

  let parsedJobPosts: ApplicationJobPostSelectionPayload[] | undefined;
  if (input.selectedJobPosts !== undefined) {
    if (!Array.isArray(input.selectedJobPosts)) {
      errors.push('payload.selectedJobPosts must be an array when provided');
    } else {
      parsedJobPosts = [];
      for (const item of input.selectedJobPosts) {
        if (!isPlainObject(item) || !isNonEmptyString(item.jobPostId) || !isNonEmptyString(item.postCode)) {
          errors.push('each selectedJobPost must include jobPostId and postCode');
          break;
        }
        parsedJobPosts.push({
          jobPostId: item.jobPostId,
          postCode: item.postCode,
          postName: isNonEmptyString(item.postName) ? item.postName : item.postCode,
          departmentName: isNonEmptyString(item.departmentName) ? item.departmentName : 'General',
          preferenceOrder: typeof item.preferenceOrder === 'number' ? item.preferenceOrder : 1,
        });
      }
    }
  }

  if (errors.length > 0) {
    throw new EventValidationError(
      `Invalid ApplicationSubmitted.v1 payload: ${errors.join('; ')}`,
      errors,
    );
  }

  return {
    applicationId: input.applicationId as string,
    candidateId: input.candidateId as string,
    ...(isNonEmptyString(input.userId) ? { userId: input.userId } : {}),
    examId: input.examId as string,
    ...(isNonEmptyString(input.referenceNumber)
      ? { referenceNumber: input.referenceNumber }
      : {}),
    submittedAt: input.submittedAt as string,
    ...(typeof input.isTestData === 'boolean' ? { isTestData: input.isTestData } : {}),
    ...(typeof input.disabilityStatus === 'boolean'
      ? { disabilityStatus: input.disabilityStatus }
      : {}),
    ...(typeof input.requiresScribe === 'boolean' ? { requiresScribe: input.requiresScribe } : {}),
    ...(parsedPreferences ? { districtPreferences: parsedPreferences } : {}),
    ...(parsedJobPosts ? { selectedJobPosts: parsedJobPosts } : {}),
  };
}

export function validateAllocationRunRequestedV1Payload(
  input: unknown,
): AllocationRunRequestedV1Payload {
  if (!isPlainObject(input)) {
    throw new EventValidationError('AllocationRunRequested.v1 payload must be an object');
  }
  const errors: string[] = [];
  if (!isNonEmptyString(input.examId)) errors.push('payload.examId must be a non-empty string');
  if (input.triggeredBy !== 'DEADLINE_SCHEDULER' && input.triggeredBy !== 'MANUAL_RECOVERY') {
    errors.push('payload.triggeredBy must be DEADLINE_SCHEDULER or MANUAL_RECOVERY');
  }
  if (!isNonEmptyString(input.requestedAt) || !isValidIsoTimestamp(input.requestedAt)) {
    errors.push('payload.requestedAt must be a valid ISO-8601 string');
  }
  if (errors.length > 0) {
    throw new EventValidationError(
      `Invalid AllocationRunRequested.v1 payload: ${errors.join('; ')}`,
      errors,
    );
  }
  return {
    examId: input.examId as string,
    triggeredBy: input.triggeredBy as 'DEADLINE_SCHEDULER' | 'MANUAL_RECOVERY',
    deadlineAt: typeof input.deadlineAt === 'string' ? input.deadlineAt : null,
    requestedAt: input.requestedAt as string,
  };
}

export function validateCandidatePhotoUpdatedV1Payload(
  input: unknown,
): CandidatePhotoUpdatedV1Payload {
  if (!isPlainObject(input)) {
    throw new EventValidationError('CandidatePhotoUpdated.v1 payload must be an object');
  }
  const errors: string[] = [];
  if (!isNonEmptyString(input.applicationId)) errors.push('payload.applicationId required');
  if (!isNonEmptyString(input.candidateId)) errors.push('payload.candidateId required');
  if (!isNonEmptyString(input.examId)) errors.push('payload.examId required');
  if (!isNonEmptyString(input.objectKey)) errors.push('payload.objectKey required');
  if (!isNonEmptyString(input.updatedAt) || !isValidIsoTimestamp(input.updatedAt)) {
    errors.push('payload.updatedAt must be ISO-8601');
  }
  if (errors.length > 0) {
    throw new EventValidationError(
      `Invalid CandidatePhotoUpdated.v1 payload: ${errors.join('; ')}`,
      errors,
    );
  }
  return {
    applicationId: input.applicationId as string,
    candidateId: input.candidateId as string,
    ...(input.userId !== undefined ? { userId: input.userId as string | null } : {}),
    examId: input.examId as string,
    objectKey: input.objectKey as string,
    updatedAt: input.updatedAt as string,
  };
}

export function validatePaymentEventV1Payload(input: unknown): PaymentEventV1Payload {
  if (!isPlainObject(input)) {
    throw new EventValidationError('PaymentEvent.v1 payload must be an object');
  }

  const errors: string[] = [];
  if (!isNonEmptyString(input.paymentId)) {
    errors.push('payload.paymentId must be a non-empty string');
  }
  if (!isNonEmptyString(input.applicationId)) {
    errors.push('payload.applicationId must be a non-empty string');
  }
  if (!isNonEmptyString(input.candidateId)) {
    errors.push('payload.candidateId must be a non-empty string');
  }
  if (typeof input.amount !== 'number' || !Number.isFinite(input.amount) || input.amount < 0) {
    errors.push('payload.amount must be a non-negative number');
  }
  if (!isNonEmptyString(input.currency)) {
    errors.push('payload.currency must be a non-empty string');
  }
  if (!isNonEmptyString(input.status)) {
    errors.push('payload.status must be a non-empty string');
  }
  if (!isNonEmptyString(input.gatewayOrderId)) {
    errors.push('payload.gatewayOrderId must be a non-empty string');
  }
  if (!isNonEmptyString(input.occurredAt) || !isValidIsoTimestamp(input.occurredAt)) {
    errors.push('payload.occurredAt must be a valid ISO-8601 string');
  }

  if (errors.length > 0) {
    throw new EventValidationError(
      `Invalid PaymentEvent.v1 payload: ${errors.join('; ')}`,
      errors,
    );
  }

  return {
    paymentId: input.paymentId as string,
    applicationId: input.applicationId as string,
    candidateId: input.candidateId as string,
    amount: input.amount as number,
    currency: input.currency as string,
    status: input.status as string,
    gatewayOrderId: input.gatewayOrderId as string,
    ...(input.gatewayPaymentId !== undefined
      ? { gatewayPaymentId: input.gatewayPaymentId as string | null }
      : {}),
    ...(input.reason !== undefined ? { reason: input.reason as string | null } : {}),
    occurredAt: input.occurredAt as string,
  };
}

export function validateAdmitCardGenerationRequestedV1Payload(
  input: unknown,
): AdmitCardGenerationRequestedV1Payload {
  if (!isPlainObject(input)) {
    throw new EventValidationError('AdmitCardGenerationRequested.v1 payload must be an object');
  }

  const errors: string[] = [];
  if (!isNonEmptyString(input.jobId)) errors.push('payload.jobId must be a non-empty string');
  if (!isNonEmptyString(input.batchId)) errors.push('payload.batchId must be a non-empty string');
  if (!isNonEmptyString(input.examId)) errors.push('payload.examId must be a non-empty string');
  if (!isNonEmptyString(input.applicationId)) {
    errors.push('payload.applicationId must be a non-empty string');
  }
  if (!isNonEmptyString(input.candidateId)) {
    errors.push('payload.candidateId must be a non-empty string');
  }
  if (!isNonEmptyString(input.requestedAt) || !isValidIsoTimestamp(input.requestedAt)) {
    errors.push('payload.requestedAt must be a valid ISO-8601 string');
  }

  if (errors.length > 0) {
    throw new EventValidationError(
      `Invalid AdmitCardGenerationRequested.v1 payload: ${errors.join('; ')}`,
      errors,
    );
  }

  return {
    jobId: input.jobId as string,
    batchId: input.batchId as string,
    examId: input.examId as string,
    applicationId: input.applicationId as string,
    candidateId: input.candidateId as string,
    ...(input.userId !== undefined ? { userId: input.userId as string | null } : {}),
    requestedAt: input.requestedAt as string,
  };
}

export function validateScoringJobRequestedV1Payload(
  input: unknown,
): ScoringJobRequestedV1Payload {
  if (!isPlainObject(input)) {
    throw new EventValidationError('Scoring/Rescoring job payload must be an object');
  }

  const errors: string[] = [];
  if (!isNonEmptyString(input.jobId)) errors.push('payload.jobId must be a non-empty string');
  if (!isNonEmptyString(input.batchId)) errors.push('payload.batchId must be a non-empty string');
  if (input.jobKind !== 'INITIAL' && input.jobKind !== 'RESCORING') {
    errors.push('payload.jobKind must be INITIAL or RESCORING');
  }
  if (!isNonEmptyString(input.examId)) errors.push('payload.examId must be a non-empty string');
  if (!isNonEmptyString(input.shiftCode)) {
    errors.push('payload.shiftCode must be a non-empty string');
  }
  if (!isNonEmptyString(input.answerSheetId)) {
    errors.push('payload.answerSheetId must be a non-empty string');
  }
  if (!isNonEmptyString(input.applicationId)) {
    errors.push('payload.applicationId must be a non-empty string');
  }
  if (!isNonEmptyString(input.candidateId)) {
    errors.push('payload.candidateId must be a non-empty string');
  }
  if (!isNonEmptyString(input.answerKeyRevisionId)) {
    errors.push('payload.answerKeyRevisionId must be a non-empty string');
  }
  if (typeof input.answerKeyVersion !== 'number' || !Number.isInteger(input.answerKeyVersion)) {
    errors.push('payload.answerKeyVersion must be an integer');
  }
  if (!isNonEmptyString(input.requestedAt) || !isValidIsoTimestamp(input.requestedAt)) {
    errors.push('payload.requestedAt must be a valid ISO-8601 string');
  }

  if (errors.length > 0) {
    throw new EventValidationError(
      `Invalid ScoringJobRequested.v1 payload: ${errors.join('; ')}`,
      errors,
    );
  }

  return {
    jobId: input.jobId as string,
    batchId: input.batchId as string,
    jobKind: input.jobKind as 'INITIAL' | 'RESCORING',
    examId: input.examId as string,
    shiftCode: input.shiftCode as string,
    answerSheetId: input.answerSheetId as string,
    applicationId: input.applicationId as string,
    candidateId: input.candidateId as string,
    answerKeyRevisionId: input.answerKeyRevisionId as string,
    answerKeyVersion: input.answerKeyVersion as number,
    requestedAt: input.requestedAt as string,
  };
}

export interface CreateEventEnvelopeOptions<TPayload> {
  eventType: string;
  eventVersion: string;
  payload: TPayload;
  correlationId?: string;
  eventId?: string;
  timestamp?: string;
}

export function createEventEnvelope<TPayload>(
  options: CreateEventEnvelopeOptions<TPayload>,
): EventEnvelope<TPayload> {
  const envelope: EventEnvelope<TPayload> = {
    eventId: options.eventId ?? randomUUID(),
    eventType: options.eventType,
    eventVersion: options.eventVersion,
    timestamp: options.timestamp ?? new Date().toISOString(),
    correlationId: options.correlationId ?? randomUUID(),
    payload: options.payload,
  };

  return validateEventEnvelope<TPayload>(envelope);
}

export function formatEventRoutingKey(eventType: string, eventVersion: string): string {
  return `${eventType}.${eventVersion}`;
}
