import { PrismaClient } from '../generated/prisma/index.js';
import type { DependencyCheck } from '@parikshahub/contracts';

export function createPrismaClient(databaseUrl: string): PrismaClient {
  return new PrismaClient({
    datasources: {
      db: {
        url: databaseUrl,
      },
    },
  });
}

export async function checkDatabaseHealth(prisma: PrismaClient): Promise<DependencyCheck> {
  const startedAt = Date.now();
  try {
    await prisma.$queryRaw`SELECT 1`;
    return {
      status: 'up',
      latencyMs: Date.now() - startedAt,
    };
  } catch (err) {
    return {
      status: 'down',
      latencyMs: Date.now() - startedAt,
      error: err instanceof Error ? err.message : 'Database health check failed',
    };
  }
}
