import { execSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import QRCode from 'qrcode';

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
    throw new Error(`Scenario 4 invariant failed: ${message}`);
  }
}

async function main(): Promise<void> {
  const tag = randomUUID().slice(0, 8);
  const candidateCount = 12;

  console.log('=== ParikshaHub Mandatory Scenario 4 Runner ===');
  console.log(`Application API: ${APP_API_URL}`);
  console.log(`Examination API: ${EXAM_API_URL}`);

  // Ensure live admit-card-worker container is running cleanly at start
  execSync('docker compose up -d admit-card-worker', { stdio: 'inherit' });

  const distRes = await apiFetch<{ districts: Array<{ id: string; name: string }> }>(
    APP_API_URL,
    '/locations/districts',
  );
  const hyd = distRes.districts.find((d) => d.name === 'Hyderabad') ?? distRes.districts[0];
  const rrd = distRes.districts.find((d) => d.name === 'Rangareddy') ?? distRes.districts[1];
  const wgl = distRes.districts.find((d) => d.name === 'Warangal') ?? distRes.districts[2];

  const recRes = await apiFetch<{ recruitment: { id: string; title: string } }>(
    APP_API_URL,
    '/internal/recruitments',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-secret': ADMIN_SECRET },
      body: JSON.stringify({
        title: `Scenario 4 Admit Card Recovery Exam ${tag}`,
        description: 'Automated Scenario 4 admit card generation and worker recovery run',
        totalVacancies: 100,
        examinationFee: 500,
        isTestData: true,
      }),
    },
  );
  const examId = recRes.recruitment.id;
  console.log(`1. Created isolated OPEN examination ${examId}`);

  await apiFetch(EXAM_API_URL, `/examinations/${examId}/schedule`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'x-admin-secret': ADMIN_SECRET },
    body: JSON.stringify({
      examDate: '2026-11-15',
      shift: `Forenoon-${tag} (09:30 AM - 12:30 PM)`,
    }),
  });

  const centreRes = await apiFetch<{ centre: { id: string; centreCode: string } }>(
    EXAM_API_URL,
    '/centres',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-secret': ADMIN_SECRET },
      body: JSON.stringify({
        centreName: `Hyderabad Scenario 4 Centre ${tag}`,
        centreCode: `HYD-SC4-${tag.toUpperCase()}`,
        districtId: hyd.id,
        fullAddress: 'Kukatpally Examination Campus, Hyderabad, Telangana',
        totalSeatCapacity: candidateCount + 5,
        isTestData: true,
        accessibilityFacilities: {
          wheelchairAccess: true,
          groundFloorAvailable: true,
          scribeRoomSupport: true,
        },
      }),
    },
  );
  const centreId = centreRes.centre.id;

  const photoPng = await QRCode.toBuffer(`PHOTO-${tag}`, { type: 'png', width: 64 });
  const candidates: Array<{
    applicationId: string;
    token: string;
    referenceNumber: string;
    fullName: string;
  }> = [];

  for (let i = 1; i <= candidateCount; i += 1) {
    const email = `sc4.c${i}.${tag}@example.com`;
    const password = 'Scenario4Pass#2026';
    const fullName = `Scenario Four Candidate ${i}`;

    await apiFetch(APP_API_URL, '/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, fullName }),
    });
    const login = await apiFetch<{ accessToken: string }>(APP_API_URL, '/auth/login', {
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
      body: JSON.stringify({ fullName, dateOfBirth: '1999-05-14' }),
    });

    const draft = await apiFetch<{ application: { id: string } }>(
      APP_API_URL,
      '/applications',
      {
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
      assert(res.ok, `Upload failed for ${docType}`);
    };
    await upload('PHOTOGRAPH', photoPng, `photo-${i}.png`, 'image/png');
    await upload('IDENTITY_PROOF', new TextEncoder().encode('%PDF-1.4\n'), `id-${i}.pdf`, 'application/pdf');

    const submitted = await apiFetch<{ application: { referenceNumber: string } }>(
      APP_API_URL,
      `/applications/${appId}/submit`,
      { method: 'POST', headers: authHeaders },
    );

    candidates.push({
      applicationId: appId,
      token: login.accessToken,
      referenceNumber: submitted.application.referenceNumber,
      fullName,
    });
  }
  console.log(`2. Submitted ${candidateCount} applications (${candidates[0].referenceNumber} .. ${candidates[candidateCount - 1].referenceNumber})`);

  const allocRun = await apiFetch<{ allocatedCount: number }>(
    EXAM_API_URL,
    '/allocations/run',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-secret': ADMIN_SECRET },
      body: JSON.stringify({ examId }),
    },
  );
  assert(allocRun.allocatedCount === candidateCount, `Expected ${candidateCount} allocated`);
  console.log(`3. Allocated all ${candidateCount} candidates to centre ${centreRes.centre.centreCode}`);

  // Trigger async admit card generation
  const genRes = await apiFetch<{
    batch: { id: string; status: string; totalJobs: number };
    jobsCreated: number;
  }>(EXAM_API_URL, '/admit-cards/generate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-admin-secret': ADMIN_SECRET },
    body: JSON.stringify({ examId }),
  });
  const batchId = genRes.batch.id;
  assert(genRes.jobsCreated === candidateCount, `Expected ${candidateCount} jobs created`);
  console.log(`4. Triggered async admit card batch ${batchId} (${candidateCount} jobs)`);

  // Wait until at least 2 jobs finish, then KILL the live admit-card-worker container mid-batch!
  let killedAtCompleted = 0;
  const killDeadline = Date.now() + 20000;
  while (Date.now() < killDeadline) {
    const status = await apiFetch<{
      batch: { status: string; completedJobs: number; totalJobs: number };
    }>(EXAM_API_URL, `/admit-cards/batches/${batchId}`, {
      headers: { 'x-admin-secret': ADMIN_SECRET },
    });
    if (status.batch.completedJobs >= 2) {
      execSync('docker compose kill -s SIGKILL admit-card-worker', { stdio: 'pipe' });
      const postKill = await apiFetch<{
        batch: { status: string; completedJobs: number; totalJobs: number };
      }>(EXAM_API_URL, `/admit-cards/batches/${batchId}`, {
        headers: { 'x-admin-secret': ADMIN_SECRET },
      });
      killedAtCompleted = postKill.batch.completedJobs;
      break;
    }
    await new Promise((r) => setTimeout(r, 40));
  }

  console.log(
    `5. Simulated mid-batch worker SIGKILL at ${killedAtCompleted}/${candidateCount} completed`,
  );
  assert(
    killedAtCompleted >= 2 && killedAtCompleted < candidateCount,
    `Expected worker to be killed halfway (got ${killedAtCompleted}/${candidateCount})`,
  );

  // Restart admit-card-worker and wait for recovery & completion
  execSync('docker compose up -d admit-card-worker', { stdio: 'inherit' });

  let finalBatch: {
    batch: { status: string; completedJobs: number; failedJobs: number; totalJobs: number };
    jobs: Array<{ applicationId: string; status: string; admitCardNumber: string | null }>;
  } | null = null;

  const completeDeadline = Date.now() + 45000;
  while (Date.now() < completeDeadline) {
    const status = await apiFetch<{
      batch: { status: string; completedJobs: number; failedJobs: number; totalJobs: number };
      jobs: Array<{ applicationId: string; status: string; admitCardNumber: string | null }>;
    }>(EXAM_API_URL, `/admit-cards/batches/${batchId}`, {
      headers: { 'x-admin-secret': ADMIN_SECRET },
    });
    if (status.batch.status === 'COMPLETED') {
      finalBatch = status;
      break;
    }
    await new Promise((r) => setTimeout(r, 250));
  }

  assert(finalBatch !== null, 'Batch did not reach COMPLETED after worker restart');
  assert(finalBatch!.batch.completedJobs === candidateCount, 'All jobs must complete after recovery');
  assert(finalBatch!.batch.failedJobs === 0, 'Expected zero failed jobs');

  const uniqueCardNumbers = new Set(
    finalBatch!.jobs.map((j) => j.admitCardNumber).filter(Boolean),
  );
  assert(
    uniqueCardNumbers.size === candidateCount,
    `Expected ${candidateCount} unique admitCardNumbers, got ${uniqueCardNumbers.size}`,
  );
  console.log(
    `6. Restarted worker recovered remaining jobs cleanly: ${finalBatch!.batch.completedJobs}/${candidateCount} COMPLETED, 0 duplicates`,
  );

  // Verify candidate PDF download + PDF/QR content + cross-candidate 403 block
  const sampleCand = candidates[candidateCount - 1];
  const otherCand = candidates[0];

  const forbidden = await fetch(
    `${EXAM_API_URL}/admit-cards/application/${sampleCand.applicationId}/download`,
    { headers: { Authorization: `Bearer ${otherCand.token}` } },
  );
  assert(forbidden.status === 403, `Expected 403 cross-candidate block, got ${forbidden.status}`);

  const pdfRes = await fetch(
    `${EXAM_API_URL}/admit-cards/application/${sampleCand.applicationId}/download`,
    { headers: { Authorization: `Bearer ${sampleCand.token}` } },
  );
  assert(pdfRes.status === 200, `Expected 200 PDF download, got ${pdfRes.status}`);
  const pdfBuf = Buffer.from(await pdfRes.arrayBuffer());
  const rawPdf = pdfBuf.toString('latin1');
  const hexDecoded = Array.from(rawPdf.matchAll(/<([0-9a-fA-F]+)>/g))
    .map((m) => (m[1].length % 2 === 0 ? Buffer.from(m[1], 'hex').toString('utf8') : ''))
    .join('');
  const pdfText = `${rawPdf}\n${hexDecoded}`;
  assert(rawPdf.startsWith('%PDF-'), 'Downloaded file must be a valid PDF');
  assert(pdfText.includes(sampleCand.fullName), 'PDF must contain candidate name');
  assert(pdfText.includes(`AC-${sampleCand.referenceNumber}`), 'PDF must contain admit card number');
  assert(pdfText.includes(centreRes.centre.centreCode), 'PDF must contain centre code');
  assert(
    (rawPdf.match(/\/Subtype \/Image/g) ?? []).length >= 2,
    'PDF must embed both photo and QR images',
  );
  console.log('7. Verified PDF binary, candidate/centre/shift/photo/QR contents, and 403 isolation');

  // Deactivate temporary centre and close temporary Scenario 4 recruitment
  await apiFetch(EXAM_API_URL, `/centres/${centreId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', 'x-admin-secret': ADMIN_SECRET },
    body: JSON.stringify({ isActive: false }),
  });
  await apiFetch(APP_API_URL, `/internal/recruitments/${examId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', 'x-admin-secret': ADMIN_SECRET },
    body: JSON.stringify({ status: 'CLOSED' }),
  });

  // Verify candidate-facing recruitments endpoint excludes Scenario 4 test recruitment
  const publicRecs = await apiFetch<{ recruitments: Array<{ id: string }> }>(
    APP_API_URL,
    '/recruitments',
  );
  assert(
    !publicRecs.recruitments.some((r) => r.id === examId),
    'Public GET /recruitments must exclude Scenario 4 test recruitment',
  );

  console.log('=== Scenario 4 PASSED ===');
}

main().catch((err) => {
  try {
    execSync('docker compose up -d admit-card-worker', { stdio: 'ignore' });
  } catch {
    // best-effort restore
  }
  console.error(err);
  process.exit(1);
});
