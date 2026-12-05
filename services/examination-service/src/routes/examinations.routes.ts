import { Router, type NextFunction, type Request, type Response } from 'express';
import { requireAdminSecret } from '../auth.js';
import type { AllocationService } from '../services/allocation.service.js';
import { parseUuid, updateScheduleSchema, validateBody } from '../validation.js';

export interface ExaminationsRouterDeps {
  allocationService: AllocationService;
  adminSecret: string;
}

export function createExaminationsRouter(deps: ExaminationsRouterDeps): Router {
  const router = Router();
  const guardAdmin = requireAdminSecret(deps.adminSecret);

  router.get(
    '/:examId/schedule',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const examId = parseUuid(req.params.examId, 'examId');
        const schedule = await deps.allocationService.getSchedule(examId);
        res.status(200).json({ schedule });
      } catch (err) {
        next(err);
      }
    },
  );

  router.put(
    '/:examId/schedule',
    guardAdmin,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const examId = parseUuid(req.params.examId, 'examId');
        const input = validateBody(updateScheduleSchema, req.body);
        const schedule = await deps.allocationService.upsertSchedule(examId, input);
        res.status(200).json({ schedule });
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
