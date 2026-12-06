import { randomUUID } from 'node:crypto';
import {
  checkMinioConnectivity,
  checkRedisConnectivity,
  createLogger,
  startWorkerRuntime,
} from '@parikshahub/config';
import {
  EVENT_ROUTING_KEYS,
  validateScoringJobRequestedV1Payload,
  type ScoringJobRequestedV1Payload,
} from '@parikshahub/contracts';
import { RabbitMQClient } from '@parikshahub/messaging';
import { HttpEvaluationWorkerClient } from './clients.js';
import { loadConfig } from './config.js';
import { processScoringJob } from './processor.js';
import { WorkerMinioSheetStorage } from './storage.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const workerId = `${config.workerName}-${process.pid}-${randomUUID().slice(0, 6)}`;
  const logger = createLogger(config.workerName, config.logLevel);
  const rabbitClient = new RabbitMQClient({
    url: config.rabbitmqUrl,
    defaultExchange: config.rabbitmqExchange,
    logger,
  });

  const storage = new WorkerMinioSheetStorage({
    endpoint: config.minioEndpoint,
    accessKey: config.minioAccessKey,
    secretKey: config.minioSecretKey,
  });

  const evalClient = new HttpEvaluationWorkerClient({
    baseUrl: config.evaluationServiceUrl,
    adminSecret: config.adminSecret,
  });

  const runtime = await startWorkerRuntime({
    workerName: config.workerName,
    healthPort: config.healthPort,
    logger,
    connectRabbitMQ: async () => {
      await rabbitClient.connect();
      await rabbitClient.consume<ScoringJobRequestedV1Payload>(
        {
          queue: config.rabbitmqQueue,
          exchange: config.rabbitmqExchange,
          routingKeys: [
            EVENT_ROUTING_KEYS.SCORING_REQUESTED_V1,
            EVENT_ROUTING_KEYS.RESCORING_REQUESTED_V1,
          ],
          prefetch: config.prefetch,
          maxRetries: config.maxRetries,
          retryDelayMs: config.retryDelayMs,
          validatePayload: validateScoringJobRequestedV1Payload,
        },
        (envelope, context) =>
          processScoringJob(envelope, context, {
            workerId,
            evalClient,
            storage,
            logger,
            maxRetries: config.maxRetries,
            jobDelayMs: config.jobDelayMs,
          }),
      );

      evalClient
        .recoverIncompleteJobs()
        .then((recovered) => {
          if (recovered.incompleteJobsFound > 0) {
            logger.info('Recovered incomplete scoring jobs on worker startup', recovered);
          }
        })
        .catch((err) => {
          logger.warn('Startup recovery check could not reach evaluation-service yet', {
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
  const fallbackLogger = createLogger('scoring-worker');
  fallbackLogger.error('Scoring Worker failed to start', { error: err });
  process.exit(1);
});
