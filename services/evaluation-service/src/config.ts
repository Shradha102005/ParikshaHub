import { getCorsOrigins, getEnv, getIntEnv, requireEnv } from '@parikshahub/config';
import { EVENT_EXCHANGE_DEFAULT } from '@parikshahub/contracts';

export interface EvaluationServiceConfig {
  serviceName: string;
  nodeEnv: string;
  logLevel: string;
  port: number;
  corsOrigin: string[] | '*';
  databaseUrl: string;
  redisUrl: string;
  rabbitmqUrl: string;
  rabbitmqExchange: string;
  minioEndpoint: string;
  minioAccessKey: string;
  minioSecretKey: string;
  minioBucket: string;
  outboxPollIntervalMs: number;
  outboxBatchSize: number;
  applicationServiceUrl: string;
  examinationServiceUrl: string;
  jwtSecret: string;
  adminSecret: string;
  hubKeyPepper: string;
}

export function loadConfig(): EvaluationServiceConfig {
  const paymentAdminSecret = getEnv('PAYMENT_ADMIN_SECRET', 'change_me_payment_admin_secret')!;
  const adminSecret = getEnv('EXAMINATION_ADMIN_SECRET', paymentAdminSecret)!;
  return {
    serviceName: 'evaluation-service',
    nodeEnv: getEnv('NODE_ENV', 'development')!,
    logLevel: getEnv('LOG_LEVEL', 'info')!,
    port: getIntEnv('PORT', 3003),
    corsOrigin: getCorsOrigins(getEnv('CORS_ORIGIN', '*')),
    databaseUrl: requireEnv('DATABASE_URL'),
    redisUrl: getEnv('REDIS_URL', 'redis://localhost:6379')!,
    rabbitmqUrl: getEnv('RABBITMQ_URL', 'amqp://pariksha_mq:change_me_rabbitmq_password@localhost:5672/')!,
    rabbitmqExchange: getEnv('RABBITMQ_EXCHANGE', EVENT_EXCHANGE_DEFAULT)!,
    minioEndpoint: getEnv('MINIO_ENDPOINT', 'http://localhost:9000')!,
    minioAccessKey: getEnv('MINIO_ACCESS_KEY', getEnv('MINIO_ROOT_USER', 'pariksha_minio')!)!,
    minioSecretKey: getEnv(
      'MINIO_SECRET_KEY',
      getEnv('MINIO_ROOT_PASSWORD', 'change_me_minio_password')!,
    )!,
    minioBucket: getEnv('MINIO_BUCKET', 'candidate-documents')!,
    outboxPollIntervalMs: getIntEnv('OUTBOX_POLL_INTERVAL_MS', 1000),
    outboxBatchSize: getIntEnv('OUTBOX_BATCH_SIZE', 25),
    applicationServiceUrl: getEnv('APPLICATION_SERVICE_URL', 'http://localhost:3001')!,
    examinationServiceUrl: getEnv('EXAMINATION_SERVICE_URL', 'http://localhost:3002')!,
    jwtSecret: getEnv('JWT_SECRET', 'change_me_jwt_signing_secret_at_least_32_chars')!,
    adminSecret,
    hubKeyPepper: getEnv('SCANNING_HUB_KEY_PEPPER', adminSecret)!,
  };
}
