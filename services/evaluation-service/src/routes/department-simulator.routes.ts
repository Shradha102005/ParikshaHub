import { timingSafeEqual } from 'node:crypto';
import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { ForbiddenError, UnauthorizedError } from '../errors.js';
import type { DepartmentSimulatorService } from '../services/department-simulator.js';
import { parseUuid, validateBody } from '../validation.js';

function verifySecret(headerValue: string | undefined, expectedSecret: string): boolean {
  if (!headerValue || !expectedSecret) return false;
  const a = Buffer.from(headerValue, 'utf8');
  const b = Buffer.from(expectedSecret, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

const configSchema = z
  .object({
    failNextRequests: z.number().int().min(0).max(1000),
  })
  .strict();

const meritHandoffSchema = z
  .object({
    examId: z.string().uuid(),
    resultVersion: z.number().int().positive().optional(),
  })
  .strict();

const retrySchema = z
  .object({
    examId: z.string().uuid().optional(),
  })
  .strict();

export function createDepartmentSimulatorRouter(deps: {
  departmentService: DepartmentSimulatorService;
  adminSecret: string;
}): Router {
  const router = Router();

  const guardAdmin = (req: Request, _res: Response, next: NextFunction) => {
    const header = req.header('x-admin-secret');
    if (header && verifySecret(header, deps.adminSecret)) {
      next();
      return;
    }
    if (req.header('authorization')) {
      next(new ForbiddenError('Admin credentials required for department simulator endpoints'));
      return;
    }
    next(new UnauthorizedError('Valid x-admin-secret header is required'));
  };

  router.get('/config', guardAdmin, async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const config = await deps.departmentService.getConfig();
      res.status(200).json({ config });
    } catch (err) {
      next(err);
    }
  });

  router.post('/config', guardAdmin, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const input = validateBody(configSchema, req.body ?? {});
      const config = await deps.departmentService.updateConfig(input);
      res.status(200).json({ config });
    } catch (err) {
      next(err);
    }
  });

  router.post(
    '/merit-handoff',
    guardAdmin,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const input = validateBody(meritHandoffSchema, req.body);
        const result = await deps.departmentService.handoffExamMeritList(input.examId, {
          resultVersion: input.resultVersion,
        });
        const status = result.failedCount > 0 && result.deliveredCount === 0 ? 503 : 200;
        res.status(status).json(result);
      } catch (err) {
        next(err);
      }
    },
  );

  router.post('/retry', guardAdmin, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const input = validateBody(retrySchema, req.body ?? {});
      const result = await deps.departmentService.retryFailedSubmissions(input.examId);
      const status = result.stillFailedCount > 0 && result.deliveredCount === 0 ? 503 : 200;
      res.status(status).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.get(
    '/submissions',
    guardAdmin,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const examId =
          typeof req.query.examId === 'string' && req.query.examId.trim()
            ? parseUuid(req.query.examId.trim(), 'examId')
            : undefined;
        const submissions = await deps.departmentService.listSubmissions(examId);
        res.status(200).json({ submissions });
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
