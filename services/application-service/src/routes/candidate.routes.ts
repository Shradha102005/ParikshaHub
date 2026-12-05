import { Router, type NextFunction, type Request, type Response } from 'express';
import { Role, type PrismaClient } from '../../generated/prisma/index.js';
import { createAuthMiddleware, requireRole } from '../auth/middleware.js';
import { BadRequestError, NotFoundError } from '../errors.js';
import { parseValidDateOfBirth, updateProfileSchema, validateBody } from '../validation.js';

export interface CandidateRouterDeps {
  prisma: PrismaClient;
  jwtSecret: string;
}

const profileInclude = {
  state: { select: { id: true, country: true, name: true, code: true } },
  district: { select: { id: true, stateId: true, name: true, code: true } },
};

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
          profile: { include: profileInclude },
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

      let resolvedStateId =
        input.stateId !== undefined ? input.stateId : existing.stateId;
      let resolvedDistrictId =
        input.districtId !== undefined ? input.districtId : existing.districtId;

      if (input.stateId === null && input.districtId === undefined) {
        resolvedDistrictId = null;
      }

      if (resolvedStateId) {
        const state = await deps.prisma.state.findUnique({
          where: { id: resolvedStateId },
          select: { id: true, isActive: true },
        });
        if (!state || !state.isActive) {
          throw new BadRequestError('Invalid or unknown stateId');
        }
      }

      if (resolvedDistrictId) {
        const district = await deps.prisma.district.findUnique({
          where: { id: resolvedDistrictId },
          select: { id: true, stateId: true, isActive: true },
        });
        if (!district || !district.isActive) {
          throw new BadRequestError('Invalid or unknown districtId');
        }
        if (!resolvedStateId) {
          resolvedStateId = district.stateId;
        } else if (district.stateId !== resolvedStateId) {
          throw new BadRequestError('Selected district does not belong to the selected state');
        }
      }

      const profile = await deps.prisma.candidateProfile.update({
        where: { userId: req.auth!.userId },
        data: {
          fullName: input.fullName,
          dateOfBirth: dob,
          gender: input.gender ?? null,
          address: input.address ?? null,
          category: input.category ?? null,
          stateId: resolvedStateId ?? null,
          districtId: resolvedDistrictId ?? null,
        },
        include: profileInclude,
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
