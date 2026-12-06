import { randomUUID } from 'node:crypto';
import {
  checkMinioConnectivity,
  checkRedisConnectivity,
  createLogger,
  startWorkerRuntime,
} from '@parikshahub/config';
import {
  EVENT_ROUTING_KEYS,
  validateAdmitCardGenerationRequestedV1Payload,
  type AdmitCardGenerationRequestedV1Payload,
} from '@parikshahub/contracts';
import { RabbitMQClient } from '@parikshahub/messaging';
import {
  HttpApplicationWorkerClient,
  HttpExaminationWorkerClient,
} from './clients.js';
import { loadConfig } from './config.js';
import { processAdmitCardGenerationJob } from './processor.js';
import { WorkerMinioStorage } from './storage.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const workerId = `${config.workerName}-${process.pid}-${randomUUID().slice(0, 6)}`;
  const logger = createLogger(config.workerName, config.logLevel);
  const rabbitClient = new RabbitMQClient({
    url: config.rabbitmqUrl,
    defaultExchange: config.rabbitmqExchange,
    logger,
  });

  const storage = new WorkerMinioStorage({
    endpoint: config.minioEndpoint,
    accessKey: config.minioAccessKey,
    secretKey: config.minioSecretKey,
    bucket: config.minioBucket,
    logger,
  });

  const examClient = new HttpExaminationWorkerClient({
    baseUrl: config.examinationServiceUrl,
    adminSecret: config.adminSecret,
  });
  const appClient = new HttpApplicationWorkerClient({
    baseUrl: config.applicationServiceUrl,
    adminSecret: config.adminSecret,
  });

  const runtime = await startWorkerRuntime({
    workerName: config.workerName,
    healthPort: config.healthPort,
    logger,
    connectRabbitMQ: async () => {
      await storage.ensureBucket();
      await rabbitClient.connect();
      // Dedicated high-priority queue for replacement admit cards (centre cancellations & photo updates)
      await rabbitClient.consume<AdmitCardGenerationRequestedV1Payload>(
        {
          queue: `${config.rabbitmqQueue}.priority`,
          exchange: config.rabbitmqExchange,
          routingKeys: [EVENT_ROUTING_KEYS.ADMIT_CARD_REPLACEMENT_REQUESTED_V1],
          prefetch: Math.max(10, config.prefetch * 2),
          maxRetries: config.maxRetries,
          retryDelayMs: config.retryDelayMs,
          validatePayload: validateAdmitCardGenerationRequestedV1Payload,
        },
        (envelope, context) =>
          processAdmitCardGenerationJob(envelope, context, {
            workerId: `${workerId}-priority`,
            examClient,
            appClient,
            storage,
            logger,
            maxRetries: config.maxRetries,
            jobDelayMs: config.jobDelayMs,
          }),
      );

      await rabbitClient.consume<AdmitCardGenerationRequestedV1Payload>(
        {
          queue: config.rabbitmqQueue,
          exchange: config.rabbitmqExchange,
          routingKeys: [EVENT_ROUTING_KEYS.ADMIT_CARD_GENERATION_REQUESTED_V1],
          prefetch: config.prefetch,
          maxRetries: config.maxRetries,
          retryDelayMs: config.retryDelayMs,
          validatePayload: validateAdmitCardGenerationRequestedV1Payload,
        },
        (envelope, context) =>
          processAdmitCardGenerationJob(envelope, context, {
            workerId,
            examClient,
            appClient,
            storage,
            logger,
            maxRetries: config.maxRetries,
            jobDelayMs: config.jobDelayMs,
          }),
      );

      // On worker startup/restart, recover any incomplete jobs whose previous worker died.
      examClient
        .recoverIncompleteJobs()
        .then((recovered) => {
          if (recovered.incompleteJobsFound > 0) {
            logger.info('Recovered incomplete admit card jobs on worker startup', recovered);
          }
        })
        .catch((err) => {
          logger.warn('Startup recovery check could not reach examination-service yet', {
            error: err,
          });
        });
    },
    closeRabbitMQ: () => rabbitClient.close(),
    checkRabbitMQ: () => rabbitClient.checkHealth(),
    checkRedis: () => checkRedisConnectivity(config.redisUrl),
    checkMinio: () => checkMinioConnectivity(config.minioEndpoint),
  });

  const handleSignal = async (signal: string): Promise<void> => {
    await runtime.stop(signal);
    process.exit(0);
  };

  process.on('SIGINT', () => void handleSignal('SIGINT'));
  process.on('SIGTERM', () => void handleSignal('SIGTERM'));
}

main().catch((err) => {
  const fallbackLogger = createLogger('admit-card-worker');
  fallbackLogger.error('Admit Card Worker failed to start', { error: err });
  process.exit(1);
});
