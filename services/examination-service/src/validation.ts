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

export const accessibilityFacilitiesSchema = z
  .object({
    wheelchairAccess: z.boolean().default(false),
    groundFloorAvailable: z.boolean().default(false),
    scribeRoomSupport: z.boolean().default(false),
    accessibleWashroom: z.boolean().default(false),
    notes: z.string().trim().max(300).optional(),
  })
  .strict();

export type AccessibilityFacilities = z.infer<typeof accessibilityFacilitiesSchema>;

export function parseAccessibilityFacilities(raw: unknown): AccessibilityFacilities {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      wheelchairAccess: false,
      groundFloorAvailable: false,
      scribeRoomSupport: false,
      accessibleWashroom: false,
    };
  }
  const obj = raw as Record<string, unknown>;
  return {
    wheelchairAccess: Boolean(obj.wheelchairAccess),
    groundFloorAvailable: Boolean(obj.groundFloorAvailable),
    scribeRoomSupport: Boolean(obj.scribeRoomSupport),
    accessibleWashroom: Boolean(obj.accessibleWashroom),
    ...(typeof obj.notes === 'string' && obj.notes.trim() ? { notes: obj.notes.trim() } : {}),
  };
}

export const centreSessionSchema = z
  .object({
    examDate: z
      .string()
      .trim()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'examDate must be in YYYY-MM-DD format'),
    shift: z.string().trim().min(1).max(80),
    sessionKey: z.string().trim().min(1).max(160).optional(),
  })
  .strict();

export type CentreSessionConfig = z.infer<typeof centreSessionSchema>;

export function parseAvailableSessions(raw: unknown): CentreSessionConfig[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(
      (item): item is { examDate?: unknown; shift?: unknown; sessionKey?: unknown } =>
        typeof item === 'object' && item !== null,
    )
    .filter(
      (item) => typeof item.examDate === 'string' && typeof item.shift === 'string',
    )
    .map((item) => {
      const examDate = String(item.examDate).trim();
      const shift = String(item.shift).trim();
      return {
        examDate,
        shift,
        sessionKey:
          typeof item.sessionKey === 'string' && item.sessionKey.trim()
            ? item.sessionKey.trim()
            : `${examDate}|${shift.toUpperCase()}`,
      };
    });
}

export const createCentreSchema = z
  .object({
    centreName: z
      .string({ required_error: 'centreName is required' })
      .trim()
      .min(2, 'centreName must be at least 2 characters')
      .max(200),
    centreCode: z
      .string({ required_error: 'centreCode is required' })
      .trim()
      .min(2, 'centreCode must be at least 2 characters')
      .max(40)
      .transform((v) => v.toUpperCase()),
    stateId: uuidSchema.optional(),
    districtId: uuidSchema,
    fullAddress: z
      .string({ required_error: 'fullAddress is required' })
      .trim()
      .min(5, 'fullAddress must be at least 5 characters')
      .max(500),
    totalSeatCapacity: z
      .number({ required_error: 'totalSeatCapacity is required' })
      .int('totalSeatCapacity must be an integer')
      .positive('totalSeatCapacity must be greater than 0')
      .max(100000),
    accessibilityFacilities: accessibilityFacilitiesSchema.optional(),
    availableSessions: z.array(centreSessionSchema).max(20).optional(),
    isActive: z.boolean().optional(),
    isTestData: z.boolean().optional(),
    isSimulation: z.boolean().optional(),
  })
  .strict();

export const updateCentreSchema = z
  .object({
    centreName: z.string().trim().min(2).max(200).optional(),
    centreCode: z
      .string()
      .trim()
      .min(2)
      .max(40)
      .transform((v) => v.toUpperCase())
      .optional(),
    stateId: uuidSchema.optional(),
    districtId: uuidSchema.optional(),
    fullAddress: z.string().trim().min(5).max(500).optional(),
    totalSeatCapacity: z.number().int().positive().max(100000).optional(),
    accessibilityFacilities: accessibilityFacilitiesSchema.optional(),
    availableSessions: z.array(centreSessionSchema).max(20).optional(),
    isActive: z.boolean().optional(),
    isTestData: z.boolean().optional(),
    isSimulation: z.boolean().optional(),
  })
  .strict();

export const updateScheduleSchema = z
  .object({
    examDate: z
      .preprocess(
        (v) => (typeof v === 'string' && v.trim() === '' ? null : v),
        z
          .string()
          .trim()
          .regex(/^\d{4}-\d{2}-\d{2}$/, 'examDate must be in YYYY-MM-DD format')
          .nullable(),
      )
      .optional(),
    shift: z
      .preprocess(
        (v) => (typeof v === 'string' && v.trim() === '' ? null : v),
        z.string().trim().min(1).max(80).nullable(),
      )
      .optional(),
    requirePaymentSettlement: z.boolean().optional(),
    applicationDeadline: z
      .preprocess(
        (v) => (typeof v === 'string' && v.trim() === '' ? null : v),
        z.string().datetime().nullable(),
      )
      .optional(),
  })
  .strict();

export const verifyAdmitCardSchema = z
  .object({
    admitCardNumber: z.string().trim().min(1).max(120).optional(),
    applicationId: uuidSchema.optional(),
    qrPayload: z.string().trim().min(2).max(2000).optional(),
  })
  .strict();

export const schedulerTickSchema = z
  .object({
    currentTime: z.string().datetime().optional(),
    examId: uuidSchema.optional(),
    includeTest: z.boolean().optional(),
  })
  .strict();

export const runAllocationSchema = z
  .object({
    examId: uuidSchema,
    syncFromApplicationService: z.boolean().optional(),
    requirePaymentSettlement: z.boolean().optional(),
    examDate: z
      .string()
      .trim()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'examDate must be in YYYY-MM-DD format')
      .optional(),
    shift: z.string().trim().min(1).max(80).optional(),
  })
  .strict();

export const cancelCentreSchema = z
  .object({
    examId: uuidSchema,
    reason: z.string().trim().min(3).max(400).optional(),
  })
  .strict();

export const reallocateExamSchema = z
  .object({
    examId: uuidSchema,
  })
  .strict();

export const triggerAdmitCardGenerationSchema = z
  .object({
    examId: uuidSchema,
  })
  .strict();

export const claimAdmitCardJobSchema = z
  .object({
    workerId: z.string().trim().min(1).max(120),
    redelivered: z.boolean().optional(),
  })
  .strict();

export const completeAdmitCardJobSchema = z
  .object({
    workerId: z.string().trim().min(1).max(120),
    admitCardNumber: z.string().trim().min(1).max(120),
    bucket: z.string().trim().min(1).max(120),
    objectKey: z.string().trim().min(1).max(300),
    fileName: z.string().trim().min(1).max(200),
    fileSize: z.number().int().positive(),
    checksumSha256: z.string().trim().min(32).max(128),
    qrCodePayload: z.string().trim().min(1).max(1000),
    centreId: uuidSchema,
    centreCode: z.string().trim().min(1).max(60),
    centreName: z.string().trim().min(1).max(200),
    districtName: z.string().trim().max(120).nullable().optional(),
    fullAddress: z.string().trim().min(1).max(500),
    examDate: z.string().trim().max(40).nullable().optional(),
    shift: z.string().trim().max(100).nullable().optional(),
  })
  .strict();

export const failAdmitCardJobSchema = z
  .object({
    error: z.string().trim().min(1).max(1000),
    retryable: z.boolean().optional(),
    workerId: z.string().trim().max(120).optional(),
  })
  .strict();

export const recoverAdmitCardJobsSchema = z
  .object({
    batchId: uuidSchema.optional(),
    examId: uuidSchema.optional(),
  })
  .strict();
