import type { StructuredLogger } from '@parikshahub/config';
import {
  AllocationBatchStatus,
  AllocationBatchType,
  AllocationHistoryAction,
  AllocationStatus,
  ExaminationLifecycleStatus,
  Prisma,
  type PrismaClient,
} from '../../generated/prisma/index.js';
import type {
  ApplicationServiceClient,
  SubmittedApplicationSnapshot,
  SubmittedDistrictPreference,
} from '../application-client.js';
import {
  AppError,
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from '../errors.js';
import {
  parseAccessibilityFacilities,
  type AccessibilityFacilities,
} from '../validation.js';

export interface AllocationCentreView {
  id: string;
  centreName: string;
  centreCode: string;
  districtId: string;
  districtName: string | null;
  fullAddress: string;
  accessibilityFacilities: AccessibilityFacilities;
}

export interface CandidateAllocationDto {
  applicationId: string;
  candidateId: string;
  examId: string;
  referenceNumber: string | null;
  submittedAt: string;
  status: 'PENDING' | 'ALLOCATED' | 'UNALLOCATED';
  internalStatus: 'PENDING' | 'ALLOCATED' | 'UNALLOCATED' | 'REALLOCATION_REQUIRED';
  lifecycleStatus: ExaminationLifecycleStatus;
  reallocationRequired: boolean;
  paymentStatus: string;
  paymentSettled: boolean;
  centre: AllocationCentreView | null;
  previousCentreId: string | null;
  previousCentre: AllocationCentreView | null;
  preferredDistrictId: string | null;
  preferenceRankUsed: number | null;
  examDate: string | null;
  shift: string | null;
  sessionKey: string;
  accessibilityRequired: boolean;
  disabilityStatus: boolean;
  requiresScribe: boolean;
  accessibilitySatisfied: boolean;
  reason: string | null;
  allocatedAt: string | null;
  reallocatedAt: string | null;
}

export interface AllocationBatchDto {
  id: string;
  examId: string;
  batchType: AllocationBatchType;
  status: AllocationBatchStatus;
  sessionKey: string;
  cancelledCentreId: string | null;
  totalEligible: number;
  allocatedCount: number;
  newlyAllocatedCount: number;
  alreadyAllocatedCount: number;
  unallocatedCount: number;
  reallocatedCount: number;
  pendingCountAtStart: number;
  errorMessage: string | null;
  startedAt: string;
  completedAt: string | null;
}

export interface AllocationRunResult {
  examId: string;
  batchId: string | null;
  batchType: AllocationBatchType;
  lifecycleStatus: ExaminationLifecycleStatus;
  idempotentReplay: boolean;
  sessionKey: string;
  examDate: string | null;
  shift: string | null;
  requirePaymentSettlement: boolean;
  totalEligible: number;
  allocatedCount: number;
  newlyAllocatedCount: number;
  alreadyAllocatedCount: number;
  unallocatedCount: number;
  reallocatedCount: number;
  pendingCountRemaining: number;
  assignments: CandidateAllocationDto[];
  reallocatedApplicationIds?: string[];
}

export interface PlanningCandidate {
  applicationId: string;
  candidateId: string;
  submittedAt: Date;
  disabilityStatus: boolean;
  requiresScribe: boolean;
  districtPreferences: SubmittedDistrictPreference[];
}

export interface PlanningCentre {
  id: string;
  districtId: string;
  centreCode: string;
  totalSeatCapacity: number;
  isActive: boolean;
  accessibilityFacilities: unknown;
}

export function buildSessionKey(examDate?: string | null, shift?: string | null): string {
  const cleanDate = examDate?.trim() || null;
  const cleanShift = shift?.trim() || null;
  if (!cleanDate && !cleanShift) {
    return 'DEFAULT';
  }
  return `${cleanDate ?? 'UNSPECIFIED_DATE'}|${(cleanShift ?? 'DEFAULT_SHIFT').toUpperCase()}`;
}

export function satisfiesAccessibilityRequirements(
  candidate: { disabilityStatus: boolean; requiresScribe: boolean },
  centre: { accessibilityFacilities: unknown },
): boolean {
  if (!candidate.disabilityStatus && !candidate.requiresScribe) {
    return true;
  }

  const facilities = parseAccessibilityFacilities(centre.accessibilityFacilities);
  if (
    candidate.disabilityStatus &&
    !facilities.wheelchairAccess &&
    !facilities.groundFloorAvailable
  ) {
    return false;
  }
  if (candidate.requiresScribe && !facilities.scribeRoomSupport) {
    return false;
  }
  return true;
}

export function parseSubmittedPreferences(raw: unknown): SubmittedDistrictPreference[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw
    .filter(
      (item): item is SubmittedDistrictPreference =>
        typeof item === 'object' &&
        item !== null &&
        typeof (item as { districtId?: unknown }).districtId === 'string' &&
        typeof (item as { preferenceRank?: unknown }).preferenceRank === 'number',
    )
    .slice()
    .sort((a, b) => a.preferenceRank - b.preferenceRank);
}

export function sortEligibleApplicationsDeterministic<
  T extends { submittedAt: Date; applicationId: string },
>(applications: T[]): T[] {
  return [...applications].sort((a, b) => {
    const timeDiff = a.submittedAt.getTime() - b.submittedAt.getTime();
    if (timeDiff !== 0) {
      return timeDiff;
    }
    return a.applicationId.localeCompare(b.applicationId);
  });
}

export function planDeterministicAllocations(params: {
  candidates: PlanningCandidate[];
  centres: PlanningCentre[];
  existingAllocatedByAppId?: ReadonlyMap<string, string>;
  initialOccupiedByCentreId?: ReadonlyMap<string, number>;
}): Map<
  string,
  | {
      status: 'ALLOCATED';
      centreId: string;
      preferredDistrictId: string;
      preferenceRankUsed: number;
      accessibilityRequired: boolean;
      accessibilitySatisfied: true;
      reason: null;
    }
  | {
      status: 'UNALLOCATED';
      centreId: null;
      preferredDistrictId: null;
      preferenceRankUsed: null;
      accessibilityRequired: boolean;
      accessibilitySatisfied: false;
      reason: string;
    }
> {
  const sortedCandidates = sortEligibleApplicationsDeterministic(params.candidates);
  const sortedCentres = [...params.centres].sort((a, b) => {
    const codeCmp = a.centreCode.localeCompare(b.centreCode);
    if (codeCmp !== 0) {
      return codeCmp;
    }
    return a.id.localeCompare(b.id);
  });

  const occupied = new Map<string, number>();
  for (const [centreId, count] of params.initialOccupiedByCentreId?.entries() ?? []) {
    occupied.set(centreId, count);
  }

  const results = new Map<
    string,
    | {
        status: 'ALLOCATED';
        centreId: string;
        preferredDistrictId: string;
        preferenceRankUsed: number;
        accessibilityRequired: boolean;
        accessibilitySatisfied: true;
        reason: null;
      }
    | {
        status: 'UNALLOCATED';
        centreId: null;
        preferredDistrictId: null;
        preferenceRankUsed: null;
        accessibilityRequired: boolean;
        accessibilitySatisfied: false;
        reason: string;
      }
  >();

  for (const candidate of sortedCandidates) {
    const existingCentreId = params.existingAllocatedByAppId?.get(candidate.applicationId);
    if (existingCentreId) {
      // Existing allocated assignments are preserved idempotently.
      continue;
    }

    const accessibilityRequired =
      candidate.disabilityStatus || candidate.requiresScribe;
    const prefs = [...candidate.districtPreferences].sort(
      (a, b) => a.preferenceRank - b.preferenceRank,
    );

    let chosenCentre: PlanningCentre | null = null;
    let chosenDistrictId: string | null = null;
    let chosenRank: number | null = null;

    let sawActiveCentreInPreferredDistrict = false;
    let sawCapacityInPreferredDistrict = false;
    let sawAccessibleCentreInPreferredDistrict = false;

    for (const pref of prefs) {
      const districtCentres = sortedCentres.filter(
        (c) => c.isActive && c.districtId === pref.districtId,
      );
      if (districtCentres.length > 0) {
        sawActiveCentreInPreferredDistrict = true;
      }

      for (const centre of districtCentres) {
        const used = occupied.get(centre.id) ?? 0;
        const hasSeat = used < centre.totalSeatCapacity;
        if (hasSeat) {
          sawCapacityInPreferredDistrict = true;
        }
        const meetsAccessibility = satisfiesAccessibilityRequirements(candidate, centre);
        if (meetsAccessibility) {
          sawAccessibleCentreInPreferredDistrict = true;
        }

        if (hasSeat && meetsAccessibility) {
          chosenCentre = centre;
          chosenDistrictId = pref.districtId;
          chosenRank = pref.preferenceRank;
          break;
        }
      }

      if (chosenCentre) {
        break;
      }
    }

    if (chosenCentre && chosenDistrictId && chosenRank !== null) {
      occupied.set(chosenCentre.id, (occupied.get(chosenCentre.id) ?? 0) + 1);
      results.set(candidate.applicationId, {
        status: 'ALLOCATED',
        centreId: chosenCentre.id,
        preferredDistrictId: chosenDistrictId,
        preferenceRankUsed: chosenRank,
        accessibilityRequired,
        accessibilitySatisfied: true,
        reason: null,
      });
    } else {
      let reason = 'No active examination centres available in selected preferred districts';
      if (prefs.length === 0) {
        reason = 'Application has no valid examination district preferences';
      } else if (
        accessibilityRequired &&
        sawActiveCentreInPreferredDistrict &&
        sawCapacityInPreferredDistrict &&
        !sawAccessibleCentreInPreferredDistrict
      ) {
        reason =
          'No active examination centre in preferred districts satisfies required accessibility/scribe facilities';
      } else if (sawActiveCentreInPreferredDistrict) {
        reason = accessibilityRequired
          ? 'No accessible examination centre in preferred districts has available seat capacity'
          : 'All active examination centres in preferred districts are at full seat capacity';
      }

      results.set(candidate.applicationId, {
        status: 'UNALLOCATED',
        centreId: null,
        preferredDistrictId: null,
        preferenceRankUsed: null,
        accessibilityRequired,
        accessibilitySatisfied: false,
        reason,
      });
    }
  }

  return results;
}

export class AllocationService {
  private readonly prisma: PrismaClient;
  private readonly logger: StructuredLogger;
  private readonly applicationClient?: ApplicationServiceClient;
  private readonly defaultRequirePaymentSettlement: boolean;

  constructor(options: {
    prisma: PrismaClient;
    logger: StructuredLogger;
    applicationClient?: ApplicationServiceClient;
    defaultRequirePaymentSettlement?: boolean;
  }) {
    this.prisma = options.prisma;
    this.logger = options.logger;
    this.applicationClient = options.applicationClient;
    this.defaultRequirePaymentSettlement = options.defaultRequirePaymentSettlement ?? false;
  }

  private toCentreView(
    centre: {
      id: string;
      centreName: string;
      centreCode: string;
      districtId: string;
      districtName: string | null;
      fullAddress: string;
      accessibilityFacilities: unknown;
    } | null,
  ): AllocationCentreView | null {
    if (!centre) {
      return null;
    }
    return {
      id: centre.id,
      centreName: centre.centreName,
      centreCode: centre.centreCode,
      districtId: centre.districtId,
      districtName: centre.districtName,
      fullAddress: centre.fullAddress,
      accessibilityFacilities: parseAccessibilityFacilities(centre.accessibilityFacilities),
    };
  }

  private toBatchDto(batch: {
    id: string;
    examId: string;
    batchType: AllocationBatchType;
    status: AllocationBatchStatus;
    sessionKey: string;
    cancelledCentreId: string | null;
    totalEligible: number;
    allocatedCount: number;
    newlyAllocatedCount: number;
    alreadyAllocatedCount: number;
    unallocatedCount: number;
    reallocatedCount: number;
    pendingCountAtStart: number;
    errorMessage: string | null;
    startedAt: Date;
    completedAt: Date | null;
  }): AllocationBatchDto {
    return {
      id: batch.id,
      examId: batch.examId,
      batchType: batch.batchType,
      status: batch.status,
      sessionKey: batch.sessionKey,
      cancelledCentreId: batch.cancelledCentreId,
      totalEligible: batch.totalEligible,
      allocatedCount: batch.allocatedCount,
      newlyAllocatedCount: batch.newlyAllocatedCount,
      alreadyAllocatedCount: batch.alreadyAllocatedCount,
      unallocatedCount: batch.unallocatedCount,
      reallocatedCount: batch.reallocatedCount,
      pendingCountAtStart: batch.pendingCountAtStart,
      errorMessage: batch.errorMessage,
      startedAt: batch.startedAt.toISOString(),
      completedAt: batch.completedAt ? batch.completedAt.toISOString() : null,
    };
  }

  private toAllocationDto(
    app: {
      applicationId: string;
      candidateId: string;
      examId: string;
      referenceNumber: string | null;
      submittedAt: Date;
      disabilityStatus: boolean;
      requiresScribe: boolean;
      paymentStatus: string;
      paymentSettled: boolean;
    },
    allocation: {
      status: AllocationStatus;
      reallocationRequired: boolean;
      preferredDistrictId: string | null;
      preferenceRankUsed: number | null;
      examDate: string | null;
      shift: string | null;
      sessionKey: string;
      accessibilityRequired: boolean;
      accessibilitySatisfied: boolean;
      reason: string | null;
      allocatedAt: Date | null;
      reallocatedAt: Date | null;
      previousCentreId: string | null;
      centre: {
        id: string;
        centreName: string;
        centreCode: string;
        districtId: string;
        districtName: string | null;
        fullAddress: string;
        accessibilityFacilities: unknown;
      } | null;
      previousCentre?: {
        id: string;
        centreName: string;
        centreCode: string;
        districtId: string;
        districtName: string | null;
        fullAddress: string;
        accessibilityFacilities: unknown;
      } | null;
    } | null,
    options?: {
      schedule?: {
        examDate: string | null;
        shift: string | null;
        sessionKey: string;
      } | null;
      lifecycleStatus?: ExaminationLifecycleStatus;
      requirePaymentSettlement?: boolean;
    },
  ): CandidateAllocationDto {
    const lifecycleStatus =
      options?.lifecycleStatus ?? ExaminationLifecycleStatus.NOT_STARTED;
    const requirePayment =
      options?.requirePaymentSettlement ?? this.defaultRequirePaymentSettlement;

    if (!allocation) {
      let pendingReason =
        lifecycleStatus === ExaminationLifecycleStatus.NOT_STARTED
          ? 'Examination centre allocation has not been started by the administrator yet'
          : 'Application submitted after prior allocation batch; awaiting an admin allocation batch';

      if (requirePayment && !app.paymentSettled) {
        pendingReason =
          'Awaiting examination fee payment settlement or approved fee waiver before allocation';
      }

      return {
        applicationId: app.applicationId,
        candidateId: app.candidateId,
        examId: app.examId,
        referenceNumber: app.referenceNumber,
        submittedAt: app.submittedAt.toISOString(),
        status: 'PENDING',
        internalStatus: 'PENDING',
        lifecycleStatus,
        reallocationRequired: false,
        paymentStatus: app.paymentStatus,
        paymentSettled: app.paymentSettled,
        centre: null,
        previousCentreId: null,
        previousCentre: null,
        preferredDistrictId: null,
        preferenceRankUsed: null,
        examDate: options?.schedule?.examDate ?? null,
        shift: options?.schedule?.shift ?? null,
        sessionKey: options?.schedule?.sessionKey ?? 'DEFAULT',
        accessibilityRequired: app.disabilityStatus || app.requiresScribe,
        disabilityStatus: app.disabilityStatus,
        requiresScribe: app.requiresScribe,
        accessibilitySatisfied: true,
        reason: pendingReason,
        allocatedAt: null,
        reallocatedAt: null,
      };
    }

    const displayStatus: 'PENDING' | 'ALLOCATED' | 'UNALLOCATED' =
      allocation.status === AllocationStatus.REALLOCATION_REQUIRED
        ? 'PENDING'
        : allocation.status;

    return {
      applicationId: app.applicationId,
      candidateId: app.candidateId,
      examId: app.examId,
      referenceNumber: app.referenceNumber,
      submittedAt: app.submittedAt.toISOString(),
      status: displayStatus,
      internalStatus: allocation.status,
      lifecycleStatus,
      reallocationRequired:
        allocation.reallocationRequired ||
        allocation.status === AllocationStatus.REALLOCATION_REQUIRED,
      paymentStatus: app.paymentStatus,
      paymentSettled: app.paymentSettled,
      centre: this.toCentreView(allocation.centre),
      previousCentreId: allocation.previousCentreId,
      previousCentre: this.toCentreView(allocation.previousCentre ?? null),
      preferredDistrictId: allocation.preferredDistrictId,
      preferenceRankUsed: allocation.preferenceRankUsed,
      examDate: allocation.examDate ?? options?.schedule?.examDate ?? null,
      shift: allocation.shift ?? options?.schedule?.shift ?? null,
      sessionKey: allocation.sessionKey,
      accessibilityRequired: allocation.accessibilityRequired,
      disabilityStatus: app.disabilityStatus,
      requiresScribe: app.requiresScribe,
      accessibilitySatisfied: allocation.accessibilitySatisfied,
      reason: allocation.reason,
      allocatedAt: allocation.allocatedAt ? allocation.allocatedAt.toISOString() : null,
      reallocatedAt: allocation.reallocatedAt ? allocation.reallocatedAt.toISOString() : null,
    };
  }

  public async getSchedule(examId: string) {
    const [schedule, state] = await Promise.all([
      this.prisma.examinationSchedule.findUnique({ where: { examId } }),
      this.prisma.examinationAllocationState.findUnique({ where: { examId } }),
    ]);

    return {
      examId,
      examDate: schedule?.examDate ?? null,
      shift: schedule?.shift ?? null,
      sessionKey: schedule?.sessionKey ?? 'DEFAULT',
      configured: Boolean(schedule?.examDate || schedule?.shift),
      requirePaymentSettlement:
        state?.requirePaymentSettlement ?? this.defaultRequirePaymentSettlement,
    };
  }

  public async upsertSchedule(
    examId: string,
    input: {
      examDate?: string | null;
      shift?: string | null;
      requirePaymentSettlement?: boolean;
      applicationDeadline?: string | null;
    },
  ) {
    const existingAllocations = await this.prisma.candidateAllocation.count({
      where: { examId, status: AllocationStatus.ALLOCATED },
    });
    const scheduleChanging = input.examDate !== undefined || input.shift !== undefined;
    if (existingAllocations > 0 && scheduleChanging) {
      throw new ConflictError(
        `Cannot modify schedule for exam ${examId}; ${existingAllocations} candidate(s) are already allocated`,
      );
    }

    const currentSchedule = await this.prisma.examinationSchedule.findUnique({
      where: { examId },
    });
    const examDate =
      input.examDate !== undefined ? input.examDate : (currentSchedule?.examDate ?? null);
    const shift =
      input.shift !== undefined ? input.shift : (currentSchedule?.shift ?? null);
    const sessionKey = buildSessionKey(examDate, shift);

    const saved = await this.prisma.examinationSchedule.upsert({
      where: { examId },
      update: { examDate, shift, sessionKey },
      create: { examId, examDate, shift, sessionKey },
    });

    let requirePaymentSettlement =
      input.requirePaymentSettlement ?? this.defaultRequirePaymentSettlement;
    let applicationDeadline: Date | null = null;

    if (
      input.requirePaymentSettlement !== undefined ||
      input.applicationDeadline !== undefined
    ) {
      const parsedDeadline =
        input.applicationDeadline !== undefined
          ? input.applicationDeadline
            ? new Date(input.applicationDeadline)
            : null
          : undefined;
      const updatedState = await this.prisma.examinationAllocationState.upsert({
        where: { examId },
        update: {
          ...(input.requirePaymentSettlement !== undefined
            ? { requirePaymentSettlement: input.requirePaymentSettlement }
            : {}),
          ...(parsedDeadline !== undefined ? { applicationDeadline: parsedDeadline } : {}),
        },
        create: {
          examId,
          lifecycleStatus: ExaminationLifecycleStatus.NOT_STARTED,
          requirePaymentSettlement:
            input.requirePaymentSettlement ?? this.defaultRequirePaymentSettlement,
          applicationDeadline: parsedDeadline ?? null,
        },
      });
      requirePaymentSettlement = updatedState.requirePaymentSettlement;
      applicationDeadline = updatedState.applicationDeadline;
    } else {
      const state = await this.prisma.examinationAllocationState.findUnique({
        where: { examId },
      });
      if (state) {
        requirePaymentSettlement = state.requirePaymentSettlement;
        applicationDeadline = state.applicationDeadline;
      }
    }

    return {
      examId: saved.examId,
      examDate: saved.examDate,
      shift: saved.shift,
      sessionKey: saved.sessionKey,
      configured: Boolean(saved.examDate || saved.shift),
      requirePaymentSettlement,
      applicationDeadline: applicationDeadline ? applicationDeadline.toISOString() : null,
    };
  }

  public async upsertSubmittedApplicationRecord(
    db: PrismaClient | Prisma.TransactionClient,
    snapshot: SubmittedApplicationSnapshot,
    sourceEventId?: string,
  ): Promise<void> {
    const prefs = parseSubmittedPreferences(snapshot.districtPreferences);
    if (prefs.length === 0) {
      return;
    }
    const submittedDate = new Date(snapshot.submittedAt);
    if (Number.isNaN(submittedDate.getTime())) {
      throw new BadRequestError(`Invalid submittedAt timestamp for ${snapshot.applicationId}`);
    }

    await db.submittedApplication.upsert({
      where: { applicationId: snapshot.applicationId },
      update: {
        candidateId: snapshot.candidateId,
        ...(snapshot.userId ? { userId: snapshot.userId } : {}),
        examId: snapshot.examId,
        ...(snapshot.referenceNumber !== undefined
          ? { referenceNumber: snapshot.referenceNumber }
          : {}),
        submittedAt: submittedDate,
        disabilityStatus: Boolean(snapshot.disabilityStatus),
        requiresScribe: Boolean(snapshot.requiresScribe),
        isTestData: Boolean(snapshot.isTestData),
        ...(snapshot.paymentSettled
          ? {
              paymentStatus: snapshot.paymentStatus ?? 'SUCCESS',
              paymentSettled: true,
            }
          : {}),
        districtPreferences: prefs as unknown as Prisma.InputJsonValue,
        ...(sourceEventId ? { sourceEventId } : {}),
      },
      create: {
        applicationId: snapshot.applicationId,
        candidateId: snapshot.candidateId,
        userId: snapshot.userId ?? null,
        examId: snapshot.examId,
        referenceNumber: snapshot.referenceNumber ?? null,
        submittedAt: submittedDate,
        disabilityStatus: Boolean(snapshot.disabilityStatus),
        requiresScribe: Boolean(snapshot.requiresScribe),
        isTestData: Boolean(snapshot.isTestData),
        paymentStatus: snapshot.paymentStatus ?? 'UNPAID',
        paymentSettled: Boolean(snapshot.paymentSettled),
        districtPreferences: prefs as unknown as Prisma.InputJsonValue,
        sourceEventId: sourceEventId ?? null,
      },
    });
  }

  private async ensureSyncedFromApplicationService(
    examId: string,
    syncFromApplicationService?: boolean,
  ): Promise<void> {
    if (syncFromApplicationService === false || !this.applicationClient) {
      return;
    }
    const remoteSubmitted = await this.applicationClient.listSubmittedApplications(examId);
    for (const snapshot of remoteSubmitted) {
      await this.upsertSubmittedApplicationRecord(this.prisma, snapshot);
    }
  }

  public async runAllocation(
    examId: string,
    options: {
      syncFromApplicationService?: boolean;
      requirePaymentSettlement?: boolean;
      examDate?: string;
      shift?: string;
      beforeCommitHook?: () => Promise<void> | void;
    } = {},
  ): Promise<AllocationRunResult> {
    await this.ensureSyncedFromApplicationService(examId, options.syncFromApplicationService);

    const scheduleBefore = await this.prisma.examinationSchedule.findUnique({ where: { examId } });
    const stateBefore = await this.prisma.examinationAllocationState.findUnique({
      where: { examId },
    });
    const priorLifecycle =
      stateBefore?.lifecycleStatus ?? ExaminationLifecycleStatus.NOT_STARTED;
    const preBatchType =
      stateBefore?.lastCompletedBatchId === undefined ||
      stateBefore?.lastCompletedBatchId === null
        ? AllocationBatchType.INITIAL
        : AllocationBatchType.SUPPLEMENTAL;
    const startedAt = new Date();

    try {
      return await this.prisma.$transaction(
        async (tx) => {
          // Serialize allocation runs across centres so no two transactions overbook seats.
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('parikshahub:allocation:run'))`;

          await tx.$queryRaw`SELECT id FROM "ExaminationCentre" ORDER BY id FOR UPDATE`;
          await tx.$queryRaw`
            SELECT id FROM "SubmittedApplication"
            WHERE "examId" = ${examId}
            ORDER BY "submittedAt" ASC, "applicationId" ASC
            FOR UPDATE
          `;

          const state = await tx.examinationAllocationState.upsert({
            where: { examId },
            update:
              options.requirePaymentSettlement !== undefined
                ? { requirePaymentSettlement: options.requirePaymentSettlement }
                : {},
            create: {
              examId,
              lifecycleStatus: ExaminationLifecycleStatus.NOT_STARTED,
              requirePaymentSettlement:
                options.requirePaymentSettlement ?? this.defaultRequirePaymentSettlement,
            },
          });

          const runningBatch = await tx.allocationBatch.findFirst({
            where: { examId, status: AllocationBatchStatus.RUNNING },
          });

          if (
            state.lifecycleStatus === ExaminationLifecycleStatus.RUNNING ||
            runningBatch !== null
          ) {
            throw new ConflictError(
              `An allocation batch is already running for examination ${examId}`,
            );
          }

          const schedule = await tx.examinationSchedule.findUnique({ where: { examId } });
          const examDate = options.examDate ?? schedule?.examDate ?? null;
          const shift = options.shift ?? schedule?.shift ?? null;
          const sessionKey = buildSessionKey(examDate, shift);
          const requirePaymentSettlement =
            options.requirePaymentSettlement ?? state.requirePaymentSettlement;

          const allSubmittedApps = await tx.submittedApplication.findMany({
            where: { examId },
            orderBy: [{ submittedAt: 'asc' }, { applicationId: 'asc' }],
          });

          const eligibleSubmittedApps = requirePaymentSettlement
            ? allSubmittedApps.filter((a) => a.paymentSettled)
            : allSubmittedApps;

          const existingExamAllocations = await tx.candidateAllocation.findMany({
            where: { examId },
          });
          const existingByAppId = new Map(
            existingExamAllocations.map((a) => [a.applicationId, a]),
          );

          // Pending candidates are eligible submitted applications with no CandidateAllocation row yet.
          // Existing ALLOCATED, UNALLOCATED, or REALLOCATION_REQUIRED candidates keep their state here
          // (REALLOCATION_REQUIRED candidates are handled explicitly via targeted reallocation).
          const pendingEligibleApps = eligibleSubmittedApps.filter(
            (app) => !existingByAppId.has(app.applicationId),
          );

          // If COMPLETED (or REALLOCATION_REQUIRED) with zero new pending eligible candidates,
          // return existing completed batch idempotently without creating duplicate batch rows.
          if (
            pendingEligibleApps.length === 0 &&
            state.lastCompletedBatchId !== null &&
            state.lifecycleStatus !== ExaminationLifecycleStatus.NOT_STARTED
          ) {
            const latestBatch = await tx.allocationBatch.findUnique({
              where: { id: state.lastCompletedBatchId },
            });
            const persistedApps = await tx.submittedApplication.findMany({
              where: { examId },
              orderBy: [{ submittedAt: 'asc' }, { applicationId: 'asc' }],
              include: {
                allocation: { include: { centre: true, previousCentre: true } },
              },
            });
            const assignments = persistedApps.map((app) =>
              this.toAllocationDto(app, app.allocation, {
                schedule: schedule ?? { examDate, shift, sessionKey },
                lifecycleStatus: state.lifecycleStatus,
                requirePaymentSettlement,
              }),
            );
            const allocatedCount = assignments.filter((a) => a.status === 'ALLOCATED').length;
            const unallocatedCount = assignments.filter(
              (a) => a.status === 'UNALLOCATED',
            ).length;
            const pendingCountRemaining = assignments.filter(
              (a) => a.internalStatus === 'PENDING',
            ).length;

            return {
              examId,
              batchId: latestBatch?.id ?? null,
              batchType: latestBatch?.batchType ?? AllocationBatchType.INITIAL,
              lifecycleStatus: state.lifecycleStatus,
              idempotentReplay: true,
              sessionKey,
              examDate,
              shift,
              requirePaymentSettlement,
              totalEligible: eligibleSubmittedApps.length,
              allocatedCount,
              newlyAllocatedCount: 0,
              alreadyAllocatedCount: existingExamAllocations.filter(
                (a) => a.status === AllocationStatus.ALLOCATED,
              ).length,
              unallocatedCount,
              reallocatedCount: 0,
              pendingCountRemaining,
              assignments,
            };
          }

          const examIsTestData = allSubmittedApps.some((a) => a.isTestData);
          const centres = await tx.examinationCentre.findMany({
            where: { isTestData: examIsTestData },
            orderBy: [{ centreCode: 'asc' }, { id: 'asc' }],
          });

          const occupiedRows = await tx.candidateAllocation.groupBy({
            by: ['centreId'],
            where: {
              status: AllocationStatus.ALLOCATED,
              centreId: { not: null },
              ...(sessionKey !== 'DEFAULT'
                ? { sessionKey }
                : { examId, sessionKey: 'DEFAULT' }),
            },
            _count: { _all: true },
          });
          const initialOccupied = new Map<string, number>();
          for (const row of occupiedRows) {
            if (row.centreId) {
              initialOccupied.set(row.centreId, row._count._all);
            }
          }

          const planningCandidates: PlanningCandidate[] = pendingEligibleApps.map((app) => ({
            applicationId: app.applicationId,
            candidateId: app.candidateId,
            submittedAt: app.submittedAt,
            disabilityStatus: app.disabilityStatus,
            requiresScribe: app.requiresScribe,
            districtPreferences: parseSubmittedPreferences(app.districtPreferences),
          }));

          const plan = planDeterministicAllocations({
            candidates: planningCandidates,
            centres,
            initialOccupiedByCentreId: initialOccupied,
          });

          if (options.beforeCommitHook) {
            await options.beforeCommitHook();
          }

          const batchType =
            state.lastCompletedBatchId === null
              ? AllocationBatchType.INITIAL
              : AllocationBatchType.SUPPLEMENTAL;
          const completedAt = new Date();

          const batch = await tx.allocationBatch.create({
            data: {
              examId,
              batchType,
              status: AllocationBatchStatus.RUNNING,
              sessionKey,
              pendingCountAtStart: pendingEligibleApps.length,
              startedAt,
            },
          });

          let newlyAllocatedCount = 0;

          for (const app of pendingEligibleApps) {
            const decision = plan.get(app.applicationId);
            if (!decision) continue;

            if (decision.status === 'ALLOCATED') {
              newlyAllocatedCount += 1;
              await tx.candidateAllocation.create({
                data: {
                  applicationId: app.applicationId,
                  candidateId: app.candidateId,
                  userId: app.userId,
                  examId: app.examId,
                  sessionKey,
                  examDate,
                  shift,
                  centreId: decision.centreId,
                  lastBatchId: batch.id,
                  preferredDistrictId: decision.preferredDistrictId,
                  preferenceRankUsed: decision.preferenceRankUsed,
                  status: AllocationStatus.ALLOCATED,
                  reallocationRequired: false,
                  reason: null,
                  accessibilityRequired: decision.accessibilityRequired,
                  accessibilitySatisfied: true,
                  allocatedAt: completedAt,
                },
              });

              await tx.allocationHistory.create({
                data: {
                  batchId: batch.id,
                  examId: app.examId,
                  applicationId: app.applicationId,
                  candidateId: app.candidateId,
                  action: AllocationHistoryAction.ALLOCATED,
                  previousCentreId: null,
                  newCentreId: decision.centreId,
                  preferredDistrictId: decision.preferredDistrictId,
                  preferenceRankUsed: decision.preferenceRankUsed,
                  reason: `${batchType} batch allocation`,
                  occurredAt: completedAt,
                },
              });
            } else {
              await tx.candidateAllocation.create({
                data: {
                  applicationId: app.applicationId,
                  candidateId: app.candidateId,
                  userId: app.userId,
                  examId: app.examId,
                  sessionKey,
                  examDate,
                  shift,
                  centreId: null,
                  lastBatchId: batch.id,
                  preferredDistrictId: null,
                  preferenceRankUsed: null,
                  status: AllocationStatus.UNALLOCATED,
                  reallocationRequired: false,
                  reason: decision.reason,
                  accessibilityRequired: decision.accessibilityRequired,
                  accessibilitySatisfied: false,
                  allocatedAt: null,
                },
              });

              await tx.allocationHistory.create({
                data: {
                  batchId: batch.id,
                  examId: app.examId,
                  applicationId: app.applicationId,
                  candidateId: app.candidateId,
                  action: AllocationHistoryAction.UNALLOCATED,
                  previousCentreId: null,
                  newCentreId: null,
                  reason: decision.reason,
                  occurredAt: completedAt,
                },
              });
            }
          }

          const persistedApps = await tx.submittedApplication.findMany({
            where: { examId },
            orderBy: [{ submittedAt: 'asc' }, { applicationId: 'asc' }],
            include: {
              allocation: { include: { centre: true, previousCentre: true } },
            },
          });

          const totalAllocated = persistedApps.filter(
            (a) => a.allocation?.status === AllocationStatus.ALLOCATED,
          ).length;
          const totalUnallocated = persistedApps.filter(
            (a) => a.allocation?.status === AllocationStatus.UNALLOCATED,
          ).length;
          const hasReallocationPending = persistedApps.some(
            (a) => a.allocation?.status === AllocationStatus.REALLOCATION_REQUIRED,
          );
          const alreadyAllocatedCount = totalAllocated - newlyAllocatedCount;

          const nextLifecycleStatus = hasReallocationPending
            ? ExaminationLifecycleStatus.REALLOCATION_REQUIRED
            : ExaminationLifecycleStatus.COMPLETED;

          await tx.allocationBatch.update({
            where: { id: batch.id },
            data: {
              status: AllocationBatchStatus.COMPLETED,
              totalEligible: eligibleSubmittedApps.length,
              allocatedCount: totalAllocated,
              newlyAllocatedCount,
              alreadyAllocatedCount,
              unallocatedCount: totalUnallocated,
              completedAt,
            },
          });

          await tx.examinationAllocationState.update({
            where: { examId },
            data: {
              lifecycleStatus: nextLifecycleStatus,
              activeBatchId: null,
              lastCompletedBatchId: batch.id,
              lastStartedAt: startedAt,
              lastCompletedAt: completedAt,
              lastError: null,
            },
          });

          const assignments = persistedApps.map((app) =>
            this.toAllocationDto(app, app.allocation, {
              schedule: schedule ?? { examDate, shift, sessionKey },
              lifecycleStatus: nextLifecycleStatus,
              requirePaymentSettlement,
            }),
          );
          const pendingCountRemaining = assignments.filter(
            (a) => a.internalStatus === 'PENDING',
          ).length;

          this.logger.info('Completed admin allocation batch', {
            examId,
            batchId: batch.id,
            batchType,
            lifecycleStatus: nextLifecycleStatus,
            totalEligible: eligibleSubmittedApps.length,
            allocatedCount: totalAllocated,
            newlyAllocatedCount,
            unallocatedCount: totalUnallocated,
            pendingCountRemaining,
          });

          return {
            examId,
            batchId: batch.id,
            batchType,
            lifecycleStatus: nextLifecycleStatus,
            idempotentReplay: false,
            sessionKey,
            examDate,
            shift,
            requirePaymentSettlement,
            totalEligible: eligibleSubmittedApps.length,
            allocatedCount: totalAllocated,
            newlyAllocatedCount,
            alreadyAllocatedCount,
            unallocatedCount: totalUnallocated,
            reallocatedCount: 0,
            pendingCountRemaining,
            assignments,
          };
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
          timeout: 15000,
        },
      );
    } catch (err) {
      if (err instanceof AppError && err.statusCode === 409) {
        throw err;
      }

      const errorMessage = err instanceof Error ? err.message : 'Batch execution failed';
      const failedAt = new Date();
      try {
        await this.prisma.$transaction(async (tx) => {
          await tx.allocationBatch.create({
            data: {
              examId,
              batchType: preBatchType,
              status: AllocationBatchStatus.FAILED,
              sessionKey: scheduleBefore?.sessionKey ?? 'DEFAULT',
              errorMessage,
              startedAt,
              completedAt: failedAt,
            },
          });
          await tx.examinationAllocationState.upsert({
            where: { examId },
            update: {
              lifecycleStatus: priorLifecycle,
              activeBatchId: null,
              lastStartedAt: startedAt,
              lastError: errorMessage,
            },
            create: {
              examId,
              lifecycleStatus: priorLifecycle,
              requirePaymentSettlement:
                options.requirePaymentSettlement ?? this.defaultRequirePaymentSettlement,
              lastStartedAt: startedAt,
              lastError: errorMessage,
            },
          });
        });
      } catch (recordErr) {
        this.logger.error('Failed to persist FAILED allocation batch audit record', {
          examId,
          error: recordErr,
        });
      }

      throw err;
    }
  }

  public async cancelCentreForExam(
    centreId: string,
    examId: string,
    reason?: string,
  ) {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('parikshahub:allocation:run'))`;
      await tx.$queryRaw`SELECT id FROM "ExaminationCentre" WHERE id = ${centreId}::uuid FOR UPDATE`;

      const centre = await tx.examinationCentre.findUnique({ where: { id: centreId } });
      if (!centre) {
        throw new NotFoundError('Examination centre not found');
      }

      const state = await tx.examinationAllocationState.upsert({
        where: { examId },
        update: {},
        create: {
          examId,
          lifecycleStatus: ExaminationLifecycleStatus.NOT_STARTED,
          requirePaymentSettlement: this.defaultRequirePaymentSettlement,
        },
      });

      if (state.lifecycleStatus === ExaminationLifecycleStatus.RUNNING) {
        throw new ConflictError(
          `Cannot cancel centre while an allocation batch is RUNNING for exam ${examId}`,
        );
      }

      await tx.examinationCentre.update({
        where: { id: centreId },
        data: { isActive: false },
      });

      const affectedAllocations = await tx.candidateAllocation.findMany({
        where: {
          examId,
          centreId,
          status: AllocationStatus.ALLOCATED,
        },
        orderBy: [{ allocatedAt: 'asc' }, { applicationId: 'asc' }],
      });

      const existingCancellation = await tx.cancelledExamCentre.findUnique({
        where: {
          examId_centreId: {
            examId,
            centreId,
          },
        },
      });

      if (existingCancellation && affectedAllocations.length === 0) {
        return {
          examId,
          centreId,
          centreCode: centre.centreCode,
          centreName: centre.centreName,
          lifecycleStatus: state.lifecycleStatus,
          affectedCount: existingCancellation.affectedCount,
          affectedApplicationIds: [],
          alreadyCancelled: true,
        };
      }

      const cancellationReason =
        reason?.trim() ||
        `Centre ${centre.centreCode} (${centre.centreName}) was cancelled/deactivated; awaiting reallocation`;
      const now = new Date();

      await tx.cancelledExamCentre.upsert({
        where: {
          examId_centreId: {
            examId,
            centreId,
          },
        },
        update: {
          reason: cancellationReason,
          affectedCount:
            (existingCancellation?.affectedCount ?? 0) + affectedAllocations.length,
          cancelledAt: now,
        },
        create: {
          examId,
          centreId,
          reason: cancellationReason,
          affectedCount: affectedAllocations.length,
          cancelledAt: now,
        },
      });

      for (const alloc of affectedAllocations) {
        await tx.candidateAllocation.update({
          where: { id: alloc.id },
          data: {
            previousCentreId: centreId,
            centreId: null,
            preferredDistrictId: null,
            preferenceRankUsed: null,
            allocatedAt: null,
            status: AllocationStatus.REALLOCATION_REQUIRED,
            reallocationRequired: true,
            reason: cancellationReason,
          },
        });

        await tx.allocationHistory.create({
          data: {
            examId,
            applicationId: alloc.applicationId,
            candidateId: alloc.candidateId,
            action: AllocationHistoryAction.CANCELLED_FOR_REALLOCATION,
            previousCentreId: centreId,
            newCentreId: null,
            reason: cancellationReason,
            occurredAt: now,
          },
        });
      }

      if (affectedAllocations.length > 0) {
        await tx.admitCard.updateMany({
          where: {
            examId,
            centreId,
            isValid: true,
          },
          data: {
            isValid: false,
            invalidatedAt: now,
            invalidationReason: cancellationReason,
          },
        });
      }

      const nextLifecycleStatus =
        affectedAllocations.length > 0 ||
        state.lifecycleStatus === ExaminationLifecycleStatus.REALLOCATION_REQUIRED
          ? ExaminationLifecycleStatus.REALLOCATION_REQUIRED
          : state.lifecycleStatus;

      await tx.examinationAllocationState.update({
        where: { examId },
        data: {
          lifecycleStatus: nextLifecycleStatus,
        },
      });

      this.logger.info('Cancelled examination centre and flagged affected candidates for reallocation', {
        examId,
        centreId,
        centreCode: centre.centreCode,
        affectedCount: affectedAllocations.length,
        lifecycleStatus: nextLifecycleStatus,
      });

      return {
        examId,
        centreId,
        centreCode: centre.centreCode,
        centreName: centre.centreName,
        lifecycleStatus: nextLifecycleStatus,
        affectedCount: affectedAllocations.length,
        affectedApplicationIds: affectedAllocations.map((a) => a.applicationId),
        alreadyCancelled: false,
      };
    });
  }

  public async runTargetedReallocation(
    examId: string,
    options: { beforeCommitHook?: () => Promise<void> | void } = {},
  ): Promise<AllocationRunResult> {
    const scheduleBefore = await this.prisma.examinationSchedule.findUnique({ where: { examId } });
    const stateBefore = await this.prisma.examinationAllocationState.findUnique({
      where: { examId },
    });
    const priorLifecycle =
      stateBefore?.lifecycleStatus ?? ExaminationLifecycleStatus.REALLOCATION_REQUIRED;
    const startedAt = new Date();

    try {
      return await this.prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('parikshahub:allocation:run'))`;
          await tx.$queryRaw`SELECT id FROM "ExaminationCentre" ORDER BY id FOR UPDATE`;
          await tx.$queryRaw`
            SELECT id FROM "CandidateAllocation"
            WHERE "examId" = ${examId}
            ORDER BY "applicationId" ASC
            FOR UPDATE
          `;

          const state = await tx.examinationAllocationState.upsert({
            where: { examId },
            update: {},
            create: {
              examId,
              lifecycleStatus: ExaminationLifecycleStatus.NOT_STARTED,
              requirePaymentSettlement: this.defaultRequirePaymentSettlement,
            },
          });

          const runningBatch = await tx.allocationBatch.findFirst({
            where: { examId, status: AllocationBatchStatus.RUNNING },
          });
          if (
            state.lifecycleStatus === ExaminationLifecycleStatus.RUNNING ||
            runningBatch !== null
          ) {
            throw new ConflictError(
              `An allocation batch is already running for examination ${examId}`,
            );
          }

          const schedule = await tx.examinationSchedule.findUnique({ where: { examId } });
          const examDate = schedule?.examDate ?? null;
          const shift = schedule?.shift ?? null;
          const sessionKey = schedule?.sessionKey ?? 'DEFAULT';

          const affectedAllocations = await tx.candidateAllocation.findMany({
            where: {
              examId,
              status: AllocationStatus.REALLOCATION_REQUIRED,
            },
            include: {
              submittedApplication: true,
            },
          });

          // Idempotent guard: if zero candidates remain flagged for reallocation, do not duplicate
          // reallocation batches or alter already-reallocated candidates.
          if (affectedAllocations.length === 0) {
            const lastReallocBatch = await tx.allocationBatch.findFirst({
              where: {
                examId,
                batchType: AllocationBatchType.REALLOCATION,
                status: AllocationBatchStatus.COMPLETED,
              },
              orderBy: { startedAt: 'desc' },
            });

            if (
              state.lifecycleStatus === ExaminationLifecycleStatus.REALLOCATION_REQUIRED
            ) {
              await tx.examinationAllocationState.update({
                where: { examId },
                data: {
                  lifecycleStatus:
                    state.lastCompletedBatchId !== null
                      ? ExaminationLifecycleStatus.COMPLETED
                      : ExaminationLifecycleStatus.NOT_STARTED,
                },
              });
            }

            const persistedApps = await tx.submittedApplication.findMany({
              where: { examId },
              orderBy: [{ submittedAt: 'asc' }, { applicationId: 'asc' }],
              include: {
                allocation: { include: { centre: true, previousCentre: true } },
              },
            });
            const assignments = persistedApps.map((app) =>
              this.toAllocationDto(app, app.allocation, {
                schedule: schedule ?? { examDate, shift, sessionKey },
                lifecycleStatus:
                  state.lifecycleStatus === ExaminationLifecycleStatus.REALLOCATION_REQUIRED
                    ? ExaminationLifecycleStatus.COMPLETED
                    : state.lifecycleStatus,
                requirePaymentSettlement: state.requirePaymentSettlement,
              }),
            );

            return {
              examId,
              batchId: lastReallocBatch?.id ?? state.lastCompletedBatchId ?? null,
              batchType: AllocationBatchType.REALLOCATION,
              lifecycleStatus:
                state.lifecycleStatus === ExaminationLifecycleStatus.REALLOCATION_REQUIRED
                  ? ExaminationLifecycleStatus.COMPLETED
                  : state.lifecycleStatus,
              idempotentReplay: true,
              sessionKey,
              examDate,
              shift,
              requirePaymentSettlement: state.requirePaymentSettlement,
              totalEligible: affectedAllocations.length,
              allocatedCount: assignments.filter((a) => a.status === 'ALLOCATED').length,
              newlyAllocatedCount: 0,
              alreadyAllocatedCount: assignments.filter((a) => a.status === 'ALLOCATED')
                .length,
              unallocatedCount: assignments.filter((a) => a.status === 'UNALLOCATED').length,
              reallocatedCount: 0,
              pendingCountRemaining: assignments.filter(
                (a) => a.internalStatus === 'PENDING',
              ).length,
              assignments,
            };
          }

          const examIsTestData = affectedAllocations.some(
            (a) => a.submittedApplication.isTestData,
          );
          const centres = await tx.examinationCentre.findMany({
            where: { isTestData: examIsTestData },
            orderBy: [{ centreCode: 'asc' }, { id: 'asc' }],
          });

          // Seat occupancy from all UNAFFECTED currently ALLOCATED candidates is preserved!
          const occupiedRows = await tx.candidateAllocation.groupBy({
            by: ['centreId'],
            where: {
              status: AllocationStatus.ALLOCATED,
              centreId: { not: null },
              ...(sessionKey !== 'DEFAULT'
                ? { sessionKey }
                : { examId, sessionKey: 'DEFAULT' }),
            },
            _count: { _all: true },
          });
          const initialOccupied = new Map<string, number>();
          for (const row of occupiedRows) {
            if (row.centreId) {
              initialOccupied.set(row.centreId, row._count._all);
            }
          }

          const planningCandidates: PlanningCandidate[] =
            sortEligibleApplicationsDeterministic(
              affectedAllocations.map((alloc) => ({
                applicationId: alloc.applicationId,
                candidateId: alloc.candidateId,
                submittedAt: alloc.submittedApplication.submittedAt,
                disabilityStatus: alloc.submittedApplication.disabilityStatus,
                requiresScribe: alloc.submittedApplication.requiresScribe,
                districtPreferences: parseSubmittedPreferences(
                  alloc.submittedApplication.districtPreferences,
                ),
              })),
            );

          const plan = planDeterministicAllocations({
            candidates: planningCandidates,
            centres,
            initialOccupiedByCentreId: initialOccupied,
          });

          if (options.beforeCommitHook) {
            await options.beforeCommitHook();
          }

          const completedAt = new Date();
          const batch = await tx.allocationBatch.create({
            data: {
              examId,
              batchType: AllocationBatchType.REALLOCATION,
              status: AllocationBatchStatus.RUNNING,
              sessionKey,
              pendingCountAtStart: affectedAllocations.length,
              startedAt,
            },
          });

          let reallocatedCount = 0;
          const reallocatedApplicationIds: string[] = [];

          for (const alloc of affectedAllocations) {
            const decision = plan.get(alloc.applicationId);
            if (!decision) continue;

            if (decision.status === 'ALLOCATED') {
              reallocatedCount += 1;
              reallocatedApplicationIds.push(alloc.applicationId);
              await tx.candidateAllocation.update({
                where: { id: alloc.id },
                data: {
                  sessionKey,
                  examDate,
                  shift,
                  centreId: decision.centreId,
                  lastBatchId: batch.id,
                  preferredDistrictId: decision.preferredDistrictId,
                  preferenceRankUsed: decision.preferenceRankUsed,
                  status: AllocationStatus.ALLOCATED,
                  reallocationRequired: false,
                  reason: null,
                  accessibilityRequired: decision.accessibilityRequired,
                  accessibilitySatisfied: true,
                  allocatedAt: completedAt,
                  reallocatedAt: completedAt,
                },
              });

              await tx.allocationHistory.create({
                data: {
                  batchId: batch.id,
                  examId,
                  applicationId: alloc.applicationId,
                  candidateId: alloc.candidateId,
                  action: AllocationHistoryAction.REALLOCATED,
                  previousCentreId: alloc.previousCentreId,
                  newCentreId: decision.centreId,
                  preferredDistrictId: decision.preferredDistrictId,
                  preferenceRankUsed: decision.preferenceRankUsed,
                  reason: 'Targeted reallocation after centre cancellation',
                  occurredAt: completedAt,
                },
              });
            } else {
              await tx.candidateAllocation.update({
                where: { id: alloc.id },
                data: {
                  sessionKey,
                  examDate,
                  shift,
                  centreId: null,
                  lastBatchId: batch.id,
                  preferredDistrictId: null,
                  preferenceRankUsed: null,
                  status: AllocationStatus.UNALLOCATED,
                  reallocationRequired: false,
                  reason: decision.reason,
                  accessibilityRequired: decision.accessibilityRequired,
                  accessibilitySatisfied: false,
                  allocatedAt: null,
                  reallocatedAt: null,
                },
              });

              await tx.allocationHistory.create({
                data: {
                  batchId: batch.id,
                  examId,
                  applicationId: alloc.applicationId,
                  candidateId: alloc.candidateId,
                  action: AllocationHistoryAction.UNALLOCATED,
                  previousCentreId: alloc.previousCentreId,
                  newCentreId: null,
                  reason: decision.reason,
                  occurredAt: completedAt,
                },
              });
            }
          }

          if (affectedAllocations.length > 0) {
            await tx.admitCard.updateMany({
              where: {
                examId,
                applicationId: { in: affectedAllocations.map((a) => a.applicationId) },
                isValid: true,
              },
              data: {
                isValid: false,
                invalidatedAt: completedAt,
                invalidationReason:
                  'Candidate allocation changed via targeted reallocation; prior admit card is invalidated.',
              },
            });
          }

          const persistedApps = await tx.submittedApplication.findMany({
            where: { examId },
            orderBy: [{ submittedAt: 'asc' }, { applicationId: 'asc' }],
            include: {
              allocation: { include: { centre: true, previousCentre: true } },
            },
          });

          const totalAllocated = persistedApps.filter(
            (a) => a.allocation?.status === AllocationStatus.ALLOCATED,
          ).length;
          const totalUnallocated = persistedApps.filter(
            (a) => a.allocation?.status === AllocationStatus.UNALLOCATED,
          ).length;
          const nextLifecycleStatus = ExaminationLifecycleStatus.COMPLETED;

          await tx.allocationBatch.update({
            where: { id: batch.id },
            data: {
              status: AllocationBatchStatus.COMPLETED,
              totalEligible: affectedAllocations.length,
              allocatedCount: totalAllocated,
              newlyAllocatedCount: reallocatedCount,
              alreadyAllocatedCount: totalAllocated - reallocatedCount,
              unallocatedCount: totalUnallocated,
              reallocatedCount,
              completedAt,
            },
          });

          await tx.examinationAllocationState.update({
            where: { examId },
            data: {
              lifecycleStatus: nextLifecycleStatus,
              activeBatchId: null,
              lastCompletedBatchId: batch.id,
              lastStartedAt: startedAt,
              lastCompletedAt: completedAt,
              lastError: null,
            },
          });

          const assignments = persistedApps.map((app) =>
            this.toAllocationDto(app, app.allocation, {
              schedule: schedule ?? { examDate, shift, sessionKey },
              lifecycleStatus: nextLifecycleStatus,
              requirePaymentSettlement: state.requirePaymentSettlement,
            }),
          );

          this.logger.info('Completed targeted centre cancellation reallocation batch', {
            examId,
            batchId: batch.id,
            targetedCount: affectedAllocations.length,
            reallocatedCount,
            totalAllocated,
            totalUnallocated,
          });

          return {
            examId,
            batchId: batch.id,
            batchType: AllocationBatchType.REALLOCATION,
            reallocatedApplicationIds,
            lifecycleStatus: nextLifecycleStatus,
            idempotentReplay: false,
            sessionKey,
            examDate,
            shift,
            requirePaymentSettlement: state.requirePaymentSettlement,
            totalEligible: affectedAllocations.length,
            allocatedCount: totalAllocated,
            newlyAllocatedCount: reallocatedCount,
            alreadyAllocatedCount: totalAllocated - reallocatedCount,
            unallocatedCount: totalUnallocated,
            reallocatedCount,
            pendingCountRemaining: assignments.filter(
              (a) => a.internalStatus === 'PENDING',
            ).length,
            assignments,
          };
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
          timeout: 15000,
        },
      );
    } catch (err) {
      if (err instanceof AppError && err.statusCode === 409) {
        throw err;
      }

      const errorMessage = err instanceof Error ? err.message : 'Reallocation batch failed';
      const failedAt = new Date();
      try {
        await this.prisma.$transaction(async (tx) => {
          await tx.allocationBatch.create({
            data: {
              examId,
              batchType: AllocationBatchType.REALLOCATION,
              status: AllocationBatchStatus.FAILED,
              sessionKey: scheduleBefore?.sessionKey ?? 'DEFAULT',
              errorMessage,
              startedAt,
              completedAt: failedAt,
            },
          });
          await tx.examinationAllocationState.upsert({
            where: { examId },
            update: {
              lifecycleStatus: priorLifecycle,
              activeBatchId: null,
              lastStartedAt: startedAt,
              lastError: errorMessage,
            },
            create: {
              examId,
              lifecycleStatus: priorLifecycle,
              requirePaymentSettlement:
                stateBefore?.requirePaymentSettlement ??
                this.defaultRequirePaymentSettlement,
              lastStartedAt: startedAt,
              lastError: errorMessage,
            },
          });
        });
      } catch (recordErr) {
        this.logger.error('Failed to persist FAILED reallocation batch audit record', {
          examId,
          error: recordErr,
        });
      }

      throw err;
    }
  }

  public async getAllocationSummary(examId: string) {
    const [schedule, state, apps, batches, cancelledCentres] = await Promise.all([
      this.prisma.examinationSchedule.findUnique({ where: { examId } }),
      this.prisma.examinationAllocationState.findUnique({ where: { examId } }),
      this.prisma.submittedApplication.findMany({
        where: { examId },
        orderBy: [{ submittedAt: 'asc' }, { applicationId: 'asc' }],
        include: { allocation: true },
      }),
      this.prisma.allocationBatch.findMany({
        where: { examId },
        orderBy: { startedAt: 'desc' },
      }),
      this.prisma.cancelledExamCentre.findMany({
        where: { examId },
        include: { centre: true },
        orderBy: { cancelledAt: 'desc' },
      }),
    ]);

    const lifecycleStatus =
      state?.lifecycleStatus ?? ExaminationLifecycleStatus.NOT_STARTED;
    const requirePaymentSettlement =
      state?.requirePaymentSettlement ?? this.defaultRequirePaymentSettlement;

    const totalSubmitted = apps.length;
    const totalEligible = requirePaymentSettlement
      ? apps.filter((a) => a.paymentSettled).length
      : apps.length;
    const allocatedCount = apps.filter(
      (a) => a.allocation?.status === AllocationStatus.ALLOCATED,
    ).length;
    const unallocatedCount = apps.filter(
      (a) => a.allocation?.status === AllocationStatus.UNALLOCATED,
    ).length;
    const reallocationRequiredCount = apps.filter(
      (a) => a.allocation?.status === AllocationStatus.REALLOCATION_REQUIRED,
    ).length;
    const pendingRows = apps.filter((a) => !a.allocation);
    const pendingCount = pendingRows.filter((a) =>
      requirePaymentSettlement ? a.paymentSettled : true,
    ).length;
    const pendingAwaitingPaymentCount = requirePaymentSettlement
      ? pendingRows.filter((a) => !a.paymentSettled).length
      : 0;

    return {
      examId,
      lifecycleStatus,
      requirePaymentSettlement,
      schedule: {
        examDate: schedule?.examDate ?? null,
        shift: schedule?.shift ?? null,
        sessionKey: schedule?.sessionKey ?? 'DEFAULT',
        configured: Boolean(schedule?.examDate || schedule?.shift),
      },
      totalSubmitted,
      totalEligible,
      allocatedCount,
      unallocatedCount,
      pendingCount,
      pendingAwaitingPaymentCount,
      reallocationRequiredCount,
      adminActionNeeded:
        reallocationRequiredCount > 0 ||
        (lifecycleStatus === ExaminationLifecycleStatus.COMPLETED && pendingCount > 0),
      lastStartedAt: state?.lastStartedAt ? state.lastStartedAt.toISOString() : null,
      lastCompletedAt: state?.lastCompletedAt ? state.lastCompletedAt.toISOString() : null,
      lastError: state?.lastError ?? null,
      cancelledCentres: cancelledCentres.map((c) => ({
        centreId: c.centreId,
        centreCode: c.centre.centreCode,
        centreName: c.centre.centreName,
        districtName: c.centre.districtName,
        affectedCount: c.affectedCount,
        reason: c.reason,
        cancelledAt: c.cancelledAt.toISOString(),
      })),
      batches: batches.map((b) => this.toBatchDto(b)),
    };
  }

  public async getLifecycleReport(examId: string) {
    const summary = await this.getAllocationSummary(examId);
    return {
      examId: summary.examId,
      lifecycleStatus: summary.lifecycleStatus,
      requirePaymentSettlement: summary.requirePaymentSettlement,
      adminActionNeeded: summary.adminActionNeeded,
      pendingCount: summary.pendingCount,
      pendingAwaitingPaymentCount: summary.pendingAwaitingPaymentCount,
      reallocationRequiredCount: summary.reallocationRequiredCount,
      lastStartedAt: summary.lastStartedAt,
      lastCompletedAt: summary.lastCompletedAt,
      lastError: summary.lastError,
      batches: summary.batches,
    };
  }

  public async listPendingCandidates(examId: string) {
    const state = await this.prisma.examinationAllocationState.findUnique({
      where: { examId },
    });
    const requirePaymentSettlement =
      state?.requirePaymentSettlement ?? this.defaultRequirePaymentSettlement;

    const pendingApps = await this.prisma.submittedApplication.findMany({
      where: {
        examId,
        allocation: { is: null },
      },
      orderBy: [{ submittedAt: 'asc' }, { applicationId: 'asc' }],
    });

    return {
      examId,
      lifecycleStatus:
        state?.lifecycleStatus ?? ExaminationLifecycleStatus.NOT_STARTED,
      requirePaymentSettlement,
      pendingCandidates: pendingApps.map((app) => ({
        applicationId: app.applicationId,
        candidateId: app.candidateId,
        referenceNumber: app.referenceNumber,
        submittedAt: app.submittedAt.toISOString(),
        disabilityStatus: app.disabilityStatus,
        requiresScribe: app.requiresScribe,
        paymentStatus: app.paymentStatus,
        paymentSettled: app.paymentSettled,
        eligibleForAllocation: requirePaymentSettlement ? app.paymentSettled : true,
        districtPreferences: parseSubmittedPreferences(app.districtPreferences),
      })),
    };
  }

  public async listAllocationHistory(filter: {
    examId?: string;
    applicationId?: string;
  }) {
    const entries = await this.prisma.allocationHistory.findMany({
      where: {
        ...(filter.examId ? { examId: filter.examId } : {}),
        ...(filter.applicationId ? { applicationId: filter.applicationId } : {}),
      },
      orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }],
    });
    return entries.map((e) => ({
      id: e.id,
      batchId: e.batchId,
      examId: e.examId,
      applicationId: e.applicationId,
      candidateId: e.candidateId,
      action: e.action,
      previousCentreId: e.previousCentreId,
      newCentreId: e.newCentreId,
      preferredDistrictId: e.preferredDistrictId,
      preferenceRankUsed: e.preferenceRankUsed,
      reason: e.reason,
      occurredAt: e.occurredAt.toISOString(),
    }));
  }

  public async listAllocations(filter: {
    examId?: string;
    status?: AllocationStatus;
  }): Promise<CandidateAllocationDto[]> {
    const apps = await this.prisma.submittedApplication.findMany({
      where: {
        ...(filter.examId ? { examId: filter.examId } : {}),
        ...(filter.status ? { allocation: { status: filter.status } } : {}),
      },
      orderBy: [{ submittedAt: 'asc' }, { applicationId: 'asc' }],
      include: {
        allocation: { include: { centre: true, previousCentre: true } },
      },
    });

    const examIds = Array.from(new Set(apps.map((a) => a.examId)));
    const [schedules, states] = await Promise.all([
      this.prisma.examinationSchedule.findMany({ where: { examId: { in: examIds } } }),
      this.prisma.examinationAllocationState.findMany({
        where: { examId: { in: examIds } },
      }),
    ]);
    const scheduleByExam = new Map(schedules.map((s) => [s.examId, s]));
    const stateByExam = new Map(states.map((s) => [s.examId, s]));

    return apps.map((app) =>
      this.toAllocationDto(app, app.allocation, {
        schedule: scheduleByExam.get(app.examId) ?? null,
        lifecycleStatus: stateByExam.get(app.examId)?.lifecycleStatus,
        requirePaymentSettlement:
          stateByExam.get(app.examId)?.requirePaymentSettlement,
      }),
    );
  }

  public async listCandidateAllocations(userId: string): Promise<CandidateAllocationDto[]> {
    const apps = await this.prisma.submittedApplication.findMany({
      where: { userId },
      orderBy: [{ submittedAt: 'desc' }, { applicationId: 'asc' }],
      include: {
        allocation: { include: { centre: true, previousCentre: true } },
      },
    });

    const examIds = Array.from(new Set(apps.map((a) => a.examId)));
    const [schedules, states] = await Promise.all([
      this.prisma.examinationSchedule.findMany({ where: { examId: { in: examIds } } }),
      this.prisma.examinationAllocationState.findMany({
        where: { examId: { in: examIds } },
      }),
    ]);
    const scheduleByExam = new Map(schedules.map((s) => [s.examId, s]));
    const stateByExam = new Map(states.map((s) => [s.examId, s]));

    return apps.map((app) =>
      this.toAllocationDto(app, app.allocation, {
        schedule: scheduleByExam.get(app.examId) ?? null,
        lifecycleStatus: stateByExam.get(app.examId)?.lifecycleStatus,
        requirePaymentSettlement:
          stateByExam.get(app.examId)?.requirePaymentSettlement,
      }),
    );
  }

  public async getAllocationByApplicationId(
    applicationId: string,
    caller: { userId?: string; isAdmin?: boolean },
  ): Promise<CandidateAllocationDto> {
    let submittedApp = await this.prisma.submittedApplication.findUnique({
      where: { applicationId },
      include: {
        allocation: { include: { centre: true, previousCentre: true } },
      },
    });

    // Strictly read-only sync fallback when RabbitMQ delivery hasn't settled yet;
    // NEVER triggers allocation automatically!
    if (!submittedApp && this.applicationClient) {
      const remote = await this.applicationClient.getSubmittedApplication(applicationId);
      if (remote) {
        await this.upsertSubmittedApplicationRecord(this.prisma, remote);
        submittedApp = await this.prisma.submittedApplication.findUnique({
          where: { applicationId },
          include: {
            allocation: { include: { centre: true, previousCentre: true } },
          },
        });
      }
    }

    if (!submittedApp) {
      throw new NotFoundError('Submitted application or allocation record not found');
    }

    if (!caller.isAdmin && (!submittedApp.userId || submittedApp.userId !== caller.userId)) {
      throw new ForbiddenError('You do not have access to this allocation');
    }

    const [schedule, state] = await Promise.all([
      this.prisma.examinationSchedule.findUnique({
        where: { examId: submittedApp.examId },
      }),
      this.prisma.examinationAllocationState.findUnique({
        where: { examId: submittedApp.examId },
      }),
    ]);

    return this.toAllocationDto(submittedApp, submittedApp.allocation, {
      schedule,
      lifecycleStatus: state?.lifecycleStatus,
      requirePaymentSettlement: state?.requirePaymentSettlement,
    });
  }

  public async lookupCandidateForEvaluation(params: {
    applicationId?: string;
    referenceNumber?: string;
    examId?: string;
  }) {
    if (!params.applicationId && !params.referenceNumber) {
      throw new BadRequestError('Provide applicationId or referenceNumber');
    }

    const app = await this.prisma.submittedApplication.findFirst({
      where: {
        ...(params.applicationId ? { applicationId: params.applicationId } : {}),
        ...(params.referenceNumber ? { referenceNumber: params.referenceNumber } : {}),
        ...(params.examId ? { examId: params.examId } : {}),
      },
      include: {
        allocation: {
          include: {
            centre: true,
          },
        },
      },
    });

    if (!app) {
      return { found: false as const };
    }

    const schedule = await this.prisma.examinationSchedule.findUnique({
      where: { examId: app.examId },
    });

    return {
      found: true as const,
      applicationId: app.applicationId,
      candidateId: app.candidateId,
      userId: app.userId,
      examId: app.examId,
      referenceNumber: app.referenceNumber,
      isTestData: app.isTestData,
      allocationStatus: app.allocation?.status ?? 'PENDING',
      centreId: app.allocation?.centreId ?? null,
      centreCode: app.allocation?.centre?.centreCode ?? null,
      centreName: app.allocation?.centre?.centreName ?? null,
      examDate: app.allocation?.examDate ?? schedule?.examDate ?? null,
      shift: app.allocation?.shift ?? schedule?.shift ?? null,
      sessionKey: app.allocation?.sessionKey ?? schedule?.sessionKey ?? 'DEFAULT',
    };
  }
}
