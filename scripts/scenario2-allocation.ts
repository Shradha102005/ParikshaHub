import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const APP_API_URL = process.env.APPLICATION_SERVICE_URL ?? 'http://localhost:3001';
const EXAM_API_URL = process.env.EXAMINATION_SERVICE_URL ?? 'http://localhost:3002';

function loadAdminSecret(): string {
  if (process.env.EXAMINATION_ADMIN_SECRET) return process.env.EXAMINATION_ADMIN_SECRET;
  if (process.env.PAYMENT_ADMIN_SECRET) return process.env.PAYMENT_ADMIN_SECRET;
  try {
    const envText = readFileSync(path.resolve('.env'), 'utf8');
    for (const line of envText.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) continue;
      const k = trimmed.slice(0, eq).trim();
      const v = trimmed.slice(eq + 1).trim();
      if (k === 'EXAMINATION_ADMIN_SECRET' && v) return v;
      if (k === 'PAYMENT_ADMIN_SECRET' && v) return v;
    }
  } catch {
    // fallback below
  }
  return 'change_me_payment_admin_secret';
}

const ADMIN_SECRET = loadAdminSecret();

async function apiFetch<T>(
  baseUrl: string,
  urlPath: string,
  options: RequestInit = {},
): Promise<{ status: number; body: T }> {
  const res = await fetch(`${baseUrl}${urlPath}`, options);
  const text = await res.text();
  const body = text ? (JSON.parse(text) as T) : ({} as T);
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} on ${baseUrl}${urlPath}: ${JSON.stringify(body)}`);
  }
  return { status: res.status, body };
}

function assert(condition: unknown, message: string): void {
  if (!condition) {
    throw new Error(`Scenario 2 invariant failed: ${message}`);
  }
}

async function main(): Promise<void> {
  const tag = randomUUID().slice(0, 8);
  console.log('=== ParikshaHub Mandatory Scenario 2 Runner ===');
  console.log(`Application API: ${APP_API_URL}`);
  console.log(`Examination API: ${EXAM_API_URL}`);

  // 1. Fetch Telangana districts
  const { body: distRes } = await apiFetch<{
    districts: Array<{ id: string; stateId: string; name: string; code: string }>;
  }>(APP_API_URL, '/locations/districts');
  assert(distRes.districts.length === 33, `Expected 33 Telangana districts, got ${distRes.districts.length}`);

  const hyd = distRes.districts.find((d) => d.name === 'Hyderabad') ?? distRes.districts[0];
  const rrd = distRes.districts.find((d) => d.name === 'Rangareddy') ?? distRes.districts[1];
  const wgl = distRes.districts.find((d) => d.name === 'Warangal') ?? distRes.districts[2];

  // 2. Create isolated OPEN recruitment for Scenario 2 run
  const { body: recRes } = await apiFetch<{ recruitment: { id: string; title: string } }>(
    APP_API_URL,
    '/internal/recruitments',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-admin-secret': ADMIN_SECRET,
      },
      body: JSON.stringify({
        title: `Scenario 2 Centre Allocation Run ${tag}`,
        description: 'Automated Scenario 2 examination centre management and deterministic allocation demo',
        totalVacancies: 50,
        examinationFee: 500,
        isTestData: true,
      }),
    },
  );
  const examId = recRes.recruitment.id;
  console.log(`1. Created isolated OPEN examination ${examId}`);

  // Configure exam date & shift
  await apiFetch(EXAM_API_URL, `/examinations/${examId}/schedule`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      'x-admin-secret': ADMIN_SECRET,
    },
    body: JSON.stringify({
      examDate: '2026-08-23',
      shift: `Shift-${tag} (09:30 AM - 12:30 PM)`,
    }),
  });
  console.log('2. Configured examination day & shift schedule');

  // 3. Create Telangana examination centres:
  //    - C1 in Hyderabad (cap 1, NOT accessible)
  //    - C2 in Rangareddy (cap 1, accessible + scribe)
  //    - C3 in Warangal (cap 1, NOT accessible)
  const createCentre = async (payload: Record<string, unknown>) => {
    const { body } = await apiFetch<{
      centre: { id: string; centreCode: string; centreName: string; districtName: string };
    }>(EXAM_API_URL, '/centres', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-admin-secret': ADMIN_SECRET,
      },
      body: JSON.stringify({ isTestData: true, ...payload }),
    });
    return body.centre;
  };

  const c1 = await createCentre({
    centreName: `Hyderabad Standard Centre ${tag}`,
    centreCode: `HYD-SC2-${tag.toUpperCase()}`,
    districtId: hyd.id,
    fullAddress: 'Nampally Examination Complex, Hyderabad, Telangana',
    totalSeatCapacity: 1,
    accessibilityFacilities: {
      wheelchairAccess: false,
      groundFloorAvailable: false,
      scribeRoomSupport: false,
    },
  });
  const c2 = await createCentre({
    centreName: `Rangareddy Inclusive Centre ${tag}`,
    centreCode: `RRD-SC2-${tag.toUpperCase()}`,
    districtId: rrd.id,
    fullAddress: 'LB Nagar Accessible Polytechnic, Rangareddy, Telangana',
    totalSeatCapacity: 1,
    accessibilityFacilities: {
      wheelchairAccess: true,
      groundFloorAvailable: true,
      scribeRoomSupport: true,
      accessibleWashroom: true,
    },
  });
  const c3 = await createCentre({
    centreName: `Warangal Regional Centre ${tag}`,
    centreCode: `WGL-SC2-${tag.toUpperCase()}`,
    districtId: wgl.id,
    fullAddress: 'Kazipet Engineering Block, Warangal, Telangana',
    totalSeatCapacity: 1,
    accessibilityFacilities: {
      wheelchairAccess: false,
      groundFloorAvailable: false,
      scribeRoomSupport: false,
    },
  });
  console.log(`3. Created 3 centres in ${hyd.name}, ${rrd.name}, ${wgl.name} (capacity 1 each)`);

  // 4. Register & submit 4 candidates
  async function submitCandidate(params: {
    label: string;
    disabilityStatus: boolean;
    requiresScribe: boolean;
    prefs: [string, string, string];
  }) {
    const email = `sc2.${params.label}.${tag}@example.com`;
    const password = 'Scenario2Pass#2026';
    await apiFetch(APP_API_URL, '/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, fullName: `Candidate ${params.label}` }),
    });
    const { body: login } = await apiFetch<{ accessToken: string }>(APP_API_URL, '/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    const authHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${login.accessToken}`,
    };

    await apiFetch(APP_API_URL, '/candidates/me', {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({
        fullName: `Candidate ${params.label}`,
        dateOfBirth: '1999-03-21',
      }),
    });

    const { body: draft } = await apiFetch<{ application: { id: string } }>(
      APP_API_URL,
      '/applications',
      {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          recruitmentId: examId,
          disabilityStatus: params.disabilityStatus,
          requiresScribe: params.requiresScribe,
          districtPreferences: [
            { districtId: params.prefs[0], preferenceRank: 1 },
            { districtId: params.prefs[1], preferenceRank: 2 },
            { districtId: params.prefs[2], preferenceRank: 3 },
          ],
        }),
      },
    );
    const appId = draft.application.id;

    const upload = async (docType: string, bytes: Uint8Array, name: string, mime: string) => {
      const form = new FormData();
      form.append('documentType', docType);
      form.append('file', new Blob([bytes], { type: mime }), name);
      const res = await fetch(`${APP_API_URL}/applications/${appId}/documents`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${login.accessToken}` },
        body: form,
      });
      assert(res.ok, `Document upload failed for ${params.label}`);
    };
    await upload('PHOTOGRAPH', new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), 'photo.jpg', 'image/jpeg');
    await upload('IDENTITY_PROOF', new TextEncoder().encode('%PDF-1.4\n'), 'id.pdf', 'application/pdf');

    const { body: submitted } = await apiFetch<{ application: { referenceNumber: string } }>(
      APP_API_URL,
      `/applications/${appId}/submit`,
      { method: 'POST', headers: authHeaders },
    );

    return { appId, token: login.accessToken, ref: submitted.application.referenceNumber };
  }

  // Candidate A: earliest standard -> HYD (rank 1) -> gets C1
  const candA = await submitCandidate({
    label: 'A-early',
    disabilityStatus: false,
    requiresScribe: false,
    prefs: [hyd.id, rrd.id, wgl.id],
  });
  // Candidate B: second PwBD+Scribe -> prefers HYD (not accessible) -> RRD (accessible+scribe) -> gets C2
  const candB = await submitCandidate({
    label: 'B-pwbd',
    disabilityStatus: true,
    requiresScribe: true,
    prefs: [hyd.id, rrd.id, wgl.id],
  });
  // Candidate C: third standard -> prefers HYD (full), RRD (full) -> WGL (rank 3) -> gets C3
  const candC = await submitCandidate({
    label: 'C-fallback',
    disabilityStatus: false,
    requiresScribe: false,
    prefs: [hyd.id, rrd.id, wgl.id],
  });
  // Candidate D: fourth PwBD -> prefers HYD (not accessible/full), RRD (full), WGL (not accessible/full) -> UNALLOCATED
  const candD = await submitCandidate({
    label: 'D-unallocated',
    disabilityStatus: true,
    requiresScribe: false,
    prefs: [hyd.id, rrd.id, wgl.id],
  });
  console.log(`4. Submitted 4 applications (${candA.ref}, ${candB.ref}, ${candC.ref}, ${candD.ref})`);

  // Allow RabbitMQ outbox event to flow naturally for demonstration
  await new Promise((r) => setTimeout(r, 2500));

  // Verify lifecycle remains NOT_STARTED and candidate refresh returns PENDING without triggering allocation
  const { body: preLifecycle } = await apiFetch<{
    lifecycleStatus: string;
    batches: Array<unknown>;
    pendingCount: number;
  }>(EXAM_API_URL, `/allocations/lifecycle?examId=${examId}`, {
    headers: { 'x-admin-secret': ADMIN_SECRET },
  });
  assert(
    preLifecycle.lifecycleStatus === 'NOT_STARTED',
    `Expected NOT_STARTED before admin run, got ${preLifecycle.lifecycleStatus}`,
  );
  assert(preLifecycle.batches.length === 0, 'Expected 0 batches before admin triggers initial run');

  const { body: candARefresh } = await apiFetch<{
    allocation: { status: string; lifecycleStatus: string };
  }>(EXAM_API_URL, `/allocations/application/${candA.appId}`, {
    headers: { Authorization: `Bearer ${candA.token}` },
  });
  assert(candARefresh.allocation.status === 'PENDING', 'Candidate A must see PENDING before admin batch');

  const { body: postRefreshLifecycle } = await apiFetch<{ lifecycleStatus: string }>(
    EXAM_API_URL,
    `/allocations/lifecycle?examId=${examId}`,
    { headers: { 'x-admin-secret': ADMIN_SECRET } },
  );
  assert(
    postRefreshLifecycle.lifecycleStatus === 'NOT_STARTED',
    'Candidate refresh must NOT trigger allocation',
  );
  console.log('5. Verified NOT_STARTED before admin run and candidate refresh stays PENDING');

  // 6. Admin explicitly initiates allocation concurrently (3 parallel calls) -> only 1 INITIAL batch, zero overbooking
  const parallelRuns = await Promise.all([
    apiFetch<{
      lifecycleStatus: string;
      batchType: string;
      totalEligible: number;
      allocatedCount: number;
      unallocatedCount: number;
      assignments: Array<{
        applicationId: string;
        status: string;
        preferenceRankUsed: number | null;
        centre: { id: string; centreCode: string } | null;
      }>;
    }>(EXAM_API_URL, '/allocations/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-secret': ADMIN_SECRET },
      body: JSON.stringify({ examId }),
    }),
    apiFetch(EXAM_API_URL, '/allocations/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-secret': ADMIN_SECRET },
      body: JSON.stringify({ examId }),
    }),
    apiFetch(EXAM_API_URL, '/allocations/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-secret': ADMIN_SECRET },
      body: JSON.stringify({ examId }),
    }),
  ]);

  const result = parallelRuns.find((r) => !('idempotentReplay' in r.body && (r.body as { idempotentReplay?: boolean }).idempotentReplay))?.body ?? parallelRuns[0].body;
  assert(result.lifecycleStatus === 'COMPLETED', `Expected COMPLETED, got ${result.lifecycleStatus}`);
  assert(result.totalEligible === 4, `Expected 4 eligible, got ${result.totalEligible}`);
  assert(result.allocatedCount === 3, `Expected 3 allocated, got ${result.allocatedCount}`);
  assert(result.unallocatedCount === 1, `Expected 1 unallocated, got ${result.unallocatedCount}`);

  const findApp = (appId: string) =>
    result.assignments.find((a) => a.applicationId === appId)!;

  assert(findApp(candA.appId).centre?.id === c1.id, 'Candidate A must be in C1 (HYD rank 1)');
  assert(findApp(candB.appId).centre?.id === c2.id, 'Candidate B (PwBD+scribe) must be in C2 (RRD accessible)');
  assert(findApp(candC.appId).centre?.id === c3.id, 'Candidate C must fall back to C3 (WGL rank 3)');
  assert(findApp(candD.appId).status === 'UNALLOCATED', 'Candidate D must remain UNALLOCATED');

  const { body: afterInitLifecycle } = await apiFetch<{ batches: Array<{ id: string }> }>(
    EXAM_API_URL,
    `/allocations/lifecycle?examId=${examId}`,
    { headers: { 'x-admin-secret': ADMIN_SECRET } },
  );
  assert(
    afterInitLifecycle.batches.length === 1,
    `Expected exactly 1 INITIAL batch across concurrent runs, got ${afterInitLifecycle.batches.length}`,
  );
  console.log('6. Verified admin initial batch COMPLETED, 1 batch created across concurrent calls, and deterministic placements');

  // 7. Submit late Candidate E AFTER completion -> remains PENDING until admin decision
  const candE = await submitCandidate({
    label: 'E-post-complete',
    disabilityStatus: false,
    requiresScribe: false,
    prefs: [hyd.id, rrd.id, wgl.id],
  });
  await new Promise((r) => setTimeout(r, 2500));

  const { body: candEView } = await apiFetch<{ allocation: { status: string } }>(
    EXAM_API_URL,
    `/allocations/application/${candE.appId}`,
    { headers: { Authorization: `Bearer ${candE.token}` } },
  );
  assert(candEView.allocation.status === 'PENDING', 'Post-completion submission must remain PENDING');

  const { body: pendingAdminView } = await apiFetch<{
    pendingCandidates: Array<{ applicationId: string }>;
  }>(EXAM_API_URL, `/allocations/pending?examId=${examId}`, {
    headers: { 'x-admin-secret': ADMIN_SECRET },
  });
  assert(
    pendingAdminView.pendingCandidates.some((p) => p.applicationId === candE.appId),
    'Admin pending API must surface Candidate E',
  );
  console.log('7. Verified post-completion submission stays PENDING and surfaces to admin');

  // 8. Centre cancellation + targeted reallocation (without disturbing C2 or C3)
  const c4Replacement = await createCentre({
    centreName: `Hyderabad Replacement Centre ${tag}`,
    centreCode: `HYD-REPL-${tag.toUpperCase()}`,
    districtId: hyd.id,
    fullAddress: 'Ameerpet Replacement Wing, Hyderabad, Telangana',
    totalSeatCapacity: 1,
    accessibilityFacilities: {
      wheelchairAccess: true,
      groundFloorAvailable: true,
      scribeRoomSupport: false,
    },
  });

  const { body: cancelRes } = await apiFetch<{
    lifecycleStatus: string;
    affectedCount: number;
    affectedApplicationIds: string[];
  }>(EXAM_API_URL, `/allocations/centres/${c1.id}/cancel`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-admin-secret': ADMIN_SECRET },
    body: JSON.stringify({ examId, reason: 'Scenario 2 centre closure drill' }),
  });
  assert(cancelRes.lifecycleStatus === 'REALLOCATION_REQUIRED', 'Exam must become REALLOCATION_REQUIRED');
  assert(cancelRes.affectedCount === 1 && cancelRes.affectedApplicationIds[0] === candA.appId, 'Only Candidate A in C1 is affected');

  const { body: reallocRes } = await apiFetch<{
    lifecycleStatus: string;
    reallocatedCount: number;
    assignments: Array<{ applicationId: string; status: string; centre: { id: string } | null }>;
  }>(EXAM_API_URL, '/allocations/reallocate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-admin-secret': ADMIN_SECRET },
    body: JSON.stringify({ examId }),
  });
  assert(reallocRes.lifecycleStatus === 'COMPLETED', 'Expected COMPLETED after targeted reallocation');
  assert(reallocRes.reallocatedCount === 1, 'Expected 1 targeted reallocation');
  assert(
    reallocRes.assignments.find((a) => a.applicationId === candA.appId)?.centre?.id === c4Replacement.id,
    'Candidate A must be reallocated to C4 replacement centre',
  );
  assert(
    reallocRes.assignments.find((a) => a.applicationId === candB.appId)?.centre?.id === c2.id,
    'Candidate B in unaffected centre C2 must remain untouched',
  );
  assert(
    reallocRes.assignments.find((a) => a.applicationId === candE.appId)?.status === 'PENDING',
    'Targeted reallocation must leave pending Candidate E untouched',
  );

  const { body: histRes } = await apiFetch<{
    history: Array<{ action: string }>;
  }>(EXAM_API_URL, `/allocations/history?applicationId=${candA.appId}`, {
    headers: { 'x-admin-secret': ADMIN_SECRET },
  });
  assert(
    histRes.history.map((h) => h.action).join(',') ===
      'ALLOCATED,CANCELLED_FOR_REALLOCATION,REALLOCATED',
    'AllocationHistory must preserve complete assignment and cancellation trail',
  );
  console.log('8. Verified centre cancellation, targeted reallocation, unaffected isolation, and history audit trail');

  // 9. Verify candidate endpoint + ownership isolation
  const { body: candViewB } = await apiFetch<{
    allocation: { status: string; centre: { centreCode: string }; examDate: string; shift: string };
  }>(EXAM_API_URL, `/allocations/application/${candB.appId}`, {
    headers: { Authorization: `Bearer ${candB.token}` },
  });
  assert(candViewB.allocation.status === 'ALLOCATED', 'Candidate B sees ALLOCATED');
  assert(candViewB.allocation.centre.centreCode === c2.centreCode, 'Candidate B sees assigned centre code');
  assert(candViewB.allocation.examDate === '2026-08-23', 'Candidate B sees configured examDate');

  const forbiddenRes = await fetch(`${EXAM_API_URL}/allocations/application/${candA.appId}`, {
    headers: { Authorization: `Bearer ${candB.token}` },
  });
  assert(forbiddenRes.status === 403, `Expected 403 cross-candidate block, got ${forbiddenRes.status}`);
  console.log('9. Verified candidate JWT allocation visibility & cross-candidate 403 isolation');

  // Deactivate temporary Scenario 2 centres and close temporary recruitment so future runs do not pick them up
  for (const cid of [c1.id, c2.id, c3.id, c4Replacement.id]) {
    await apiFetch(EXAM_API_URL, `/centres/${cid}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'x-admin-secret': ADMIN_SECRET },
      body: JSON.stringify({ isActive: false }),
    });
  }
  await apiFetch(APP_API_URL, `/internal/recruitments/${examId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', 'x-admin-secret': ADMIN_SECRET },
    body: JSON.stringify({ status: 'CLOSED' }),
  });

  // Confirm candidate-facing GET /recruitments excludes Scenario 2 test recruitment
  const { body: publicRecs } = await apiFetch<{ recruitments: Array<{ id: string }> }>(
    APP_API_URL,
    '/recruitments',
  );
  assert(
    !publicRecs.recruitments.some((r) => r.id === examId),
    'Public GET /recruitments must exclude Scenario 2 test recruitment',
  );

  console.log('=== Scenario 2 PASSED ===');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
