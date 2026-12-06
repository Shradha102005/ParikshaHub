import { execSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import QRCode from 'qrcode';
import { runScanningHubSimulation } from './lib/scanning-hub-simulator.js';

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
    throw new Error(`Scenario 7 invariant failed: ${message}`);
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
  console.log('=== ParikshaHub Mandatory Scenario 7 Runner ===');
  console.log(`Application: ${APP_API_URL} | Examination: ${EXAM_API_URL} | Evaluation: ${EVAL_API_URL}`);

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
        title: `Scenario 7 Scanning Hub Exam ${tag}`,
        description: 'Automated Scenario 7 resumable scanning and duplicate protection run',
        totalVacancies: 50,
        examinationFee: 500,
        isTestData: true,
      }),
    },
  );
  const examId = recRes.recruitment.id;

  const shiftCode = `SHIFT-1-${tag.toUpperCase()}`;
  await apiFetch(EXAM_API_URL, `/examinations/${examId}/schedule`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'x-admin-secret': ADMIN_SECRET },
    body: JSON.stringify({ examDate: '2026-12-10', shift: shiftCode }),
  });

  const centreRes = await apiFetch<{ centre: { id: string; centreCode: string } }>(
    EXAM_API_URL,
    '/centres',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-secret': ADMIN_SECRET },
      body: JSON.stringify({
        centreName: `Hyderabad Scenario 7 Centre ${tag}`,
        centreCode: `HYD-SC7-${tag.toUpperCase()}`,
        districtId: hyd.id,
        fullAddress: 'Kukatpally Scan Centre, Hyderabad',
        totalSeatCapacity: 20,
        isTestData: true,
      }),
    },
  );
  const centreId = centreRes.centre.id;

  try {
    const photoPng = await QRCode.toBuffer(`SC7-PHOTO-${tag}`, { type: 'png', width: 64 });
  const candidates: Array<{ applicationId: string; referenceNumber: string; token: string }> = [];

  for (let i = 1; i <= 3; i += 1) {
    const email = `sc7.c${i}.${tag}@example.com`;
    const password = 'Scenario7Pass#2026';
    await apiFetch(APP_API_URL, '/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, fullName: `Sc7 Candidate ${i}` }),
    });
    const login = await apiFetch<{ accessToken: string }>(APP_API_URL, '/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${login.accessToken}` };

    await apiFetch(APP_API_URL, '/candidates/me', {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ fullName: `Sc7 Candidate ${i}`, dateOfBirth: '1999-02-10' }),
    });
    const draft = await apiFetch<{ application: { id: string } }>(APP_API_URL, '/applications', {
      method: 'POST',
      headers,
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
    candidates.push({
      applicationId: appId,
      referenceNumber: sub.application.referenceNumber,
      token: login.accessToken,
    });
  }

  await apiFetch(EXAM_API_URL, '/allocations/run', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-admin-secret': ADMIN_SECRET },
    body: JSON.stringify({ examId, syncFromApplicationService: true }),
  });
  console.log(`1. Submitted and allocated ${candidates.length} candidates on exam ${examId} (${shiftCode})`);

  // 2. Register hub and create scanning batch using issued Hub API Key
  const hubCode = `HUB-HYD-SC7-${tag.toUpperCase()}`;
  const hubRes = await apiFetch<{ hub: { id: string }; apiKey: string | null }>(
    EVAL_API_URL,
    '/scanning/hubs',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-secret': ADMIN_SECRET },
      body: JSON.stringify({ hubCode, hubName: `Hyderabad Hub ${tag}`, districtName: 'Hyderabad' }),
    },
  );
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

  const idempotencyKey = `sc7-batch-${tag}`;
  const batchCreate = await apiFetch<{ batch: { id: string }; duplicateBatch: boolean }>(
    EVAL_API_URL,
    '/scanning/batches',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: hubAuthHeader },
      body: JSON.stringify({
        hubCode,
        examId,
        shiftCode,
        idempotencyKey,
        expectedSheetCount: 3,
        isTestData: true,
      }),
    },
  );
  const batchId = batchCreate.batch.id;
  assert(batchCreate.duplicateBatch === false, 'Initial batch creation must not be marked duplicate');

  // Upload sheet 1 + chunk 0 of sheet 2, then interrupt
  const scan1 = makeScanPng(build150Responses({ 1: 'B' }));
  const scan2 = makeScanPng(build150Responses({ 2: 'C' }));
  const scan3 = makeScanPng(build150Responses({ 3: 'D' }));

  const uploadWholeSheet = async (clientSheetId: string, seq: number, refNo: string, scan: { buf: Buffer; sha256: string }) => {
    const fd = new FormData();
    fd.set('file', new Blob([new Uint8Array(scan.buf)], { type: 'image/png' }), `${clientSheetId}.png`);
    fd.set('clientSheetId', clientSheetId);
    fd.set('sheetSequence', String(seq));
    fd.set('referenceNumber', refNo);
    fd.set('expectedSha256', scan.sha256);
    return apiFetch<{ duplicateSheet: boolean; resumedSkipped: boolean }>(
      EVAL_API_URL,
      `/scanning/batches/${batchId}/sheets`,
      { method: 'POST', headers: { Authorization: hubAuthHeader }, body: fd },
    );
  };

  await uploadWholeSheet('SC7-S1', 1, candidates[0].referenceNumber, scan1);

  const half = Math.floor(scan2.buf.length / 2);
  const s2Chunk0 = scan2.buf.subarray(0, half);
  const s2Chunk1 = scan2.buf.subarray(half);

  const init2 = await apiFetch<{ sheet: { id: string }; missingChunkIndices: number[] }>(
    EVAL_API_URL,
    `/scanning/batches/${batchId}/sheets/chunked/init`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: hubAuthHeader },
      body: JSON.stringify({
        clientSheetId: 'SC7-S2',
        sheetSequence: 2,
        referenceNumber: candidates[1].referenceNumber,
        fileName: 'sc7-s2.png',
        fileSize: scan2.buf.length,
        expectedSha256: scan2.sha256,
        totalChunks: 2,
      }),
    },
  );
  const fdChunk0 = new FormData();
  fdChunk0.set('file', new Blob([new Uint8Array(s2Chunk0)]), 'c0.part');
  await apiFetch(EVAL_API_URL, `/scanning/sheets/${init2.sheet.id}/chunks/0`, {
    method: 'PUT',
    headers: { Authorization: hubAuthHeader },
    body: fdChunk0,
  });
  console.log('2. Simulated network interruption after Sheet 1 + Chunk 0 of Sheet 2');

  // 3. Reconnect & resume without re-uploading completed files/chunks
  const resumeBatch = await apiFetch<{
    batch: { id: string };
    duplicateBatch: boolean;
    uploadedSequences: number[];
    missingSequences: number[];
  }>(EVAL_API_URL, '/scanning/batches', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: hubAuthHeader },
    body: JSON.stringify({
      hubCode,
      examId,
      shiftCode,
      idempotencyKey,
      expectedSheetCount: 3,
      isTestData: true,
    }),
  });
  assert(resumeBatch.batch.id === batchId, 'Resumed batch must preserve original batch ID');
  assert(resumeBatch.duplicateBatch === true, 'Resume call must report existing batch state');
  assert(
    resumeBatch.uploadedSequences.length === 1 && resumeBatch.uploadedSequences[0] === 1,
    'Uploaded sequences must report [1]',
  );

  const dupS1 = await uploadWholeSheet('SC7-S1', 1, candidates[0].referenceNumber, scan1);
  assert(dupS1.resumedSkipped === true, 'Re-uploading completed Sheet 1 must skip transfer');

  const resume2 = await apiFetch<{ missingChunkIndices: number[] }>(
    EVAL_API_URL,
    `/scanning/batches/${batchId}/sheets/chunked/init`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: hubAuthHeader },
      body: JSON.stringify({
        clientSheetId: 'SC7-S2',
        sheetSequence: 2,
        referenceNumber: candidates[1].referenceNumber,
        fileName: 'sc7-s2.png',
        fileSize: scan2.buf.length,
        expectedSha256: scan2.sha256,
        totalChunks: 2,
      }),
    },
  );
  assert(
    resume2.missingChunkIndices.length === 1 && resume2.missingChunkIndices[0] === 1,
    'Chunked resume must identify missing chunk [1] only',
  );

  const fdChunk1 = new FormData();
  fdChunk1.set('file', new Blob([new Uint8Array(s2Chunk1)]), 'c1.part');
  await apiFetch(EVAL_API_URL, `/scanning/sheets/${init2.sheet.id}/chunks/1`, {
    method: 'PUT',
    headers: { Authorization: hubAuthHeader },
    body: fdChunk1,
  });
  await apiFetch(EVAL_API_URL, `/scanning/sheets/${init2.sheet.id}/chunked/commit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: hubAuthHeader },
    body: JSON.stringify({}),
  });
  await uploadWholeSheet('SC7-S3', 3, candidates[2].referenceNumber, scan3);
  console.log('3. Resumed interrupted upload: skipped Sheet 1 + Chunk 0, uploaded Chunk 1 & Sheet 3');

  // 4. Complete batch + verify duplicate completion protection
  const comp1 = await apiFetch<{
    duplicateCompletion: boolean;
    answerSheetsCreated: number;
  }>(EVAL_API_URL, `/scanning/batches/${batchId}/complete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: hubAuthHeader },
    body: JSON.stringify({}),
  });
  assert(comp1.answerSheetsCreated === 3, `Expected 3 ingested answer sheets, got ${comp1.answerSheetsCreated}`);

  const compDup = await apiFetch<{
    duplicateCompletion: boolean;
    answerSheetsCreated: number;
  }>(EVAL_API_URL, `/scanning/batches/${batchId}/complete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: hubAuthHeader },
    body: JSON.stringify({}),
  });
  assert(compDup.duplicateCompletion === true, 'Repeated complete must be flagged as duplicateCompletion');
  assert(compDup.answerSheetsCreated === 0, 'Duplicate completion must create 0 extra answer sheets');

  // 5. Publish Provisional Key v1 and confirm evaluation handoff via live scoring-worker
  const keyRes = await apiFetch<{ scoringBatchId: string; jobsQueued: number }>(
    EVAL_API_URL,
    '/answer-keys/provisional',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-secret': ADMIN_SECRET },
      body: JSON.stringify({
        examId,
        changeSummary: 'Scenario 7 Provisional Key v1',
        papers: [{ shiftCode, totalQuestions: 150, questions: build150Questions() }],
      }),
    },
  );
  assert(keyRes.jobsQueued === 3, `Expected 3 scoring jobs queued after handoff, got ${keyRes.jobsQueued}`);

  const finishedBatch = await pollUntil(
    () =>
      apiFetch<{ batch: { status: string; completedJobs: number } }>(
        EVAL_API_URL,
        `/scoring/batches/${keyRes.scoringBatchId}`,
        { headers: { 'x-admin-secret': ADMIN_SECRET } },
      ),
    (res) => res.batch.status === 'COMPLETED' && res.batch.completedJobs === 3,
  );
  assert(finishedBatch.batch.completedJobs === 3, 'Live scoring-worker must complete 3/3 jobs');
  console.log('4. Verified duplicate batch protection and live scanning -> evaluation scoring handoff (3/3 COMPLETED)');

  // 5. Run Scanning Hub Simulator (mixed failures: interrupted chunk, poor-network retries, duplicate batch, unreadable OMR)
  const extraCandidates: Array<{ applicationId: string; referenceNumber: string }> = [];
  for (let i = 4; i <= 5; i += 1) {
    const email = `sc7.c${i}.${tag}@example.com`;
    const password = 'Scenario7Pass#2026';
    await apiFetch(APP_API_URL, '/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, fullName: `Sc7 Candidate ${i}` }),
    });
    const login = await apiFetch<{ accessToken: string }>(APP_API_URL, '/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${login.accessToken}` };
    await apiFetch(APP_API_URL, '/candidates/me', {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ fullName: `Sc7 Candidate ${i}`, dateOfBirth: '1999-02-10' }),
    });
    const draft = await apiFetch<{ application: { id: string } }>(APP_API_URL, '/applications', {
      method: 'POST',
      headers,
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
    for (const [docType, name] of [
      ['PHOTOGRAPH', 'photo.png'],
      ['IDENTITY_PROOF', 'id.png'],
    ] as const) {
      const fd = new FormData();
      fd.set('documentType', docType);
      fd.set('file', new Blob([new Uint8Array(photoPng)], { type: 'image/png' }), name);
      await apiFetch(APP_API_URL, `/applications/${appId}/documents`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${login.accessToken}` },
        body: fd,
      });
    }
    const sub = await apiFetch<{ application: { referenceNumber: string } }>(
      APP_API_URL,
      `/applications/${appId}/submit`,
      { method: 'POST', headers: { Authorization: `Bearer ${login.accessToken}` } },
    );
    extraCandidates.push({ applicationId: appId, referenceNumber: sub.application.referenceNumber });
  }

  await apiFetch(EXAM_API_URL, '/allocations/run', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-admin-secret': ADMIN_SECRET },
    body: JSON.stringify({ examId, syncFromApplicationService: true }),
  });

  const simReport = await runScanningHubSimulation({
    baseUrl: EVAL_API_URL,
    hubCode,
    hubApiKey,
    examId,
    shiftCode,
    candidates: extraCandidates,
    batches: 1,
    sheetsPerBatch: 2,
    chunkSizeBytes: 12000,
    interruptAfterChunk: 1,
    deterministicFailures: 2,
    failureMode: 'mixed',
    maxRetries: 3,
    baseBackoffMs: 25,
    duplicateBatchCount: 1,
    unreadableSheets: 1,
    seed: 20261207,
    isTestData: true,
  });

  assert(simReport.interruptedResumedCount === 1, 'Expected 1 interrupted chunked upload resumed');
  assert(simReport.totalRetriesPerformed === 2, `Expected 2 transient retries, got ${simReport.totalRetriesPerformed}`);
  assert(simReport.duplicateBatchesBlocked >= 2, 'Expected duplicate batch create & completion blocked');
  assert(simReport.backendCounts.ingestedSheets === 1, 'Expected 1 readable raster OMR sheet ingested');
  assert(simReport.backendCounts.manualReviewSheets === 1, 'Expected 1 unreadable OMR sheet in MANUAL_REVIEW_REQUIRED');

  const reviewSheetsRes = await apiFetch<{
    sheets: Array<{ referenceNumber: string; ingestionStatus: string }>;
  }>(
    EVAL_API_URL,
    `/scanning/sheets?examId=${encodeURIComponent(examId)}&ingestionStatus=MANUAL_REVIEW_REQUIRED`,
    { headers: { 'x-admin-secret': ADMIN_SECRET } },
  );
  assert(
    reviewSheetsRes.sheets.length === 1 &&
      reviewSheetsRes.sheets[0]!.referenceNumber === extraCandidates[1]!.referenceNumber,
    'Backend must persist unreadable simulator sheet under MANUAL_REVIEW_REQUIRED',
  );

  // Trigger scoring on the newly ingested readable OMR sheet while manual-review sheet waits
  const scoreRes2 = await apiFetch<{ batch: { id: string } }>(EVAL_API_URL, '/scoring/trigger', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-admin-secret': ADMIN_SECRET },
    body: JSON.stringify({ examId }),
  });
  await pollUntil(
    () =>
      apiFetch<{ batch: { status: string; completedJobs: number } }>(
        EVAL_API_URL,
        `/scoring/batches/${scoreRes2.batch.id}`,
        { headers: { 'x-admin-secret': ADMIN_SECRET } },
      ),
    (res) => res.batch.status === 'COMPLETED' && res.batch.completedJobs >= 1,
  );
  console.log(
    `5. Verified Scanning Hub Simulator mixed failures on live backend (retries=${simReport.totalRetriesPerformed}, interruptedResumed=${simReport.interruptedResumedCount}, ingested=${simReport.backendCounts.ingestedSheets}, manualReview=${simReport.backendCounts.manualReviewSheets}, duplicateBlocked=${simReport.duplicateBatchesBlocked})`,
  );

    const publicRecs = await apiFetch<{ recruitments: Array<{ id: string }> }>(
      APP_API_URL,
      '/recruitments',
    );
    assert(!publicRecs.recruitments.some((r) => r.id === examId), 'Scenario 7 recruitment hidden from public list');

    console.log('=== Scenario 7 PASSED ===');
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
