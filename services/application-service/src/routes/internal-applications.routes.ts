import { timingSafeEqual } from 'node:crypto';
import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import {
  ApplicationStatus,
  PaymentStatus,
  RecruitmentStatus,
  type PrismaClient,
} from '../../generated/prisma/index.js';
import { UnauthorizedError } from '../errors.js';
import { parseUuid, validateBody } from '../validation.js';

const createInternalRecruitmentSchema = z
  .object({
    title: z.string().trim().min(3).max(200),
    description: z.string().trim().min(3).max(1000).optional(),
    totalVacancies: z.number().int().positive().max(100000).optional(),
    examinationFee: z.number().int().nonnegative().max(100000).optional(),
  })
  .strict();

export interface InternalApplicationsRouterDeps {
  prisma: PrismaClient;
  adminSecret: string;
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
            status: RecruitmentStatus.OPEN,
          },
        });
        res.status(201).json({ recruitment });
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

  return router;
}
