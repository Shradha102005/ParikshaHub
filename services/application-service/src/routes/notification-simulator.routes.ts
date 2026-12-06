import { timingSafeEqual } from 'node:crypto';
import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { UnauthorizedError } from '../errors.js';
import type { NotificationSimulatorService } from '../services/notification-simulator.js';
import { parseUuid, validateBody } from '../validation.js';

function verifySecret(headerValue: string | undefined, expectedSecret: string): boolean {
  if (!headerValue || !expectedSecret) return false;
  const a = Buffer.from(headerValue, 'utf8');
  const b = Buffer.from(expectedSecret, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

const configSchema = z
  .object({
    failNextSmsCount: z.number().int().min(0).max(1000).optional(),
    failNextWhatsappCount: z.number().int().min(0).max(1000).optional(),
  })
  .strict();

const dispatchSchema = z
  .object({
    channel: z.enum(['SMS', 'WHATSAPP']),
    idempotencyKey: z.string().trim().min(3).max(200),
    recipient: z.string().trim().min(3).max(120),
    candidateId: z.string().uuid().optional(),
    applicationId: z.string().uuid().optional(),
    eventType: z.string().trim().min(2).max(100),
    messageBody: z.string().trim().min(1).max(1000),
  })
  .strict();

export function createNotificationSimulatorRouter(deps: {
  notificationService: NotificationSimulatorService;
  adminSecret: string;
}): Router {
  const router = Router();

  const guardAdmin = (req: Request, _res: Response, next: NextFunction) => {
    if (!verifySecret(req.header('x-admin-secret'), deps.adminSecret)) {
      next(new UnauthorizedError('Valid x-admin-secret header is required'));
      return;
    }
    next();
  };

  router.get('/config', guardAdmin, async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const config = await deps.notificationService.getConfig();
      res.status(200).json({ config });
    } catch (err) {
      next(err);
    }
  });

  router.post('/config', guardAdmin, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const input = validateBody(configSchema, req.body ?? {});
      const config = await deps.notificationService.updateConfig(input);
      res.status(200).json({ config });
    } catch (err) {
      next(err);
    }
  });

  router.post('/dispatch', guardAdmin, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const input = validateBody(dispatchSchema, req.body);
      const outcome = await deps.notificationService.dispatchNotification(input);
      res.status(outcome.delivered ? 200 : 503).json(outcome);
    } catch (err) {
      next(err);
    }
  });

  router.post('/retry', guardAdmin, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const appId =
        typeof req.body?.applicationId === 'string' && req.body.applicationId.trim()
          ? parseUuid(req.body.applicationId.trim(), 'applicationId')
          : undefined;
      const result = await deps.notificationService.retryFailedNotifications(appId);
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.get('/logs', guardAdmin, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const applicationId =
        typeof req.query.applicationId === 'string' && req.query.applicationId.trim()
          ? parseUuid(req.query.applicationId.trim(), 'applicationId')
          : undefined;
      const channel = typeof req.query.channel === 'string' ? req.query.channel : undefined;
      const status = typeof req.query.status === 'string' ? req.query.status : undefined;
      const logs = await deps.notificationService.listLogs({ applicationId, channel, status });
      res.status(200).json({ logs });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
