import { describe, expect, it } from 'vitest';
import {
  planDeterministicAllocations,
  satisfiesAccessibilityRequirements,
  type PlanningCandidate,
  type PlanningCentre,
} from '../../services/examination-service/src/services/allocation.service.js';

function createRng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function shuffle<T>(items: T[], rng: () => number): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [copy[i], copy[j]] = [copy[j]!, copy[i]!];
  }
  return copy;
}

describe('Randomized Allocation Invariants (unit)', () => {
  const districts = [
    '33333333-3333-4333-8333-000000000001',
    '33333333-3333-4333-8333-000000000002',
    '33333333-3333-4333-8333-000000000003',
    '33333333-3333-4333-8333-000000000004',
  ];

  it('maintains capacity bounds, exactly-one-seat, accessibility/scribe checks, and determinism across 30 randomized trials', () => {
    const rng = createRng(20261206);

    for (let trial = 0; trial < 30; trial += 1) {
      const centreCount = 6 + (trial % 5);
      const candidateCount = 20 + ((trial * 7) % 45);

      const centres: PlanningCentre[] = Array.from({ length: centreCount }, (_, i) => {
        const wheelchairAccess = rng() > 0.35;
        const groundFloorAvailable = rng() > 0.35;
        const scribeRoomSupport = rng() > 0.4;
        return {
          id: `centre-${trial}-${String(i).padStart(2, '0')}`,
          districtId: districts[i % districts.length]!,
          centreCode: `C-${trial}-${i}`,
          totalSeatCapacity: 1 + Math.floor(rng() * 8),
          isActive: rng() > 0.12,
          accessibilityFacilities: {
            wheelchairAccess,
            groundFloorAvailable,
            scribeRoomSupport,
            accessibleWashroom: wheelchairAccess,
          },
        };
      });

      const candidates: PlanningCandidate[] = Array.from({ length: candidateCount }, (_, i) => {
        const shuffledDistricts = shuffle(districts, rng).slice(0, 3);
        const disabilityStatus = rng() > 0.7;
        const requiresScribe = rng() > 0.75;
        // Include occasional timestamp collisions to exercise tie-breaking
        const minuteOffset = Math.floor(i / 2) * 3;
        return {
          applicationId: `app-${trial}-${String(i).padStart(4, '0')}`,
          candidateId: `cand-${trial}-${String(i).padStart(4, '0')}`,
          submittedAt: new Date(Date.UTC(2026, 9, 1, 10, minuteOffset, 0)),
          disabilityStatus,
          requiresScribe,
          districtPreferences: shuffledDistricts.map((districtId, idx) => ({
            districtId,
            preferenceRank: idx + 1,
          })),
        };
      });

      const runA = planDeterministicAllocations({ candidates, centres });
      const runB = planDeterministicAllocations({
        candidates: shuffle(candidates, rng),
        centres: shuffle(centres, rng),
      });

      // Exactly one decision per candidate
      expect(runA.size).toBe(candidates.length);
      expect(runB.size).toBe(candidates.length);

      const centreById = new Map(centres.map((c) => [c.id, c]));
      const allocatedCounts = new Map<string, number>();

      for (const cand of candidates) {
        const a = runA.get(cand.applicationId);
        const b = runB.get(cand.applicationId);
        expect(a).toBeDefined();
        expect(b).toEqual(a);

        if (a!.status === 'ALLOCATED') {
          expect(a!.centreId).toBeTruthy();
          const assignedCentre = centreById.get(a!.centreId!);
          expect(assignedCentre).toBeDefined();
          expect(assignedCentre!.isActive).toBe(true);
          expect(
            satisfiesAccessibilityRequirements(
              {
                disabilityStatus: cand.disabilityStatus,
                requiresScribe: cand.requiresScribe,
              },
              assignedCentre!,
            ),
          ).toBe(true);
          expect(
            cand.districtPreferences.some(
              (p) =>
                p.districtId === assignedCentre!.districtId &&
                p.preferenceRank === a!.preferenceRankUsed,
            ),
          ).toBe(true);

          allocatedCounts.set(assignedCentre!.id, (allocatedCounts.get(assignedCentre!.id) ?? 0) + 1);
        } else {
          expect(a!.centreId).toBeNull();
          expect(a!.preferenceRankUsed).toBeNull();
        }
      }

      // Capacity & active bounds check
      for (const c of centres) {
        const used = allocatedCounts.get(c.id) ?? 0;
        if (!c.isActive) {
          expect(used).toBe(0);
        }
        expect(used).toBeLessThanOrEqual(c.totalSeatCapacity);
      }
    }
  });
});
