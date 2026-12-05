import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { checkRedisConnectivity, createLogger } from '@parikshahub/config';
import { createApplicationApp } from '../../services/application-service/src/app.js';
import {
  TELANGANA_DISTRICTS,
  TELANGANA_STATE,
  seedGeography,
} from '../../services/application-service/prisma/geography.js';
import { checkDatabaseHealth, createPrismaClient } from '../../services/application-service/src/prisma.js';
import type { PrismaClient } from '../../services/application-service/generated/prisma/index.js';

const DATABASE_URL =
  process.env.APPLICATION_DATABASE_URL ??
  'postgresql://pariksha_admin:change_me_postgres_password@localhost:5432/application_db?schema=public';
const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';

describe('Geography Master Data — Telangana State and Districts (integration)', () => {
  const logger = createLogger('geography-integration-test', 'error');
  let prisma: PrismaClient;
  let app: ReturnType<typeof createApplicationApp>;

  beforeAll(async () => {
    prisma = createPrismaClient(DATABASE_URL);
    await prisma.$connect();

    app = createApplicationApp({
      serviceName: 'application-service',
      corsOrigin: '*',
      logger,
      checkDatabase: () => checkDatabaseHealth(prisma),
      checkRabbitMQ: async () => ({ status: 'up' }),
      checkRedis: () => checkRedisConnectivity(REDIS_URL),
      publishEvent: vi.fn(async () => undefined),
      prisma,
    });
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  it('has exactly one Telangana state and all 33 districts seeded idempotently', async () => {
    await seedGeography(prisma);
    await seedGeography(prisma);

    const states = await prisma.state.findMany();
    expect(states).toHaveLength(1);
    expect(states[0].name).toBe('Telangana');
    expect(states[0].country).toBe('India');
    expect(states[0].code).toBe(TELANGANA_STATE.code);

    const districts = await prisma.district.findMany({
      where: { stateId: states[0].id },
      orderBy: { name: 'asc' },
    });
    expect(districts).toHaveLength(33);

    const expectedNames = TELANGANA_DISTRICTS.map((d) => d.name).sort();
    expect(districts.map((d) => d.name)).toEqual(expectedNames);
  });

  it('serves states and districts via GET /locations/* endpoints', async () => {
    const statesRes = await request(app).get('/locations/states');
    expect(statesRes.status).toBe(200);
    expect(statesRes.body.states).toHaveLength(1);
    expect(statesRes.body.states[0].name).toBe('Telangana');

    const stateId = statesRes.body.states[0].id as string;

    const stateDistrictsRes = await request(app).get(`/locations/states/${stateId}/districts`);
    expect(stateDistrictsRes.status).toBe(200);
    expect(stateDistrictsRes.body.state.id).toBe(stateId);
    expect(stateDistrictsRes.body.districts).toHaveLength(33);

    const allDistrictsRes = await request(app).get('/locations/districts');
    expect(allDistrictsRes.status).toBe(200);
    expect(allDistrictsRes.body.districts).toHaveLength(33);

    const missingStateRes = await request(app).get(
      `/locations/states/${randomUUID()}/districts`,
    );
    expect(missingStateRes.status).toBe(404);

    const invalidStateRes = await request(app).get('/locations/states/not-a-uuid/districts');
    expect(invalidStateRes.status).toBe(400);
  });
});
