import { timingSafeEqual } from 'node:crypto';
import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import {
  ApplicationStatus,
  DocumentType,
  PaymentStatus,
  RecruitmentStatus,
  type PrismaClient,
} from '../../generated/prisma/index.js';
import { BadGatewayError, ForbiddenError, NotFoundError, UnauthorizedError } from '../errors.js';
import type { DocumentStorage } from '../storage/minio.js';
import { parseUuid, validateBody } from '../validation.js';

const createInternalRecruitmentSchema = z
  .object({
    title: z.string().trim().min(3).max(200),
    description: z.string().trim().min(3).max(1000).optional(),
    totalVacancies: z.number().int().positive().max(100000).optional(),
    applicationStartDate: z.string().datetime().optional(),
    applicationEndDate: z.string().datetime().optional(),
    examinationFee: z.number().int().nonnegative().max(100000).optional(),
    status: z.nativeEnum(RecruitmentStatus).optional(),
    isTestData: z.boolean().optional(),
  })
  .strict();

const updateInternalRecruitmentSchema = z
  .object({
    title: z.string().trim().min(3).max(200).optional(),
    description: z.string().trim().min(3).max(1000).optional(),
    totalVacancies: z.number().int().positive().max(100000).optional(),
    applicationStartDate: z.string().datetime().optional(),
    applicationEndDate: z.string().datetime().optional(),
    examinationFee: z.number().int().nonnegative().max(100000).optional(),
    status: z.nativeEnum(RecruitmentStatus).optional(),
    isTestData: z.boolean().optional(),
  })
  .strict();

const jobPostCreateSchema = z
  .object({
    postCode: z
      .string()
      .trim()
      .min(2)
      .max(60)
      .transform((v) => v.toUpperCase()),
    postName: z.string().trim().min(2).max(200),
    departmentName: z.string().trim().min(2).max(200),
    vacancies: z.number().int().positive().max(100000),
    minAge: z.number().int().min(14).max(80).default(18),
    maxAge: z.number().int().min(14).max(90).default(45),
    allowedCategories: z.array(z.string().trim().min(1)).nullable().optional(),
    allowedGenders: z.array(z.string().trim().min(1)).nullable().optional(),
    isActive: z.boolean().optional(),
  })
  .strict();

const jobPostUpdateSchema = jobPostCreateSchema.partial();

export interface InternalApplicationsRouterDeps {
  prisma: PrismaClient;
  adminSecret: string;
  storage?: DocumentStorage;
}

function assertAdminRequest(req: Request, expectedSecret: string): void {
  const secretHeader = req.header('x-admin-secret');
  if (secretHeader !== undefined) {
    if (!verifySecret(secretHeader, expectedSecret)) {
      throw new UnauthorizedError('Valid x-admin-secret header is required');
    }
    return;
  }
  const auth = req.header('authorization');
  if (auth && (auth.startsWith('Bearer ') || /^Hub\s+/i.test(auth.trim()))) {
    throw new ForbiddenError('Candidate or scanning hub credentials cannot access admin operations');
  }
  throw new UnauthorizedError('Valid x-admin-secret header is required');
}

function verifySecret(headerValue: string | undefined, expectedSecret: string): boolean {
  if (!headerValue || !expectedSecret) {
    return false;
  }
  const actualBuf = Buffer.from(headerValue, 'utf8');
  const expectedBuf = Buffer.from(expectedSecret, 'utf8');
  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }
  return timingSafeEqual(actualBuf, expectedBuf);
}

export function createInternalApplicationsRouter(
  deps: InternalApplicationsRouterDeps,
): Router {
  const router = Router();

  router.post(
    '/recruitments',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        assertAdminRequest(req, deps.adminSecret);
        const input = validateBody(createInternalRecruitmentSchema, req.body);
        const now = new Date();
        const recruitment = await deps.prisma.recruitment.create({
          data: {
            title: input.title,
            description: input.description ?? input.title,
            totalVacancies: input.totalVacancies ?? 100,
            applicationStartDate: input.applicationStartDate
              ? new Date(input.applicationStartDate)
              : new Date(now.getTime() - 60_000),
            applicationEndDate: input.applicationEndDate
              ? new Date(input.applicationEndDate)
              : new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000),
            examinationFee: input.examinationFee ?? 500,
            status: input.status ?? RecruitmentStatus.OPEN,
            isTestData: input.isTestData ?? false,
          },
        });
        res.status(201).json({ recruitment });
      } catch (err) {
        next(err);
      }
    },
  );

  router.get(
    '/recruitments',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        assertAdminRequest(req, deps.adminSecret);

        const includeTest =
          typeof req.query.includeTest === 'string' &&
          req.query.includeTest.trim().toLowerCase() === 'true';

        const recruitments = await deps.prisma.recruitment.findMany({
          where: includeTest ? {} : { isTestData: false },
          include: {
            jobPosts: { orderBy: { postCode: 'asc' } },
          },
          orderBy: { applicationStartDate: 'desc' },
        });

        const recruitmentIds = recruitments.map((item) => item.id);
        const applications =
          recruitmentIds.length > 0
            ? await deps.prisma.application.findMany({
                where: { recruitmentId: { in: recruitmentIds } },
                select: {
                  id: true,
                  recruitmentId: true,
                  status: true,
                  feeWaiver: { select: { id: true } },
                  payments: { select: { status: true } },
                },
              })
            : [];

        const statsByRecruitment = new Map<
          string,
          {
            totalApplications: number;
            draftCount: number;
            submittedCount: number;
            paymentSettledCount: number;
            feeWaivedCount: number;
          }
        >();

        for (const app of applications) {
          const current = statsByRecruitment.get(app.recruitmentId) ?? {
            totalApplications: 0,
            draftCount: 0,
            submittedCount: 0,
            paymentSettledCount: 0,
            feeWaivedCount: 0,
          };
          current.totalApplications += 1;
          if (app.status === ApplicationStatus.DRAFT) {
            current.draftCount += 1;
          } else if (app.status === ApplicationStatus.SUBMITTED) {
            current.submittedCount += 1;
          }
          const isWaived =
            Boolean(app.feeWaiver) ||
            app.payments.some((p) => p.status === PaymentStatus.WAIVED);
          const isSettled =
            isWaived || app.payments.some((p) => p.status === PaymentStatus.SUCCESS);
          if (isWaived) {
            current.feeWaivedCount += 1;
          }
          if (isSettled) {
            current.paymentSettledCount += 1;
          }
          statsByRecruitment.set(app.recruitmentId, current);
        }

        res.status(200).json({
          recruitments: recruitments.map((recruitment) => ({
            ...recruitment,
            stats: statsByRecruitment.get(recruitment.id) ?? {
              totalApplications: 0,
              draftCount: 0,
              submittedCount: 0,
              paymentSettledCount: 0,
              feeWaivedCount: 0,
            },
          })),
        });
      } catch (err) {
        next(err);
      }
    },
  );

  router.patch(
    '/recruitments/:id',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        assertAdminRequest(req, deps.adminSecret);

        const id = parseUuid(req.params.id, 'recruitmentId');
        const input = validateBody(updateInternalRecruitmentSchema, req.body);

        const existing = await deps.prisma.recruitment.findUnique({ where: { id } });
        if (!existing) {
          throw new NotFoundError('Recruitment not found');
        }

        const recruitment = await deps.prisma.recruitment.update({
          where: { id },
          data: {
            ...(input.title !== undefined ? { title: input.title } : {}),
            ...(input.description !== undefined ? { description: input.description } : {}),
            ...(input.totalVacancies !== undefined
              ? { totalVacancies: input.totalVacancies }
              : {}),
            ...(input.applicationStartDate !== undefined
              ? { applicationStartDate: new Date(input.applicationStartDate) }
              : {}),
            ...(input.applicationEndDate !== undefined
              ? { applicationEndDate: new Date(input.applicationEndDate) }
              : {}),
            ...(input.examinationFee !== undefined
              ? { examinationFee: input.examinationFee }
              : {}),
            ...(input.status !== undefined ? { status: input.status } : {}),
            ...(input.isTestData !== undefined ? { isTestData: input.isTestData } : {}),
          },
        });

        res.status(200).json({ recruitment });
      } catch (err) {
        next(err);
      }
    },
  );

  router.get(
    '/recruitments/:id/posts',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        assertAdminRequest(req, deps.adminSecret);
        const recruitmentId = parseUuid(req.params.id, 'recruitmentId');
        const posts = await deps.prisma.jobPost.findMany({
          where: { recruitmentId },
          orderBy: { postCode: 'asc' },
        });
        res.status(200).json({ posts });
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/recruitments/:id/posts',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        assertAdminRequest(req, deps.adminSecret);
        const recruitmentId = parseUuid(req.params.id, 'recruitmentId');
        const input = validateBody(jobPostCreateSchema, req.body);

        const recruitment = await deps.prisma.recruitment.findUnique({
          where: { id: recruitmentId },
          select: { id: true },
        });
        if (!recruitment) {
          throw new NotFoundError('Recruitment not found');
        }

        const post = await deps.prisma.jobPost.upsert({
          where: {
            recruitmentId_postCode: {
              recruitmentId,
              postCode: input.postCode,
            },
          },
          update: {
            postName: input.postName,
            departmentName: input.departmentName,
            vacancies: input.vacancies,
            minAge: input.minAge,
            maxAge: input.maxAge,
            allowedCategories: input.allowedCategories ?? undefined,
            allowedGenders: input.allowedGenders ?? undefined,
            ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
          },
          create: {
            recruitmentId,
            postCode: input.postCode,
            postName: input.postName,
            departmentName: input.departmentName,
            vacancies: input.vacancies,
            minAge: input.minAge,
            maxAge: input.maxAge,
            allowedCategories: input.allowedCategories ?? undefined,
            allowedGenders: input.allowedGenders ?? undefined,
            isActive: input.isActive ?? true,
          },
        });
        res.status(201).json({ post });
      } catch (err) {
        next(err);
      }
    },
  );

  router.patch(
    '/recruitments/:id/posts/:postId',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        assertAdminRequest(req, deps.adminSecret);
        const recruitmentId = parseUuid(req.params.id, 'recruitmentId');
        const postId = parseUuid(req.params.postId, 'postId');
        const input = validateBody(jobPostUpdateSchema, req.body);

        const existing = await deps.prisma.jobPost.findFirst({
          where: { id: postId, recruitmentId },
        });
        if (!existing) {
          throw new NotFoundError('Job post not found');
        }

        const post = await deps.prisma.jobPost.update({
          where: { id: postId },
          data: {
            ...(input.postName !== undefined ? { postName: input.postName } : {}),
            ...(input.departmentName !== undefined ? { departmentName: input.departmentName } : {}),
            ...(input.vacancies !== undefined ? { vacancies: input.vacancies } : {}),
            ...(input.minAge !== undefined ? { minAge: input.minAge } : {}),
            ...(input.maxAge !== undefined ? { maxAge: input.maxAge } : {}),
            ...(input.allowedCategories !== undefined
              ? { allowedCategories: input.allowedCategories ?? undefined }
              : {}),
            ...(input.allowedGenders !== undefined
              ? { allowedGenders: input.allowedGenders ?? undefined }
              : {}),
            ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
          },
        });
        res.status(200).json({ post });
      } catch (err) {
        next(err);
      }
    },
  );

  router.get(
    '/applications/submitted',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        if (!verifySecret(req.header('x-admin-secret'), deps.adminSecret)) {
          throw new UnauthorizedError('Valid x-admin-secret header is required');
        }

        const rawExamId = req.query.examId;
        const rawApplicationId = req.query.applicationId;
        const rawReferenceNumber = req.query.referenceNumber;
        const examId =
          typeof rawExamId === 'string' && rawExamId.trim() !== ''
            ? parseUuid(rawExamId.trim(), 'examId')
            : undefined;
        const applicationId =
          typeof rawApplicationId === 'string' && rawApplicationId.trim() !== ''
            ? parseUuid(rawApplicationId.trim(), 'applicationId')
            : undefined;
        const referenceNumber =
          typeof rawReferenceNumber === 'string' && rawReferenceNumber.trim() !== ''
            ? rawReferenceNumber.trim().toUpperCase()
            : undefined;

        const applications = await deps.prisma.application.findMany({
          where: {
            status: ApplicationStatus.SUBMITTED,
            submittedAt: { not: null },
            ...(examId ? { recruitmentId: examId } : {}),
            ...(applicationId ? { id: applicationId } : {}),
            ...(referenceNumber ? { referenceNumber } : {}),
          },
          orderBy: [{ submittedAt: 'asc' }, { id: 'asc' }],
          select: {
            id: true,
            candidateId: true,
            recruitmentId: true,
            referenceNumber: true,
            submittedAt: true,
            disabilityStatus: true,
            requiresScribe: true,
            recruitment: {
              select: {
                isTestData: true,
              },
            },
            candidate: {
              select: {
                userId: true,
              },
            },
            districtPreferences: {
              orderBy: { preferenceRank: 'asc' },
              select: {
                districtId: true,
                district: true,
                preferenceRank: true,
              },
            },
            payments: {
              orderBy: { createdAt: 'desc' },
              select: {
                status: true,
              },
            },
            feeWaiver: {
              select: {
                id: true,
              },
            },
          },
        });

        res.status(200).json({
          applications: applications
            .filter((app) => app.submittedAt !== null)
            .map((app) => {
              const settledPayment = app.payments.find(
                (p) =>
                  p.status === PaymentStatus.SUCCESS || p.status === PaymentStatus.WAIVED,
              );
              const latestPaymentStatus =
                settledPayment?.status ??
                (app.feeWaiver ? PaymentStatus.WAIVED : app.payments[0]?.status ?? 'UNPAID');
              const paymentSettled =
                Boolean(app.feeWaiver) || Boolean(settledPayment);

              return {
                applicationId: app.id,
                candidateId: app.candidateId,
                userId: app.candidate.userId,
                examId: app.recruitmentId,
                referenceNumber: app.referenceNumber,
                submittedAt: app.submittedAt!.toISOString(),
                disabilityStatus: app.disabilityStatus,
                requiresScribe: app.requiresScribe,
                isTestData: app.recruitment.isTestData,
                paymentStatus: latestPaymentStatus,
                paymentSettled,
                districtPreferences: app.districtPreferences
                  .filter((pref) => Boolean(pref.districtId))
                  .map((pref) => ({
                    districtId: pref.districtId!,
                    districtName: pref.district,
                    preferenceRank: pref.preferenceRank,
                  })),
              };
            }),
        });
      } catch (err) {
        next(err);
      }
    },
  );

  router.get(
    '/applications/:applicationId/admit-card-data',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        if (!verifySecret(req.header('x-admin-secret'), deps.adminSecret)) {
          throw new UnauthorizedError('Valid x-admin-secret header is required');
        }
        const applicationId = parseUuid(req.params.applicationId, 'applicationId');

        const application = await deps.prisma.application.findUnique({
          where: { id: applicationId },
          include: {
            recruitment: {
              select: { id: true, title: true },
            },
            candidate: {
              select: {
                id: true,
                userId: true,
                fullName: true,
                dateOfBirth: true,
                gender: true,
                category: true,
              },
            },
            documents: {
              where: { documentType: DocumentType.PHOTOGRAPH },
              select: {
                id: true,
                objectKey: true,
                fileName: true,
                mimeType: true,
                fileSize: true,
              },
            },
          },
        });

        if (!application || application.status !== ApplicationStatus.SUBMITTED) {
          throw new NotFoundError('Submitted application not found');
        }

        const photo = application.documents[0] ?? null;

        res.status(200).json({
          applicationId: application.id,
          candidateId: application.candidateId,
          userId: application.candidate.userId,
          examId: application.recruitmentId,
          examTitle: application.recruitment.title,
          referenceNumber: application.referenceNumber,
          candidateName: application.candidate.fullName ?? 'Candidate',
          dateOfBirth: application.candidate.dateOfBirth
            ? application.candidate.dateOfBirth.toISOString().slice(0, 10)
            : null,
          gender: application.candidate.gender,
          category: application.candidate.category,
          disabilityStatus: application.disabilityStatus,
          requiresScribe: application.requiresScribe,
          submittedAt: application.submittedAt?.toISOString() ?? null,
          photograph: photo
            ? {
                documentId: photo.id,
                fileName: photo.fileName,
                mimeType: photo.mimeType,
                fileSize: photo.fileSize,
              }
            : null,
        });
      } catch (err) {
        next(err);
      }
    },
  );

  router.get(
    '/applications/:applicationId/photograph',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        if (!verifySecret(req.header('x-admin-secret'), deps.adminSecret)) {
          throw new UnauthorizedError('Valid x-admin-secret header is required');
        }
        if (!deps.storage) {
          throw new BadGatewayError('Object storage is not configured');
        }
        const applicationId = parseUuid(req.params.applicationId, 'applicationId');

        const photo = await deps.prisma.applicationDocument.findUnique({
          where: {
            applicationId_documentType: {
              applicationId,
              documentType: DocumentType.PHOTOGRAPH,
            },
          },
        });
        if (!photo) {
          throw new NotFoundError('Candidate photograph not found');
        }

        const object = await deps.storage.getObjectStream(photo.objectKey);
        res.setHeader('Content-Type', photo.mimeType || object.contentType || 'image/jpeg');
        res.setHeader('Content-Disposition', `inline; filename="${photo.fileName}"`);
        object.stream.on('error', (streamErr) => {
          if (!res.headersSent) {
            next(new BadGatewayError(`Failed to read photograph from storage: ${streamErr.message}`));
          } else {
            res.destroy(streamErr);
          }
        });
        object.stream.pipe(res);
      } catch (err) {
        next(err);
      }
    },
  );

  router.get(
    '/applications/:applicationId/summary',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        assertAdminRequest(req, deps.adminSecret);
        const applicationId = parseUuid(req.params.applicationId, 'applicationId');
        const app = await deps.prisma.application.findUnique({
          where: { id: applicationId },
          include: {
            candidate: {
              include: {
                user: { select: { id: true, email: true, mobile: true } },
              },
            },
            selectedJobPosts: {
              orderBy: { preferenceOrder: 'asc' },
              include: { jobPost: true },
            },
          },
        });
        if (!app) {
          throw new NotFoundError('Application not found');
        }
        res.status(200).json({
          applicationId: app.id,
          candidateId: app.candidateId,
          userId: app.candidate.userId,
          examId: app.recruitmentId,
          referenceNumber: app.referenceNumber,
          fullName: app.candidate.fullName,
          email: app.candidate.user.email,
          mobile: app.candidate.user.mobile,
          selectedJobPosts: app.selectedJobPosts.map((sp) => ({
            jobPostId: sp.jobPostId,
            postCode: sp.jobPost.postCode,
            postName: sp.jobPost.postName,
            departmentName: sp.jobPost.departmentName,
            preferenceOrder: sp.preferenceOrder,
          })),
        });
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
