import { Router, type NextFunction, type Request, type Response } from 'express';
import { AllocationStatus } from '../../generated/prisma/index.js';
import {
  requireAdminSecret,
  requireCandidateAuth,
  requireCandidateOrAdmin,
} from '../auth.js';
import { BadRequestError } from '../errors.js';
import type { AllocationService } from '../services/allocation.service.js';
import {
  cancelCentreSchema,
  parseUuid,
  reallocateExamSchema,
  runAllocationSchema,
  validateBody,
} from '../validation.js';

export interface AllocationsRouterDeps {
  allocationService: AllocationService;
  jwtSecret: string;
  adminSecret: string;
}

export function createAllocationsRouter(deps: AllocationsRouterDeps): Router {
  const router = Router();
  const guardAdmin = requireAdminSecret(deps.adminSecret);
  const guardCandidate = requireCandidateAuth(deps.jwtSecret);
  const guardCandidateOrAdmin = requireCandidateOrAdmin(deps.jwtSecret, deps.adminSecret);

  router.post('/run', guardAdmin, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const input = validateBody(runAllocationSchema, req.body);
      const result = await deps.allocationService.runAllocation(input.examId, {
        syncFromApplicationService: input.syncFromApplicationService,
        requirePaymentSettlement: input.requirePaymentSettlement,
      });
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post(
    '/centres/:centreId/cancel',
    guardAdmin,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const centreId = parseUuid(req.params.centreId, 'centreId');
        const input = validateBody(cancelCentreSchema, req.body);
        const result = await deps.allocationService.cancelCentreForExam(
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

  router.post(
    '/reallocate',
    guardAdmin,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const input = validateBody(reallocateExamSchema, req.body);
        const result = await deps.allocationService.runTargetedReallocation(input.examId);
        res.status(200).json(result);
      } catch (err) {
        next(err);
      }
    },
  );

  router.get('/lifecycle', guardAdmin, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const examId = parseUuid(req.query.examId, 'examId');
      const report = await deps.allocationService.getLifecycleReport(examId);
      res.status(200).json(report);
    } catch (err) {
      next(err);
    }
  });

  router.get('/summary', guardAdmin, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const examId = parseUuid(req.query.examId, 'examId');
      const summary = await deps.allocationService.getAllocationSummary(examId);
      res.status(200).json(summary);
    } catch (err) {
      next(err);
    }
  });

  router.get('/pending', guardAdmin, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const examId = parseUuid(req.query.examId, 'examId');
      const result = await deps.allocationService.listPendingCandidates(examId);
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.get('/history', guardAdmin, async (req: Request, res: Response, next: NextFunction) => {
    try {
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

      if (!examId && !applicationId) {
        throw new BadRequestError('Provide examId or applicationId query parameter');
      }

      const history = await deps.allocationService.listAllocationHistory({
        examId,
        applicationId,
      });
      res.status(200).json({ history });
    } catch (err) {
      next(err);
    }
  });

  router.get('/me', guardCandidate, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const allocations = await deps.allocationService.listCandidateAllocations(
        req.auth!.userId,
      );
      res.status(200).json({ allocations });
    } catch (err) {
      next(err);
    }
  });

  router.get(
    '/application/:applicationId',
    guardCandidateOrAdmin,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const applicationId = parseUuid(req.params.applicationId, 'applicationId');
        const allocation = await deps.allocationService.getAllocationByApplicationId(
          applicationId,
          {
            userId: req.auth?.userId,
            isAdmin: req.isAdmin,
          },
        );
        res.status(200).json({ allocation });
      } catch (err) {
        next(err);
      }
    },
  );

  router.get('/', guardAdmin, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const rawExamId = req.query.examId;
      const rawStatus = req.query.status;

      const examId =
        typeof rawExamId === 'string' && rawExamId.trim() !== ''
          ? parseUuid(rawExamId.trim(), 'examId')
          : undefined;

      let status: AllocationStatus | undefined;
      if (typeof rawStatus === 'string' && rawStatus.trim() !== '') {
        if (rawStatus === AllocationStatus.ALLOCATED) status = AllocationStatus.ALLOCATED;
        else if (rawStatus === AllocationStatus.UNALLOCATED) status = AllocationStatus.UNALLOCATED;
        else if (rawStatus === AllocationStatus.REALLOCATION_REQUIRED) {
          status = AllocationStatus.REALLOCATION_REQUIRED;
        } else {
          throw new BadRequestError(
            'status query parameter must be "ALLOCATED", "UNALLOCATED", or "REALLOCATION_REQUIRED"',
          );
        }
      }

      const allocations = await deps.allocationService.listAllocations({ examId, status });
      res.status(200).json({ allocations });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
