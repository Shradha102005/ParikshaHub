import { describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createLogger } from '@parikshahub/config';
import { createApplicationApp } from '../../services/application-service/src/app.js';
import {
  computeWebhookSignature,
  verifyWebhookSignature,
} from '../../services/application-service/src/payments/webhook-auth.js';

describe('Payment webhook HMAC & simulator production gating (unit)', () => {
  it('computes and verifies HMAC-SHA256 webhook signatures securely', () => {
    const secret = 'test-webhook-secret-key';
    const rawBody = JSON.stringify({ paymentId: 'p1', status: 'SUCCESS', amount: 50000 });
    const sig = computeWebhookSignature(rawBody, secret);

    expect(verifyWebhookSignature(rawBody, sig, secret)).toBe(true);
    expect(verifyWebhookSignature(rawBody, `sha256=${sig}`, secret)).toBe(true);
    expect(verifyWebhookSignature(rawBody, 'tampered-signature', secret)).toBe(false);
    expect(verifyWebhookSignature(rawBody, undefined, secret)).toBe(false);
    expect(verifyWebhookSignature('{"tampered":true}', sig, secret)).toBe(false);
  });

  it('does not expose simulator endpoints when enablePaymentSimulator is false', async () => {
    const app = createApplicationApp({
      serviceName: 'application-service',
      corsOrigin: '*',
      logger: createLogger('sim-gate-test', 'error'),
      checkDatabase: async () => ({ status: 'up' }),
      checkRabbitMQ: async () => ({ status: 'up' }),
      checkRedis: async () => ({ status: 'up' }),
      publishEvent: vi.fn(async () => undefined),
      enablePaymentSimulator: false,
    });

    const res = await request(app).post('/simulator/payments/00000000-0000-4000-8000-000000000001/success');
    expect(res.status).toBe(404);
  });
});
