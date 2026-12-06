import type { StructuredLogger } from '@parikshahub/config';
import type { PrismaClient } from '../../generated/prisma/index.js';

export type NotificationChannel = 'SMS' | 'WHATSAPP';

export class NotificationSimulatorService {
  private readonly prisma: PrismaClient;
  private readonly logger: StructuredLogger;

  constructor(options: { prisma: PrismaClient; logger: StructuredLogger }) {
    this.prisma = options.prisma;
    this.logger = options.logger;
  }

  public async getConfig() {
    return this.prisma.simulatorControlState.upsert({
      where: { id: 'default' },
      update: {},
      create: {
        id: 'default',
        failNextSmsCount: 0,
        failNextWhatsappCount: 0,
      },
    });
  }

  public async updateConfig(input: {
    failNextSmsCount?: number;
    failNextWhatsappCount?: number;
  }) {
    return this.prisma.simulatorControlState.upsert({
      where: { id: 'default' },
      update: {
        ...(input.failNextSmsCount !== undefined
          ? { failNextSmsCount: Math.max(0, input.failNextSmsCount) }
          : {}),
        ...(input.failNextWhatsappCount !== undefined
          ? { failNextWhatsappCount: Math.max(0, input.failNextWhatsappCount) }
          : {}),
      },
      create: {
        id: 'default',
        failNextSmsCount: Math.max(0, input.failNextSmsCount ?? 0),
        failNextWhatsappCount: Math.max(0, input.failNextWhatsappCount ?? 0),
      },
    });
  }

  public async dispatchNotification(input: {
    channel: NotificationChannel;
    idempotencyKey: string;
    recipient: string;
    candidateId?: string;
    applicationId?: string;
    eventType: string;
    messageBody: string;
  }) {
    return this.prisma.$transaction(async (tx) => {
      const existing = await tx.notificationSimulationLog.findUnique({
        where: {
          channel_idempotencyKey: {
            channel: input.channel,
            idempotencyKey: input.idempotencyKey,
          },
        },
      });

      if (existing && existing.status === 'SENT') {
        return { log: existing, duplicateSkipped: true, delivered: true };
      }

      const config = await tx.simulatorControlState.upsert({
        where: { id: 'default' },
        update: {},
        create: { id: 'default', failNextSmsCount: 0, failNextWhatsappCount: 0 },
      });

      const shouldFail =
        (input.channel === 'SMS' && config.failNextSmsCount > 0) ||
        (input.channel === 'WHATSAPP' && config.failNextWhatsappCount > 0);

      if (shouldFail) {
        if (input.channel === 'SMS') {
          await tx.simulatorControlState.update({
            where: { id: 'default' },
            data: { failNextSmsCount: Math.max(0, config.failNextSmsCount - 1) },
          });
        } else {
          await tx.simulatorControlState.update({
            where: { id: 'default' },
            data: { failNextWhatsappCount: Math.max(0, config.failNextWhatsappCount - 1) },
          });
        }

        const failedLog = await tx.notificationSimulationLog.upsert({
          where: {
            channel_idempotencyKey: {
              channel: input.channel,
              idempotencyKey: input.idempotencyKey,
            },
          },
          update: {
            attempts: { increment: 1 },
            status: 'FAILED',
            lastError: `Simulated ${input.channel} vendor delivery failure (503 gateway timeout)`,
          },
          create: {
            channel: input.channel,
            idempotencyKey: input.idempotencyKey,
            recipient: input.recipient,
            candidateId: input.candidateId ?? null,
            applicationId: input.applicationId ?? null,
            eventType: input.eventType,
            messageBody: input.messageBody,
            status: 'FAILED',
            attempts: 1,
            lastError: `Simulated ${input.channel} vendor delivery failure (503 gateway timeout)`,
          },
        });

        this.logger.warn('Simulated notification vendor delivery failure', {
          channel: input.channel,
          idempotencyKey: input.idempotencyKey,
          logId: failedLog.id,
        });
        return { log: failedLog, duplicateSkipped: false, delivered: false };
      }

      const now = new Date();
      const sentLog = await tx.notificationSimulationLog.upsert({
        where: {
          channel_idempotencyKey: {
            channel: input.channel,
            idempotencyKey: input.idempotencyKey,
          },
        },
        update: {
          attempts: existing ? existing.attempts + 1 : 1,
          status: 'SENT',
          lastError: null,
          sentAt: now,
        },
        create: {
          channel: input.channel,
          idempotencyKey: input.idempotencyKey,
          recipient: input.recipient,
          candidateId: input.candidateId ?? null,
          applicationId: input.applicationId ?? null,
          eventType: input.eventType,
          messageBody: input.messageBody,
          status: 'SENT',
          attempts: 1,
          sentAt: now,
        },
      });

      return { log: sentLog, duplicateSkipped: false, delivered: true };
    });
  }

  public async retryFailedNotifications(applicationId?: string) {
    const failed = await this.prisma.notificationSimulationLog.findMany({
      where: {
        status: 'FAILED',
        ...(applicationId ? { applicationId } : {}),
      },
      orderBy: { createdAt: 'asc' },
    });

    let retried = 0;
    let delivered = 0;
    let stillFailed = 0;

    for (const item of failed) {
      retried += 1;
      const res = await this.dispatchNotification({
        channel: item.channel as NotificationChannel,
        idempotencyKey: item.idempotencyKey,
        recipient: item.recipient,
        candidateId: item.candidateId ?? undefined,
        applicationId: item.applicationId ?? undefined,
        eventType: item.eventType,
        messageBody: item.messageBody,
      });
      if (res.delivered) delivered += 1;
      else stillFailed += 1;
    }

    return {
      retried,
      delivered,
      stillFailed,
      retriedCount: retried,
      deliveredCount: delivered,
      stillFailedCount: stillFailed,
    };
  }

  public async listLogs(filter: {
    applicationId?: string;
    channel?: string;
    status?: string;
    limit?: number;
  }) {
    return this.prisma.notificationSimulationLog.findMany({
      where: {
        ...(filter.applicationId ? { applicationId: filter.applicationId } : {}),
        ...(filter.channel ? { channel: filter.channel } : {}),
        ...(filter.status ? { status: filter.status } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: filter.limit ?? 100,
    });
  }
}
