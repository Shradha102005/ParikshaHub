import { checkRedisConnectivity, createLogger } from '@parikshahub/config';
import { RabbitMQClient } from '@parikshahub/messaging';
import { HttpApplicationServiceClient } from './application-client.js';
import { createExaminationApp } from './app.js';
import { loadConfig } from './config.js';
import { startExaminationEventConsumers } from './consumer.js';
import { ExamOutboxPublisher } from './outbox/publisher.js';
import { checkDatabaseHealth, createPrismaClient } from './prisma.js';
import { MinioAdmitCardStorage } from './storage/minio.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config.serviceName, config.logLevel);
  const prisma = createPrismaClient(config.databaseUrl);
  const rabbitClient = new RabbitMQClient({
    url: config.rabbitmqUrl,
    defaultExchange: config.rabbitmqExchange,
    logger,
  });

  const applicationClient = new HttpApplicationServiceClient({
    baseUrl: config.applicationServiceUrl,
    adminSecret: config.adminSecret,
    logger,
  });

  const storage = new MinioAdmitCardStorage({
    endpoint: config.minioEndpoint,
    accessKey: config.minioAccessKey,
    secretKey: config.minioSecretKey,
    bucket: config.minioBucket,
    logger,
  });

  await prisma.$connect();
  await storage.ensureBucket();
  await prisma.serviceMetadata.upsert({
    where: { serviceName: config.serviceName },
    update: { phase: 'block-3' },
    create: { serviceName: config.serviceName, phase: 'block-3' },
  });

  await rabbitClient.connect();
  await startExaminationEventConsumers(
    rabbitClient,
    {
      queue: config.rabbitmqQueue,
      paymentQueue: config.paymentEventsQueue,
      exchange: config.rabbitmqExchange,
    },
    logger,
    prisma,
    applicationClient,
  );

  const outboxPublisher = new ExamOutboxPublisher({
    prisma,
    publishEvent: (envelope, routingKey) =>
      rabbitClient.publish(envelope, {
        exchange: config.rabbitmqExchange,
        routingKey,
      }),
    logger,
    pollIntervalMs: config.outboxPollIntervalMs,
    batchSize: config.outboxBatchSize,
  });
  outboxPublisher.start();

  const app = createExaminationApp({
    serviceName: config.serviceName,
    corsOrigin: config.corsOrigin,
    logger,
    checkDatabase: () => checkDatabaseHealth(prisma),
    checkRabbitMQ: () => rabbitClient.checkHealth(),
    checkRedis: () => checkRedisConnectivity(config.redisUrl),
    prisma,
    jwtSecret: config.jwtSecret,
    adminSecret: config.adminSecret,
    applicationServiceUrl: config.applicationServiceUrl,
    applicationClient,
    defaultRequirePaymentSettlement: config.requirePaymentForAllocation,
    storage,
    admitCardBucket: config.minioBucket,
    onOutboxCreated: () => outboxPublisher.trigger(),
  });

  const server = app.listen(config.port, () => {
    logger.info('Examination Service listening', {
      port: config.port,
      nodeEnv: config.nodeEnv,
      applicationServiceUrl: config.applicationServiceUrl,
    });
  });

  const shutdown = async (signal: string): Promise<void> => {
    logger.info('Shutting down Examination Service', { signal });
    await outboxPublisher.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rabbitClient.close();
    await prisma.$disconnect();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  const fallbackLogger = createLogger('examination-service');
  fallbackLogger.error('Examination Service failed to start', { error: err });
  process.exit(1);
});
