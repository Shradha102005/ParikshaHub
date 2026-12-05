import {
  checkMinioConnectivity,
  checkRedisConnectivity,
  createLogger,
} from '@parikshahub/config';
import { RabbitMQClient } from '@parikshahub/messaging';
import { createApplicationApp } from './app.js';
import { loadConfig } from './config.js';
import { OutboxPublisher } from './outbox/publisher.js';
import { RazorpayClient } from './payments/razorpay.js';
import { checkDatabaseHealth, createPrismaClient } from './prisma.js';
import { MinioStorageService } from './storage/minio.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config.serviceName, config.logLevel);
  const prisma = createPrismaClient(config.databaseUrl);
  const rabbitClient = new RabbitMQClient({
    url: config.rabbitmqUrl,
    defaultExchange: config.rabbitmqExchange,
    logger,
  });

  const minioStorage = new MinioStorageService({
    endpoint: config.minioEndpoint,
    accessKey: config.minioAccessKey,
    secretKey: config.minioSecretKey,
    bucket: config.minioBucket,
    logger,
  });

  await prisma.$connect();
  await prisma.serviceMetadata.upsert({
    where: { serviceName: config.serviceName },
    update: { phase: 'phase-2' },
    create: { serviceName: config.serviceName, phase: 'phase-2' },
  });

  await rabbitClient.connect();

  await minioStorage.ensureBucket().catch((err) => {
    logger.warn('MinIO bucket initialization deferred until first upload', { error: err });
  });

  const outboxPublisher = new OutboxPublisher({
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

  const razorpayGateway =
    config.razorpayKeyId && config.razorpayKeySecret
      ? new RazorpayClient({
          keyId: config.razorpayKeyId,
          keySecret: config.razorpayKeySecret,
        })
      : undefined;

  if (razorpayGateway) {
    logger.info('Razorpay Test Mode gateway client initialized', {
      keyIdPrefix: config.razorpayKeyId!.slice(0, 12),
    });
  }

  const app = createApplicationApp({
    serviceName: config.serviceName,
    corsOrigin: config.corsOrigin,
    logger,
    checkDatabase: () => checkDatabaseHealth(prisma),
    checkRabbitMQ: () => rabbitClient.checkHealth(),
    checkRedis: () => checkRedisConnectivity(config.redisUrl),
    checkMinio: () => checkMinioConnectivity(config.minioEndpoint),
    publishEvent: (envelope, routingKey) =>
      rabbitClient.publish(envelope, {
        exchange: config.rabbitmqExchange,
        routingKey,
      }),
    prisma,
    jwtSecret: config.jwtSecret,
    jwtExpiresIn: config.jwtExpiresIn,
    storage: minioStorage,
    onApplicationSubmitted: () => outboxPublisher.trigger(),
    examinationFeePaise: config.examinationFeePaise,
    paymentWebhookSecret: config.paymentWebhookSecret,
    razorpayWebhookSecret: config.razorpayWebhookSecret,
    razorpayGateway,
    paymentAdminSecret: config.paymentAdminSecret,
    enablePaymentSimulator: config.nodeEnv === 'development' || config.nodeEnv === 'test',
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
    await outboxPublisher.stop();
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
