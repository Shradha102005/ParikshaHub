import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Router, type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import type { PrismaClient, ScanSheetIngestionStatus } from '../../generated/prisma/index.js';
import { requireAdminSecret, requireHubAuth, requireHubOrAdmin } from '../auth.js';
import { BadRequestError } from '../errors.js';
import type { ScanningService } from '../services/scanning.service.js';
import {
  createScanBatchSchema,
  initChunkedSheetSchema,
  parseUuid,
  registerHubSchema,
  resolveManualReviewSchema,
  validateBody,
} from '../validation.js';

export interface ScanningRouterDeps {
  scanningService: ScanningService;
  prisma: PrismaClient;
  adminSecret: string;
  jwtSecret: string;
  hubKeyPepper: string;
}

const MAX_SHEET_BYTES = 25 * 1024 * 1024;
const UPLOAD_TMP_DIR = path.join(os.tmpdir(), 'parikshahub-scans');
fs.mkdirSync(UPLOAD_TMP_DIR, { recursive: true });

const uploadMiddleware = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, UPLOAD_TMP_DIR),
    filename: (_req, _file, cb) => cb(null, `${Date.now()}-${randomUUID()}.part`),
  }),
  limits: {
    fileSize: MAX_SHEET_BYTES,
    files: 1,
  },
}).single('file');

function runMulterSingle(req: Request, res: Response): Promise<void> {
  return new Promise((resolve, reject) => {
    uploadMiddleware(req, res, (err: unknown) => {
      if (err) {
        reject(new BadRequestError(err instanceof Error ? err.message : 'Invalid multipart upload'));
        return;
      }
      resolve();
    });
  });
}

async function readAndCleanupUploadedFile(req: Request): Promise<{
  buffer: Buffer;
  originalname: string;
  mimetype: string;
}> {
  if (!req.file) {
    throw new BadRequestError('Multipart file field "file" is required');
  }
  const filePath = req.file.path;
  try {
    const buffer = req.file.buffer ?? (await fsPromises.readFile(filePath));
    return {
      buffer,
      originalname: req.file.originalname,
      mimetype: req.file.mimetype,
    };
  } finally {
    if (filePath) {
      await fsPromises.unlink(filePath).catch(() => undefined);
    }
  }
}

export function createScanningRouter(deps: ScanningRouterDeps): Router {
  const router = Router();
  const guardAdmin = requireAdminSecret(deps.adminSecret, {
    prisma: deps.prisma,
    hubKeyPepper: deps.hubKeyPepper,
    jwtSecret: deps.jwtSecret,
  });
  const guardHub = requireHubAuth(deps.prisma, deps.hubKeyPepper);
  const guardHubOrAdmin = requireHubOrAdmin(deps.prisma, deps.hubKeyPepper, deps.adminSecret);

  // Admin/operator hub provisioning, listing, key rotation, and revocation
  router.get('/hubs', guardAdmin, async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const hubs = await deps.scanningService.listHubs();
      res.status(200).json({ hubs });
    } catch (err) {
      next(err);
    }
  });

  router.post('/hubs', guardAdmin, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const input = validateBody(registerHubSchema, req.body);
      const result = await deps.scanningService.registerHub(input);
      res.status(result.alreadyExists ? 200 : 201).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post(
    '/hubs/:hubId/rotate-key',
    guardAdmin,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const result = await deps.scanningService.rotateHubKey(String(req.params.hubId));
        res.status(200).json(result);
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/hubs/:hubId/revoke',
    guardAdmin,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const result = await deps.scanningService.revokeHub(String(req.params.hubId));
        res.status(200).json(result);
      } catch (err) {
        next(err);
      }
    },
  );

  // Hub batch create/resume — requires Hub API key; ownership bound to authenticated hub
  router.post('/batches', guardHub, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const input = validateBody(createScanBatchSchema, req.body);
      const result = await deps.scanningService.createOrResumeBatch(input, req.hub!);
      res.status(result.duplicateBatch ? 200 : 201).json(result);
    } catch (err) {
      next(err);
    }
  });

  // Hub lists own batches; admin may inspect exam batches
  router.get(
    '/batches',
    guardHubOrAdmin,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const examId =
          typeof req.query.examId === 'string' && req.query.examId.trim() !== ''
            ? parseUuid(req.query.examId.trim(), 'examId')
            : undefined;
        const includeTest = req.query.includeTest === 'true';
        const batches = await deps.scanningService.listBatches({
          examId,
          includeTest,
          ...(req.hub ? { hubId: req.hub.hubId } : {}),
        });
        res.status(200).json({ batches });
      } catch (err) {
        next(err);
      }
    },
  );

  router.get(
    '/batches/:batchId',
    guardHubOrAdmin,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const batchId = parseUuid(req.params.batchId, 'batchId');
        const detail = await deps.scanningService.getBatchDetails(
          batchId,
          req.hub?.hubId,
        );
        res.status(200).json(detail);
      } catch (err) {
        next(err);
      }
    },
  );

  // Hub whole-sheet upload — strictly requires Hub API key & batch ownership
  router.post(
    '/batches/:batchId/sheets',
    guardHub,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        await runMulterSingle(req, res);
        const batchId = parseUuid(req.params.batchId, 'batchId');
        const uploaded = await readAndCleanupUploadedFile(req);

        const clientSheetId = String(req.body?.clientSheetId ?? '').trim();
        const sheetSequence = Number(req.body?.sheetSequence ?? 0);
        const expectedSha256 = String(req.body?.expectedSha256 ?? '').trim();

        if (!clientSheetId) {
          throw new BadRequestError('clientSheetId field is required');
        }
        if (!Number.isInteger(sheetSequence) || sheetSequence <= 0) {
          throw new BadRequestError('sheetSequence must be a positive integer');
        }
        if (!/^[0-9a-fA-F]{64}$/.test(expectedSha256)) {
          throw new BadRequestError('expectedSha256 must be a valid 64-character hex digest');
        }

        let explicitResponses: unknown = undefined;
        if (typeof req.body?.explicitResponses === 'string' && req.body.explicitResponses.trim()) {
          try {
            explicitResponses = JSON.parse(req.body.explicitResponses);
          } catch {
            throw new BadRequestError('explicitResponses must be valid JSON');
          }
        }

        const machineReadable =
          typeof req.body?.machineReadable === 'string'
            ? req.body.machineReadable.toLowerCase() !== 'false'
            : undefined;

        const result = await deps.scanningService.uploadSingleSheet(
          batchId,
          {
            clientSheetId,
            sheetSequence,
            applicationId:
              typeof req.body?.applicationId === 'string' && req.body.applicationId.trim()
                ? parseUuid(req.body.applicationId.trim(), 'applicationId')
                : undefined,
            referenceNumber:
              typeof req.body?.referenceNumber === 'string' && req.body.referenceNumber.trim()
                ? req.body.referenceNumber.trim()
                : undefined,
            omrBookletCode:
              typeof req.body?.omrBookletCode === 'string' && req.body.omrBookletCode.trim()
                ? req.body.omrBookletCode.trim()
                : undefined,
            fileName: uploaded.originalname || `${clientSheetId}.png`,
            mimeType: uploaded.mimetype || 'image/png',
            fileBuffer: uploaded.buffer,
            expectedSha256,
            explicitResponses,
            machineReadable,
            unreadableReason:
              typeof req.body?.unreadableReason === 'string'
                ? req.body.unreadableReason.trim()
                : undefined,
          },
          req.hub!.hubId,
        );

        res.status(result.duplicateSheet ? 200 : 201).json(result);
      } catch (err) {
        if (req.file?.path) {
          await fsPromises.unlink(req.file.path).catch(() => undefined);
        }
        next(err);
      }
    },
  );

  // Hub chunked sheet upload endpoints — strictly requires Hub API key & batch/sheet ownership
  router.post(
    '/batches/:batchId/sheets/chunked/init',
    guardHub,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const batchId = parseUuid(req.params.batchId, 'batchId');
        const input = validateBody(initChunkedSheetSchema, req.body);
        const result = await deps.scanningService.initChunkedSheet(batchId, input, req.hub!.hubId);
        res.status(result.resumed ? 200 : 201).json(result);
      } catch (err) {
        next(err);
      }
    },
  );

  router.put(
    '/sheets/:sheetId/chunks/:chunkIndex',
    guardHub,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        await runMulterSingle(req, res);
        const sheetId = parseUuid(req.params.sheetId, 'sheetId');
        const chunkIndex = Number(req.params.chunkIndex);
        const uploaded = await readAndCleanupUploadedFile(req);

        const expectedChunkSha256 =
          typeof req.body?.expectedChunkSha256 === 'string'
            ? req.body.expectedChunkSha256.trim()
            : undefined;

        const result = await deps.scanningService.uploadSheetChunk(
          sheetId,
          chunkIndex,
          uploaded.buffer,
          expectedChunkSha256,
          req.hub!.hubId,
        );
        res.status(200).json(result);
      } catch (err) {
        if (req.file?.path) {
          await fsPromises.unlink(req.file.path).catch(() => undefined);
        }
        next(err);
      }
    },
  );

  router.post(
    '/sheets/:sheetId/chunked/commit',
    guardHub,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const sheetId = parseUuid(req.params.sheetId, 'sheetId');
        const result = await deps.scanningService.commitChunkedSheet(
          sheetId,
          {
            explicitResponses: req.body?.explicitResponses,
            machineReadable:
              typeof req.body?.machineReadable === 'boolean' ? req.body.machineReadable : undefined,
            unreadableReason:
              typeof req.body?.unreadableReason === 'string' ? req.body.unreadableReason : undefined,
          },
          req.hub!.hubId,
        );
        res.status(200).json(result);
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/batches/:batchId/complete',
    guardHub,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const batchId = parseUuid(req.params.batchId, 'batchId');
        const result = await deps.scanningService.completeAndIngestBatch(batchId, req.hub!.hubId);
        res.status(200).json(result);
      } catch (err) {
        next(err);
      }
    },
  );

  // Sheet status view — Hub sees own sheets/batches only; Admin may query queue
  router.get(
    '/sheets',
    guardHubOrAdmin,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const examId =
          typeof req.query.examId === 'string' && req.query.examId.trim() !== ''
            ? parseUuid(req.query.examId.trim(), 'examId')
            : undefined;
        const batchId =
          typeof req.query.batchId === 'string' && req.query.batchId.trim() !== ''
            ? parseUuid(req.query.batchId.trim(), 'batchId')
            : undefined;
        const ingestionStatus =
          typeof req.query.ingestionStatus === 'string' && req.query.ingestionStatus.trim() !== ''
            ? (req.query.ingestionStatus.trim() as ScanSheetIngestionStatus)
            : undefined;

        const sheets = await deps.scanningService.listSheetsByStatus({
          examId,
          batchId,
          ingestionStatus,
          ...(req.hub ? { hubId: req.hub.hubId } : {}),
        });
        res.status(200).json({ sheets });
      } catch (err) {
        next(err);
      }
    },
  );

  // Operator/admin ONLY — Hub credentials explicitly rejected with 403
  router.post(
    '/sheets/:sheetId/manual-review',
    guardAdmin,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const sheetId = parseUuid(req.params.sheetId, 'sheetId');
        const input = validateBody(resolveManualReviewSchema, req.body);
        const result = await deps.scanningService.resolveManualReview(sheetId, input);
        res.status(200).json(result);
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
