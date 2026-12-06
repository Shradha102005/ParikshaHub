import { Router, type NextFunction, type Request, type Response } from 'express';
import {
  requireAdminSecret,
  requireCandidateAuth,
  requireCandidateOrAdmin,
} from '../auth.js';
import { BadRequestError } from '../errors.js';
import type { AdmitCardService } from '../services/admit-card.service.js';
import type { AdmitCardStorage } from '../storage/minio.js';
import {
  claimAdmitCardJobSchema,
  completeAdmitCardJobSchema,
  failAdmitCardJobSchema,
  parseUuid,
  recoverAdmitCardJobsSchema,
  triggerAdmitCardGenerationSchema,
  validateBody,
  verifyAdmitCardSchema,
} from '../validation.js';

export interface AdmitCardsRouterDeps {
  admitCardService: AdmitCardService;
  storage?: AdmitCardStorage;
  jwtSecret: string;
  adminSecret: string;
}

export function createAdmitCardsRouter(deps: AdmitCardsRouterDeps): Router {
  const router = Router();
  const guardAdmin = requireAdminSecret(deps.adminSecret);
  const guardCandidate = requireCandidateAuth(deps.jwtSecret);
  const guardCandidateOrAdmin = requireCandidateOrAdmin(deps.jwtSecret, deps.adminSecret);

  // Verifier / Candidate / Admin: Verify QR code or admitCardNumber validity
  router.post(
    '/verify',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const input = validateBody(verifyAdmitCardSchema, req.body ?? {});
        const verification = await deps.admitCardService.verifyAdmitCardQr(input);
        res.status(200).json(verification);
      } catch (err) {
        next(err);
      }
    },
  );

  // Admin: Trigger asynchronous admit-card generation batch (returns promptly with 202)
  router.post(
    '/generate',
    guardAdmin,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const input = validateBody(triggerAdmitCardGenerationSchema, req.body);
        const result = await deps.admitCardService.triggerGenerationBatch(input.examId);
        res.status(result.idempotentReplay ? 200 : 202).json(result);
      } catch (err) {
        next(err);
      }
    },
  );

  // Admin: List batches for an exam
  router.get(
    '/batches',
    guardAdmin,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const examId = parseUuid(req.query.examId, 'examId');
        const batches = await deps.admitCardService.listExamBatches(examId);
        res.status(200).json({ examId, batches });
      } catch (err) {
        next(err);
      }
    },
  );

  // Admin: Inspect batch progress & job statuses
  router.get(
    '/batches/:batchId',
    guardAdmin,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const batchId = parseUuid(req.params.batchId, 'batchId');
        const result = await deps.admitCardService.getBatchStatus(batchId);
        res.status(200).json(result);
      } catch (err) {
        next(err);
      }
    },
  );

  // Admin: Trigger recovery of incomplete jobs for a batch
  router.post(
    '/batches/:batchId/recover',
    guardAdmin,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const batchId = parseUuid(req.params.batchId, 'batchId');
        const result = await deps.admitCardService.recoverIncompleteJobs({ batchId });
        res.status(200).json(result);
      } catch (err) {
        next(err);
      }
    },
  );

  // Admin: View failed generation jobs (by examId or batchId)
  router.get(
    '/failures',
    guardAdmin,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const rawBatchId = req.query.batchId;
        const rawExamId = req.query.examId;
        const batchId =
          typeof rawBatchId === 'string' && rawBatchId.trim() !== ''
            ? parseUuid(rawBatchId.trim(), 'batchId')
            : undefined;
        const examId =
          typeof rawExamId === 'string' && rawExamId.trim() !== ''
            ? parseUuid(rawExamId.trim(), 'examId')
            : undefined;

        if (!batchId && !examId) {
          throw new BadRequestError('Provide batchId or examId query parameter');
        }

        const failures = await deps.admitCardService.listFailures({ batchId, examId });
        res.status(200).json({ failures });
      } catch (err) {
        next(err);
      }
    },
  );

  // Candidate: List admit card statuses for all submitted applications belonging to signed-in user
  router.get(
    '/me',
    guardCandidate,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const admitCards = await deps.admitCardService.getMyAdmitCardStatuses(
          req.auth!.userId,
        );
        res.status(200).json({ admitCards });
      } catch (err) {
        next(err);
      }
    },
  );

  // Candidate / Admin: Check admit card generation status for an application
  router.get(
    '/application/:applicationId',
    guardCandidateOrAdmin,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const applicationId = parseUuid(req.params.applicationId, 'applicationId');
        const result = await deps.admitCardService.getCandidateAdmitCardStatus(applicationId, {
          userId: req.auth?.userId,
          isAdmin: req.isAdmin,
        });
        res.status(200).json(result);
      } catch (err) {
        next(err);
      }
    },
  );

  // Candidate / Admin: Download generated admit card PDF from MinIO
  router.get(
    '/application/:applicationId/download',
    guardCandidateOrAdmin,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        if (!deps.storage) {
          throw new BadRequestError('Object storage is not configured');
        }
        const applicationId = parseUuid(req.params.applicationId, 'applicationId');
        const card = await deps.admitCardService.getAdmitCardForDownload(applicationId, {
          userId: req.auth?.userId,
          isAdmin: req.isAdmin,
        });

        const object = await deps.storage.getObjectStream(card.objectKey);
        res.setHeader('Content-Type', card.mimeType || object.contentType || 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="${card.fileName}"`);
        if (object.contentLength !== undefined) {
          res.setHeader('Content-Length', String(object.contentLength));
        }

        object.stream.on('error', (streamErr) => {
          if (!res.headersSent) {
            next(streamErr);
          } else {
            res.destroy(streamErr);
          }
        });
        object.stream.pipe(res);
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}

export function createInternalAdmitCardWorkerRouter(deps: {
  admitCardService: AdmitCardService;
  adminSecret: string;
}): Router {
  const router = Router();
  const guardAdmin = requireAdminSecret(deps.adminSecret);

  router.post(
    '/admit-cards/jobs/:jobId/claim',
    guardAdmin,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const jobId = parseUuid(req.params.jobId, 'jobId');
        const input = validateBody(claimAdmitCardJobSchema, req.body);
        const result = await deps.admitCardService.claimJob(jobId, input);
        res.status(200).json(result);
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/admit-cards/jobs/:jobId/complete',
    guardAdmin,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const jobId = parseUuid(req.params.jobId, 'jobId');
        const input = validateBody(completeAdmitCardJobSchema, req.body);
        const result = await deps.admitCardService.completeJob(jobId, input);
        res.status(200).json(result);
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/admit-cards/jobs/:jobId/fail',
    guardAdmin,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const jobId = parseUuid(req.params.jobId, 'jobId');
        const input = validateBody(failAdmitCardJobSchema, req.body);
        const result = await deps.admitCardService.failJob(jobId, input);
        res.status(200).json(result);
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/admit-cards/recover',
    guardAdmin,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const input = validateBody(recoverAdmitCardJobsSchema, req.body ?? {});
        const result = await deps.admitCardService.recoverIncompleteJobs(input);
        res.status(200).json(result);
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
