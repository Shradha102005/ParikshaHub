import { randomUUID } from 'node:crypto';
import { Router, type NextFunction, type Request, type Response } from 'express';
import {
  EVENT_ROUTING_KEYS,
  EVENT_TYPES,
  createEventEnvelope,
  type ApplicationSubmittedV1Payload,
} from '@parikshahub/contracts';
import {
  ApplicationStatus,
  DocumentType,
  OutboxStatus,
  Prisma,
  RecruitmentStatus,
  Role,
  type PrismaClient,
} from '../../generated/prisma/index.js';
import { createAuthMiddleware, requireRole } from '../auth/middleware.js';
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  isPrismaUniqueViolation,
} from '../errors.js';
import { validateAndResolveSelectedJobPosts } from '../services/job-posts.js';
import {
  createApplicationSchema,
  parseUuid,
  updateApplicationSchema,
  validateBody,
  validateDistrictPreferences,
  type DistrictPreferenceInput,
} from '../validation.js';

export interface ApplicationRouterDeps {
  prisma: PrismaClient;
  jwtSecret: string;
  onApplicationSubmitted?: () => void;
}

const applicationInclude = {
  recruitment: true,
  districtPreferences: {
    orderBy: { preferenceRank: 'asc' as const },
  },
  selectedJobPosts: {
    orderBy: { preferenceOrder: 'asc' as const },
    include: {
      jobPost: true,
    },
  },
  documents: {
    orderBy: { uploadedAt: 'asc' as const },
  },
  candidate: {
    select: {
      id: true,
      userId: true,
      fullName: true,
      dateOfBirth: true,
      gender: true,
      address: true,
      category: true,
      stateId: true,
      districtId: true,
      state: { select: { id: true, country: true, name: true, code: true } },
      district: { select: { id: true, stateId: true, name: true, code: true } },
    },
  },
};

const REQUIRED_DOCUMENTS: DocumentType[] = [
  DocumentType.PHOTOGRAPH,
  DocumentType.IDENTITY_PROOF,
];

interface ResolvedDistrictPreference {
  districtId: string;
  district: string;
  preferenceRank: number;
}

async function resolveDistrictPreferences(
  db: PrismaClient | Prisma.TransactionClient,
  preferences: DistrictPreferenceInput[],
  options: { requireAllThree: boolean },
): Promise<ResolvedDistrictPreference[]> {
  const validated = validateDistrictPreferences(preferences, options);
  if (validated.length === 0) {
    return [];
  }

  const districtIds = validated.map((p) => p.districtId);
  const foundDistricts = await db.district.findMany({
    where: {
      id: { in: districtIds },
      isActive: true,
      state: { isActive: true },
    },
    select: { id: true, name: true },
  });

  const districtMap = new Map(foundDistricts.map((d) => [d.id, d.name]));
  const missingIds = districtIds.filter((id) => !districtMap.has(id));
  if (missingIds.length > 0) {
    throw new BadRequestError(
      `Invalid or unknown districtId: ${missingIds.join(', ')}`,
      { invalidDistrictIds: missingIds },
    );
  }

  return validated.map((pref) => ({
    districtId: pref.districtId,
    district: districtMap.get(pref.districtId)!,
    preferenceRank: pref.preferenceRank,
  }));
}

export function createApplicationRouter(deps: ApplicationRouterDeps): Router {
  const router = Router();
  const authenticate = createAuthMiddleware(deps.jwtSecret, deps.prisma);
  const requireCandidate = requireRole(Role.CANDIDATE);

  router.post('/', authenticate, requireCandidate, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const input = validateBody(createApplicationSchema, req.body);
      const preferences = input.districtPreferences
        ? await resolveDistrictPreferences(deps.prisma, input.districtPreferences, {
            requireAllThree: false,
          })
        : [];

      const profile = await deps.prisma.candidateProfile.findUnique({
        where: { userId: req.auth!.userId },
      });
      if (!profile) {
        throw new NotFoundError('Candidate profile not found');
      }

      const recruitment = await deps.prisma.recruitment.findUnique({
        where: { id: input.recruitmentId },
      });
      if (!recruitment || recruitment.status === RecruitmentStatus.DRAFT) {
        throw new NotFoundError('Recruitment not found');
      }
      if (recruitment.status !== RecruitmentStatus.OPEN) {
        throw new BadRequestError('Applications can only be created for OPEN recruitments');
      }

      const existingApplication = await deps.prisma.application.findUnique({
        where: {
          candidateId_recruitmentId: {
            candidateId: profile.id,
            recruitmentId: recruitment.id,
          },
        },
        select: { id: true },
      });

      if (existingApplication) {
        throw new ConflictError('An application already exists for this recruitment');
      }

      const resolvedPosts = input.selectedPostIds
        ? await validateAndResolveSelectedJobPosts(
            deps.prisma,
            recruitment.id,
            profile,
            input.selectedPostIds,
          )
        : [];

      const application = await deps.prisma
        .$transaction(async (tx) => {
          return tx.application.create({
            data: {
              candidateId: profile.id,
              recruitmentId: recruitment.id,
              status: ApplicationStatus.DRAFT,
              disabilityStatus: input.disabilityStatus ?? false,
              requiresScribe: input.requiresScribe ?? false,
              districtPreferences:
                preferences.length > 0
                  ? {
                      create: preferences.map((pref) => ({
                        districtId: pref.districtId,
                        district: pref.district,
                        preferenceRank: pref.preferenceRank,
                      })),
                    }
                  : undefined,
              selectedJobPosts:
                resolvedPosts.length > 0
                  ? {
                      create: resolvedPosts.map((sp) => ({
                        jobPostId: sp.jobPostId,
                        preferenceOrder: sp.preferenceOrder,
                      })),
                    }
                  : undefined,
            },
            include: applicationInclude,
          });
        })
        .catch((err) => {
          if (isPrismaUniqueViolation(err)) {
            throw new ConflictError('An application already exists for this recruitment');
          }
          throw err;
        });

      res.status(201).json({ application });
    } catch (err) {
      next(err);
    }
  });

  router.get('/', authenticate, requireCandidate, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const profile = await deps.prisma.candidateProfile.findUnique({
        where: { userId: req.auth!.userId },
        select: { id: true },
      });
      if (!profile) {
        throw new NotFoundError('Candidate profile not found');
      }

      const applications = await deps.prisma.application.findMany({
        where: { candidateId: profile.id },
        include: applicationInclude,
        orderBy: { createdAt: 'desc' },
      });

      res.status(200).json({ applications });
    } catch (err) {
      next(err);
    }
  });

  router.get('/:id', authenticate, requireCandidate, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = parseUuid(req.params.id, 'applicationId');
      const application = await deps.prisma.application.findUnique({
        where: { id },
        include: applicationInclude,
      });

      if (!application) {
        throw new NotFoundError('Application not found');
      }
      if (application.candidate.userId !== req.auth!.userId) {
        throw new ForbiddenError('You do not have access to this application');
      }

      res.status(200).json({ application });
    } catch (err) {
      next(err);
    }
  });

  router.patch('/:id', authenticate, requireCandidate, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = parseUuid(req.params.id, 'applicationId');
      const input = validateBody(updateApplicationSchema, req.body);

      const resolvedPreferences =
        input.districtPreferences !== undefined
          ? await resolveDistrictPreferences(deps.prisma, input.districtPreferences, {
              requireAllThree: false,
            })
          : undefined;

      const existing = await deps.prisma.application.findUnique({
        where: { id },
        include: {
          candidate: {
            select: {
              userId: true,
              dateOfBirth: true,
              category: true,
              gender: true,
            },
          },
        },
      });

      if (!existing) {
        throw new NotFoundError('Application not found');
      }
      if (existing.candidate.userId !== req.auth!.userId) {
        throw new ForbiddenError('You do not have access to this application');
      }
      if (existing.status !== ApplicationStatus.DRAFT) {
        throw new ConflictError('Submitted applications cannot be edited');
      }

      const resolvedPosts =
        input.selectedPostIds !== undefined
          ? await validateAndResolveSelectedJobPosts(
              deps.prisma,
              existing.recruitmentId,
              existing.candidate,
              input.selectedPostIds,
            )
          : undefined;

      const updated = await deps.prisma.$transaction(async (tx) => {
        if (resolvedPreferences !== undefined) {
          await tx.applicationDistrictPreference.deleteMany({
            where: { applicationId: id },
          });
          if (resolvedPreferences.length > 0) {
            await tx.applicationDistrictPreference.createMany({
              data: resolvedPreferences.map((pref) => ({
                applicationId: id,
                districtId: pref.districtId,
                district: pref.district,
                preferenceRank: pref.preferenceRank,
              })),
            });
          }
        }

        if (resolvedPosts !== undefined) {
          await tx.applicationJobPost.deleteMany({
            where: { applicationId: id },
          });
          if (resolvedPosts.length > 0) {
            await tx.applicationJobPost.createMany({
              data: resolvedPosts.map((sp) => ({
                applicationId: id,
                jobPostId: sp.jobPostId,
                preferenceOrder: sp.preferenceOrder,
              })),
            });
          }
        }

        return tx.application.update({
          where: { id },
          data: {
            ...(input.disabilityStatus !== undefined
              ? { disabilityStatus: input.disabilityStatus }
              : {}),
            ...(input.requiresScribe !== undefined
              ? { requiresScribe: input.requiresScribe }
              : {}),
          },
          include: applicationInclude,
        });
      });

      res.status(200).json({ application: updated });
    } catch (err) {
      next(err);
    }
  });

  router.post('/:id/submit', authenticate, requireCandidate, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = parseUuid(req.params.id, 'applicationId');
      const correlationId = req.header('x-correlation-id') ?? randomUUID();

      const submittedApplication = await deps.prisma.$transaction(async (tx) => {
        // Lock the application row so concurrent submit calls serialize cleanly.
        await tx.$queryRaw`SELECT id FROM "Application" WHERE id = ${id}::uuid FOR UPDATE`;

        const application = await tx.application.findUnique({
          where: { id },
          include: applicationInclude,
        });

        if (!application) {
          throw new NotFoundError('Application not found');
        }
        if (application.candidate.userId !== req.auth!.userId) {
          throw new ForbiddenError('You do not have access to this application');
        }
        if (application.status !== ApplicationStatus.DRAFT) {
          throw new ConflictError('Application has already been submitted');
        }
        if (application.recruitment.status !== RecruitmentStatus.OPEN) {
          throw new BadRequestError('Recruitment is not open for submissions');
        }

        const now = new Date();
        if (
          now < application.recruitment.applicationStartDate ||
          now > application.recruitment.applicationEndDate
        ) {
          throw new BadRequestError('Submission is outside the recruitment application window');
        }

        if (!application.candidate.fullName || !application.candidate.dateOfBirth) {
          throw new BadRequestError(
            'Candidate profile must include fullName and dateOfBirth before submitting',
          );
        }

        if (application.districtPreferences.some((pref) => !pref.districtId)) {
          throw new BadRequestError(
            'All district preferences must reference valid master district IDs',
          );
        }

        await resolveDistrictPreferences(
          tx,
          application.districtPreferences.map((pref) => ({
            districtId: pref.districtId!,
            preferenceRank: pref.preferenceRank,
          })),
          { requireAllThree: true },
        );

        // Re-validate job-post selections & eligibility strictly at final submission time
        if (application.selectedJobPosts.length > 0) {
          await validateAndResolveSelectedJobPosts(
            tx,
            application.recruitmentId,
            application.candidate,
            application.selectedJobPosts.map((sp) => sp.jobPostId),
            now,
          );
        }

        const uploadedTypes = new Set(application.documents.map((doc) => doc.documentType));
        const missingDocs = REQUIRED_DOCUMENTS.filter((docType) => !uploadedTypes.has(docType));
        if (missingDocs.length > 0) {
          throw new BadRequestError(
            `Missing required documents: ${missingDocs.join(', ')}`,
            { missingDocuments: missingDocs },
          );
        }

        const seqRows = await tx.$queryRaw<Array<{ seq: string }>>`
          SELECT nextval('application_ref_seq')::text AS seq
        `;
        const sequenceValue = seqRows[0]?.seq ?? '1';
        const referenceNumber = `PH-${now.getUTCFullYear()}-${sequenceValue.padStart(6, '0')}`;

        const updatedApp = await tx.application.update({
          where: { id: application.id },
          data: {
            status: ApplicationStatus.SUBMITTED,
            submittedAt: now,
            referenceNumber,
          },
          include: applicationInclude,
        });

        const outboxId = randomUUID();
        const envelope = createEventEnvelope<ApplicationSubmittedV1Payload>({
          eventId: outboxId,
          eventType: EVENT_TYPES.APPLICATION_SUBMITTED,
          eventVersion: 'v1',
          timestamp: now.toISOString(),
          correlationId,
          payload: {
            applicationId: updatedApp.id,
            candidateId: updatedApp.candidateId,
            userId: updatedApp.candidate.userId,
            examId: updatedApp.recruitmentId,
            referenceNumber: updatedApp.referenceNumber ?? undefined,
            submittedAt: now.toISOString(),
            isTestData: updatedApp.recruitment.isTestData,
            disabilityStatus: updatedApp.disabilityStatus,
            requiresScribe: updatedApp.requiresScribe,
            districtPreferences: updatedApp.districtPreferences
              .filter((pref) => Boolean(pref.districtId))
              .map((pref) => ({
                districtId: pref.districtId!,
                districtName: pref.district,
                preferenceRank: pref.preferenceRank,
              })),
            ...(updatedApp.selectedJobPosts.length > 0
              ? {
                  selectedJobPosts: updatedApp.selectedJobPosts.map((sp) => ({
                    jobPostId: sp.jobPostId,
                    postCode: sp.jobPost.postCode,
                    postName: sp.jobPost.postName,
                    departmentName: sp.jobPost.departmentName,
                    preferenceOrder: sp.preferenceOrder,
                  })),
                }
              : {}),
          },
        });

        await tx.outboxEvent.create({
          data: {
            id: outboxId,
            aggregateId: updatedApp.id,
            eventType: EVENT_ROUTING_KEYS.APPLICATION_SUBMITTED_V1,
            payload: envelope as unknown as Prisma.InputJsonValue,
            status: OutboxStatus.PENDING,
          },
        });

        return updatedApp;
      });

      deps.onApplicationSubmitted?.();

      res.status(200).json({ application: submittedApplication });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
