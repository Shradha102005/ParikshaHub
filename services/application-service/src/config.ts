import { getCorsOrigins, getEnv, getIntEnv, requireEnv } from '@parikshahub/config';
import { EVENT_EXCHANGE_DEFAULT } from '@parikshahub/contracts';

export interface ApplicationServiceConfig {
  serviceName: string;
  nodeEnv: string;
  logLevel: string;
  port: number;
  corsOrigin: string[] | '*';
  databaseUrl: string;
  redisUrl: string;
  rabbitmqUrl: string;
  rabbitmqExchange: string;
  jwtSecret: string;
  jwtExpiresIn: string;
  minioEndpoint: string;
  minioAccessKey: string;
  minioSecretKey: string;
  minioBucket: string;
  outboxPollIntervalMs: number;
  outboxBatchSize: number;
  examinationFeePaise: number;
  paymentWebhookSecret: string;
  paymentAdminSecret: string;
  razorpayKeyId?: string;
  razorpayKeySecret?: string;
  razorpayWebhookSecret?: string;
}

export function loadConfig(): ApplicationServiceConfig {
  const razorpayKeyId = getEnv('RAZORPAY_KEY_ID');
  const razorpayKeySecret = getEnv('RAZORPAY_KEY_SECRET');
  const paymentWebhookSecret = requireEnv('PAYMENT_WEBHOOK_SECRET');
  const razorpayWebhookSecret = getEnv('RAZORPAY_WEBHOOK_SECRET') ?? paymentWebhookSecret;

  return {
    serviceName: 'application-service',
    nodeEnv: getEnv('NODE_ENV', 'development')!,
    logLevel: getEnv('LOG_LEVEL', 'info')!,
    port: getIntEnv('PORT', 3001),
    corsOrigin: getCorsOrigins(getEnv('CORS_ORIGIN', '*')),
    databaseUrl: requireEnv('DATABASE_URL'),
    redisUrl: getEnv('REDIS_URL', 'redis://localhost:6379')!,
    rabbitmqUrl: getEnv('RABBITMQ_URL', 'amqp://pariksha_mq:change_me_rabbitmq_password@localhost:5672/')!,
    rabbitmqExchange: getEnv('RABBITMQ_EXCHANGE', EVENT_EXCHANGE_DEFAULT)!,
    jwtSecret: requireEnv('JWT_SECRET'),
    jwtExpiresIn: getEnv('JWT_EXPIRES_IN', '1d')!,
    minioEndpoint: getEnv('MINIO_ENDPOINT', 'http://localhost:9000')!,
    minioAccessKey: getEnv('MINIO_ACCESS_KEY', getEnv('MINIO_ROOT_USER', 'pariksha_minio'))!,
    minioSecretKey: getEnv(
      'MINIO_SECRET_KEY',
      getEnv('MINIO_ROOT_PASSWORD', 'change_me_minio_password'),
    )!,
    minioBucket: getEnv('MINIO_BUCKET', 'candidate-documents')!,
    outboxPollIntervalMs: getIntEnv('OUTBOX_POLL_INTERVAL_MS', 2000),
    outboxBatchSize: getIntEnv('OUTBOX_BATCH_SIZE', 10),
    examinationFeePaise: getIntEnv('EXAMINATION_FEE_PAISE', 50000),
    paymentWebhookSecret,
    paymentAdminSecret: requireEnv('PAYMENT_ADMIN_SECRET'),
    razorpayKeyId,
    razorpayKeySecret,
    razorpayWebhookSecret,
  };
}
