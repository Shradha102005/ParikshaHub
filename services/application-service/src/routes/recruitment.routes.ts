import { Router, type NextFunction, type Request, type Response } from 'express';
import { RecruitmentStatus, Role, type PrismaClient } from '../../generated/prisma/index.js';
import { createAuthMiddleware, requireRole } from '../auth/middleware.js';
import { BadRequestError, NotFoundError } from '../errors.js';
import {
  computeCandidateAge,
  evaluateJobPostEligibility,
} from '../services/job-posts.js';
import { parseUuid } from '../validation.js';

export interface RecruitmentRouterDeps {
  prisma: PrismaClient;
  jwtSecret?: string;
}

export function createRecruitmentRouter(deps: RecruitmentRouterDeps): Router {
  const router = Router();

  router.get('/', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const statusParam = req.query.status;
      let statusFilter: RecruitmentStatus[] = [
        RecruitmentStatus.OPEN,
        RecruitmentStatus.CLOSED,
      ];

      if (typeof statusParam === 'string' && statusParam.trim() !== '') {
        if (
          statusParam !== RecruitmentStatus.OPEN &&
          statusParam !== RecruitmentStatus.CLOSED
        ) {
          throw new BadRequestError('Invalid status filter; allowed values are OPEN or CLOSED');
        }
        statusFilter = [statusParam];
      }

      const recruitments = await deps.prisma.recruitment.findMany({
        where: {
          status: { in: statusFilter },
          isTestData: false,
        },
        include: {
          jobPosts: {
            where: { isActive: true },
            orderBy: { postCode: 'asc' },
          },
        },
        orderBy: { applicationStartDate: 'desc' },
      });

      res.status(200).json({ recruitments });
    } catch (err) {
      next(err);
    }
  });

  router.get('/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = parseUuid(req.params.id, 'recruitmentId');
      const recruitment = await deps.prisma.recruitment.findUnique({
        where: { id },
        include: {
          jobPosts: {
            where: { isActive: true },
            orderBy: { postCode: 'asc' },
          },
        },
      });

      if (!recruitment || recruitment.status === RecruitmentStatus.DRAFT || recruitment.isTestData) {
        throw new NotFoundError('Recruitment not found');
      }

      res.status(200).json({ recruitment });
    } catch (err) {
      next(err);
    }
  });

  router.get('/:id/posts', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = parseUuid(req.params.id, 'recruitmentId');
      const recruitment = await deps.prisma.recruitment.findUnique({
        where: { id },
        include: {
          jobPosts: {
            where: { isActive: true },
            orderBy: { postCode: 'asc' },
          },
        },
      });
      if (!recruitment || recruitment.status === RecruitmentStatus.DRAFT) {
        throw new NotFoundError('Recruitment not found');
      }
      res.status(200).json({ posts: recruitment.jobPosts });
    } catch (err) {
      next(err);
    }
  });

  if (deps.jwtSecret) {
    const authenticate = createAuthMiddleware(deps.jwtSecret, deps.prisma);
    router.get(
      '/:id/eligible-posts',
      authenticate,
      requireRole(Role.CANDIDATE),
      async (req: Request, res: Response, next: NextFunction) => {
        try {
          const id = parseUuid(req.params.id, 'recruitmentId');
          const [recruitment, profile] = await Promise.all([
            deps.prisma.recruitment.findUnique({
              where: { id },
              include: {
                jobPosts: {
                  where: { isActive: true },
                  orderBy: { postCode: 'asc' },
                },
              },
            }),
            deps.prisma.candidateProfile.findUnique({
              where: { userId: req.auth!.userId },
              select: { dateOfBirth: true, category: true, gender: true },
            }),
          ]);

          if (!recruitment || recruitment.status === RecruitmentStatus.DRAFT) {
            throw new NotFoundError('Recruitment not found');
          }
          if (!profile) {
            throw new NotFoundError('Candidate profile not found');
          }

          const now = new Date();
          const candidateAge = computeCandidateAge(profile.dateOfBirth, now);
          const eligiblePosts: typeof recruitment.jobPosts = [];
          const ineligiblePosts: Array<{
            post: (typeof recruitment.jobPosts)[number];
            reasons: string[];
          }> = [];

          for (const post of recruitment.jobPosts) {
            const evalRes = evaluateJobPostEligibility(profile, post, now);
            if (evalRes.eligible) {
              eligiblePosts.push(post);
            } else {
              ineligiblePosts.push({ post, reasons: evalRes.reasons });
            }
          }

          res.status(200).json({
            recruitmentId: id,
            candidateAge,
            eligiblePosts,
            ineligiblePosts,
          });
        } catch (err) {
          next(err);
        }
      },
    );
  }

  return router;
}
