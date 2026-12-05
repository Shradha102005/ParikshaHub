import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createLogger } from '@parikshahub/config';
import { createApplicationApp } from '../../services/application-service/src/app.js';
import { createExaminationApp } from '../../services/examination-service/src/app.js';
import { createEvaluationApp } from '../../services/evaluation-service/src/app.js';

const upCheck = async () => ({ status: 'up' as const, latencyMs: 1 });
const downCheck = async () => ({ status: 'down' as const, error: 'connection refused' });

describe('Backend service health endpoints', () => {
  it('Application Service GET /health returns 200 when all dependencies are up', async () => {
    const app = createApplicationApp({
      serviceName: 'application-service',
      corsOrigin: '*',
      logger: createLogger('application-service', 'error'),
      checkDatabase: upCheck,
      checkRabbitMQ: upCheck,
      checkRedis: upCheck,
      publishEvent: vi.fn(async () => undefined),
    });

    const response = await request(app).get('/health');
    expect(response.status).toBe(200);
    expect(response.body.service).toBe('application-service');
    expect(response.body.status).toBe('ok');
    expect(response.body.dependencies.database.status).toBe('up');
    expect(response.body.dependencies.rabbitmq.status).toBe('up');
    expect(response.body.dependencies.redis.status).toBe('up');
  });

  it('Application Service POST /events/application-submitted publishes an event envelope', async () => {
    const publishEvent = vi.fn(async () => undefined);
    const app = createApplicationApp({
      serviceName: 'application-service',
      corsOrigin: '*',
      logger: createLogger('application-service', 'error'),
      checkDatabase: upCheck,
      checkRabbitMQ: upCheck,
      checkRedis: upCheck,
      publishEvent,
    });

    const response = await request(app)
      .post('/events/application-submitted')
      .set('x-correlation-id', 'test-corr-42')
      .send({
        applicationId: 'app-42',
        candidateId: 'cand-42',
        examId: 'exam-42',
      });

    expect(response.status).toBe(202);
    expect(response.body.status).toBe('published');
    expect(response.body.correlationId).toBe('test-corr-42');
    expect(publishEvent).toHaveBeenCalledTimes(1);
    expect(publishEvent.mock.calls[0]?.[0].eventType).toBe('ApplicationSubmitted');
    expect(publishEvent.mock.calls[0]?.[0].eventVersion).toBe('v1');
    expect(publishEvent.mock.calls[0]?.[1]).toBe('ApplicationSubmitted.v1');
  });

  it('Examination Service GET /health returns 200 when up and 503 when degraded', async () => {
    const healthyApp = createExaminationApp({
      serviceName: 'examination-service',
      corsOrigin: '*',
      logger: createLogger('examination-service', 'error'),
      checkDatabase: upCheck,
      checkRabbitMQ: upCheck,
      checkRedis: upCheck,
    });

    const okRes = await request(healthyApp).get('/health');
    expect(okRes.status).toBe(200);
    expect(okRes.body.service).toBe('examination-service');
    expect(okRes.body.status).toBe('ok');

    const degradedApp = createExaminationApp({
      serviceName: 'examination-service',
      corsOrigin: '*',
      logger: createLogger('examination-service', 'error'),
      checkDatabase: upCheck,
      checkRabbitMQ: downCheck,
      checkRedis: upCheck,
    });

    const degradedRes = await request(degradedApp).get('/health');
    expect(degradedRes.status).toBe(503);
    expect(degradedRes.body.status).toBe('degraded');
    expect(degradedRes.body.dependencies.rabbitmq.status).toBe('down');
  });

  it('Evaluation Service GET /health returns 200 when up and 503 when degraded', async () => {
    const healthyApp = createEvaluationApp({
      serviceName: 'evaluation-service',
      corsOrigin: '*',
      logger: createLogger('evaluation-service', 'error'),
      checkDatabase: upCheck,
      checkRabbitMQ: upCheck,
      checkRedis: upCheck,
    });

    const okRes = await request(healthyApp).get('/health');
    expect(okRes.status).toBe(200);
    expect(okRes.body.service).toBe('evaluation-service');
    expect(okRes.body.status).toBe('ok');

    const degradedApp = createEvaluationApp({
      serviceName: 'evaluation-service',
      corsOrigin: '*',
      logger: createLogger('evaluation-service', 'error'),
      checkDatabase: downCheck,
      checkRabbitMQ: upCheck,
      checkRedis: upCheck,
    });

    const degradedRes = await request(degradedApp).get('/health');
    expect(degradedRes.status).toBe(503);
    expect(degradedRes.body.status).toBe('degraded');
    expect(degradedRes.body.dependencies.database.status).toBe('down');
  });
});
