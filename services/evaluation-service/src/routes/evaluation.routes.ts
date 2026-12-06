import { Router, type NextFunction, type Request, type Response } from 'express';
import { ScoringBatchType, type PrismaClient } from '../../generated/prisma/index.js';
import {
  requireAdminSecret,
  requireCandidateAuth,
  requireCandidateOrAdmin,
} from '../auth.js';
import type { EvaluationService } from '../services/evaluation.service.js';
import {
  claimScoringJobSchema,
  completeScoringJobSchema,
  failScoringJobSchema,
  parseUuid,
  publishProvisionalKeySchema,
  publishResultsSchema,
  recoverScoringJobsSchema,
  reviseAnswerKeySchema,
  triggerScoringSchema,
  validateBody,
} from '../validation.js';

export interface EvaluationRouterDeps {
  evaluationService: EvaluationService;
  prisma?: PrismaClient;
  jwtSecret: string;
  adminSecret: string;
  hubKeyPepper?: string;
}

export function createEvaluationRouters(deps: EvaluationRouterDeps) {
  const guardAdmin = requireAdminSecret(deps.adminSecret, {
    prisma: deps.prisma,
    hubKeyPepper: deps.hubKeyPepper,
    jwtSecret: deps.jwtSecret,
  });
  const guardCandidate = requireCandidateAuth(deps.jwtSecret);
  const guardCandidateOrAdmin = requireCandidateOrAdmin(deps.jwtSecret, deps.adminSecret);

  const answerKeysRouter = Router();

  answerKeysRouter.post(
    '/provisional',
    guardAdmin,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const input = validateBody(publishProvisionalKeySchema, req.body);
        const result = await deps.evaluationService.publishProvisionalAnswerKey(input);
        res.status(201).json(result);
      } catch (err) {
        next(err);
      }
    },
  );

  answerKeysRouter.post(
    '/exams/:examId/revise',
    guardAdmin,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const examId = parseUuid(req.params.examId, 'examId');
        const input = validateBody(reviseAnswerKeySchema, req.body);
        const result = await deps.evaluationService.reviseAnswerKey({
          examId,
          ...input,
        });
        res.status(201).json(result);
      } catch (err) {
        next(err);
      }
    },
  );

  answerKeysRouter.get(
    '/exams/:examId',
    guardAdmin,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const examId = parseUuid(req.params.examId, 'examId');
        const versions = await deps.evaluationService.listAnswerKeyVersions(examId);
        res.status(200).json({ examId, versions });
      } catch (err) {
        next(err);
      }
    },
  );

  const scoringRouter = Router();

  scoringRouter.post(
    '/trigger',
    guardAdmin,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const input = validateBody(triggerScoringSchema, req.body);
        const result = await deps.evaluationService.triggerScoringBatch(
          input.examId,
          ScoringBatchType.INITIAL,
        );
        res.status(result.idempotentReplay ? 200 : 202).json(result);
      } catch (err) {
        next(err);
      }
    },
  );

  scoringRouter.get(
    '/batches',
    guardAdmin,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const examId = parseUuid(req.query.examId, 'examId');
        const batches = await deps.evaluationService.listScoringBatches(examId);
        res.status(200).json({ examId, batches });
      } catch (err) {
        next(err);
      }
    },
  );

  scoringRouter.get(
    '/batches/:batchId',
    guardAdmin,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const batchId = parseUuid(req.params.batchId, 'batchId');
        const result = await deps.evaluationService.getBatchStatus(batchId);
        res.status(200).json(result);
      } catch (err) {
        next(err);
      }
    },
  );

  scoringRouter.post(
    '/batches/:batchId/recover',
    guardAdmin,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const batchId = parseUuid(req.params.batchId, 'batchId');
        const result = await deps.evaluationService.recoverIncompleteJobs({ batchId });
        res.status(200).json(result);
      } catch (err) {
        next(err);
      }
    },
  );

  const internalScoringRouter = Router();

  internalScoringRouter.post(
    '/scoring/jobs/:jobId/claim',
    guardAdmin,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const jobId = parseUuid(req.params.jobId, 'jobId');
        const input = validateBody(claimScoringJobSchema, req.body);
        const result = await deps.evaluationService.claimScoringJob(jobId, input);
        res.status(200).json(result);
      } catch (err) {
        next(err);
      }
    },
  );

  internalScoringRouter.post(
    '/scoring/jobs/:jobId/complete',
    guardAdmin,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const jobId = parseUuid(req.params.jobId, 'jobId');
        const input = validateBody(completeScoringJobSchema, req.body);
        const result = await deps.evaluationService.completeScoringJob(jobId, input);
        res.status(200).json(result);
      } catch (err) {
        next(err);
      }
    },
  );

  internalScoringRouter.post(
    '/scoring/jobs/:jobId/fail',
    guardAdmin,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const jobId = parseUuid(req.params.jobId, 'jobId');
        const input = validateBody(failScoringJobSchema, req.body);
        const result = await deps.evaluationService.failScoringJob(jobId, input);
        res.status(200).json(result);
      } catch (err) {
        next(err);
      }
    },
  );

  internalScoringRouter.post(
    '/scoring/recover',
    guardAdmin,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const input = validateBody(recoverScoringJobsSchema, req.body ?? {});
        const result = await deps.evaluationService.recoverIncompleteJobs(input);
        res.status(200).json(result);
      } catch (err) {
        next(err);
      }
    },
  );

  const resultsRouter = Router();

  resultsRouter.post(
    '/exams/:examId/normalise',
    guardAdmin,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const examId = parseUuid(req.params.examId, 'examId');
        const result = await deps.evaluationService.computeAndPersistNormalisation(examId);
        res.status(200).json(result);
      } catch (err) {
        next(err);
      }
    },
  );

  resultsRouter.get(
    '/exams/:examId/readiness',
    guardAdmin,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const examId = parseUuid(req.params.examId, 'examId');
        const readiness = await deps.evaluationService.getPublicationReadiness(examId);
        res.status(200).json(readiness);
      } catch (err) {
        next(err);
      }
    },
  );

  resultsRouter.post(
    '/exams/:examId/publish',
    guardAdmin,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const examId = parseUuid(req.params.examId, 'examId');
        const input = validateBody(publishResultsSchema, req.body ?? {});
        const publication = await deps.evaluationService.publishOrScheduleResults(examId, input);
        res.status(200).json({ publication });
      } catch (err) {
        next(err);
      }
    },
  );

  resultsRouter.post(
    '/exams/:examId/check-schedule',
    guardAdmin,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const examId = parseUuid(req.params.examId, 'examId');
        const body = (req.body ?? {}) as { currentTime?: string };
        const publication = await deps.evaluationService.evaluateScheduledPublication(
          examId,
          body.currentTime,
        );
        res.status(200).json({ publication });
      } catch (err) {
        next(err);
      }
    },
  );

  resultsRouter.get(
    '/exams/:examId/admin',
    guardAdmin,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const examId = parseUuid(req.params.examId, 'examId');
        const overview = await deps.evaluationService.getAdminResultsOverview(examId);
        res.status(200).json(overview);
      } catch (err) {
        next(err);
      }
    },
  );

  resultsRouter.get('/me', guardCandidate, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const results = await deps.evaluationService.listMyResults(req.auth!.userId);
      res.status(200).json({ results });
    } catch (err) {
      next(err);
    }
  });

  resultsRouter.get(
    '/application/:applicationId',
    guardCandidateOrAdmin,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const applicationId = parseUuid(req.params.applicationId, 'applicationId');
        const result = await deps.evaluationService.getCandidateResultByApplicationId(
          applicationId,
          {
            userId: req.auth?.userId,
            isAdmin: req.isAdmin,
          },
        );
        res.status(200).json(result);
      } catch (err) {
        next(err);
      }
    },
  );

  return {
    answerKeysRouter,
    scoringRouter,
    internalScoringRouter,
    resultsRouter,
  };
}
