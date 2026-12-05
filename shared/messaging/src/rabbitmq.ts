import amqplib, {
  type Channel,
  type ChannelModel,
  type ConfirmChannel,
  type ConsumeMessage,
} from 'amqplib';
import {
  EVENT_EXCHANGE_DEFAULT,
  EventValidationError,
  formatEventRoutingKey,
  validateEventEnvelope,
  type DependencyCheck,
  type EventEnvelope,
} from '@parikshahub/contracts';
import type { StructuredLogger } from '@parikshahub/config';

export interface RabbitMQClientOptions {
  url: string;
  logger: StructuredLogger;
  defaultExchange?: string;
  connectRetries?: number;
  connectRetryDelayMs?: number;
}

export interface QueueTopologyOptions {
  queue: string;
  exchange?: string;
  routingKeys: string[];
  deadLetterExchange?: string;
  deadLetterQueue?: string;
}

export interface ConsumeOptions<TPayload = unknown> {
  queue: string;
  exchange?: string;
  routingKeys: string[];
  prefetch?: number;
  maxRetries?: number;
  retryDelayMs?: number;
  validatePayload?: (payload: unknown) => TPayload;
}

export interface MessageContext {
  routingKey: string;
  retryCount: number;
  redelivered: boolean;
}

export type MessageHandler<TPayload = unknown> = (
  envelope: EventEnvelope<TPayload>,
  context: MessageContext,
) => Promise<void>;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getRetryCount(msg: ConsumeMessage): number {
  const raw = msg.properties.headers?.['x-retry-count'];
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    return raw;
  }
  if (typeof raw === 'string') {
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isNaN(parsed) && parsed >= 0) {
      return parsed;
    }
  }
  return 0;
}

export class RabbitMQClient {
  private readonly url: string;
  private readonly logger: StructuredLogger;
  private readonly defaultExchange: string;
  private readonly connectRetries: number;
  private readonly connectRetryDelayMs: number;

  private connection: ChannelModel | null = null;
  private publishChannel: ConfirmChannel | null = null;
  private consumeChannel: Channel | null = null;
  private closing = false;
  private connectingPromise: Promise<void> | null = null;

  constructor(options: RabbitMQClientOptions) {
    this.url = options.url;
    this.logger = options.logger;
    this.defaultExchange = options.defaultExchange ?? EVENT_EXCHANGE_DEFAULT;
    this.connectRetries = options.connectRetries ?? 5;
    this.connectRetryDelayMs = options.connectRetryDelayMs ?? 1500;
  }

  public isConnected(): boolean {
    return this.connection !== null;
  }

  public async connect(): Promise<void> {
    if (this.connection) {
      return;
    }
    if (this.connectingPromise) {
      return this.connectingPromise;
    }

    this.closing = false;
    this.connectingPromise = this.connectWithRetry();
    try {
      await this.connectingPromise;
    } finally {
      this.connectingPromise = null;
    }
  }

  private async connectWithRetry(): Promise<void> {
    let lastError: unknown;

    for (let attempt = 1; attempt <= this.connectRetries; attempt += 1) {
      try {
        const connection = await amqplib.connect(this.url);
        connection.on('error', (err) => {
          if (!this.closing) {
            this.logger.error('RabbitMQ connection error', { error: err });
          }
        });
        connection.on('close', () => {
          this.connection = null;
          this.publishChannel = null;
          this.consumeChannel = null;
          if (!this.closing) {
            this.logger.warn('RabbitMQ connection closed unexpectedly');
          }
        });

        this.connection = connection;
        this.publishChannel = await connection.createConfirmChannel();
        this.consumeChannel = await connection.createChannel();
        await this.publishChannel.assertExchange(this.defaultExchange, 'topic', {
          durable: true,
        });

        this.logger.info('Connected to RabbitMQ', {
          exchange: this.defaultExchange,
          attempt,
        });
        return;
      } catch (err) {
        lastError = err;
        this.logger.warn('Failed to connect to RabbitMQ, retrying', {
          attempt,
          maxRetries: this.connectRetries,
          error: err,
        });
        if (attempt < this.connectRetries) {
          const backoffMs = this.connectRetryDelayMs * Math.min(attempt, 4);
          await delay(backoffMs);
        }
      }
    }

    throw lastError instanceof Error
      ? lastError
      : new Error('Unable to connect to RabbitMQ');
  }

  public async checkHealth(): Promise<DependencyCheck> {
    const startedAt = Date.now();
    try {
      if (!this.connection || !this.publishChannel) {
        await this.connect();
      }
      if (!this.publishChannel) {
        return {
          status: 'down',
          latencyMs: Date.now() - startedAt,
          error: 'RabbitMQ channel unavailable',
        };
      }
      await this.publishChannel.checkExchange(this.defaultExchange);
      return {
        status: 'up',
        latencyMs: Date.now() - startedAt,
      };
    } catch (err) {
      return {
        status: 'down',
        latencyMs: Date.now() - startedAt,
        error: err instanceof Error ? err.message : 'RabbitMQ health check failed',
      };
    }
  }

  public async assertTopology(options: QueueTopologyOptions): Promise<{
    exchange: string;
    queue: string;
    deadLetterExchange: string;
    deadLetterQueue: string;
  }> {
    await this.connect();
    const channel = this.consumeChannel;
    if (!channel) {
      throw new Error('RabbitMQ consume channel is not initialized');
    }

    const exchange = options.exchange ?? this.defaultExchange;
    const dlx = options.deadLetterExchange ?? `${exchange}.dlx`;
    const dlq = options.deadLetterQueue ?? `${options.queue}.dlq`;

    await channel.assertExchange(exchange, 'topic', { durable: true });
    await channel.assertExchange(dlx, 'topic', { durable: true });

    await channel.assertQueue(dlq, { durable: true });
    await channel.bindQueue(dlq, dlx, options.queue);

    await channel.assertQueue(options.queue, {
      durable: true,
      arguments: {
        'x-dead-letter-exchange': dlx,
        'x-dead-letter-routing-key': options.queue,
      },
    });

    for (const routingKey of options.routingKeys) {
      await channel.bindQueue(options.queue, exchange, routingKey);
    }

    return { exchange, queue: options.queue, deadLetterExchange: dlx, deadLetterQueue: dlq };
  }

  public async publish<TPayload>(
    envelope: EventEnvelope<TPayload>,
    options?: { exchange?: string; routingKey?: string },
  ): Promise<void> {
    const validated = validateEventEnvelope<TPayload>(envelope);
    await this.connect();

    const channel = this.publishChannel;
    if (!channel) {
      throw new Error('RabbitMQ publish channel is not initialized');
    }

    const exchange = options?.exchange ?? this.defaultExchange;
    const routingKey =
      options?.routingKey ??
      formatEventRoutingKey(validated.eventType, validated.eventVersion);

    await channel.assertExchange(exchange, 'topic', { durable: true });

    const payloadBuffer = Buffer.from(JSON.stringify(validated), 'utf8');

    await new Promise<void>((resolve, reject) => {
      const ok = channel.publish(
        exchange,
        routingKey,
        payloadBuffer,
        {
          persistent: true,
          contentType: 'application/json',
          messageId: validated.eventId,
          correlationId: validated.correlationId,
          timestamp: Math.floor(Date.parse(validated.timestamp) / 1000),
          headers: {
            'x-event-type': validated.eventType,
            'x-event-version': validated.eventVersion,
            'x-retry-count': 0,
          },
        },
        (err) => {
          if (err) {
            reject(err);
          } else {
            resolve();
          }
        },
      );

      if (!ok) {
        this.logger.warn('RabbitMQ publish channel backpressure detected', {
          exchange,
          routingKey,
          eventId: validated.eventId,
        });
      }
    });

    this.logger.info('Published event to RabbitMQ', {
      exchange,
      routingKey,
      eventId: validated.eventId,
      eventType: validated.eventType,
      eventVersion: validated.eventVersion,
      correlationId: validated.correlationId,
    });
  }

  public async consume<TPayload = unknown>(
    options: ConsumeOptions<TPayload>,
    handler: MessageHandler<TPayload>,
  ): Promise<{ consumerTag: string }> {
    const topology = await this.assertTopology({
      queue: options.queue,
      exchange: options.exchange,
      routingKeys: options.routingKeys,
    });

    const channel = this.consumeChannel;
    if (!channel) {
      throw new Error('RabbitMQ consume channel is not initialized');
    }

    const prefetch = options.prefetch ?? 10;
    const maxRetries = options.maxRetries ?? 3;
    const retryDelayMs = options.retryDelayMs ?? 250;

    await channel.prefetch(prefetch);

    const { consumerTag } = await channel.consume(
      topology.queue,
      async (msg) => {
        if (!msg) {
          return;
        }

        const retryCount = getRetryCount(msg);
        let parsedEnvelope: EventEnvelope<TPayload>;

        try {
          const rawJson: unknown = JSON.parse(msg.content.toString('utf8'));
          const baseEnvelope = validateEventEnvelope(rawJson);
          const validatedPayload = options.validatePayload
            ? options.validatePayload(baseEnvelope.payload)
            : (baseEnvelope.payload as TPayload);

          parsedEnvelope = {
            ...baseEnvelope,
            payload: validatedPayload,
          };
        } catch (err) {
          this.logger.error('Malformed message rejected to dead-letter queue', {
            queue: topology.queue,
            routingKey: msg.fields.routingKey,
            messageId: msg.properties.messageId,
            correlationId: msg.properties.correlationId,
            error: err instanceof EventValidationError ? err.details : err,
          });
          channel.nack(msg, false, false);
          return;
        }

        try {
          await handler(parsedEnvelope, {
            routingKey: msg.fields.routingKey,
            retryCount,
            redelivered: msg.fields.redelivered,
          });
          channel.ack(msg);
        } catch (err) {
          const nextRetry = retryCount + 1;
          if (nextRetry <= maxRetries) {
            this.logger.warn('Event handler failed; scheduling retry', {
              queue: topology.queue,
              eventId: parsedEnvelope.eventId,
              correlationId: parsedEnvelope.correlationId,
              attempt: nextRetry,
              maxRetries,
              error: err,
            });

            try {
              if (retryDelayMs > 0) {
                await delay(retryDelayMs * nextRetry);
              }
              await this.republishForRetry(channel, topology.queue, msg, nextRetry);
              channel.ack(msg);
            } catch (retryErr) {
              this.logger.error('Failed to republish message for retry; routing to DLQ', {
                queue: topology.queue,
                eventId: parsedEnvelope.eventId,
                correlationId: parsedEnvelope.correlationId,
                error: retryErr,
              });
              channel.nack(msg, false, false);
            }
          } else {
            this.logger.error('Event handler exhausted retries; routing to dead-letter queue', {
              queue: topology.queue,
              deadLetterQueue: topology.deadLetterQueue,
              eventId: parsedEnvelope.eventId,
              correlationId: parsedEnvelope.correlationId,
              retriesAttempted: retryCount,
              error: err,
            });
            channel.nack(msg, false, false);
          }
        }
      },
      { noAck: false },
    );

    this.logger.info('Subscribed RabbitMQ consumer', {
      queue: topology.queue,
      exchange: topology.exchange,
      routingKeys: options.routingKeys,
      deadLetterQueue: topology.deadLetterQueue,
      consumerTag,
    });

    return { consumerTag };
  }

  private async republishForRetry(
    channel: Channel,
    queue: string,
    msg: ConsumeMessage,
    nextRetry: number,
  ): Promise<void> {
    const existingHeaders = msg.properties.headers ?? {};
    const ok = channel.sendToQueue(queue, msg.content, {
      ...msg.properties,
      persistent: true,
      headers: {
        ...existingHeaders,
        'x-retry-count': nextRetry,
        'x-last-retry-at': new Date().toISOString(),
      },
    });
    if (!ok) {
      await delay(50);
    }
  }

  public async close(): Promise<void> {
    this.closing = true;
    try {
      if (this.consumeChannel) {
        await this.consumeChannel.close().catch(() => undefined);
        this.consumeChannel = null;
      }
      if (this.publishChannel) {
        await this.publishChannel.close().catch(() => undefined);
        this.publishChannel = null;
      }
      if (this.connection) {
        await this.connection.close().catch(() => undefined);
        this.connection = null;
      }
      this.logger.info('Closed RabbitMQ connection');
    } finally {
      this.closing = false;
    }
  }
}
