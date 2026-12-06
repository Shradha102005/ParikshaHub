import type { Prisma, PrismaClient } from '../../generated/prisma/index.js';
import { BadRequestError } from '../errors.js';

export interface CandidateEligibilityProfile {
  dateOfBirth: Date | null;
  category: string | null;
  gender: string | null;
}

export interface JobPostEligibilityRule {
  id: string;
  postCode: string;
  postName: string;
  departmentName: string;
  vacancies: number;
  minAge: number;
  maxAge: number;
  allowedCategories: unknown;
  allowedGenders: unknown;
  isActive: boolean;
}

export function computeCandidateAge(
  dateOfBirth: Date | null | undefined,
  referenceDate: Date = new Date(),
): number | null {
  if (!dateOfBirth) return null;
  let age = referenceDate.getUTCFullYear() - dateOfBirth.getUTCFullYear();
  const monthDiff = referenceDate.getUTCMonth() - dateOfBirth.getUTCMonth();
  if (
    monthDiff < 0 ||
    (monthDiff === 0 && referenceDate.getUTCDate() < dateOfBirth.getUTCDate())
  ) {
    age -= 1;
  }
  return age;
}

function normalizeStringArray(raw: unknown): string[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  return raw
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .map((v) => v.trim().toUpperCase());
}

export function evaluateJobPostEligibility(
  profile: CandidateEligibilityProfile,
  post: JobPostEligibilityRule,
  referenceDate: Date = new Date(),
): { eligible: boolean; reasons: string[] } {
  const reasons: string[] = [];

  if (!post.isActive) {
    reasons.push(`Post ${post.postCode} is currently inactive`);
  }

  const age = computeCandidateAge(profile.dateOfBirth, referenceDate);
  if (age === null) {
    reasons.push('Candidate profile dateOfBirth is required to check age eligibility');
  } else {
    if (age < post.minAge) {
      reasons.push(`Minimum age for ${post.postCode} is ${post.minAge} (candidate age: ${age})`);
    }
    if (age > post.maxAge) {
      reasons.push(`Maximum age for ${post.postCode} is ${post.maxAge} (candidate age: ${age})`);
    }
  }

  const categories = normalizeStringArray(post.allowedCategories);
  if (categories) {
    const candCat = profile.category?.trim().toUpperCase() ?? '';
    if (!candCat) {
      reasons.push(
        `Profile category is required for ${post.postCode} (allowed: ${categories.join(', ')})`,
      );
    } else if (!categories.includes(candCat)) {
      reasons.push(
        `Category "${profile.category}" is not eligible for ${post.postCode} (allowed: ${categories.join(', ')})`,
      );
    }
  }

  const genders = normalizeStringArray(post.allowedGenders);
  if (genders) {
    const candGender = profile.gender?.trim().toUpperCase() ?? '';
    if (!candGender) {
      reasons.push(
        `Profile gender is required for ${post.postCode} (allowed: ${genders.join(', ')})`,
      );
    } else if (!genders.includes(candGender)) {
      reasons.push(
        `Gender "${profile.gender}" is not eligible for ${post.postCode} (allowed: ${genders.join(', ')})`,
      );
    }
  }

  return {
    eligible: reasons.length === 0,
    reasons,
  };
}

export async function validateAndResolveSelectedJobPosts(
  db: PrismaClient | Prisma.TransactionClient,
  recruitmentId: string,
  profile: CandidateEligibilityProfile,
  selectedPostIds: string[],
  referenceDate: Date = new Date(),
): Promise<Array<{ jobPostId: string; preferenceOrder: number; post: JobPostEligibilityRule }>> {
  const seen = new Set<string>();
  for (const id of selectedPostIds) {
    if (seen.has(id)) {
      throw new BadRequestError(`Duplicate job post selection: ${id}`);
    }
    seen.add(id);
  }

  if (selectedPostIds.length === 0) {
    return [];
  }

  const posts = await db.jobPost.findMany({
    where: {
      id: { in: selectedPostIds },
      recruitmentId,
    },
  });

  const byId = new Map(posts.map((p) => [p.id, p]));
  const missing = selectedPostIds.filter((id) => !byId.has(id));
  if (missing.length > 0) {
    throw new BadRequestError(
      `Invalid job post ID(s) for this recruitment: ${missing.join(', ')}`,
    );
  }

  const resolved: Array<{ jobPostId: string; preferenceOrder: number; post: JobPostEligibilityRule }> = [];
  for (let i = 0; i < selectedPostIds.length; i += 1) {
    const post = byId.get(selectedPostIds[i])!;
    const check = evaluateJobPostEligibility(profile, post, referenceDate);
    if (!check.eligible) {
      throw new BadRequestError(
        `Candidate is not eligible for job post ${post.postCode} (${post.postName}): ${check.reasons.join('; ')}`,
        { postCode: post.postCode, reasons: check.reasons },
      );
    }
    resolved.push({ jobPostId: post.id, preferenceOrder: i + 1, post });
  }

  return resolved;
}
