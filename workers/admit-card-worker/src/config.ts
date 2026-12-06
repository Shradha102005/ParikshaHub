import { getEnv, getIntEnv } from '@parikshahub/config';
import { EVENT_EXCHANGE_DEFAULT } from '@parikshahub/contracts';

export interface AdmitCardWorkerConfig {
  workerName: string;
  nodeEnv: string;
  logLevel: string;
  healthPort: number;
  rabbitmqUrl: string;
  rabbitmqExchange: string;
  rabbitmqQueue: string;
  redisUrl: string;
  minioEndpoint: string;
  minioAccessKey: string;
  minioSecretKey: string;
  minioBucket: string;
  applicationServiceUrl: string;
  examinationServiceUrl: string;
  adminSecret: string;
  prefetch: number;
  maxRetries: number;
  retryDelayMs: number;
  jobDelayMs: number;
}

export function loadConfig(): AdmitCardWorkerConfig {
  const adminSecret =
    getEnv('EXAMINATION_ADMIN_SECRET') ??
    getEnv('PAYMENT_ADMIN_SECRET') ??
    'change_me_payment_admin_secret';

  return {
    workerName: 'admit-card-worker',
    nodeEnv: getEnv('NODE_ENV', 'development')!,
    logLevel: getEnv('LOG_LEVEL', 'info')!,
    healthPort: getIntEnv('HEALTH_PORT', 3011),
    rabbitmqUrl: getEnv(
      'RABBITMQ_URL',
      'amqp://pariksha_mq:change_me_rabbitmq_password@localhost:5672/',
    )!,
    rabbitmqExchange: getEnv('RABBITMQ_EXCHANGE', EVENT_EXCHANGE_DEFAULT)!,
    rabbitmqQueue: getEnv('ADMIT_CARD_QUEUE', 'admit-card-worker.generation')!,
    redisUrl: getEnv('REDIS_URL', 'redis://localhost:6379')!,
    minioEndpoint: getEnv('MINIO_ENDPOINT', 'http://localhost:9000')!,
    minioAccessKey: getEnv('MINIO_ACCESS_KEY', getEnv('MINIO_ROOT_USER', 'pariksha_minio'))!,
    minioSecretKey: getEnv(
      'MINIO_SECRET_KEY',
      getEnv('MINIO_ROOT_PASSWORD', 'change_me_minio_password'),
    )!,
    minioBucket: getEnv('MINIO_BUCKET', 'candidate-documents')!,
    applicationServiceUrl: getEnv('APPLICATION_SERVICE_URL', 'http://localhost:3001')!,
    examinationServiceUrl: getEnv('EXAMINATION_SERVICE_URL', 'http://localhost:3002')!,
    adminSecret,
    prefetch: getIntEnv('ADMIT_CARD_WORKER_PREFETCH', 1),
    maxRetries: getIntEnv('ADMIT_CARD_WORKER_MAX_RETRIES', 4),
    retryDelayMs: getIntEnv('ADMIT_CARD_WORKER_RETRY_DELAY_MS', 300),
    jobDelayMs: getIntEnv('ADMIT_CARD_JOB_DELAY_MS', 0),
  };
}
