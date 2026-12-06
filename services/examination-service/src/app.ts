import cors from 'cors';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import type { DependencyCheck, ServiceHealthResponse } from '@parikshahub/contracts';
import type { StructuredLogger } from '@parikshahub/config';
import type { PrismaClient } from '../generated/prisma/index.js';
import {
  HttpApplicationServiceClient,
  type ApplicationServiceClient,
} from './application-client.js';
import { AppError } from './errors.js';
import {
  createAdmitCardsRouter,
  createInternalAdmitCardWorkerRouter,
} from './routes/admit-cards.routes.js';
import { createAllocationsRouter } from './routes/allocations.routes.js';
import { createCentresRouter } from './routes/centres.routes.js';
import { createExaminationsRouter } from './routes/examinations.routes.js';
import { AdmitCardService } from './services/admit-card.service.js';
import { AllocationDeadlineScheduler } from './services/allocation-scheduler.js';
import { AllocationService } from './services/allocation.service.js';
import { CentreService } from './services/centre.service.js';
import type { AdmitCardStorage } from './storage/minio.js';

export interface ExaminationAppDependencies {
  serviceName: string;
  corsOrigin: string[] | '*';
  logger: StructuredLogger;
  checkDatabase: () => Promise<DependencyCheck>;
  checkRabbitMQ: () => Promise<DependencyCheck>;
  checkRedis: () => Promise<DependencyCheck>;
  prisma?: PrismaClient;
  jwtSecret?: string;
  adminSecret?: string;
  applicationServiceUrl?: string;
  applicationClient?: ApplicationServiceClient;
  defaultRequirePaymentSettlement?: boolean;
  storage?: AdmitCardStorage;
  admitCardBucket?: string;
  onOutboxCreated?: () => void;
  allocationService?: AllocationService;
  admitCardService?: AdmitCardService;
  allocationScheduler?: AllocationDeadlineScheduler;
}

export function createExaminationApp(deps: ExaminationAppDependencies): Express {
  const app = express();
  const startedAtMs = Date.now();

  app.use(cors({ origin: deps.corsOrigin }));
  app.use(express.json());

  app.use((req: Request, res: Response, next: NextFunction) => {
    const start = Date.now();
    res.on('finish', () => {
      deps.logger.info('HTTP request completed', {
        method: req.method,
        path: req.path,
        statusCode: res.statusCode,
        durationMs: Date.now() - start,
      });
    });
    next();
  });

  app.get('/health', async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const [database, rabbitmq, redis] = await Promise.all([
        deps.checkDatabase(),
        deps.checkRabbitMQ(),
        deps.checkRedis(),
      ]);

      const dependencies = { database, rabbitmq, redis };
      const allUp = Object.values(dependencies).every((d) => d.status === 'up');

      const response: ServiceHealthResponse = {
        service: deps.serviceName,
        status: allUp ? 'ok' : 'degraded',
        timestamp: new Date().toISOString(),
        uptimeSeconds: Number(((Date.now() - startedAtMs) / 1000).toFixed(2)),
        dependencies,
      };

      res.status(allUp ? 200 : 503).json(response);
    } catch (err) {
      next(err);
    }
  });

  if (deps.prisma) {
    const adminSecret = deps.adminSecret ?? 'change_me_payment_admin_secret';
    const jwtSecret = deps.jwtSecret ?? 'change_me_jwt_signing_secret_at_least_32_chars';
    const applicationClient =
      deps.applicationClient ??
      new HttpApplicationServiceClient({
        baseUrl: deps.applicationServiceUrl ?? 'http://localhost:3001',
        adminSecret,
        logger: deps.logger,
      });

    const centreService = new CentreService({
      prisma: deps.prisma,
      applicationClient,
    });
    const allocationService =
      deps.allocationService ??
      new AllocationService({
        prisma: deps.prisma,
        logger: deps.logger,
        applicationClient,
        defaultRequirePaymentSettlement: deps.defaultRequirePaymentSettlement,
      });

    const admitCardService =
      deps.admitCardService ??
      new AdmitCardService({
        prisma: deps.prisma,
        logger: deps.logger,
        bucket: deps.admitCardBucket ?? deps.storage?.bucketName ?? 'candidate-documents',
        onOutboxCreated: deps.onOutboxCreated,
        applicationClient,
      });

    const allocationScheduler =
      deps.allocationScheduler ??
      new AllocationDeadlineScheduler({
        prisma: deps.prisma,
        applicationClient,
        logger: deps.logger,
        defaultRequirePaymentSettlement: deps.defaultRequirePaymentSettlement,
        onOutboxCreated: deps.onOutboxCreated,
      });

    app.use(
      '/centres',
      createCentresRouter({ centreService, allocationService, adminSecret }),
    );
    app.use('/examinations', createExaminationsRouter({ allocationService, adminSecret }));
    app.use(
      '/allocations',
      createAllocationsRouter({
        allocationService,
        admitCardService,
        allocationScheduler,
        applicationClient,
        jwtSecret,
        adminSecret,
      }),
    );

    app.use(
      '/admit-cards',
      createAdmitCardsRouter({
        admitCardService,
        storage: deps.storage,
        jwtSecret,
        adminSecret,
      }),
    );

    app.use(
      '/internal',
      createInternalAdmitCardWorkerRouter({
        admitCardService,
        adminSecret,
      }),
    );
  }

  app.use((req: Request, res: Response) => {
    res.status(404).json({
      error: 'NOT_FOUND',
      message: `Route ${req.method} ${req.path} not found`,
      service: deps.serviceName,
    });
  });

  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppError) {
      if (err.statusCode >= 500) {
        deps.logger.error('Request failed with server error', {
          method: req.method,
          path: req.path,
          statusCode: err.statusCode,
          error: err,
        });
      }
      res.status(err.statusCode).json({
        error: err.code,
        message: err.message,
        ...(err.details !== undefined ? { details: err.details } : {}),
        service: deps.serviceName,
      });
      return;
    }

    deps.logger.error('Unhandled request error', {
      method: req.method,
      path: req.path,
      error: err,
    });
    res.status(500).json({
      error: 'INTERNAL_SERVER_ERROR',
      message: err instanceof Error ? err.message : 'Unexpected error',
      service: deps.serviceName,
    });
  });

  return app;
}
