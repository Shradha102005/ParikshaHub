import { randomUUID } from 'node:crypto';
import cors from 'cors';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import {
  EVENT_ROUTING_KEYS,
  EVENT_TYPES,
  createEventEnvelope,
  type ApplicationSubmittedV1Payload,
  type DependencyCheck,
  type EventEnvelope,
  type ServiceHealthResponse,
} from '@parikshahub/contracts';
import type { StructuredLogger } from '@parikshahub/config';

export interface ApplicationAppDependencies {
  serviceName: string;
  corsOrigin: string[] | '*';
  logger: StructuredLogger;
  checkDatabase: () => Promise<DependencyCheck>;
  checkRabbitMQ: () => Promise<DependencyCheck>;
  checkRedis: () => Promise<DependencyCheck>;
  publishEvent: (
    envelope: EventEnvelope<ApplicationSubmittedV1Payload>,
    routingKey: string,
  ) => Promise<void>;
}

export function createApplicationApp(deps: ApplicationAppDependencies): Express {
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

  // Phase 1 messaging verification trigger: publishes an ApplicationSubmitted.v1 event
  // without implementing full candidate registration or payment workflows.
  app.post(
    '/events/application-submitted',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const body = (req.body ?? {}) as Partial<ApplicationSubmittedV1Payload> & {
          correlationId?: string;
        };

        const payload: ApplicationSubmittedV1Payload = {
          applicationId: body.applicationId ?? `demo-app-${randomUUID().slice(0, 8)}`,
          candidateId: body.candidateId ?? `demo-cand-${randomUUID().slice(0, 8)}`,
          examId: body.examId ?? 'demo-exam-2026',
          submittedAt: body.submittedAt ?? new Date().toISOString(),
        };

        const envelope = createEventEnvelope<ApplicationSubmittedV1Payload>({
          eventType: EVENT_TYPES.APPLICATION_SUBMITTED,
          eventVersion: 'v1',
          correlationId: body.correlationId ?? req.header('x-correlation-id') ?? randomUUID(),
          payload,
        });

        await deps.publishEvent(envelope, EVENT_ROUTING_KEYS.APPLICATION_SUBMITTED_V1);

        res.status(202).json({
          status: 'published',
          routingKey: EVENT_ROUTING_KEYS.APPLICATION_SUBMITTED_V1,
          eventId: envelope.eventId,
          correlationId: envelope.correlationId,
          eventType: envelope.eventType,
          eventVersion: envelope.eventVersion,
          timestamp: envelope.timestamp,
          payload: envelope.payload,
        });
      } catch (err) {
        next(err);
      }
    },
  );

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
