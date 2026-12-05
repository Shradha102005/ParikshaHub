import { PrismaClient, RecruitmentStatus } from '../generated/prisma/index.js';
import { seedGeography } from './geography.js';

const DEFAULT_RECRUITMENT_ID = '11111111-1111-4111-8111-111111111101';

async function main(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL ?? process.env.APPLICATION_DATABASE_URL;
  if (!databaseUrl) {
    throw new Error('DATABASE_URL or APPLICATION_DATABASE_URL must be set to run seed');
  }

  const prisma = new PrismaClient({
    datasources: { db: { url: databaseUrl } },
  });

  try {
    const geography = await seedGeography(prisma);

    const now = new Date();
    const startDate = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    const endDate = new Date(now.getTime() + 90 * 24 * 60 * 60 * 1000);

    const recruitment = await prisma.recruitment.upsert({
      where: { id: DEFAULT_RECRUITMENT_ID },
      update: {
        title: 'Combined State Civil & Technical Services Examination 2026',
        description:
          'State-level competitive recruitment examination for administrative, engineering, and public sector posts across designated examination districts.',
        totalVacancies: 450,
        applicationStartDate: startDate,
        applicationEndDate: endDate,
        examinationFee: 500,
        status: RecruitmentStatus.OPEN,
      },
      create: {
        id: DEFAULT_RECRUITMENT_ID,
        title: 'Combined State Civil & Technical Services Examination 2026',
        description:
          'State-level competitive recruitment examination for administrative, engineering, and public sector posts across designated examination districts.',
        totalVacancies: 450,
        applicationStartDate: startDate,
        applicationEndDate: endDate,
        examinationFee: 500,
        status: RecruitmentStatus.OPEN,
      },
    });

    console.log(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        level: 'info',
        service: 'application-service-seed',
        message: 'Seeded geography master data and initial recruitment record',
        stateId: geography.stateId,
        districtCount: geography.districtCount,
        recruitmentId: recruitment.id,
        title: recruitment.title,
        status: recruitment.status,
      }),
    );
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
