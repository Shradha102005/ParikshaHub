import { Router, type NextFunction, type Request, type Response } from 'express';
import { AllocationStatus } from '../../generated/prisma/index.js';
import {
  requireAdminSecret,
  requireCandidateAuth,
  requireCandidateOrAdmin,
} from '../auth.js';
import { BadRequestError } from '../errors.js';
import type { ApplicationServiceClient } from '../application-client.js';
import type { AdmitCardService } from '../services/admit-card.service.js';
import type { AllocationDeadlineScheduler } from '../services/allocation-scheduler.js';
import type { AllocationService } from '../services/allocation.service.js';
import {
  cancelCentreSchema,
  parseUuid,
  reallocateExamSchema,
  runAllocationSchema,
  schedulerTickSchema,
  validateBody,
} from '../validation.js';

export interface AllocationsRouterDeps {
  allocationService: AllocationService;
  admitCardService?: AdmitCardService;
  allocationScheduler?: AllocationDeadlineScheduler;
  applicationClient?: ApplicationServiceClient;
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
        examDate: input.examDate,
        shift: input.shift,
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
        let replacementBatch: unknown = null;
        if (deps.admitCardService && result.reallocatedApplicationIds?.length) {
          try {
            replacementBatch = await deps.admitCardService.triggerGenerationBatch(input.examId, {
              batchKind: 'REPLACEMENT',
              priority: 9,
              onlyApplicationIds: result.reallocatedApplicationIds,
            });
          } catch (err) {
            replacementBatch = {
              error: err instanceof Error ? err.message : 'failed_to_schedule',
            };
          }
        }

        if (
          deps.applicationClient?.getApplicationSummary &&
          deps.applicationClient?.dispatchNotification
        ) {
          for (const appId of result.reallocatedApplicationIds ?? []) {
            try {
              const contact = await deps.applicationClient.getApplicationSummary(appId);
              await deps.applicationClient.dispatchNotification({
                channel: 'SMS',
                idempotencyKey: `centre-reallocated:${input.examId}:${appId}`,
                recipient: contact?.mobile || contact?.email || appId,
                candidateId: contact?.candidateId,
                applicationId: appId,
                eventType: 'CENTRE_REALLOCATED',
                messageBody: `Examination centre updated for exam ${input.examId}. Replacement admit card queued.`,
              });
            } catch {
              // Non-fatal: simulator 503 injection or network blip must not fail reallocation
            }
          }
        }

        res.status(200).json({ ...result, replacementBatch });
      } catch (err) {
        next(err);
      }
    },
  );

  if (deps.allocationScheduler) {
    router.post(
      '/scheduler/tick',
      guardAdmin,
      async (req: Request, res: Response, next: NextFunction) => {
        try {
          const input = validateBody(schedulerTickSchema, req.body ?? {});
          const outcome = await deps.allocationScheduler!.runTick({
            nowOverride: input.currentTime ? new Date(input.currentTime) : undefined,
            examIdFilter: input.examId,
            includeTest: input.includeTest,
          });
          res.status(200).json(outcome);
        } catch (err) {
          next(err);
        }
      },
    );

    router.get(
      '/scheduler/status',
      guardAdmin,
      async (_req: Request, res: Response, next: NextFunction) => {
        try {
          const states = await deps.allocationScheduler!.listStates();
          res.status(200).json({ states });
        } catch (err) {
          next(err);
        }
      },
    );
  }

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

  router.get(
    '/internal/lookup',
    guardAdmin,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const rawApplicationId = req.query.applicationId;
        const rawReferenceNumber = req.query.referenceNumber;
        const rawExamId = req.query.examId;

        const applicationId =
          typeof rawApplicationId === 'string' && rawApplicationId.trim() !== ''
            ? parseUuid(rawApplicationId.trim(), 'applicationId')
            : undefined;
        const examId =
          typeof rawExamId === 'string' && rawExamId.trim() !== ''
            ? parseUuid(rawExamId.trim(), 'examId')
            : undefined;
        const referenceNumber =
          typeof rawReferenceNumber === 'string' && rawReferenceNumber.trim() !== ''
            ? rawReferenceNumber.trim()
            : undefined;

        const lookup = await deps.allocationService.lookupCandidateForEvaluation({
          applicationId,
          referenceNumber,
          examId,
        });
        res.status(200).json(lookup);
      } catch (err) {
        next(err);
      }
    },
  );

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
