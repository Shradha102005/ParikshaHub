import { Router, type NextFunction, type Request, type Response } from 'express';
import { RecruitmentStatus, type PrismaClient } from '../../generated/prisma/index.js';
import { BadRequestError, NotFoundError } from '../errors.js';
import { parseUuid } from '../validation.js';

export interface RecruitmentRouterDeps {
  prisma: PrismaClient;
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
      });

      if (!recruitment || recruitment.status === RecruitmentStatus.DRAFT || recruitment.isTestData) {
        throw new NotFoundError('Recruitment not found');
      }

      res.status(200).json({ recruitment });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
