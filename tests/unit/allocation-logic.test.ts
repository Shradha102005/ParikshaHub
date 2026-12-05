import { describe, expect, it } from 'vitest';
import {
  buildSessionKey,
  planDeterministicAllocations,
  satisfiesAccessibilityRequirements,
  sortEligibleApplicationsDeterministic,
} from '../../services/examination-service/src/services/allocation.service.js';

describe('Deterministic Allocation Logic (unit)', () => {
  const HYD = '33333333-3333-4333-8333-000000000004';
  const RRD = '33333333-3333-4333-8333-000000000026';
  const WGL = '33333333-3333-4333-8333-000000000032';

  it('orders identical submittedAt timestamps deterministically by applicationId', () => {
    const t = new Date('2026-12-05T10:00:00.000Z');
    const sorted = sortEligibleApplicationsDeterministic([
      { applicationId: 'b0000000-0000-4000-8000-000000000002', submittedAt: t },
      { applicationId: 'a0000000-0000-4000-8000-000000000001', submittedAt: t },
    ]);

    expect(sorted.map((s) => s.applicationId)).toEqual([
      'a0000000-0000-4000-8000-000000000001',
      'b0000000-0000-4000-8000-000000000002',
    ]);
  });

  it('allocates earlier submittedAt first and respects preference ranks 1 -> 2 -> 3', () => {
    const centres = [
      {
        id: 'centre-hyd-1',
        districtId: HYD,
        centreCode: 'HYD-01',
        totalSeatCapacity: 1,
        isActive: true,
        accessibilityFacilities: { wheelchairAccess: true, groundFloorAvailable: true, scribeRoomSupport: true },
      },
      {
        id: 'centre-rrd-1',
        districtId: RRD,
        centreCode: 'RRD-01',
        totalSeatCapacity: 2,
        isActive: true,
        accessibilityFacilities: { wheelchairAccess: false, groundFloorAvailable: false, scribeRoomSupport: false },
      },
    ];

    const plan = planDeterministicAllocations({
      candidates: [
        {
          applicationId: 'app-late',
          candidateId: 'cand-late',
          submittedAt: new Date('2026-12-05T10:05:00.000Z'),
          disabilityStatus: false,
          requiresScribe: false,
          districtPreferences: [
            { districtId: HYD, preferenceRank: 1 },
            { districtId: RRD, preferenceRank: 2 },
            { districtId: WGL, preferenceRank: 3 },
          ],
        },
        {
          applicationId: 'app-early',
          candidateId: 'cand-early',
          submittedAt: new Date('2026-12-05T10:01:00.000Z'),
          disabilityStatus: false,
          requiresScribe: false,
          districtPreferences: [
            { districtId: HYD, preferenceRank: 1 },
            { districtId: RRD, preferenceRank: 2 },
            { districtId: WGL, preferenceRank: 3 },
          ],
        },
      ],
      centres,
    });

    expect(plan.get('app-early')).toMatchObject({
      status: 'ALLOCATED',
      centreId: 'centre-hyd-1',
      preferenceRankUsed: 1,
    });
    expect(plan.get('app-late')).toMatchObject({
      status: 'ALLOCATED',
      centreId: 'centre-rrd-1',
      preferenceRankUsed: 2,
    });
  });

  it('enforces accessibility & scribe checks and leaves incompatible candidates unallocated', () => {
    const nonAccessible = {
      id: 'centre-hyd-std',
      districtId: HYD,
      centreCode: 'HYD-STD',
      totalSeatCapacity: 10,
      isActive: true,
      accessibilityFacilities: { wheelchairAccess: false, groundFloorAvailable: false, scribeRoomSupport: false },
    };
    const accessibleNoScribe = {
      id: 'centre-rrd-acc',
      districtId: RRD,
      centreCode: 'RRD-ACC',
      totalSeatCapacity: 10,
      isActive: true,
      accessibilityFacilities: { wheelchairAccess: true, groundFloorAvailable: true, scribeRoomSupport: false },
    };

    expect(
      satisfiesAccessibilityRequirements({ disabilityStatus: true, requiresScribe: false }, accessibleNoScribe),
    ).toBe(true);
    expect(
      satisfiesAccessibilityRequirements({ disabilityStatus: true, requiresScribe: true }, accessibleNoScribe),
    ).toBe(false);

    const plan = planDeterministicAllocations({
      candidates: [
        {
          applicationId: 'app-pwbd-only',
          candidateId: 'cand-1',
          submittedAt: new Date('2026-12-05T09:00:00.000Z'),
          disabilityStatus: true,
          requiresScribe: false,
          districtPreferences: [
            { districtId: HYD, preferenceRank: 1 },
            { districtId: RRD, preferenceRank: 2 },
            { districtId: WGL, preferenceRank: 3 },
          ],
        },
        {
          applicationId: 'app-scribe-needed',
          candidateId: 'cand-2',
          submittedAt: new Date('2026-12-05T09:01:00.000Z'),
          disabilityStatus: true,
          requiresScribe: true,
          districtPreferences: [
            { districtId: HYD, preferenceRank: 1 },
            { districtId: RRD, preferenceRank: 2 },
            { districtId: WGL, preferenceRank: 3 },
          ],
        },
      ],
      centres: [nonAccessible, accessibleNoScribe],
    });

    expect(plan.get('app-pwbd-only')).toMatchObject({
      status: 'ALLOCATED',
      centreId: 'centre-rrd-acc',
      preferenceRankUsed: 2,
    });
    expect(plan.get('app-scribe-needed')).toMatchObject({
      status: 'UNALLOCATED',
      centreId: null,
    });
  });

  it('produces identical session keys cleanly', () => {
    expect(buildSessionKey(null, null)).toBe('DEFAULT');
    expect(buildSessionKey('2026-06-14', 'Morning')).toBe('2026-06-14|MORNING');
  });
});
