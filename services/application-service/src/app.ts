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
import type { PrismaClient } from '../generated/prisma/index.js';
import { AppError } from './errors.js';
import { createApplicationRouter } from './routes/application.routes.js';
import { createAuthRouter } from './routes/auth.routes.js';
import { createCandidateRouter } from './routes/candidate.routes.js';
import { createDocumentRouter } from './routes/document.routes.js';
import { createInternalApplicationsRouter } from './routes/internal-applications.routes.js';
import { createLocationsRouter } from './routes/locations.routes.js';
import { createPaymentRouter } from './routes/payment.routes.js';
import { createRecruitmentRouter } from './routes/recruitment.routes.js';
import { createNotificationSimulatorRouter } from './routes/notification-simulator.routes.js';
import { createSimulatorRouter } from './routes/simulator.routes.js';
import { NotificationSimulatorService } from './services/notification-simulator.js';
import type { RazorpayGateway } from './payments/razorpay.js';
import { PaymentGatewaySimulator } from './payments/simulator.js';
import { PaymentService } from './payments/service.js';
import type { DocumentStorage } from './storage/minio.js';

export interface ApplicationAppDependencies {
  serviceName: string;
  corsOrigin: string[] | '*';
  logger: StructuredLogger;
  checkDatabase: () => Promise<DependencyCheck>;
  checkRabbitMQ: () => Promise<DependencyCheck>;
  checkRedis: () => Promise<DependencyCheck>;
  checkMinio?: () => Promise<DependencyCheck>;
  publishEvent: (
    envelope: EventEnvelope<ApplicationSubmittedV1Payload>,
    routingKey: string,
  ) => Promise<void>;
  prisma?: PrismaClient;
  jwtSecret?: string;
  jwtExpiresIn?: string;
  storage?: DocumentStorage;
  onApplicationSubmitted?: () => void;
  examinationFeePaise?: number;
  paymentWebhookSecret?: string;
  razorpayWebhookSecret?: string;
  razorpayGateway?: RazorpayGateway;
  paymentAdminSecret?: string;
  enablePaymentSimulator?: boolean;
  simulatorNow?: () => Date;
}

export function createApplicationApp(deps: ApplicationAppDependencies): Express {
  const app = express();
  const startedAtMs = Date.now();

  app.use(cors({ origin: deps.corsOrigin }));
  app.use(
    express.json({
      verify: (req, _res, buf) => {
        (req as Request & { rawBody?: string }).rawBody = buf.toString('utf8');
      },
    }),
  );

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
      const [database, rabbitmq, redis, minio] = await Promise.all([
        deps.checkDatabase(),
        deps.checkRabbitMQ(),
        deps.checkRedis(),
        deps.checkMinio ? deps.checkMinio() : Promise.resolve(undefined),
      ]);

      const dependencies: Record<string, DependencyCheck> = {
        database,
        rabbitmq,
        redis,
        ...(minio ? { minio } : {}),
      };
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
  // directly without persisting candidate/application records.
  // Production candidate submissions use POST /applications/:id/submit + OutboxEvent.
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

  if (deps.prisma) {
    app.use('/locations', createLocationsRouter({ prisma: deps.prisma }));
    app.use(
      '/recruitments',
      createRecruitmentRouter({ prisma: deps.prisma, jwtSecret: deps.jwtSecret }),
    );

    if (deps.jwtSecret) {
      app.use(
        '/auth',
        createAuthRouter({
          prisma: deps.prisma,
          jwtSecret: deps.jwtSecret,
          jwtExpiresIn: deps.jwtExpiresIn ?? '1d',
        }),
      );
      app.use(
        '/candidates',
        createCandidateRouter({
          prisma: deps.prisma,
          jwtSecret: deps.jwtSecret,
        }),
      );
      app.use(
        '/applications',
        createApplicationRouter({
          prisma: deps.prisma,
          jwtSecret: deps.jwtSecret,
          onApplicationSubmitted: deps.onApplicationSubmitted,
        }),
      );

      if (deps.storage) {
        app.use(
          '/',
          createDocumentRouter({
            prisma: deps.prisma,
            jwtSecret: deps.jwtSecret,
            storage: deps.storage,
            adminSecret: deps.paymentAdminSecret ?? 'dev-payment-admin-secret',
            onOutboxCreated: deps.onApplicationSubmitted,
          }),
        );
      }

      const webhookSecret =
        deps.paymentWebhookSecret ?? 'dev-payment-webhook-secret';
      const adminSecret =
        deps.paymentAdminSecret ?? 'dev-payment-admin-secret';
      const examinationFeePaise = deps.examinationFeePaise ?? 50000;

      const notificationService = new NotificationSimulatorService({
        prisma: deps.prisma,
        logger: deps.logger,
      });

      app.use(
        '/simulators/notifications',
        createNotificationSimulatorRouter({
          notificationService,
          adminSecret,
        }),
      );

      let simulator!: PaymentGatewaySimulator;
      const paymentService = new PaymentService({
        prisma: deps.prisma,
        logger: deps.logger,
        examinationFeePaise,
        webhookSecret,
        razorpayWebhookSecret: deps.razorpayWebhookSecret ?? webhookSecret,
        razorpayGateway: deps.razorpayGateway,
        querySimulatorStatus: (paymentId) => simulator.queryStatus(paymentId),
        hasSimulatorOverride: (paymentId) => simulator.hasExplicitEntry(paymentId),
        onOutboxCreated: deps.onApplicationSubmitted,
        onPaymentSettled: async (payment) => {
          const candidate = await deps.prisma!.candidateProfile.findUnique({
            where: { id: payment.candidateId },
            select: {
              user: { select: { email: true, mobile: true } },
            },
          });
          await notificationService.dispatchNotification({
            channel: 'SMS',
            idempotencyKey: `payment-settled:${payment.id}:${payment.status}`,
            recipient: candidate?.user.mobile || candidate?.user.email || payment.candidateId,
            candidateId: payment.candidateId,
            applicationId: payment.applicationId,
            eventType: payment.status === 'WAIVED' ? 'PAYMENT_WAIVED' : 'PAYMENT_SUCCEEDED',
            messageBody:
              payment.status === 'WAIVED'
                ? `Fee waiver approved for application ${payment.applicationId}.`
                : `Exam payment of INR ${(payment.amount / 100).toFixed(2)} confirmed for application ${payment.applicationId}.`,
          });
        },
      });

      simulator = new PaymentGatewaySimulator({
        prisma: deps.prisma,
        webhookSecret,
        now: deps.simulatorNow,
        dispatchCallback: ({ rawBody, signature, payload }) =>
          paymentService.processGatewayCallback({
            rawBody,
            signatureHeader: signature,
            payload,
            correlationId: randomUUID(),
          }),
      });

      app.use(
        '/',
        createPaymentRouter({
          prisma: deps.prisma,
          jwtSecret: deps.jwtSecret,
          paymentService,
          paymentAdminSecret: adminSecret,
          examinationFeePaise,
        }),
      );

      if (deps.enablePaymentSimulator) {
        app.use('/simulator', createSimulatorRouter({ simulator }));
      }

      app.use(
        '/internal',
        createInternalApplicationsRouter({
          prisma: deps.prisma,
          adminSecret,
          storage: deps.storage,
        }),
      );
    }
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
