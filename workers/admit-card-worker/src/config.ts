import { getEnv, getIntEnv } from '@parikshahub/config';
import { EVENT_EXCHANGE_DEFAULT } from '@parikshahub/contracts';

export interface AdmitCardWorkerConfig {
  workerName: string;
  nodeEnv: string;
  logLevel: string;
  healthPort: number;
  rabbitmqUrl: string;
  rabbitmqExchange: string;
  redisUrl: string;
  minioEndpoint: string;
}

export function loadConfig(): AdmitCardWorkerConfig {
  return {
    workerName: 'admit-card-worker',
    nodeEnv: getEnv('NODE_ENV', 'development')!,
    logLevel: getEnv('LOG_LEVEL', 'info')!,
    healthPort: getIntEnv('HEALTH_PORT', 3011),
    rabbitmqUrl: getEnv('RABBITMQ_URL', 'amqp://pariksha_mq:change_me_rabbitmq_password@localhost:5672/')!,
    rabbitmqExchange: getEnv('RABBITMQ_EXCHANGE', EVENT_EXCHANGE_DEFAULT)!,
    redisUrl: getEnv('REDIS_URL', 'redis://localhost:6379')!,
    minioEndpoint: getEnv('MINIO_ENDPOINT', 'http://localhost:9000')!,
  };
}
