import {
  checkMinioConnectivity,
  checkRedisConnectivity,
  createLogger,
  startWorkerRuntime,
} from '@parikshahub/config';
import { RabbitMQClient } from '@parikshahub/messaging';
import { loadConfig } from './config.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config.workerName, config.logLevel);
  const rabbitClient = new RabbitMQClient({
    url: config.rabbitmqUrl,
    defaultExchange: config.rabbitmqExchange,
    logger,
  });

  const runtime = await startWorkerRuntime({
    workerName: config.workerName,
    healthPort: config.healthPort,
    logger,
    connectRabbitMQ: () => rabbitClient.connect(),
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
