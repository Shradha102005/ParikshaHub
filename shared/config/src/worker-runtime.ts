import http, { type Server } from 'node:http';
import type { DependencyCheck, ServiceHealthResponse } from '@parikshahub/contracts';
import type { StructuredLogger } from './logger.js';

export interface WorkerRuntimeDeps {
  workerName: string;
  healthPort: number;
  logger: StructuredLogger;
  connectRabbitMQ: () => Promise<void>;
  closeRabbitMQ: () => Promise<void>;
  checkRabbitMQ: () => Promise<DependencyCheck>;
  checkRedis: () => Promise<DependencyCheck>;
  checkMinio: () => Promise<DependencyCheck>;
}

export interface WorkerRuntime {
  port: number;
  server: Server;
  stop: (signal?: string) => Promise<void>;
}

export async function startWorkerRuntime(deps: WorkerRuntimeDeps): Promise<WorkerRuntime> {
  const startedAtMs = Date.now();
  deps.logger.info('Starting worker', { worker: deps.workerName });

  await deps.connectRabbitMQ();

  const server = http.createServer(async (req, res) => {
    if (req.method === 'GET' && (req.url === '/health' || req.url === '/ready')) {
      const [rabbitmq, redis, minio] = await Promise.all([
        deps.checkRabbitMQ(),
        deps.checkRedis(),
        deps.checkMinio(),
      ]);

      const dependencies = { rabbitmq, redis, minio };
      const allUp = Object.values(dependencies).every((d) => d.status === 'up');

      const body: ServiceHealthResponse = {
        service: deps.workerName,
        status: allUp ? 'ok' : 'degraded',
        timestamp: new Date().toISOString(),
        uptimeSeconds: Number(((Date.now() - startedAtMs) / 1000).toFixed(2)),
        dependencies,
      };

      res.writeHead(allUp ? 200 : 503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not Found', worker: deps.workerName }));
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(deps.healthPort, () => resolve());
  });

  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : deps.healthPort;

  deps.logger.info('Worker ready', {
    worker: deps.workerName,
    healthPort: port,
  });

  let stopping = false;
  const stop = async (signal = 'MANUAL'): Promise<void> => {
    if (stopping) return;
    stopping = true;
    deps.logger.info('Shutting down worker', { worker: deps.workerName, signal });
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await deps.closeRabbitMQ();
    deps.logger.info('Worker stopped cleanly', { worker: deps.workerName });
  };

  return { port, server, stop };
}
