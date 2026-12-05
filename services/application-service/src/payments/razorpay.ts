import { createHmac, timingSafeEqual } from 'node:crypto';
import { BadGatewayError } from '../errors.js';

export interface RazorpayOrder {
  id: string;
  entity: 'order';
  amount: number;
  amount_paid: number;
  amount_due: number;
  currency: string;
  receipt: string | null;
  status: 'created' | 'attempted' | 'paid';
  attempts: number;
  created_at: number;
}

export interface RazorpayPaymentEntity {
  id: string;
  entity: 'payment';
  amount: number;
  currency: string;
  status: 'created' | 'authorized' | 'captured' | 'refunded' | 'failed';
  order_id: string | null;
  method?: string;
  captured?: boolean;
  error_code?: string | null;
  error_description?: string | null;
  created_at: number;
}

export interface CreateRazorpayOrderInput {
  amount: number;
  currency: string;
  receipt: string;
  notes: Record<string, string>;
}

export interface RazorpayGateway {
  readonly keyId: string;
  createOrder(input: CreateRazorpayOrderInput): Promise<RazorpayOrder>;
  fetchOrder(orderId: string): Promise<RazorpayOrder>;
  fetchOrderPayments(orderId: string): Promise<RazorpayPaymentEntity[]>;
  fetchPayment(paymentId: string): Promise<RazorpayPaymentEntity>;
  verifyCheckoutSignature(input: {
    razorpayOrderId: string;
    razorpayPaymentId: string;
    razorpaySignature: string;
  }): boolean;
}

export function computeRazorpayCheckoutSignature(
  razorpayOrderId: string,
  razorpayPaymentId: string,
  keySecret: string,
): string {
  return createHmac('sha256', keySecret)
    .update(`${razorpayOrderId}|${razorpayPaymentId}`, 'utf8')
    .digest('hex');
}

export function verifyRazorpayCheckoutSignature(
  razorpayOrderId: string,
  razorpayPaymentId: string,
  razorpaySignature: string | undefined,
  keySecret: string,
): boolean {
  if (!razorpaySignature || !keySecret) {
    return false;
  }

  const expected = computeRazorpayCheckoutSignature(
    razorpayOrderId,
    razorpayPaymentId,
    keySecret,
  );
  const actualBuf = Buffer.from(razorpaySignature.trim(), 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');

  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }

  return timingSafeEqual(actualBuf, expectedBuf);
}

export interface RazorpayClientOptions {
  keyId: string;
  keySecret: string;
  baseUrl?: string;
  timeoutMs?: number;
}

export class RazorpayClient implements RazorpayGateway {
  public readonly keyId: string;
  private readonly keySecret: string;
  private readonly baseUrl: string;
  private readonly authHeader: string;
  private readonly timeoutMs: number;

  constructor(options: RazorpayClientOptions) {
    this.keyId = options.keyId;
    this.keySecret = options.keySecret;
    this.baseUrl = (options.baseUrl ?? 'https://api.razorpay.com/v1').replace(/\/+$/, '');
    this.authHeader = `Basic ${Buffer.from(`${options.keyId}:${options.keySecret}`).toString('base64')}`;
    this.timeoutMs = options.timeoutMs ?? 10000;
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const response = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers: {
        Authorization: this.authHeader,
        'Content-Type': 'application/json',
        ...(init.headers ?? {}),
      },
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    const text = await response.text();
    let parsed: Record<string, unknown> = {};
    try {
      parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      parsed = {};
    }

    if (!response.ok) {
      const errorObj = parsed.error as { description?: string; code?: string } | undefined;
      const reason =
        errorObj?.description ?? `Razorpay API returned HTTP ${response.status}`;
      throw new BadGatewayError(`Razorpay error: ${reason}`);
    }

    return parsed as T;
  }

  public createOrder(input: CreateRazorpayOrderInput): Promise<RazorpayOrder> {
    return this.request<RazorpayOrder>('/orders', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  public fetchOrder(orderId: string): Promise<RazorpayOrder> {
    return this.request<RazorpayOrder>(`/orders/${encodeURIComponent(orderId)}`);
  }

  public async fetchOrderPayments(orderId: string): Promise<RazorpayPaymentEntity[]> {
    const res = await this.request<{ items?: RazorpayPaymentEntity[] }>(
      `/orders/${encodeURIComponent(orderId)}/payments`,
    );
    return res.items ?? [];
  }

  public fetchPayment(paymentId: string): Promise<RazorpayPaymentEntity> {
    return this.request<RazorpayPaymentEntity>(`/payments/${encodeURIComponent(paymentId)}`);
  }

  public verifyCheckoutSignature(input: {
    razorpayOrderId: string;
    razorpayPaymentId: string;
    razorpaySignature: string;
  }): boolean {
    return verifyRazorpayCheckoutSignature(
      input.razorpayOrderId,
      input.razorpayPaymentId,
      input.razorpaySignature,
      this.keySecret,
    );
  }
}
