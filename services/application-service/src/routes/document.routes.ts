import { randomUUID } from 'node:crypto';
import path from 'node:path';
import multer from 'multer';
import { Router, type NextFunction, type Request, type Response } from 'express';
import { ApplicationStatus, DocumentType, Role, type PrismaClient } from '../../generated/prisma/index.js';
import { createAuthMiddleware, requireRole } from '../auth/middleware.js';
import {
  BadGatewayError,
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  PayloadTooLargeError,
} from '../errors.js';
import type { DocumentStorage } from '../storage/minio.js';
import { parseUuid } from '../validation.js';

export interface DocumentRouterDeps {
  prisma: PrismaClient;
  jwtSecret: string;
  storage: DocumentStorage;
}

const MAX_PHOTO_BYTES = 2 * 1024 * 1024; // 2 MB
const MAX_DOCUMENT_BYTES = 5 * 1024 * 1024; // 5 MB

const MIME_EXTENSION: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'application/pdf': '.pdf',
};

const ALLOWED_MIME_BY_TYPE: Record<DocumentType, string[]> = {
  [DocumentType.PHOTOGRAPH]: ['image/jpeg', 'image/png'],
  [DocumentType.IDENTITY_PROOF]: ['application/pdf', 'image/jpeg', 'image/png'],
  [DocumentType.CATEGORY_CERTIFICATE]: ['application/pdf', 'image/jpeg', 'image/png'],
  [DocumentType.DISABILITY_CERTIFICATE]: ['application/pdf', 'image/jpeg', 'image/png'],
};

function sanitizeFileName(rawName: string): string {
  const base = path.basename(rawName).replace(/[^a-zA-Z0-9._-]/g, '_');
  return base.slice(0, 120) || 'document';
}

function parseDocumentType(raw: unknown): DocumentType {
  if (typeof raw !== 'string') {
    throw new BadRequestError('documentType is required');
  }
  if (!Object.values(DocumentType).includes(raw as DocumentType)) {
    throw new BadRequestError(
      `Invalid documentType; allowed values: ${Object.values(DocumentType).join(', ')}`,
    );
  }
  return raw as DocumentType;
}

const uploadMiddleware = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_DOCUMENT_BYTES,
    files: 1,
  },
}).single('file');

function handleMultipartUpload(req: Request, res: Response, next: NextFunction): void {
  uploadMiddleware(req, res, (err: unknown) => {
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        next(new PayloadTooLargeError(`File exceeds maximum size of ${MAX_DOCUMENT_BYTES} bytes`));
        return;
      }
      next(new BadRequestError(`Upload error: ${err.message}`));
      return;
    }
    if (err) {
      next(err);
      return;
    }
    next();
  });
}

export function createDocumentRouter(deps: DocumentRouterDeps): Router {
  const router = Router();
  const authenticate = createAuthMiddleware(deps.jwtSecret, deps.prisma);
  const requireCandidate = requireRole(Role.CANDIDATE);

  router.post(
    '/applications/:id/documents',
    authenticate,
    requireCandidate,
    handleMultipartUpload,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const applicationId = parseUuid(req.params.id, 'applicationId');
        const documentType = parseDocumentType((req.body as { documentType?: unknown })?.documentType);
        const file = req.file;

        if (!file) {
          throw new BadRequestError('A file upload (field name "file") is required');
        }

        const application = await deps.prisma.application.findUnique({
          where: { id: applicationId },
          include: {
            candidate: { select: { userId: true } },
          },
        });

        if (!application) {
          throw new NotFoundError('Application not found');
        }
        if (application.candidate.userId !== req.auth!.userId) {
          throw new ForbiddenError('You do not have access to this application');
        }
        if (application.status !== ApplicationStatus.DRAFT) {
          throw new ConflictError('Documents cannot be modified after application submission');
        }

        const allowedMimes = ALLOWED_MIME_BY_TYPE[documentType];
        if (!allowedMimes.includes(file.mimetype)) {
          throw new BadRequestError(
            `Unsupported MIME type "${file.mimetype}" for ${documentType}. Allowed: ${allowedMimes.join(', ')}`,
          );
        }

        const maxSize =
          documentType === DocumentType.PHOTOGRAPH ? MAX_PHOTO_BYTES : MAX_DOCUMENT_BYTES;
        if (file.size <= 0) {
          throw new BadRequestError('Uploaded file cannot be empty');
        }
        if (file.size > maxSize) {
          throw new PayloadTooLargeError(
            `File size (${file.size} bytes) exceeds limit of ${maxSize} bytes for ${documentType}`,
          );
        }

        const ext = MIME_EXTENSION[file.mimetype] ?? '';
        const objectKey = `applications/${application.id}/${documentType.toLowerCase()}/${randomUUID()}${ext}`;
        const safeFileName = sanitizeFileName(file.originalname);

        try {
          await deps.storage.uploadObject({
            key: objectKey,
            body: file.buffer,
            contentType: file.mimetype,
          });
        } catch (storageErr) {
          throw new BadGatewayError(
            storageErr instanceof Error
              ? `Failed to store document in object storage: ${storageErr.message}`
              : 'Failed to store document in object storage',
          );
        }

        let previousObjectKey: string | null = null;
        try {
          const existing = await deps.prisma.applicationDocument.findUnique({
            where: {
              applicationId_documentType: {
                applicationId: application.id,
                documentType,
              },
            },
            select: { id: true, objectKey: true },
          });

          if (existing) {
            previousObjectKey = existing.objectKey;
          }

          const document = await deps.prisma.applicationDocument.upsert({
            where: {
              applicationId_documentType: {
                applicationId: application.id,
                documentType,
              },
            },
            update: {
              objectKey,
              fileName: safeFileName,
              mimeType: file.mimetype,
              fileSize: file.size,
              uploadedAt: new Date(),
            },
            create: {
              applicationId: application.id,
              documentType,
              objectKey,
              fileName: safeFileName,
              mimeType: file.mimetype,
              fileSize: file.size,
            },
          });

          if (previousObjectKey && previousObjectKey !== objectKey) {
            await deps.storage.deleteObject(previousObjectKey).catch(() => undefined);
          }

          res.status(201).json({ document });
        } catch (dbErr) {
          await deps.storage.deleteObject(objectKey).catch(() => undefined);
          throw dbErr;
        }
      } catch (err) {
        next(err);
      }
    },
  );

  router.get(
    '/applications/:id/documents',
    authenticate,
    requireCandidate,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const applicationId = parseUuid(req.params.id, 'applicationId');
        const application = await deps.prisma.application.findUnique({
          where: { id: applicationId },
          include: {
            candidate: { select: { userId: true } },
            documents: { orderBy: { uploadedAt: 'asc' } },
          },
        });

        if (!application) {
          throw new NotFoundError('Application not found');
        }
        if (application.candidate.userId !== req.auth!.userId) {
          throw new ForbiddenError('You do not have access to this application');
        }

        res.status(200).json({ documents: application.documents });
      } catch (err) {
        next(err);
      }
    },
  );

  router.get(
    '/documents/:id/download',
    authenticate,
    requireCandidate,
    async (req: Request, res: Response, next: NextFunction) => {
    try {
      const documentId = parseUuid(req.params.id, 'documentId');
      const document = await deps.prisma.applicationDocument.findUnique({
        where: { id: documentId },
        include: {
          application: {
            include: {
              candidate: { select: { userId: true } },
            },
          },
        },
      });

      if (!document) {
        throw new NotFoundError('Document not found');
      }
      if (document.application.candidate.userId !== req.auth!.userId) {
        throw new ForbiddenError('You do not have access to this document');
      }

      const object = await deps.storage.getObjectStream(document.objectKey);
      res.setHeader('Content-Type', object.contentType ?? document.mimeType);
      res.setHeader(
        'Content-Disposition',
        `inline; filename="${sanitizeFileName(document.fileName)}"`,
      );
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
  });

  return router;
}
