import { AllocationStatus, Prisma, type PrismaClient } from '../../generated/prisma/index.js';
import type { ApplicationServiceClient } from '../application-client.js';
import {
  BadRequestError,
  ConflictError,
  NotFoundError,
  isPrismaUniqueViolation,
} from '../errors.js';
import {
  parseAccessibilityFacilities,
  parseAvailableSessions,
  type AccessibilityFacilities,
  type CentreSessionConfig,
} from '../validation.js';

export interface CreateCentreInput {
  centreName: string;
  centreCode: string;
  stateId?: string;
  districtId: string;
  fullAddress: string;
  totalSeatCapacity: number;
  accessibilityFacilities?: AccessibilityFacilities;
  availableSessions?: CentreSessionConfig[];
  isActive?: boolean;
  isTestData?: boolean;
  isSimulation?: boolean;
}

export interface UpdateCentreInput {
  centreName?: string;
  centreCode?: string;
  stateId?: string;
  districtId?: string;
  fullAddress?: string;
  totalSeatCapacity?: number;
  accessibilityFacilities?: AccessibilityFacilities;
  availableSessions?: CentreSessionConfig[];
  isActive?: boolean;
  isTestData?: boolean;
  isSimulation?: boolean;
}

export interface CentreSummaryDto {
  id: string;
  stateId: string;
  districtId: string;
  districtName: string | null;
  centreName: string;
  centreCode: string;
  fullAddress: string;
  totalSeatCapacity: number;
  allocatedSeats: number;
  availableCapacity: number;
  accessibilityFacilities: AccessibilityFacilities;
  availableSessions: CentreSessionConfig[];
  isActive: boolean;
  isTestData: boolean;
  isSimulation: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CentreListFilter {
  districtId?: string;
  isActive?: boolean;
  examId?: string;
  includeTest?: boolean;
  isSimulation?: boolean;
}

export class CentreService {
  private readonly prisma: PrismaClient;
  private readonly applicationClient: ApplicationServiceClient;

  constructor(options: {
    prisma: PrismaClient;
    applicationClient: ApplicationServiceClient;
  }) {
    this.prisma = options.prisma;
    this.applicationClient = options.applicationClient;
  }

  private async validateTelanganaDistrict(
    districtId: string,
    expectedStateId?: string,
  ): Promise<{ stateId: string; districtId: string; districtName: string }> {
    const districts = await this.applicationClient.listActiveDistricts();
    const match = districts.find((d) => d.id === districtId);

    if (!match || !match.isActive) {
      throw new BadRequestError(
        `Invalid or inactive districtId: ${districtId}. Must reference an active Telangana district`,
        { districtId },
      );
    }

    if (match.state.code !== 'TG' && match.state.name.toLowerCase() !== 'telangana') {
      throw new BadRequestError(
        `District ${match.name} does not belong to Telangana state master data`,
        { districtId, stateCode: match.state.code },
      );
    }

    if (expectedStateId && match.stateId !== expectedStateId) {
      throw new BadRequestError(
        `stateId ${expectedStateId} does not match the district's Telangana stateId ${match.stateId}`,
        { stateId: expectedStateId, expectedStateId: match.stateId },
      );
    }

    return {
      stateId: match.stateId,
      districtId: match.id,
      districtName: match.name,
    };
  }

  private async getCentreOccupancyMap(
    db: PrismaClient | Prisma.TransactionClient,
    centreIds: string[],
    examId?: string,
  ): Promise<Map<string, number>> {
    const result = new Map<string, number>();
    if (centreIds.length === 0) {
      return result;
    }

    if (examId) {
      const schedule = await db.examinationSchedule.findUnique({
        where: { examId },
      });
      const sessionKey = schedule?.sessionKey ?? 'DEFAULT';

      const rows = await db.candidateAllocation.groupBy({
        by: ['centreId'],
        where: {
          centreId: { in: centreIds },
          status: AllocationStatus.ALLOCATED,
          ...(sessionKey !== 'DEFAULT'
            ? { sessionKey }
            : { examId, sessionKey: 'DEFAULT' }),
        },
        _count: { _all: true },
      });

      for (const row of rows) {
        if (row.centreId) {
          result.set(row.centreId, row._count._all);
        }
      }
      return result;
    }

    // Without an examId filter, use max occupancy across any active exam/session slot
    // sharing each centre so capacity accurately reflects the tightest remaining seats.
    const rows = await db.candidateAllocation.groupBy({
      by: ['centreId', 'examId', 'sessionKey'],
      where: {
        centreId: { in: centreIds },
        status: AllocationStatus.ALLOCATED,
      },
      _count: { _all: true },
    });

    const sessionTotals = new Map<string, number>();
    for (const row of rows) {
      if (!row.centreId) continue;
      if (row.sessionKey !== 'DEFAULT') {
        const key = `${row.centreId}:session:${row.sessionKey}`;
        sessionTotals.set(key, (sessionTotals.get(key) ?? 0) + row._count._all);
      } else {
        const key = `${row.centreId}:exam:${row.examId}`;
        sessionTotals.set(key, row._count._all);
      }
    }

    for (const [key, count] of sessionTotals.entries()) {
      const centreId = key.split(':')[0];
      result.set(centreId, Math.max(result.get(centreId) ?? 0, count));
    }

    return result;
  }

  private toDto(
    centre: {
      id: string;
      stateId: string;
      districtId: string;
      districtName: string | null;
      centreName: string;
      centreCode: string;
      fullAddress: string;
      totalSeatCapacity: number;
      accessibilityFacilities: unknown;
      availableSessions?: unknown;
      isActive: boolean;
      isTestData: boolean;
      isSimulation?: boolean;
      createdAt: Date;
      updatedAt: Date;
    },
    allocatedSeats: number,
  ): CentreSummaryDto {
    return {
      id: centre.id,
      stateId: centre.stateId,
      districtId: centre.districtId,
      districtName: centre.districtName,
      centreName: centre.centreName,
      centreCode: centre.centreCode,
      fullAddress: centre.fullAddress,
      totalSeatCapacity: centre.totalSeatCapacity,
      allocatedSeats,
      availableCapacity: Math.max(0, centre.totalSeatCapacity - allocatedSeats),
      accessibilityFacilities: parseAccessibilityFacilities(centre.accessibilityFacilities),
      availableSessions: parseAvailableSessions(centre.availableSessions),
      isActive: centre.isActive,
      isTestData: centre.isTestData,
      isSimulation: Boolean(centre.isSimulation),
      createdAt: centre.createdAt.toISOString(),
      updatedAt: centre.updatedAt.toISOString(),
    };
  }

  public async createCentre(input: CreateCentreInput): Promise<CentreSummaryDto> {
    const validatedDistrict = await this.validateTelanganaDistrict(
      input.districtId,
      input.stateId,
    );

    const facilities = parseAccessibilityFacilities(input.accessibilityFacilities);
    const sessions = parseAvailableSessions(input.availableSessions);

    try {
      const created = await this.prisma.examinationCentre.create({
        data: {
          stateId: validatedDistrict.stateId,
          districtId: validatedDistrict.districtId,
          districtName: validatedDistrict.districtName,
          centreName: input.centreName,
          centreCode: input.centreCode,
          fullAddress: input.fullAddress,
          totalSeatCapacity: input.totalSeatCapacity,
          accessibilityFacilities: facilities as unknown as Prisma.InputJsonValue,
          ...(sessions.length > 0
            ? { availableSessions: sessions as unknown as Prisma.InputJsonValue }
            : {}),
          isActive: input.isActive ?? true,
          isTestData: input.isTestData ?? false,
          isSimulation: input.isSimulation ?? false,
        },
      });
      return this.toDto(created, 0);
    } catch (err) {
      if (isPrismaUniqueViolation(err)) {
        throw new ConflictError(
          `Examination centre with code "${input.centreCode}" already exists`,
          { centreCode: input.centreCode },
        );
      }
      throw err;
    }
  }

  public async updateCentre(
    id: string,
    input: UpdateCentreInput,
  ): Promise<CentreSummaryDto> {
    let resolvedDistrict:
      | { stateId: string; districtId: string; districtName: string }
      | undefined;

    if (input.districtId) {
      resolvedDistrict = await this.validateTelanganaDistrict(
        input.districtId,
        input.stateId,
      );
    }

    try {
      return await this.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM "ExaminationCentre" WHERE id = ${id}::uuid FOR UPDATE`;

        const existing = await tx.examinationCentre.findUnique({ where: { id } });
        if (!existing) {
          throw new NotFoundError('Examination centre not found');
        }

        if (!resolvedDistrict && input.stateId && input.stateId !== existing.stateId) {
          throw new BadRequestError(
            'stateId cannot differ from existing Telangana district state without updating districtId',
          );
        }

        const occupancyMap = await this.getCentreOccupancyMap(tx, [id]);
        const currentMaxAllocated = occupancyMap.get(id) ?? 0;

        if (
          input.totalSeatCapacity !== undefined &&
          input.totalSeatCapacity < currentMaxAllocated
        ) {
          throw new ConflictError(
            `Cannot reduce totalSeatCapacity to ${input.totalSeatCapacity}; ${currentMaxAllocated} seats are already allocated`,
            {
              requestedCapacity: input.totalSeatCapacity,
              allocatedSeats: currentMaxAllocated,
            },
          );
        }

        const nextFacilities =
          input.accessibilityFacilities !== undefined
            ? (parseAccessibilityFacilities(
                input.accessibilityFacilities,
              ) as unknown as Prisma.InputJsonValue)
            : undefined;

        const nextSessions =
          input.availableSessions !== undefined
            ? (parseAvailableSessions(
                input.availableSessions,
              ) as unknown as Prisma.InputJsonValue)
            : undefined;

        const updated = await tx.examinationCentre.update({
          where: { id },
          data: {
            ...(resolvedDistrict
              ? {
                  stateId: resolvedDistrict.stateId,
                  districtId: resolvedDistrict.districtId,
                  districtName: resolvedDistrict.districtName,
                }
              : {}),
            ...(input.centreName !== undefined ? { centreName: input.centreName } : {}),
            ...(input.centreCode !== undefined ? { centreCode: input.centreCode } : {}),
            ...(input.fullAddress !== undefined ? { fullAddress: input.fullAddress } : {}),
            ...(input.totalSeatCapacity !== undefined
              ? { totalSeatCapacity: input.totalSeatCapacity }
              : {}),
            ...(nextFacilities !== undefined
              ? { accessibilityFacilities: nextFacilities }
              : {}),
            ...(nextSessions !== undefined
              ? { availableSessions: nextSessions }
              : {}),
            ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
            ...(input.isTestData !== undefined ? { isTestData: input.isTestData } : {}),
            ...(input.isSimulation !== undefined ? { isSimulation: input.isSimulation } : {}),
          },
        });

        return this.toDto(updated, currentMaxAllocated);
      });
    } catch (err) {
      if (isPrismaUniqueViolation(err)) {
        throw new ConflictError(
          `Examination centre with code "${input.centreCode}" already exists`,
          { centreCode: input.centreCode },
        );
      }
      throw err;
    }
  }

  public async listCentres(filter: CentreListFilter = {}): Promise<CentreSummaryDto[]> {
    const centres = await this.prisma.examinationCentre.findMany({
      where: {
        ...(filter.districtId ? { districtId: filter.districtId } : {}),
        ...(filter.isActive !== undefined ? { isActive: filter.isActive } : {}),
        ...(filter.includeTest ? {} : { isTestData: false }),
        ...(filter.isSimulation !== undefined ? { isSimulation: filter.isSimulation } : {}),
      },
      orderBy: [{ centreCode: 'asc' }, { id: 'asc' }],
    });

    const occupancyMap = await this.getCentreOccupancyMap(
      this.prisma,
      centres.map((c) => c.id),
      filter.examId,
    );

    return centres.map((c) => this.toDto(c, occupancyMap.get(c.id) ?? 0));
  }

  public async getCentreById(
    id: string,
    options: { examId?: string; includeTest?: boolean } = {},
  ): Promise<CentreSummaryDto> {
    const centre = await this.prisma.examinationCentre.findUnique({ where: { id } });
    if (!centre || (!options.includeTest && centre.isTestData)) {
      throw new NotFoundError('Examination centre not found');
    }
    const occupancyMap = await this.getCentreOccupancyMap(
      this.prisma,
      [centre.id],
      options.examId,
    );
    return this.toDto(centre, occupancyMap.get(centre.id) ?? 0);
  }
}
