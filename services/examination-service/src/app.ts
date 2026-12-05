import cors from 'cors';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import type { DependencyCheck, ServiceHealthResponse } from '@parikshahub/contracts';
import type { StructuredLogger } from '@parikshahub/config';

export interface ExaminationAppDependencies {
  serviceName: string;
  corsOrigin: string[] | '*';
  logger: StructuredLogger;
  checkDatabase: () => Promise<DependencyCheck>;
  checkRabbitMQ: () => Promise<DependencyCheck>;
  checkRedis: () => Promise<DependencyCheck>;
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

  app.use((req: Request, res: Response) => {
    res.status(404).json({
      error: 'Not Found',
      path: req.path,
      service: deps.serviceName,
    });
  });

  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    deps.logger.error('Unhandled request error', {
      method: req.method,
      path: req.path,
      error: err,
    });
    res.status(500).json({
      error: 'Internal Server Error',
      message: err instanceof Error ? err.message : 'Unexpected error',
      service: deps.serviceName,
    });
  });

  return app;
}
