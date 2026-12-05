import { randomUUID, timingSafeEqual } from 'node:crypto';
import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { Role, type PrismaClient } from '../../generated/prisma/index.js';
import { createAuthMiddleware, requireRole } from '../auth/middleware.js';
import { BadRequestError, ForbiddenError, UnauthorizedError } from '../errors.js';
import type { PaymentService, RazorpayWebhookPayload } from '../payments/service.js';
import { parseUuid, uuidSchema, validateBody } from '../validation.js';

export interface PaymentRouterDeps {
  prisma: PrismaClient;
  jwtSecret: string;
  paymentService: PaymentService;
  paymentAdminSecret: string;
  examinationFeePaise: number;
}

const initiatePaymentBodySchema = z
  .object({
    idempotencyKey: z.string().trim().min(4).max(128).optional(),
    amount: z.number().int().optional(),
    currency: z.string().trim().optional(),
    provider: z.enum(['RAZORPAY', 'SIMULATOR']).optional(),
  })
  .strict();

const verifyRazorpayBodySchema = z
  .object({
    razorpayOrderId: z.string().trim().min(1),
    razorpayPaymentId: z.string().trim().min(1),
    razorpaySignature: z.string().trim().min(1),
  })
  .strict();

const feeWaiverBodySchema = z
  .object({
    reason: z
      .string({ required_error: 'reason is required' })
      .trim()
      .min(3, 'reason must be at least 3 characters')
      .max(300),
    eligibilityStatus: z.literal('ELIGIBLE').optional(),
  })
  .strict();

const gatewayWebhookBodySchema = z.object({
  gatewayEventId: z.string().trim().min(1),
  paymentId: uuidSchema,
  gatewayOrderId: z.string().trim().min(1),
  gatewayPaymentId: z.string().trim().min(1),
  status: z.enum(['SUCCESS', 'FAILED']),
  amount: z.number().int().nonnegative(),
  currency: z.string().trim().min(3).max(10),
  failureReason: z.string().trim().max(300).optional(),
  occurredAt: z.string().trim().min(1),
});

const razorpayWebhookBodySchema = z.object({
  event: z.string().trim().min(1),
  payload: z
    .object({
      payment: z
        .object({
          entity: z
            .object({
              id: z.string().optional(),
              order_id: z.string().nullable().optional(),
              amount: z.number().int().optional(),
              currency: z.string().optional(),
              status: z.string().optional(),
              error_description: z.string().nullable().optional(),
            })
            .passthrough()
            .optional(),
        })
        .optional(),
      order: z
        .object({
          entity: z
            .object({
              id: z.string().optional(),
              amount: z.number().int().optional(),
              currency: z.string().optional(),
              status: z.string().optional(),
            })
            .passthrough()
            .optional(),
        })
        .optional(),
    })
    .optional(),
});

function verifyAdminSecret(headerValue: string | undefined, expectedSecret: string): boolean {
  if (!headerValue || !expectedSecret) {
    return false;
  }
  const actualBuf = Buffer.from(headerValue, 'utf8');
  const expectedBuf = Buffer.from(expectedSecret, 'utf8');
  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }
  return timingSafeEqual(actualBuf, expectedBuf);
}

export function createPaymentRouter(deps: PaymentRouterDeps): Router {
  const router = Router();
  const authenticate = createAuthMiddleware(deps.jwtSecret, deps.prisma);

  // Simulator gateway webhook callback (validated by HMAC signature, not candidate JWT)
  router.post(
    '/payments/webhooks/gateway',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const rawBody =
          (req as Request & { rawBody?: string }).rawBody ?? JSON.stringify(req.body ?? {});
        const signatureHeader = req.header('x-webhook-signature');
        const payload = validateBody(gatewayWebhookBodySchema, req.body);
        const correlationId = req.header('x-correlation-id') ?? randomUUID();

        const result = await deps.paymentService.processGatewayCallback({
          rawBody,
          signatureHeader,
          payload,
          correlationId,
        });

        res.status(200).json({
          status: result.outcome,
          callbackEvent: result.callbackEvent,
          payment: result.payment,
        });
      } catch (err) {
        next(err);
      }
    },
  );

  // Razorpay webhook callback (validated by raw-body HMAC x-razorpay-signature)
  router.post(
    '/payments/webhooks/razorpay',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const rawBody =
          (req as Request & { rawBody?: string }).rawBody ?? JSON.stringify(req.body ?? {});
        const signatureHeader = req.header('x-razorpay-signature');
        const eventIdHeader = req.header('x-razorpay-event-id');
        const body = validateBody(razorpayWebhookBodySchema, req.body) as RazorpayWebhookPayload;
        const correlationId = req.header('x-correlation-id') ?? randomUUID();

        const result = await deps.paymentService.processRazorpayWebhook({
          rawBody,
          signatureHeader,
          eventIdHeader,
          body,
          correlationId,
        });

        res.status(200).json({
          status: result.outcome,
          callbackEvent: 'callbackEvent' in result ? result.callbackEvent : undefined,
          payment: result.payment,
        });
      } catch (err) {
        next(err);
      }
    },
  );

  // Development/admin fee waiver approval (protected by admin secret header)
  router.post(
    '/applications/:applicationId/fee-waiver',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const adminSecretHeader = req.header('x-admin-secret');
        if (!adminSecretHeader) {
          throw new UnauthorizedError('Missing x-admin-secret header');
        }
        if (!verifyAdminSecret(adminSecretHeader, deps.paymentAdminSecret)) {
          throw new ForbiddenError('Invalid admin secret');
        }

        const applicationId = parseUuid(req.params.applicationId, 'applicationId');
        const input = validateBody(feeWaiverBodySchema, req.body);
        const correlationId = req.header('x-correlation-id') ?? randomUUID();

        const result = await deps.paymentService.approveFeeWaiver({
          applicationId,
          reason: input.reason,
          correlationId,
        });

        res.status(201).json(result);
      } catch (err) {
        next(err);
      }
    },
  );

  // Candidate-authenticated payment routes
  router.post(
    '/applications/:applicationId/payments',
    authenticate,
    requireRole(Role.CANDIDATE),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const applicationId = parseUuid(req.params.applicationId, 'applicationId');
        const body = validateBody(initiatePaymentBodySchema, req.body ?? {});

        if (body.amount !== undefined && body.amount !== deps.examinationFeePaise) {
          throw new BadRequestError(
            `Invalid payment amount; examination fee is ${deps.examinationFeePaise} paise (INR ${deps.examinationFeePaise / 100})`,
          );
        }
        if (body.currency !== undefined && body.currency.toUpperCase() !== 'INR') {
          throw new BadRequestError('Unsupported currency; only INR is accepted');
        }

        const headerKey = req.header('idempotency-key') ?? req.header('x-idempotency-key');
        const idempotencyKey = (headerKey ?? body.idempotencyKey ?? '').trim();
        if (!idempotencyKey || idempotencyKey.length < 4) {
          throw new BadRequestError(
            'An idempotencyKey (header "Idempotency-Key" or body.idempotencyKey, min 4 chars) is required',
          );
        }

        const correlationId = req.header('x-correlation-id') ?? randomUUID();
        const result = await deps.paymentService.initiatePayment({
          userId: req.auth!.userId,
          applicationId,
          idempotencyKey,
          correlationId,
          requestedProvider: body.provider,
        });

        res.status(result.created ? 201 : 200).json({
          payment: result.payment,
          checkout: result.checkout,
          idempotentReplay: !result.created,
        });
      } catch (err) {
        next(err);
      }
    },
  );

  // Candidate-authenticated Razorpay Checkout signature verification
  router.post(
    '/applications/:applicationId/payments/verify',
    authenticate,
    requireRole(Role.CANDIDATE),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const applicationId = parseUuid(req.params.applicationId, 'applicationId');
        const body = validateBody(verifyRazorpayBodySchema, req.body);
        const correlationId = req.header('x-correlation-id') ?? randomUUID();

        const result = await deps.paymentService.verifyRazorpayCheckout({
          userId: req.auth!.userId,
          applicationId,
          razorpayOrderId: body.razorpayOrderId,
          razorpayPaymentId: body.razorpayPaymentId,
          razorpaySignature: body.razorpaySignature,
          correlationId,
        });

        res.status(200).json(result);
      } catch (err) {
        next(err);
      }
    },
  );

  router.get(
    '/applications/:applicationId/payment',
    authenticate,
    requireRole(Role.CANDIDATE),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const applicationId = parseUuid(req.params.applicationId, 'applicationId');
        const refresh = req.query.refresh === 'true' || req.query.refresh === '1';
        const correlationId = req.header('x-correlation-id') ?? randomUUID();

        const summary = await deps.paymentService.getApplicationPayment({
          userId: req.auth!.userId,
          applicationId,
          refresh,
          correlationId,
        });

        res.status(200).json(summary);
      } catch (err) {
        next(err);
      }
    },
  );

  router.get(
    '/payments',
    authenticate,
    requireRole(Role.CANDIDATE),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const payments = await deps.paymentService.listCandidatePayments(req.auth!.userId);
        res.status(200).json({ payments });
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
