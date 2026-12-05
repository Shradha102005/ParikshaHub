import { Router, type NextFunction, type Request, type Response } from 'express';
import type { PrismaClient } from '../../generated/prisma/index.js';
import { NotFoundError } from '../errors.js';
import { parseUuid } from '../validation.js';

export interface LocationsRouterDeps {
  prisma: PrismaClient;
}

export function createLocationsRouter(deps: LocationsRouterDeps): Router {
  const router = Router();

  router.get('/states', async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const states = await deps.prisma.state.findMany({
        where: { isActive: true },
        orderBy: { name: 'asc' },
        select: {
          id: true,
          country: true,
          name: true,
          code: true,
          isActive: true,
        },
      });

      res.status(200).json({ states });
    } catch (err) {
      next(err);
    }
  });

  router.get(
    '/states/:stateId/districts',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const stateId = parseUuid(req.params.stateId, 'stateId');

        const state = await deps.prisma.state.findUnique({
          where: { id: stateId },
          select: {
            id: true,
            country: true,
            name: true,
            code: true,
            isActive: true,
          },
        });

        if (!state || !state.isActive) {
          throw new NotFoundError('State not found');
        }

        const districts = await deps.prisma.district.findMany({
          where: { stateId: state.id, isActive: true },
          orderBy: { name: 'asc' },
          select: {
            id: true,
            stateId: true,
            name: true,
            code: true,
            isActive: true,
          },
        });

        res.status(200).json({ state, districts });
      } catch (err) {
        next(err);
      }
    },
  );

  router.get('/districts', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const rawStateId = req.query.stateId;
      const stateId =
        typeof rawStateId === 'string' && rawStateId.trim() !== ''
          ? parseUuid(rawStateId.trim(), 'stateId')
          : undefined;

      const districts = await deps.prisma.district.findMany({
        where: {
          isActive: true,
          state: { isActive: true },
          ...(stateId ? { stateId } : {}),
        },
        orderBy: { name: 'asc' },
        select: {
          id: true,
          stateId: true,
          name: true,
          code: true,
          isActive: true,
          state: {
            select: {
              id: true,
              country: true,
              name: true,
              code: true,
            },
          },
        },
      });

      res.status(200).json({ districts });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
