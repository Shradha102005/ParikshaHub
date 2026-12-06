import cors from 'cors';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import type { DependencyCheck, ServiceHealthResponse } from '@parikshahub/contracts';
import type { StructuredLogger } from '@parikshahub/config';
import type { PrismaClient } from '../generated/prisma/index.js';
import {
  HttpApplicationSummaryLookupClient,
  HttpExaminationLookupClient,
  type ApplicationSummaryLookupClient,
  type ExaminationLookupClient,
} from './clients.js';
import { AppError } from './errors.js';
import { createDepartmentSimulatorRouter } from './routes/department-simulator.routes.js';
import { createEvaluationRouters } from './routes/evaluation.routes.js';
import { createScanningRouter } from './routes/scanning.routes.js';
import { DepartmentSimulatorService } from './services/department-simulator.js';
import { EvaluationService } from './services/evaluation.service.js';
import { ScanningService } from './services/scanning.service.js';
import type { EvaluationStorage } from './storage/minio.js';

export interface EvaluationAppDependencies {
  serviceName: string;
  corsOrigin: string[] | '*';
  logger: StructuredLogger;
  checkDatabase: () => Promise<DependencyCheck>;
  checkRabbitMQ: () => Promise<DependencyCheck>;
  checkRedis: () => Promise<DependencyCheck>;
  prisma?: PrismaClient;
  storage?: EvaluationStorage;
  applicationServiceUrl?: string;
  applicationClient?: ApplicationSummaryLookupClient;
  examinationServiceUrl?: string;
  examClient?: ExaminationLookupClient;
  jwtSecret?: string;
  adminSecret?: string;
  hubKeyPepper?: string;
  onOutboxCreated?: () => void;
}

export function createEvaluationApp(deps: EvaluationAppDependencies): Express {
  const app = express();
  const startedAtMs = Date.now();

  app.use(cors({ origin: deps.corsOrigin }));
  app.use(express.json({ limit: '5mb' }));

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

  if (deps.prisma && deps.storage) {
    const adminSecret = deps.adminSecret ?? 'change_me_payment_admin_secret';
    const jwtSecret = deps.jwtSecret ?? 'change_me_jwt_signing_secret_at_least_32_chars';
    const hubKeyPepper = deps.hubKeyPepper ?? adminSecret;
    const examClient =
      deps.examClient ??
      new HttpExaminationLookupClient({
        baseUrl: deps.examinationServiceUrl ?? 'http://localhost:3002',
        adminSecret,
        logger: deps.logger,
      });

    const scanningService = new ScanningService({
      prisma: deps.prisma,
      storage: deps.storage,
      examClient,
      logger: deps.logger,
      hubKeyPepper,
      onOutboxCreated: deps.onOutboxCreated,
    });

    const evaluationService = new EvaluationService({
      prisma: deps.prisma,
      logger: deps.logger,
      onOutboxCreated: deps.onOutboxCreated,
    });

    const applicationClient =
      deps.applicationClient ??
      new HttpApplicationSummaryLookupClient({
        baseUrl: deps.applicationServiceUrl ?? 'http://localhost:3001',
        adminSecret,
        logger: deps.logger,
      });

    const departmentService = new DepartmentSimulatorService({
      prisma: deps.prisma,
      applicationClient,
      logger: deps.logger,
    });

    app.use(
      '/simulators/department',
      createDepartmentSimulatorRouter({
        departmentService,
        adminSecret,
      }),
    );

    app.use(
      '/scanning',
      createScanningRouter({
        scanningService,
        prisma: deps.prisma,
        adminSecret,
        jwtSecret,
        hubKeyPepper,
      }),
    );

    const routers = createEvaluationRouters({
      evaluationService,
      prisma: deps.prisma,
      jwtSecret,
      adminSecret,
      hubKeyPepper,
    });
    app.use('/answer-keys', routers.answerKeysRouter);
    app.use('/scoring', routers.scoringRouter);
    app.use('/internal', routers.internalScoringRouter);
    app.use('/results', routers.resultsRouter);
  }

  app.use((req: Request, res: Response) => {
    res.status(404).json({
      error: 'NOT_FOUND',
      message: `Route ${req.method} ${req.path} not found`,
      path: req.path,
      service: deps.serviceName,
    });
  });

  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppError) {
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
