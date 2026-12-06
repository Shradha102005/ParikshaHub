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
import { BadGatewayError, NotFoundError, UnauthorizedError } from '../errors.js';
import type { DocumentStorage } from '../storage/minio.js';
import { parseUuid, validateBody } from '../validation.js';

const createInternalRecruitmentSchema = z
  .object({
    title: z.string().trim().min(3).max(200),
    description: z.string().trim().min(3).max(1000).optional(),
    totalVacancies: z.number().int().positive().max(100000).optional(),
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
    examinationFee: z.number().int().nonnegative().max(100000).optional(),
    status: z.nativeEnum(RecruitmentStatus).optional(),
    isTestData: z.boolean().optional(),
  })
  .strict();

export interface InternalApplicationsRouterDeps {
  prisma: PrismaClient;
  adminSecret: string;
  storage?: DocumentStorage;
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
        if (!verifySecret(req.header('x-admin-secret'), deps.adminSecret)) {
          throw new UnauthorizedError('Valid x-admin-secret header is required');
        }
        const input = validateBody(createInternalRecruitmentSchema, req.body);
        const now = new Date();
        const recruitment = await deps.prisma.recruitment.create({
          data: {
            title: input.title,
            description: input.description ?? input.title,
            totalVacancies: input.totalVacancies ?? 100,
            applicationStartDate: new Date(now.getTime() - 60_000),
            applicationEndDate: new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000),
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
        if (!verifySecret(req.header('x-admin-secret'), deps.adminSecret)) {
          throw new UnauthorizedError('Valid x-admin-secret header is required');
        }

        const includeTest =
          typeof req.query.includeTest === 'string' &&
          req.query.includeTest.trim().toLowerCase() === 'true';

        const recruitments = await deps.prisma.recruitment.findMany({
          where: includeTest ? {} : { isTestData: false },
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
        if (!verifySecret(req.header('x-admin-secret'), deps.adminSecret)) {
          throw new UnauthorizedError('Valid x-admin-secret header is required');
        }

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
    '/applications/submitted',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        if (!verifySecret(req.header('x-admin-secret'), deps.adminSecret)) {
          throw new UnauthorizedError('Valid x-admin-secret header is required');
        }

        const rawExamId = req.query.examId;
        const rawApplicationId = req.query.applicationId;
        const examId =
          typeof rawExamId === 'string' && rawExamId.trim() !== ''
            ? parseUuid(rawExamId.trim(), 'examId')
            : undefined;
        const applicationId =
          typeof rawApplicationId === 'string' && rawApplicationId.trim() !== ''
            ? parseUuid(rawApplicationId.trim(), 'applicationId')
            : undefined;

        const applications = await deps.prisma.application.findMany({
          where: {
            status: ApplicationStatus.SUBMITTED,
            submittedAt: { not: null },
            ...(examId ? { recruitmentId: examId } : {}),
            ...(applicationId ? { id: applicationId } : {}),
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

  return router;
}
