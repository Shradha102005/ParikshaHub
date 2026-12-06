import { getEnv, getIntEnv } from '@parikshahub/config';
import { EVENT_EXCHANGE_DEFAULT } from '@parikshahub/contracts';

export interface ScoringWorkerConfig {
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
  evaluationServiceUrl: string;
  adminSecret: string;
  prefetch: number;
  maxRetries: number;
  retryDelayMs: number;
  jobDelayMs: number;
}

export function loadConfig(): ScoringWorkerConfig {
  const paymentAdminSecret = getEnv('PAYMENT_ADMIN_SECRET', 'change_me_payment_admin_secret')!;
  return {
    workerName: 'scoring-worker',
    nodeEnv: getEnv('NODE_ENV', 'development')!,
    logLevel: getEnv('LOG_LEVEL', 'info')!,
    healthPort: getIntEnv('HEALTH_PORT', 3012),
    rabbitmqUrl: getEnv('RABBITMQ_URL', 'amqp://pariksha_mq:change_me_rabbitmq_password@localhost:5672/')!,
    rabbitmqExchange: getEnv('RABBITMQ_EXCHANGE', EVENT_EXCHANGE_DEFAULT)!,
    rabbitmqQueue: getEnv('SCORING_QUEUE', 'scoring-worker.jobs')!,
    redisUrl: getEnv('REDIS_URL', 'redis://localhost:6379')!,
    minioEndpoint: getEnv('MINIO_ENDPOINT', 'http://localhost:9000')!,
    minioAccessKey: getEnv('MINIO_ACCESS_KEY', getEnv('MINIO_ROOT_USER', 'pariksha_minio')!)!,
    minioSecretKey: getEnv(
      'MINIO_SECRET_KEY',
      getEnv('MINIO_ROOT_PASSWORD', 'change_me_minio_password')!,
    )!,
    minioBucket: getEnv('MINIO_BUCKET', 'candidate-documents')!,
    evaluationServiceUrl: getEnv('EVALUATION_SERVICE_URL', 'http://localhost:3003')!,
    adminSecret: getEnv('EXAMINATION_ADMIN_SECRET', paymentAdminSecret)!,
    prefetch: getIntEnv('SCORING_WORKER_PREFETCH', 5),
    maxRetries: getIntEnv('SCORING_WORKER_MAX_RETRIES', 3),
    retryDelayMs: getIntEnv('SCORING_WORKER_RETRY_DELAY_MS', 500),
    jobDelayMs: getIntEnv('SCORING_JOB_DELAY_MS', 0),
  };
}
