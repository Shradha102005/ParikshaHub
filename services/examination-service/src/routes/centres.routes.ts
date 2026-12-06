import { Router, type NextFunction, type Request, type Response } from 'express';
import { requireAdminSecret, verifyAdminSecret } from '../auth.js';
import { BadRequestError } from '../errors.js';
import type { AllocationService } from '../services/allocation.service.js';
import type { CentreService } from '../services/centre.service.js';
import {
  cancelCentreSchema,
  createCentreSchema,
  parseUuid,
  updateCentreSchema,
  validateBody,
} from '../validation.js';

export interface CentresRouterDeps {
  centreService: CentreService;
  allocationService?: AllocationService;
  adminSecret: string;
}

export function createCentresRouter(deps: CentresRouterDeps): Router {
  const router = Router();
  const guardAdmin = requireAdminSecret(deps.adminSecret);

  router.post('/', guardAdmin, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const input = validateBody(createCentreSchema, req.body);
      const centre = await deps.centreService.createCentre(input);
      res.status(201).json({ centre });
    } catch (err) {
      next(err);
    }
  });

  router.patch('/:id', guardAdmin, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = parseUuid(req.params.id, 'centreId');
      const input = validateBody(updateCentreSchema, req.body);
      const centre = await deps.centreService.updateCentre(id, input);
      res.status(200).json({ centre });
    } catch (err) {
      next(err);
    }
  });

  if (deps.allocationService) {
    router.post(
      '/:id/cancel',
      guardAdmin,
      async (req: Request, res: Response, next: NextFunction) => {
        try {
          const centreId = parseUuid(req.params.id, 'centreId');
          const input = validateBody(cancelCentreSchema, req.body);
          const result = await deps.allocationService!.cancelCentreForExam(
            centreId,
            input.examId,
            input.reason,
          );
          res.status(200).json(result);
        } catch (err) {
          next(err);
        }
      },
    );
  }

  router.get('/', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const rawDistrictId = req.query.districtId;
      const rawExamId = req.query.examId;
      const rawIsActive = req.query.isActive;

      const districtId =
        typeof rawDistrictId === 'string' && rawDistrictId.trim() !== ''
          ? parseUuid(rawDistrictId.trim(), 'districtId')
          : undefined;
      const examId =
        typeof rawExamId === 'string' && rawExamId.trim() !== ''
          ? parseUuid(rawExamId.trim(), 'examId')
          : undefined;

      let isActive: boolean | undefined;
      if (typeof rawIsActive === 'string' && rawIsActive.trim() !== '') {
        if (rawIsActive === 'true') isActive = true;
        else if (rawIsActive === 'false') isActive = false;
        else throw new BadRequestError('isActive query parameter must be "true" or "false"');
      }

      const isAdmin = verifyAdminSecret(req.header('x-admin-secret'), deps.adminSecret);
      const includeTest =
        isAdmin &&
        typeof req.query.includeTest === 'string' &&
        req.query.includeTest.trim().toLowerCase() === 'true';

      let isSimulation: boolean | undefined;
      if (typeof req.query.isSimulation === 'string' && req.query.isSimulation.trim() !== '') {
        if (req.query.isSimulation === 'true') isSimulation = true;
        else if (req.query.isSimulation === 'false') isSimulation = false;
        else throw new BadRequestError('isSimulation query parameter must be "true" or "false"');
      }

      const centres = await deps.centreService.listCentres({
        districtId,
        isActive,
        examId,
        includeTest,
        isSimulation,
      });

      res.status(200).json({ centres });
    } catch (err) {
      next(err);
    }
  });

  router.get('/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = parseUuid(req.params.id, 'centreId');
      const rawExamId = req.query.examId;
      const examId =
        typeof rawExamId === 'string' && rawExamId.trim() !== ''
          ? parseUuid(rawExamId.trim(), 'examId')
          : undefined;

      const isAdmin = verifyAdminSecret(req.header('x-admin-secret'), deps.adminSecret);
      const centre = await deps.centreService.getCentreById(id, {
        examId,
        includeTest: isAdmin,
      });
      res.status(200).json({ centre });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
