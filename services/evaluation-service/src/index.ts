import { checkRedisConnectivity, createLogger } from '@parikshahub/config';
import { RabbitMQClient } from '@parikshahub/messaging';
import { createEvaluationApp } from './app.js';
import { HttpExaminationLookupClient } from './clients.js';
import { loadConfig } from './config.js';
import { EvaluationOutboxPublisher } from './outbox/publisher.js';
import { checkDatabaseHealth, createPrismaClient } from './prisma.js';
import { MinioEvaluationStorage } from './storage/minio.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config.serviceName, config.logLevel);
  const prisma = createPrismaClient(config.databaseUrl);
  const rabbitClient = new RabbitMQClient({
    url: config.rabbitmqUrl,
    defaultExchange: config.rabbitmqExchange,
    logger,
  });

  const storage = new MinioEvaluationStorage({
    endpoint: config.minioEndpoint,
    accessKey: config.minioAccessKey,
    secretKey: config.minioSecretKey,
    bucket: config.minioBucket,
    logger,
  });

  const examClient = new HttpExaminationLookupClient({
    baseUrl: config.examinationServiceUrl,
    adminSecret: config.adminSecret,
    logger,
  });

  await prisma.$connect();
  await storage.ensureBucket();
  await prisma.serviceMetadata.upsert({
    where: { serviceName: config.serviceName },
    update: { phase: 'scenario-7-10' },
    create: { serviceName: config.serviceName, phase: 'scenario-7-10' },
  });

  await rabbitClient.connect();

  const outboxPublisher = new EvaluationOutboxPublisher({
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

  const app = createEvaluationApp({
    serviceName: config.serviceName,
    corsOrigin: config.corsOrigin,
    logger,
    checkDatabase: () => checkDatabaseHealth(prisma),
    checkRabbitMQ: () => rabbitClient.checkHealth(),
    checkRedis: () => checkRedisConnectivity(config.redisUrl),
    prisma,
    storage,
    applicationServiceUrl: config.applicationServiceUrl,
    examinationServiceUrl: config.examinationServiceUrl,
    examClient,
    jwtSecret: config.jwtSecret,
    adminSecret: config.adminSecret,
    hubKeyPepper: config.hubKeyPepper,
    onOutboxCreated: () => outboxPublisher.trigger(),
  });

  const server = app.listen(config.port, () => {
    logger.info('Evaluation Service listening', {
      port: config.port,
      nodeEnv: config.nodeEnv,
      examinationServiceUrl: config.examinationServiceUrl,
    });
  });

  const shutdown = async (signal: string): Promise<void> => {
    logger.info('Shutting down Evaluation Service', { signal });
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
  const fallbackLogger = createLogger('evaluation-service');
  fallbackLogger.error('Evaluation Service failed to start', { error: err });
  process.exit(1);
});
