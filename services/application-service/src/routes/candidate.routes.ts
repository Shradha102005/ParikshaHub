import { Router, type NextFunction, type Request, type Response } from 'express';
import { Role, type PrismaClient } from '../../generated/prisma/index.js';
import { createAuthMiddleware, requireRole } from '../auth/middleware.js';
import { NotFoundError } from '../errors.js';
import { parseValidDateOfBirth, updateProfileSchema, validateBody } from '../validation.js';

export interface CandidateRouterDeps {
  prisma: PrismaClient;
  jwtSecret: string;
}

export function createCandidateRouter(deps: CandidateRouterDeps): Router {
  const router = Router();
  const authenticate = createAuthMiddleware(deps.jwtSecret, deps.prisma);

  router.use(authenticate, requireRole(Role.CANDIDATE));

  router.get('/me', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const user = await deps.prisma.user.findUnique({
        where: { id: req.auth!.userId },
        select: {
          id: true,
          email: true,
          mobile: true,
          role: true,
          isActive: true,
          createdAt: true,
          updatedAt: true,
          profile: true,
        },
      });

      if (!user || !user.profile) {
        throw new NotFoundError('Candidate profile not found');
      }

      res.status(200).json({
        account: {
          id: user.id,
          email: user.email,
          mobile: user.mobile,
          role: user.role,
          isActive: user.isActive,
          createdAt: user.createdAt,
          updatedAt: user.updatedAt,
        },
        profile: user.profile,
      });
    } catch (err) {
      next(err);
    }
  });

  router.patch('/me', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const input = validateBody(updateProfileSchema, req.body);
      const dob = parseValidDateOfBirth(input.dateOfBirth);

      const existing = await deps.prisma.candidateProfile.findUnique({
        where: { userId: req.auth!.userId },
      });

      if (!existing) {
        throw new NotFoundError('Candidate profile not found');
      }

      const profile = await deps.prisma.candidateProfile.update({
        where: { userId: req.auth!.userId },
        data: {
          fullName: input.fullName,
          dateOfBirth: dob,
          gender: input.gender ?? null,
          address: input.address ?? null,
          category: input.category ?? null,
        },
      });

      const account = await deps.prisma.user.findUnique({
        where: { id: req.auth!.userId },
        select: {
          id: true,
          email: true,
          mobile: true,
          role: true,
          isActive: true,
          createdAt: true,
          updatedAt: true,
        },
      });

      res.status(200).json({ account, profile });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
