import { checkRedisConnectivity, createLogger } from '@parikshahub/config';
import { RabbitMQClient } from '@parikshahub/messaging';
import { createApplicationApp } from './app.js';
import { loadConfig } from './config.js';
import { checkDatabaseHealth, createPrismaClient } from './prisma.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config.serviceName, config.logLevel);
  const prisma = createPrismaClient(config.databaseUrl);
  const rabbitClient = new RabbitMQClient({
    url: config.rabbitmqUrl,
    defaultExchange: config.rabbitmqExchange,
    logger,
  });

  await prisma.$connect();
  await prisma.serviceMetadata.upsert({
    where: { serviceName: config.serviceName },
    update: { phase: 'phase-1' },
    create: { serviceName: config.serviceName, phase: 'phase-1' },
  });

  await rabbitClient.connect();

  const app = createApplicationApp({
    serviceName: config.serviceName,
    corsOrigin: config.corsOrigin,
    logger,
    checkDatabase: () => checkDatabaseHealth(prisma),
    checkRabbitMQ: () => rabbitClient.checkHealth(),
    checkRedis: () => checkRedisConnectivity(config.redisUrl),
    publishEvent: (envelope, routingKey) =>
      rabbitClient.publish(envelope, {
        exchange: config.rabbitmqExchange,
        routingKey,
      }),
  });

  const server = app.listen(config.port, () => {
    logger.info('Application Service listening', {
      port: config.port,
      nodeEnv: config.nodeEnv,
    });
  });

  const shutdown = async (signal: string): Promise<void> => {
    logger.info('Shutting down Application Service', { signal });
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rabbitClient.close();
    await prisma.$disconnect();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  const fallbackLogger = createLogger('application-service');
  fallbackLogger.error('Application Service failed to start', { error: err });
  process.exit(1);
});
