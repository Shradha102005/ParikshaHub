import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import type { PaymentGatewaySimulator } from '../payments/simulator.js';
import { parseUuid, validateBody } from '../validation.js';

export interface SimulatorRouterDeps {
  simulator: PaymentGatewaySimulator;
}

const simulatorSuccessSchema = z
  .object({
    gatewayEventId: z.string().trim().min(1).optional(),
    authoritativeStatus: z.enum(['PENDING', 'SUCCESS', 'FAILED']).optional(),
    delayedSeconds: z.number().int().min(0).max(86400).optional(),
  })
  .strict();

const simulatorFailureSchema = z
  .object({
    gatewayEventId: z.string().trim().min(1).optional(),
    failureReason: z.string().trim().min(1).max(300).optional(),
    authoritativeStatus: z.enum(['PENDING', 'SUCCESS', 'FAILED']).optional(),
  })
  .strict();

const simulatorTimeoutSchema = z
  .object({
    failureReason: z.string().trim().min(1).max(300).optional(),
    authoritativeStatus: z.enum(['PENDING', 'SUCCESS', 'FAILED']).optional(),
  })
  .strict();

const simulatorDuplicateSchema = z
  .object({
    mode: z.enum(['EXACT_DUPLICATE', 'NEW_EVENT_ID']).optional(),
    status: z.enum(['SUCCESS', 'FAILED']).optional(),
    gatewayEventId: z.string().trim().min(1).optional(),
    delayedSeconds: z.number().int().min(0).max(86400).optional(),
  })
  .strict();

export function createSimulatorRouter(deps: SimulatorRouterDeps): Router {
  const router = Router();

  router.post(
    '/payments/:paymentId/success',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const paymentId = parseUuid(req.params.paymentId, 'paymentId');
        const body = validateBody(simulatorSuccessSchema, req.body ?? {});
        const result = await deps.simulator.triggerSuccess(paymentId, body);
        res.status(200).json(result);
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/payments/:paymentId/failure',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const paymentId = parseUuid(req.params.paymentId, 'paymentId');
        const body = validateBody(simulatorFailureSchema, req.body ?? {});
        const result = await deps.simulator.triggerFailure(paymentId, body);
        res.status(200).json(result);
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/payments/:paymentId/timeout',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const paymentId = parseUuid(req.params.paymentId, 'paymentId');
        const body = validateBody(simulatorTimeoutSchema, req.body ?? {});
        const result = await deps.simulator.triggerTimeout(paymentId, body);
        res.status(200).json(result);
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/payments/:paymentId/duplicate-callback',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const paymentId = parseUuid(req.params.paymentId, 'paymentId');
        const body = validateBody(simulatorDuplicateSchema, req.body ?? {});
        const result = await deps.simulator.triggerDuplicateCallback(paymentId, body);
        res.status(200).json(result);
      } catch (err) {
        next(err);
      }
    },
  );

  router.get(
    '/payments/:paymentId/status',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const paymentId = parseUuid(req.params.paymentId, 'paymentId');
        const snapshot = await deps.simulator.queryStatus(paymentId);
        res.status(200).json(snapshot);
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
