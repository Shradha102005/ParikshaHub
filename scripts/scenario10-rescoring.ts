import { execSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import QRCode from 'qrcode';

const APP_API_URL = process.env.APPLICATION_SERVICE_URL ?? 'http://localhost:3001';
const EXAM_API_URL = process.env.EXAMINATION_SERVICE_URL ?? 'http://localhost:3002';
const EVAL_API_URL = process.env.EVALUATION_SERVICE_URL ?? 'http://localhost:3003';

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
    // ignore
  }
  return 'change_me_payment_admin_secret';
}

const ADMIN_SECRET = loadAdminSecret();
const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function makeScanPng(responses: Record<string, string>) {
  const buf = Buffer.concat([
    PNG_HEADER,
    Buffer.from(`PARIKSHA_OMR_V1:${JSON.stringify({ responses })}`, 'utf8'),
  ]);
  const sha256 = createHash('sha256').update(buf).digest('hex');
  return { buf, sha256 };
}

function build150Questions() {
  return Array.from({ length: 150 }, (_, idx) => ({
    questionNumber: idx + 1,
    correctOptions: ['A'],
    isDropped: false,
  }));
}

function build150Responses(overrides: Record<number, string> = {}): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 1; i <= 150; i += 1) out[String(i)] = overrides[i] ?? 'A';
  return out;
}

async function apiFetch<T>(
  baseUrl: string,
  urlPath: string,
  options: RequestInit = {},
): Promise<T> {
  const res = await fetch(`${baseUrl}${urlPath}`, options);
  const text = await res.text();
  const body = text ? (JSON.parse(text) as T) : ({} as T);
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} on ${baseUrl}${urlPath}: ${JSON.stringify(body)}`);
  }
  return body;
}

function assert(condition: unknown, message: string): void {
  if (!condition) {
    throw new Error(`Scenario 10 invariant failed: ${message}`);
  }
}

async function pollUntil<T>(
  fn: () => Promise<T>,
  predicate: (v: T) => boolean,
  timeoutMs = 30000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (predicate(val)) return val;
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

async function main(): Promise<void> {
  const tag = randomUUID().slice(0, 8);
  console.log('=== ParikshaHub Mandatory Scenario 10 Runner ===');

  execSync('docker compose up -d scoring-worker', { stdio: 'inherit' });

  const distRes = await apiFetch<{ districts: Array<{ id: string; name: string }> }>(
    APP_API_URL,
    '/locations/districts',
  );
  const hyd = distRes.districts.find((d) => d.name === 'Hyderabad') ?? distRes.districts[0];
  const rrd = distRes.districts.find((d) => d.name === 'Rangareddy') ?? distRes.districts[1];
  const wgl = distRes.districts.find((d) => d.name === 'Warangal') ?? distRes.districts[2];

  const recRes = await apiFetch<{ recruitment: { id: string } }>(
    APP_API_URL,
    '/internal/recruitments',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-secret': ADMIN_SECRET },
      body: JSON.stringify({
        title: `Scenario 10 Re-Scoring Exam ${tag}`,
        description: 'Automated Scenario 10 answer key revision and cross-shift re-scoring',
        totalVacancies: 50,
        examinationFee: 500,
        isTestData: true,
      }),
    },
  );
  const examId = recRes.recruitment.id;

  const centreRes = await apiFetch<{ centre: { id: string } }>(
    EXAM_API_URL,
    '/centres',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-secret': ADMIN_SECRET },
      body: JSON.stringify({
        centreName: `Hyderabad Scenario 10 Centre ${tag}`,
        centreCode: `HYD-SC10-${tag.toUpperCase()}`,
        districtId: hyd.id,
        fullAddress: 'Secunderabad Campus, Hyderabad',
        totalSeatCapacity: 20,
        isTestData: true,
      }),
    },
  );
  const centreId = centreRes.centre.id;
  try {
    const photoPng = await QRCode.toBuffer(`SC10-PHOTO-${tag}`, { type: 'png', width: 64 });

  const registerAndSubmit = async (label: string) => {
    const email = `sc10.${label}.${tag}@example.com`;
    const password = 'Scenario10Pass#2026';
    await apiFetch(APP_API_URL, '/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, fullName: `Sc10 ${label}` }),
    });
    const login = await apiFetch<{ accessToken: string }>(APP_API_URL, '/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    const authHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${login.accessToken}` };
    await apiFetch(APP_API_URL, '/candidates/me', {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ fullName: `Sc10 ${label}`, dateOfBirth: '1998-09-12' }),
    });
    const draft = await apiFetch<{ application: { id: string } }>(APP_API_URL, '/applications', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        recruitmentId: examId,
        districtPreferences: [
          { districtId: hyd.id, preferenceRank: 1 },
          { districtId: rrd.id, preferenceRank: 2 },
          { districtId: wgl.id, preferenceRank: 3 },
        ],
      }),
    });
    const appId = draft.application.id;
    const up = async (docType: string, name: string) => {
      const fd = new FormData();
      fd.set('documentType', docType);
      fd.set('file', new Blob([new Uint8Array(photoPng)], { type: 'image/png' }), name);
      await apiFetch(APP_API_URL, `/applications/${appId}/documents`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${login.accessToken}` },
        body: fd,
      });
    };
    await up('PHOTOGRAPH', 'photo.png');
    await up('IDENTITY_PROOF', 'id.png');
    const sub = await apiFetch<{ application: { referenceNumber: string } }>(
      APP_API_URL,
      `/applications/${appId}/submit`,
      { method: 'POST', headers: { Authorization: `Bearer ${login.accessToken}` } },
    );
    return {
      applicationId: appId,
      referenceNumber: sub.application.referenceNumber,
      token: login.accessToken,
    };
  };

  // Allocate S1 & S2 on the same exam
  const shift1 = `SHIFT-MORNING-${tag.toUpperCase()}`;
  const shift2 = `SHIFT-EVENING-${tag.toUpperCase()}`;

  const s1c1 = await registerAndSubmit('s1c1');
  const s1c2 = await registerAndSubmit('s1c2');
  await apiFetch(EXAM_API_URL, '/allocations/run', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-admin-secret': ADMIN_SECRET },
    body: JSON.stringify({ examId, syncFromApplicationService: true, examDate: '2026-12-14', shift: shift1 }),
  });

  const s2c1 = await registerAndSubmit('s2c1');
  const s2c2 = await registerAndSubmit('s2c2');
  await apiFetch(EXAM_API_URL, '/allocations/run', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-admin-secret': ADMIN_SECRET },
    body: JSON.stringify({ examId, syncFromApplicationService: true, examDate: '2026-12-15', shift: shift2 }),
  });
  console.log(`1. Allocated 4 candidates across 2 shifts (${shift1}, ${shift2})`);

  // Publish Provisional Key v1 across both shifts
  await apiFetch(EVAL_API_URL, '/answer-keys/provisional', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-admin-secret': ADMIN_SECRET },
    body: JSON.stringify({
      examId,
      changeSummary: 'Scenario 10 Provisional Key v1',
      papers: [
        { shiftCode: shift1, totalQuestions: 150, questions: build150Questions() },
        { shiftCode: shift2, totalQuestions: 150, questions: build150Questions() },
      ],
    }),
  });

  const hubCode = `HUB-SC10-${tag.toUpperCase()}`;
  const hubRes = await apiFetch<{ apiKey: string | null }>(EVAL_API_URL, '/scanning/hubs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-admin-secret': ADMIN_SECRET },
    body: JSON.stringify({ hubCode, hubName: `Hub Scenario 10 ${tag}` }),
  });
  const hubApiKey =
    hubRes.apiKey ??
    (
      await apiFetch<{ apiKey: string }>(EVAL_API_URL, `/scanning/hubs/${hubCode}/rotate-key`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-admin-secret': ADMIN_SECRET },
        body: JSON.stringify({}),
      })
    ).apiKey;
  const hubAuthHeader = `Hub ${hubApiKey}`;

  const ingestShift = async (
    shiftCode: string,
    items: Array<{ clientSheetId: string; refNo: string; resp: Record<string, string> }>,
  ) => {
    const bRes = await apiFetch<{ batch: { id: string } }>(EVAL_API_URL, '/scanning/batches', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: hubAuthHeader },
      body: JSON.stringify({
        hubCode,
        examId,
        shiftCode,
        idempotencyKey: `sc10-${shiftCode}-${tag}`,
        expectedSheetCount: items.length,
        isTestData: true,
      }),
    });
    for (let i = 0; i < items.length; i += 1) {
      const scan = makeScanPng(items[i].resp);
      const fd = new FormData();
      fd.set('file', new Blob([new Uint8Array(scan.buf)], { type: 'image/png' }), `${items[i].clientSheetId}.png`);
      fd.set('clientSheetId', items[i].clientSheetId);
      fd.set('sheetSequence', String(i + 1));
      fd.set('referenceNumber', items[i].refNo);
      fd.set('expectedSha256', scan.sha256);
      await apiFetch(EVAL_API_URL, `/scanning/batches/${bRes.batch.id}/sheets`, {
        method: 'POST',
        headers: { Authorization: hubAuthHeader },
        body: fd,
      });
    }
    return apiFetch<{ scoringJobsQueued: number }>(
      EVAL_API_URL,
      `/scanning/batches/${bRes.batch.id}/complete`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: hubAuthHeader },
        body: JSON.stringify({}),
      },
    );
  };

  await ingestShift(shift1, [
    { clientSheetId: 'S1-1', refNo: s1c1.referenceNumber, resp: build150Responses({ 5: 'C', 12: '' }) },
    { clientSheetId: 'S1-2', refNo: s1c2.referenceNumber, resp: build150Responses({ 1: 'B', 2: 'B', 3: 'B', 12: 'B' }) },
  ]);
  await ingestShift(shift2, [
    { clientSheetId: 'S2-1', refNo: s2c1.referenceNumber, resp: build150Responses({ 8: 'D', 20: 'C' }) },
    { clientSheetId: 'S2-2', refNo: s2c2.referenceNumber, resp: build150Responses({ 1: 'B', 2: 'C', 8: 'B', 20: '' }) },
  ]);

  const v1Overview = await pollUntil(
    () =>
      apiFetch<{
        results: Array<{
          applicationId: string;
          rawMarks: number;
          normalisedMarks: number;
          answerKeyVersion: number;
        }>;
      }>(EVAL_API_URL, `/results/exams/${examId}/admin`, {
        headers: { 'x-admin-secret': ADMIN_SECRET },
      }),
    (ov) => ov.results.length === 4 && ov.results.every((r) => r.answerKeyVersion === 1),
  );
  const v1ByApp = new Map(v1Overview.results.map((r) => [r.applicationId, r]));
  console.log(
    `2. Scored all 4 sheets on Key v1 (${shift1}: ${v1ByApp.get(s1c1.applicationId)?.rawMarks}, ${v1ByApp.get(s1c2.applicationId)?.rawMarks}; ${shift2}: ${v1ByApp.get(s2c1.applicationId)?.rawMarks}, ${v1ByApp.get(s2c2.applicationId)?.rawMarks})`,
  );

  // Publish Revised Key v2 affecting BOTH shifts (multi-correct + dropped)
  const reviseRes = await apiFetch<{
    previousVersionNumber: number;
    affectedSheetCount: number;
    rescoringBatch: { id: string; totalJobs: number };
  }>(EVAL_API_URL, `/answer-keys/exams/${examId}/revise`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-admin-secret': ADMIN_SECRET },
    body: JSON.stringify({
      changeSummary: 'S1 Q5 multi-correct [A,C], S1 Q12 dropped; S2 Q8 -> D, S2 Q20 dropped',
      papers: [
        {
          shiftCode: shift1,
          totalQuestions: 150,
          questions: [
            { questionNumber: 5, correctOptions: ['A', 'C'], changeReason: 'C accepted as alternate' },
            { questionNumber: 12, correctOptions: ['A'], isDropped: true, changeReason: 'S1 Q12 dropped (+1)' },
          ],
        },
        {
          shiftCode: shift2,
          totalQuestions: 150,
          questions: [
            { questionNumber: 8, correctOptions: ['D'], changeReason: 'S2 Q8 updated to D' },
            { questionNumber: 20, correctOptions: ['A'], isDropped: true, changeReason: 'S2 Q20 dropped (+1)' },
          ],
        },
      ],
      autoTriggerRescoring: true,
    }),
  });
  assert(reviseRes.previousVersionNumber === 1, 'Previous version must be v1');
  assert(reviseRes.affectedSheetCount === 4, `All 4 sheets affected, got ${reviseRes.affectedSheetCount}`);
  assert(reviseRes.rescoringBatch.totalJobs === 4, 'Rescoring batch must cover all 4 sheets across both shifts');

  const v2Overview = await pollUntil(
    () =>
      apiFetch<{
        readiness: { ready: boolean };
        normalisationRun: { normalisationVersion: number; answerKeyVersion: number } | null;
        results: Array<{
          applicationId: string;
          rawMarks: number;
          normalisedMarks: number;
          previousRawMarks: number | null;
          previousNormalisedMarks: number | null;
          answerKeyVersion: number;
          revisionDeltaReason: string | null;
        }>;
      }>(EVAL_API_URL, `/results/exams/${examId}/admin`, {
        headers: { 'x-admin-secret': ADMIN_SECRET },
      }),
    (ov) =>
      ov.readiness.ready &&
      ov.results.length === 4 &&
      ov.results.every((r) => r.answerKeyVersion === 2),
  );

  // Publish v2 results and verify candidate view + audit explanation + 403 privacy
  await apiFetch(EVAL_API_URL, `/results/exams/${examId}/publish`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-admin-secret': ADMIN_SECRET },
    body: JSON.stringify({}),
  });

  const s1c1View = await apiFetch<{
    published: boolean;
    result: {
      rawMarks: number;
      normalisedMarks: number;
      previousRawMarks: number;
      marksChanged: boolean;
      answerKeyVersion: number;
      normalisationVersion: number;
      revisionDeltaReason: string;
    };
  }>(EVAL_API_URL, `/results/application/${s1c1.applicationId}`, {
    headers: { Authorization: `Bearer ${s1c1.token}` },
  });
  assert(s1c1View.published === true, 'Published v2 result visible to S1 candidate');
  assert(s1c1View.result.answerKeyVersion === 2, 'Result uses Key v2');
  assert(s1c1View.result.rawMarks === 150, `Expected S1C1 rawMarks 150 after v2, got ${s1c1View.result.rawMarks}`);
  assert(s1c1View.result.previousRawMarks === 147.75, 'Previous rawMarks preserved accurately');
  assert(s1c1View.result.revisionDeltaReason.includes('Q5'), 'Explanation includes Q5');
  assert(s1c1View.result.revisionDeltaReason.includes('Q12'), 'Explanation includes Q12');

  const s2c1View = await apiFetch<{
    result: { rawMarks: number; previousRawMarks: number; revisionDeltaReason: string; answerKeyVersion: number };
  }>(EVAL_API_URL, `/results/application/${s2c1.applicationId}`, {
    headers: { Authorization: `Bearer ${s2c1.token}` },
  });
  assert(s2c1View.result.answerKeyVersion === 2, 'Shift 2 candidate also on Key v2');
  assert(s2c1View.result.rawMarks > s2c1View.result.previousRawMarks, 'Shift 2 candidate raw marks increased');

  const forbidden = await fetch(`${EVAL_API_URL}/results/application/${s1c1.applicationId}`, {
    headers: { Authorization: `Bearer ${s2c1.token}` },
  });
  assert(forbidden.status === 403, `Expected 403 privacy guard, got ${forbidden.status}`);
    console.log(
      `3. Re-scored all 4 sheets across both shifts to v2 (Norm v${v2Overview.normalisationRun?.normalisationVersion}), published results, and verified revision explanations`,
    );

    console.log('=== Scenario 10 PASSED ===');
  } finally {
    await apiFetch(EXAM_API_URL, `/centres/${centreId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'x-admin-secret': ADMIN_SECRET },
      body: JSON.stringify({ isActive: false }),
    }).catch(() => undefined);
    await apiFetch(APP_API_URL, `/internal/recruitments/${examId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'x-admin-secret': ADMIN_SECRET },
      body: JSON.stringify({ status: 'CLOSED' }),
    }).catch(() => undefined);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
