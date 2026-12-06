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

export const registerSchema = z
  .object({
    email: z
      .string({ required_error: 'Email is required' })
      .trim()
      .email('Valid email address is required')
      .max(254)
      .transform((v) => v.toLowerCase()),
    mobile: z
      .preprocess(
        (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
        z
          .string()
          .trim()
          .regex(/^\+?[0-9]{10,15}$/, 'Mobile must be 10 to 15 digits (optional leading +)')
          .optional(),
      )
      .optional(),
    password: z
      .string({ required_error: 'Password is required' })
      .min(8, 'Password must be at least 8 characters')
      .max(128, 'Password must not exceed 128 characters'),
    fullName: z
      .preprocess(
        (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
        z.string().trim().min(2, 'Full name must be at least 2 characters').max(120).optional(),
      )
      .optional(),
  })
  .strict();

export const loginSchema = z
  .object({
    email: z
      .string({ required_error: 'Email is required' })
      .trim()
      .email('Valid email address is required')
      .transform((v) => v.toLowerCase()),
    password: z.string({ required_error: 'Password is required' }).min(1, 'Password is required'),
  })
  .strict();

export function parseValidDateOfBirth(raw: string): Date {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (!match) {
    throw new BadRequestError('dateOfBirth must be in YYYY-MM-DD format');
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const parsed = new Date(Date.UTC(year, month - 1, day));

  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== day
  ) {
    throw new BadRequestError('dateOfBirth is not a valid calendar date');
  }

  const now = new Date();
  const minDob = new Date(
    Date.UTC(now.getUTCFullYear() - 100, now.getUTCMonth(), now.getUTCDate()),
  );
  const maxDob = new Date(
    Date.UTC(now.getUTCFullYear() - 14, now.getUTCMonth(), now.getUTCDate()),
  );

  if (parsed > maxDob || parsed < minDob) {
    throw new BadRequestError('Candidate age must be between 14 and 100 years');
  }

  return parsed;
}

const optionalTrimmedString = (max: number) =>
  z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? null : v),
    z.string().trim().max(max).nullable().optional(),
  );

const optionalUuid = z.preprocess(
  (v) => (typeof v === 'string' && v.trim() === '' ? null : v),
  uuidSchema.nullable().optional(),
);

export const updateProfileSchema = z
  .object({
    fullName: z
      .string({ required_error: 'fullName is required' })
      .trim()
      .min(2, 'fullName must be at least 2 characters')
      .max(120, 'fullName must not exceed 120 characters'),
    dateOfBirth: z
      .string({ required_error: 'dateOfBirth is required' })
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'dateOfBirth must be in YYYY-MM-DD format'),
    gender: optionalTrimmedString(40),
    address: optionalTrimmedString(500),
    category: optionalTrimmedString(40),
    stateId: optionalUuid,
    districtId: optionalUuid,
  })
  .strict();

export const districtPreferenceInputSchema = z
  .object({
    districtId: uuidSchema,
    preferenceRank: z
      .number({ required_error: 'preferenceRank is required' })
      .int('preferenceRank must be an integer')
      .min(1, 'preferenceRank must be 1, 2, or 3')
      .max(3, 'preferenceRank must be 1, 2, or 3'),
  })
  .strict();

export type DistrictPreferenceInput = z.infer<typeof districtPreferenceInputSchema>;

export function validateDistrictPreferences(
  preferences: DistrictPreferenceInput[],
  options: { requireAllThree: boolean },
): DistrictPreferenceInput[] {
  if (preferences.length > 3) {
    throw new BadRequestError('At most 3 district preferences are allowed');
  }

  if (options.requireAllThree && preferences.length !== 3) {
    throw new BadRequestError(
      'Exactly 3 district preferences (ranks 1, 2, and 3) are required for submission',
    );
  }

  const seenRanks = new Set<number>();
  const seenDistrictIds = new Set<string>();

  for (const pref of preferences) {
    if (![1, 2, 3].includes(pref.preferenceRank)) {
      throw new BadRequestError('preferenceRank must be 1, 2, or 3');
    }
    if (seenRanks.has(pref.preferenceRank)) {
      throw new BadRequestError(`Duplicate preferenceRank: ${pref.preferenceRank}`);
    }
    seenRanks.add(pref.preferenceRank);

    if (seenDistrictIds.has(pref.districtId)) {
      throw new BadRequestError(`Duplicate district preference: ${pref.districtId}`);
    }
    seenDistrictIds.add(pref.districtId);
  }

  if (options.requireAllThree) {
    for (const rank of [1, 2, 3]) {
      if (!seenRanks.has(rank)) {
        throw new BadRequestError(`Missing required preferenceRank ${rank}`);
      }
    }
  }

  return [...preferences].sort((a, b) => a.preferenceRank - b.preferenceRank);
}

export const createApplicationSchema = z
  .object({
    recruitmentId: uuidSchema,
    disabilityStatus: z.boolean().optional(),
    requiresScribe: z.boolean().optional(),
    districtPreferences: z.array(districtPreferenceInputSchema).max(3).optional(),
    selectedPostIds: z.array(uuidSchema).max(20).optional(),
  })
  .strict();

export const updateApplicationSchema = z
  .object({
    disabilityStatus: z.boolean().optional(),
    requiresScribe: z.boolean().optional(),
    districtPreferences: z.array(districtPreferenceInputSchema).max(3).optional(),
    selectedPostIds: z.array(uuidSchema).max(20).optional(),
  })
  .strict();
