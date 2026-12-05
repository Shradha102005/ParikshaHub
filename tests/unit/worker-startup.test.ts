import { describe, expect, it, vi } from 'vitest';
import { createLogger, startWorkerRuntime } from '@parikshahub/config';

describe('Background worker startup and graceful shutdown', () => {
  it('starts admit-card-worker runtime, reports ready on /health, and shuts down cleanly', async () => {
    const connectRabbitMQ = vi.fn(async () => undefined);
    const closeRabbitMQ = vi.fn(async () => undefined);

    const runtime = await startWorkerRuntime({
      workerName: 'admit-card-worker',
      healthPort: 0,
      logger: createLogger('admit-card-worker', 'error'),
      connectRabbitMQ,
      closeRabbitMQ,
      checkRabbitMQ: async () => ({ status: 'up', latencyMs: 1 }),
      checkRedis: async () => ({ status: 'up', latencyMs: 1 }),
      checkMinio: async () => ({ status: 'up', latencyMs: 1 }),
    });

    try {
      expect(connectRabbitMQ).toHaveBeenCalledTimes(1);
      const res = await fetch(`http://127.0.0.1:${runtime.port}/health`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        service: string;
        status: string;
        dependencies: Record<string, { status: string }>;
      };
      expect(body.service).toBe('admit-card-worker');
      expect(body.status).toBe('ok');
      expect(body.dependencies.rabbitmq.status).toBe('up');
    } finally {
      await runtime.stop('SIGTERM');
    }

    expect(closeRabbitMQ).toHaveBeenCalledTimes(1);
  });

  it('reports 503 degraded on /ready when RabbitMQ dependency is down', async () => {
    const runtime = await startWorkerRuntime({
      workerName: 'scoring-worker',
      healthPort: 0,
      logger: createLogger('scoring-worker', 'error'),
      connectRabbitMQ: async () => undefined,
      closeRabbitMQ: async () => undefined,
      checkRabbitMQ: async () => ({ status: 'down', error: 'broker offline' }),
      checkRedis: async () => ({ status: 'up', latencyMs: 1 }),
      checkMinio: async () => ({ status: 'up', latencyMs: 1 }),
    });

    try {
      const res = await fetch(`http://127.0.0.1:${runtime.port}/ready`);
      expect(res.status).toBe(503);
      const body = (await res.json()) as { service: string; status: string };
      expect(body.service).toBe('scoring-worker');
      expect(body.status).toBe('degraded');
    } finally {
      await runtime.stop('SIGINT');
    }
  });
});
