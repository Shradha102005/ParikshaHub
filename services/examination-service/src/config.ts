import { getCorsOrigins, getEnv, getIntEnv, requireEnv } from '@parikshahub/config';
import { EVENT_EXCHANGE_DEFAULT } from '@parikshahub/contracts';

export interface ExaminationServiceConfig {
  serviceName: string;
  nodeEnv: string;
  logLevel: string;
  port: number;
  corsOrigin: string[] | '*';
  databaseUrl: string;
  redisUrl: string;
  rabbitmqUrl: string;
  rabbitmqExchange: string;
  rabbitmqQueue: string;
}

export function loadConfig(): ExaminationServiceConfig {
  return {
    serviceName: 'examination-service',
    nodeEnv: getEnv('NODE_ENV', 'development')!,
    logLevel: getEnv('LOG_LEVEL', 'info')!,
    port: getIntEnv('PORT', 3002),
    corsOrigin: getCorsOrigins(getEnv('CORS_ORIGIN', '*')),
    databaseUrl: requireEnv('DATABASE_URL'),
    redisUrl: getEnv('REDIS_URL', 'redis://localhost:6379')!,
    rabbitmqUrl: getEnv('RABBITMQ_URL', 'amqp://pariksha_mq:change_me_rabbitmq_password@localhost:5672/')!,
    rabbitmqExchange: getEnv('RABBITMQ_EXCHANGE', EVENT_EXCHANGE_DEFAULT)!,
    rabbitmqQueue: getEnv('EXAMINATION_EVENTS_QUEUE', 'examination-service.application-submitted')!,
  };
}
