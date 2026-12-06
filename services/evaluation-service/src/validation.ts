import { z } from 'zod';
import { BadRequestError } from './errors.js';

export const uuidSchema = z.string().uuid('Invalid UUID identifier');

export function parseUuid(value: unknown, label = 'id'): string {
  const result = uuidSchema.safeParse(value);
  if (!result.success) {
    throw new BadRequestError(`Invalid ${label}: must be a valid UUID`);
  }
  return result.data;
}

export function validateBody<T extends z.ZodTypeAny>(schema: T, body: unknown): z.infer<T> {
  const result = schema.safeParse(body);
  if (!result.success) {
    const details = result.error.issues.map((issue) => ({
      path: issue.path.join('.') || 'body',
      message: issue.message,
    }));
    throw new BadRequestError('Validation failed', details);
  }
  return result.data;
}

export const registerHubSchema = z
  .object({
    hubCode: z
      .string()
      .trim()
      .min(2)
      .max(60)
      .transform((v) => v.toUpperCase()),
    hubName: z.string().trim().min(2).max(200),
    districtId: uuidSchema.optional(),
    districtName: z.string().trim().max(120).optional(),
    isActive: z.boolean().optional(),
  })
  .strict();

export const createScanBatchSchema = z
  .object({
    hubCode: z
      .string()
      .trim()
      .min(2)
      .max(60)
      .transform((v) => v.toUpperCase())
      .optional(),
    examId: uuidSchema,
    shiftCode: z.string().trim().min(1).max(80),
    idempotencyKey: z.string().trim().min(3).max(150),
    clientBatchRef: z.string().trim().max(120).optional(),
    expectedSheetCount: z.number().int().positive().max(100000),
    isTestData: z.boolean().optional(),
    metadata: z.record(z.unknown()).optional(),
  })
  .strict();

export const initChunkedSheetSchema = z
  .object({
    clientSheetId: z.string().trim().min(1).max(120),
    sheetSequence: z.number().int().positive().max(100000),
    applicationId: uuidSchema.optional(),
    referenceNumber: z.string().trim().min(3).max(60).optional(),
    omrBookletCode: z.string().trim().max(60).optional(),
    fileName: z.string().trim().min(1).max(200),
    mimeType: z.string().trim().max(120).optional(),
    fileSize: z.number().int().nonnegative().max(25 * 1024 * 1024),
    expectedSha256: z.string().trim().regex(/^[0-9a-fA-F]{64}$/, 'expectedSha256 must be 64-char hex'),
    totalChunks: z.number().int().positive().max(256),
  })
  .strict();

export const resolveManualReviewSchema = z
  .object({
    resolvedBy: z.string().trim().min(2).max(120),
    notes: z.string().trim().max(500).optional(),
    applicationId: uuidSchema.optional(),
    referenceNumber: z.string().trim().min(3).max(60).optional(),
    responses: z.record(z.string().trim().max(10).nullable()),
  })
  .strict();

const optionCodeSchema = z
  .string()
  .trim()
  .min(1)
  .max(4)
  .transform((v) => v.toUpperCase());

export const answerKeyQuestionInputSchema = z
  .object({
    questionNumber: z.number().int().positive().max(500),
    correctOptions: z.array(optionCodeSchema).max(6),
    isDropped: z.boolean().default(false),
    marksCorrect: z.number().positive().max(10).optional(),
    marksWrong: z.number().max(0).min(-10).optional(),
    changeReason: z.string().trim().max(300).optional(),
  })
  .strict();

export const shiftAnswerKeyInputSchema = z
  .object({
    shiftCode: z.string().trim().min(1).max(80),
    totalQuestions: z.number().int().min(1).max(500).default(150),
    questions: z.array(answerKeyQuestionInputSchema).min(1).max(500),
  })
  .strict();

export const publishProvisionalKeySchema = z
  .object({
    examId: uuidSchema,
    changeSummary: z.string().trim().max(500).optional(),
    publishedBy: z.string().trim().max(120).optional(),
    papers: z.array(shiftAnswerKeyInputSchema).min(1),
  })
  .strict();

export const reviseAnswerKeySchema = z
  .object({
    changeSummary: z.string().trim().min(3).max(500),
    publishedBy: z.string().trim().max(120).optional(),
    papers: z.array(shiftAnswerKeyInputSchema).min(1),
    autoTriggerRescoring: z.boolean().optional(),
  })
  .strict();

export const triggerScoringSchema = z
  .object({
    examId: uuidSchema,
  })
  .strict();

export const claimScoringJobSchema = z
  .object({
    workerId: z.string().trim().min(1).max(120),
    redelivered: z.boolean().optional(),
  })
  .strict();

export const completeScoringJobSchema = z
  .object({
    workerId: z.string().trim().min(1).max(120),
    rawMarks: z.number(),
    maxMarks: z.number(),
    correctCount: z.number().int().nonnegative(),
    wrongCount: z.number().int().nonnegative(),
    blankCount: z.number().int().nonnegative(),
    droppedAwardedCount: z.number().int().nonnegative(),
    questionBreakdown: z.array(z.record(z.unknown())),
  })
  .strict();

export const failScoringJobSchema = z
  .object({
    error: z.string().trim().min(1).max(1000),
    retryable: z.boolean().optional(),
    workerId: z.string().trim().max(120).optional(),
  })
  .strict();

export const recoverScoringJobsSchema = z
  .object({
    batchId: uuidSchema.optional(),
    examId: uuidSchema.optional(),
  })
  .strict();

export const publishResultsSchema = z
  .object({
    publishAt: z.string().trim().min(1).optional(),
  })
  .strict();
