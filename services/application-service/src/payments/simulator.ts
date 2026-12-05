import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '../../generated/prisma/index.js';
import { NotFoundError } from '../errors.js';
import { computeWebhookSignature } from './webhook-auth.js';

export type SimulatorAuthoritativeStatus = 'PENDING' | 'SUCCESS' | 'FAILED';

export interface SimulatorStatusSnapshot {
  paymentId: string;
  gatewayOrderId: string;
  gatewayPaymentId: string | null;
  status: SimulatorAuthoritativeStatus;
  explicitConflictConfigured: boolean;
  failureReason?: string;
  queriedAt: string;
}

export interface GatewayCallbackPayload {
  gatewayEventId: string;
  paymentId: string;
  gatewayOrderId: string;
  gatewayPaymentId: string;
  status: 'SUCCESS' | 'FAILED';
  amount: number;
  currency: string;
  failureReason?: string;
  occurredAt: string;
}

interface SimulatorPaymentEntry {
  status: SimulatorAuthoritativeStatus;
  explicitConflictConfigured: boolean;
  gatewayPaymentId: string | null;
  failureReason?: string;
  lastCallback?: GatewayCallbackPayload;
}

export interface PaymentGatewaySimulatorOptions {
  prisma: PrismaClient;
  webhookSecret: string;
  now?: () => Date;
  dispatchCallback: (input: {
    rawBody: string;
    signature: string;
    payload: GatewayCallbackPayload;
  }) => Promise<unknown>;
}

export class PaymentGatewaySimulator {
  private readonly prisma: PrismaClient;
  private readonly webhookSecret: string;
  private readonly now: () => Date;
  private readonly dispatchCallback: PaymentGatewaySimulatorOptions['dispatchCallback'];
  private readonly records = new Map<string, SimulatorPaymentEntry>();

  constructor(options: PaymentGatewaySimulatorOptions) {
    this.prisma = options.prisma;
    this.webhookSecret = options.webhookSecret;
    this.now = options.now ?? (() => new Date());
    this.dispatchCallback = options.dispatchCallback;
  }

  private async getPaymentOrThrow(paymentId: string) {
    const payment = await this.prisma.payment.findUnique({
      where: { id: paymentId },
    });
    if (!payment) {
      throw new NotFoundError('Payment not found');
    }
    return payment;
  }

  public hasExplicitEntry(paymentId: string): boolean {
    return this.records.has(paymentId);
  }

  public async queryStatus(paymentId: string): Promise<SimulatorStatusSnapshot> {
    const payment = await this.getPaymentOrThrow(paymentId);
    const entry = this.records.get(paymentId);

    const status: SimulatorAuthoritativeStatus =
      entry?.status ??
      (payment.status === 'SUCCESS' || payment.status === 'WAIVED'
        ? 'SUCCESS'
        : payment.status === 'FAILED'
          ? 'FAILED'
          : 'PENDING');

    return {
      paymentId: payment.id,
      gatewayOrderId: payment.gatewayOrderId,
      gatewayPaymentId: entry?.gatewayPaymentId ?? payment.gatewayPaymentId,
      status,
      explicitConflictConfigured: entry?.explicitConflictConfigured ?? false,
      failureReason: entry?.failureReason,
      queriedAt: this.now().toISOString(),
    };
  }

  public async setAuthoritativeStatus(
    paymentId: string,
    status: SimulatorAuthoritativeStatus,
    options?: { explicitConflict?: boolean; failureReason?: string; gatewayPaymentId?: string },
  ): Promise<SimulatorStatusSnapshot> {
    const payment = await this.getPaymentOrThrow(paymentId);
    const existing = this.records.get(paymentId);
    const gatewayPaymentId =
      options?.gatewayPaymentId ??
      existing?.gatewayPaymentId ??
      payment.gatewayPaymentId ??
      `sim_pay_${payment.id.slice(0, 8)}`;

    this.records.set(paymentId, {
      status,
      explicitConflictConfigured: options?.explicitConflict ?? false,
      gatewayPaymentId: status === 'PENDING' && !options?.gatewayPaymentId ? null : gatewayPaymentId,
      failureReason: options?.failureReason,
      lastCallback: existing?.lastCallback,
    });

    return this.queryStatus(paymentId);
  }

  public async triggerSuccess(
    paymentId: string,
    options?: {
      gatewayEventId?: string;
      authoritativeStatus?: SimulatorAuthoritativeStatus;
      delayedSeconds?: number;
    },
  ) {
    const payment = await this.getPaymentOrThrow(paymentId);
    const existing = this.records.get(paymentId);
    const gatewayPaymentId =
      existing?.gatewayPaymentId ?? payment.gatewayPaymentId ?? `sim_pay_${payment.id.slice(0, 8)}`;

    const authoritativeStatus = options?.authoritativeStatus ?? 'SUCCESS';
    const explicitConflict = authoritativeStatus !== 'SUCCESS';

    const occurredAt = new Date(
      this.now().getTime() + (options?.delayedSeconds ?? 0) * 1000,
    ).toISOString();

    const callbackPayload: GatewayCallbackPayload = {
      gatewayEventId: options?.gatewayEventId ?? `sim_evt_${randomUUID()}`,
      paymentId: payment.id,
      gatewayOrderId: payment.gatewayOrderId,
      gatewayPaymentId,
      status: 'SUCCESS',
      amount: payment.amount,
      currency: payment.currency,
      occurredAt,
    };

    this.records.set(paymentId, {
      status: authoritativeStatus,
      explicitConflictConfigured: explicitConflict,
      gatewayPaymentId,
      lastCallback: callbackPayload,
    });

    const rawBody = JSON.stringify(callbackPayload);
    const signature = computeWebhookSignature(rawBody, this.webhookSecret);
    const webhookResult = await this.dispatchCallback({
      rawBody,
      signature,
      payload: callbackPayload,
    });

    return {
      simulatorStatus: authoritativeStatus,
      callbackPayload,
      webhookResult,
    };
  }

  public async triggerFailure(
    paymentId: string,
    options?: {
      gatewayEventId?: string;
      failureReason?: string;
      authoritativeStatus?: SimulatorAuthoritativeStatus;
    },
  ) {
    const payment = await this.getPaymentOrThrow(paymentId);
    const existing = this.records.get(paymentId);
    const gatewayPaymentId =
      existing?.gatewayPaymentId ?? payment.gatewayPaymentId ?? `sim_pay_${payment.id.slice(0, 8)}`;

    const authoritativeStatus = options?.authoritativeStatus ?? 'FAILED';
    const explicitConflict = authoritativeStatus !== 'FAILED';
    const failureReason = options?.failureReason ?? 'Simulated payment authorization failure';

    const callbackPayload: GatewayCallbackPayload = {
      gatewayEventId: options?.gatewayEventId ?? `sim_evt_${randomUUID()}`,
      paymentId: payment.id,
      gatewayOrderId: payment.gatewayOrderId,
      gatewayPaymentId,
      status: 'FAILED',
      amount: payment.amount,
      currency: payment.currency,
      failureReason,
      occurredAt: this.now().toISOString(),
    };

    this.records.set(paymentId, {
      status: authoritativeStatus,
      explicitConflictConfigured: explicitConflict,
      gatewayPaymentId,
      failureReason,
      lastCallback: callbackPayload,
    });

    const rawBody = JSON.stringify(callbackPayload);
    const signature = computeWebhookSignature(rawBody, this.webhookSecret);
    const webhookResult = await this.dispatchCallback({
      rawBody,
      signature,
      payload: callbackPayload,
    });

    return {
      simulatorStatus: authoritativeStatus,
      callbackPayload,
      webhookResult,
    };
  }

  public async triggerTimeout(
    paymentId: string,
    options?: {
      authoritativeStatus?: SimulatorAuthoritativeStatus;
      failureReason?: string;
    },
  ) {
    const payment = await this.getPaymentOrThrow(paymentId);
    const existing = this.records.get(paymentId);
    const authoritativeStatus = options?.authoritativeStatus ?? 'PENDING';
    const failureReason = options?.failureReason ?? 'Simulated gateway timeout — callback delayed';

    this.records.set(paymentId, {
      status: authoritativeStatus,
      explicitConflictConfigured: authoritativeStatus !== 'PENDING',
      gatewayPaymentId: existing?.gatewayPaymentId ?? payment.gatewayPaymentId,
      failureReason,
      lastCallback: existing?.lastCallback,
    });

    const attemptCount = await this.prisma.paymentAttempt.count({
      where: { paymentId: payment.id },
    });

    const attempt = await this.prisma.paymentAttempt.create({
      data: {
        paymentId: payment.id,
        gatewayReference: `${payment.gatewayOrderId}-timeout-${attemptCount + 1}`,
        attemptNumber: attemptCount + 1,
        status: 'TIMEOUT',
        failureReason,
      },
    });

    return {
      paymentId: payment.id,
      paymentStatus: payment.status,
      simulatorStatus: authoritativeStatus,
      attempt,
    };
  }

  public async triggerDuplicateCallback(
    paymentId: string,
    options?: {
      mode?: 'EXACT_DUPLICATE' | 'NEW_EVENT_ID';
      status?: 'SUCCESS' | 'FAILED';
      gatewayEventId?: string;
      delayedSeconds?: number;
    },
  ) {
    const payment = await this.getPaymentOrThrow(paymentId);
    const entry = this.records.get(paymentId);
    const mode = options?.mode ?? 'EXACT_DUPLICATE';

    let payload: GatewayCallbackPayload;

    if (mode === 'EXACT_DUPLICATE' && entry?.lastCallback && !options?.gatewayEventId) {
      payload = {
        ...entry.lastCallback,
        ...(options?.delayedSeconds !== undefined
          ? {
              occurredAt: new Date(
                this.now().getTime() + options.delayedSeconds * 1000,
              ).toISOString(),
            }
          : {}),
      };
    } else {
      const gatewayPaymentId =
        entry?.gatewayPaymentId ?? payment.gatewayPaymentId ?? `sim_pay_${payment.id.slice(0, 8)}`;
      const status = options?.status ?? entry?.lastCallback?.status ?? 'SUCCESS';
      payload = {
        gatewayEventId: options?.gatewayEventId ?? `sim_evt_${randomUUID()}`,
        paymentId: payment.id,
        gatewayOrderId: payment.gatewayOrderId,
        gatewayPaymentId,
        status,
        amount: payment.amount,
        currency: payment.currency,
        occurredAt: new Date(
          this.now().getTime() + (options?.delayedSeconds ?? 0) * 1000,
        ).toISOString(),
      };
    }

    const rawBody = JSON.stringify(payload);
    const signature = computeWebhookSignature(rawBody, this.webhookSecret);
    const webhookResult = await this.dispatchCallback({
      rawBody,
      signature,
      payload,
    });

    return {
      mode,
      callbackPayload: payload,
      webhookResult,
    };
  }
}
