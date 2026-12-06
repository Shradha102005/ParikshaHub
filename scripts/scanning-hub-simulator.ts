import { randomUUID } from 'node:crypto';
import QRCode from 'qrcode';
import {
  runScanningHubSimulation,
  type NetworkFailureMode,
} from './lib/scanning-hub-simulator.js';

function getArg(name: string, fallback?: string): string | undefined {
  const prefix = `--${name}=`;
  const eqArg = process.argv.find((a) => a.startsWith(prefix));
  if (eqArg) return eqArg.slice(prefix.length);
  const idx = process.argv.indexOf(`--${name}`);
  if (idx >= 0 && process.argv[idx + 1] && !process.argv[idx + 1]!.startsWith('--')) {
    return process.argv[idx + 1];
  }
  return fallback;
}

function hasFlag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

function numArg(name: string, fallback: number): number {
  const raw = getArg(name);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

function printHelp() {
  console.log(`ParikshaHub District Scanning Hub Simulator CLI

Usage:
  npm run simulate:scanning -- [options]

External Hub Options (HTTP API only):
  --base-url <url>               Evaluation API base URL (default: http://localhost:3003)
  --hub-code <code>              Scanning hub code (e.g. HUB-HYD-01)
  --hub-api-key <key>            Hub API key (never logged or written to output)
  --exam-id <uuid>               Target exam / recruitment ID
  --shift-code <code>            Shift code (default: SHIFT-1)
  --references <r1,r2,...>       Comma-separated candidate reference numbers

Self-Contained Demo Mode:
  --demo                         Provisions isolated test exam, allocated candidates & hub key automatically
  --mixed                        Shortcut preset: 1 interrupted chunk, 2 network retries, 1 duplicate batch, 1 unreadable sheet

Batch & Failure-Injection Options:
  --batches <n>                  Number of scanning batches (default: 1)
  --sheets <n>                   Sheets per batch (default: 3 or candidate count)
  --chunk-size <bytes>           Chunk byte threshold/size (default: 32768)
  --interrupt-after-chunk <n>    Interrupt chunked upload after N chunks then resume (default: disabled; 1 in --mixed)
  --latency-ms <ms>              Artificial per-request network latency in ms (default: 0)
  --fail-prob <0..1>             Random failure probability per HTTP request (default: 0)
  --fail-count <n>               Deterministic transient failure count before succeeding (default: 0)
  --failure-mode <mode>          503 | timeout | connection | mixed (default: 503)
  --max-retries <n>              Max exponential-backoff retry attempts (default: 3)
  --base-backoff-ms <ms>         Initial retry backoff delay in ms (default: 40)
  --duplicate-batches <n>        Duplicate batch + completion calls per batch (default: 0)
  --unreadable <n>               Number of ambiguous/multi-marked/missing-fiducial PNG sheets (default: 0)
  --corrupt <n>                  Number of corrupted non-PNG sheets (default: 0)
  --seed <n>                     Deterministic PRNG seed (default: 20261206)
  --no-complete                  Upload sheets without completing batches
  --help                         Show this help message
`);
}

async function apiJson<T>(url: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(url, init);
  const text = await res.text();
  const body = text ? (JSON.parse(text) as T) : ({} as T);
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} on ${url}: ${JSON.stringify(body)}`);
  }
  return body;
}

async function provisionDemoEnvironment(params: {
  appUrl: string;
  examUrl: string;
  evalUrl: string;
  adminSecret: string;
  candidateCount: number;
  shiftCode: string;
  seed: number;
}) {
  const tag = `${params.seed}-${randomUUID().slice(0, 6)}`;
  const distRes = await apiJson<{ districts: Array<{ id: string; name: string }> }>(
    `${params.appUrl}/locations/districts`,
  );
  const hyd = distRes.districts.find((d) => d.name === 'Hyderabad') ?? distRes.districts[0]!;
  const rrd = distRes.districts.find((d) => d.name === 'Rangareddy') ?? distRes.districts[1]!;
  const wgl = distRes.districts.find((d) => d.name === 'Warangal') ?? distRes.districts[2]!;

  const recRes = await apiJson<{ recruitment: { id: string } }>(
    `${params.appUrl}/internal/recruitments`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-secret': params.adminSecret },
      body: JSON.stringify({
        title: `Simulator Demo Exam ${tag}`,
        description: 'Isolated test exam provisioned by scanning-hub-simulator --demo',
        totalVacancies: Math.max(10, params.candidateCount * 2),
        examinationFee: 500,
        isTestData: true,
      }),
    },
  );
  const examId = recRes.recruitment.id;

  await apiJson(`${params.examUrl}/examinations/${examId}/schedule`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'x-admin-secret': params.adminSecret },
    body: JSON.stringify({ examDate: '2026-12-20', shift: params.shiftCode }),
  });

  const centreRes = await apiJson<{ centre: { id: string } }>(`${params.examUrl}/centres`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-admin-secret': params.adminSecret },
    body: JSON.stringify({
      centreName: `Simulator Hub Demo Centre ${tag}`,
      centreCode: `HYD-SIM-${randomUUID().slice(0, 5).toUpperCase()}`,
      districtId: hyd.id,
      fullAddress: 'Hyderabad Demo Centre',
      totalSeatCapacity: Math.max(20, params.candidateCount + 5),
      isTestData: true,
    }),
  });

  const photoPng = await QRCode.toBuffer(`SIM-PHOTO-${tag}`, { type: 'png', width: 64 });
  const candidates: Array<{ applicationId: string; referenceNumber: string }> = [];

  for (let i = 1; i <= params.candidateCount; i += 1) {
    const email = `sim.${tag}.c${i}@parikshahub.test`;
    const password = 'SimPass#2026';
    await apiJson(`${params.appUrl}/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, fullName: `Sim Candidate ${i}` }),
    });
    const login = await apiJson<{ accessToken: string }>(`${params.appUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    const authHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${login.accessToken}`,
    };
    await apiJson(`${params.appUrl}/candidates/me`, {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ fullName: `Sim Candidate ${i}`, dateOfBirth: '1999-05-15' }),
    });
    const draft = await apiJson<{ application: { id: string } }>(
      `${params.appUrl}/applications`,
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
    for (const [docType, fileName] of [
      ['PHOTOGRAPH', 'photo.png'],
      ['IDENTITY_PROOF', 'id.png'],
    ] as const) {
      const fd = new FormData();
      fd.set('documentType', docType);
      fd.set('file', new Blob([new Uint8Array(photoPng)], { type: 'image/png' }), fileName);
      await apiJson(`${params.appUrl}/applications/${appId}/documents`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${login.accessToken}` },
        body: fd,
      });
    }
    const sub = await apiJson<{ application: { referenceNumber: string } }>(
      `${params.appUrl}/applications/${appId}/submit`,
      { method: 'POST', headers: { Authorization: `Bearer ${login.accessToken}` } },
    );
    candidates.push({ applicationId: appId, referenceNumber: sub.application.referenceNumber });
  }

  await apiJson(`${params.examUrl}/allocations/run`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-admin-secret': params.adminSecret },
    body: JSON.stringify({ examId, syncFromApplicationService: true }),
  });

  const hubCode = `HUB-SIM-${randomUUID().slice(0, 6).toUpperCase()}`;
  const hubRes = await apiJson<{ apiKey: string | null }>(`${params.evalUrl}/scanning/hubs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-admin-secret': params.adminSecret },
    body: JSON.stringify({
      hubCode,
      hubName: `Simulated District Hub ${tag}`,
      districtName: 'Hyderabad',
    }),
  });
  if (!hubRes.apiKey) {
    throw new Error('Demo hub provisioning did not return an API key');
  }

  return {
    examId,
    hubCode,
    hubApiKey: hubRes.apiKey,
    centreId: centreRes.centre.id,
    candidates,
    cleanup: async () => {
      await apiJson(`${params.examUrl}/centres/${centreRes.centre.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'x-admin-secret': params.adminSecret },
        body: JSON.stringify({ isActive: false }),
      }).catch(() => undefined);
      await apiJson(`${params.appUrl}/internal/recruitments/${examId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'x-admin-secret': params.adminSecret },
        body: JSON.stringify({ status: 'CLOSED' }),
      }).catch(() => undefined);
    },
  };
}

async function main() {
  if (hasFlag('help')) {
    printHelp();
    return;
  }

  const evalUrl = getArg('base-url', process.env.EVALUATION_SERVICE_URL ?? 'http://localhost:3003')!;
  const appUrl = process.env.APPLICATION_SERVICE_URL ?? 'http://localhost:3001';
  const examUrl = process.env.EXAMINATION_SERVICE_URL ?? 'http://localhost:3002';
  const adminSecret =
    process.env.EXAMINATION_ADMIN_SECRET ??
    process.env.PAYMENT_ADMIN_SECRET ??
    'change_me_payment_admin_secret';

  const mixed = hasFlag('mixed');
  const demo = hasFlag('demo') || (!getArg('hub-api-key') && !getArg('exam-id'));
  const seed = numArg('seed', 20261206);
  const shiftCode = getArg('shift-code', 'SHIFT-1')!;
  const batches = numArg('batches', 1);
  const unreadableSheets = numArg('unreadable', mixed ? 1 : 0);
  const corruptSheets = numArg('corrupt', 0);
  const sheetsPerBatch = numArg(
    'sheets',
    Math.max(3, 2 + unreadableSheets + corruptSheets),
  );
  const interruptRaw = getArg('interrupt-after-chunk');
  const interruptAfterChunk =
    interruptRaw !== undefined ? Number(interruptRaw) : mixed ? 1 : null;
  const deterministicFailures = numArg('fail-count', mixed ? 2 : 0);
  const duplicateBatchCount = numArg('duplicate-batches', mixed ? 1 : 0);
  const latencyMs = numArg('latency-ms', mixed ? 15 : 0);
  const failProbability = numArg('fail-prob', 0);
  const failureMode = (getArg('failure-mode', mixed ? 'mixed' : '503') ??
    '503') as NetworkFailureMode;
  const maxRetries = numArg('max-retries', 3);
  const baseBackoffMs = numArg('base-backoff-ms', 40);
  const chunkSizeBytes = numArg('chunk-size', 32768);
  const completeBatches = !hasFlag('no-complete');

  let cleanup: (() => Promise<void>) | undefined;
  let examId = getArg('exam-id', '');
  let hubCode = getArg('hub-code', '');
  let hubApiKey = getArg('hub-api-key', '');
  let candidates: Array<{ applicationId?: string; referenceNumber: string }> = [];

  if (demo) {
    const provisioned = await provisionDemoEnvironment({
      appUrl,
      examUrl,
      evalUrl,
      adminSecret,
      candidateCount: batches * sheetsPerBatch,
      shiftCode,
      seed,
    });
    examId = provisioned.examId;
    hubCode = provisioned.hubCode;
    hubApiKey = provisioned.hubApiKey;
    candidates = provisioned.candidates;
    cleanup = provisioned.cleanup;
  } else {
    if (!examId || !hubCode || !hubApiKey) {
      throw new Error(
        'Provide --exam-id, --hub-code, and --hub-api-key (or run with --demo for self-contained simulation).',
      );
    }
    const refs = (getArg('references', '') ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (refs.length === 0) {
      throw new Error('Provide --references <ref1,ref2,...> for target candidates.');
    }
    candidates = refs.map((referenceNumber) => ({ referenceNumber }));
  }

  try {
    const report = await runScanningHubSimulation({
      baseUrl: evalUrl,
      hubCode,
      hubApiKey,
      examId,
      shiftCode,
      candidates,
      batches,
      sheetsPerBatch,
      chunkSizeBytes,
      interruptAfterChunk,
      latencyMs,
      failProbability,
      deterministicFailures,
      failureMode,
      maxRetries,
      baseBackoffMs,
      duplicateBatchCount,
      unreadableSheets,
      corruptSheets,
      seed,
      completeBatches,
      onLog: (msg) => console.log(msg),
    });

    console.log(JSON.stringify(report, null, 2));
    if (report.failedUploads > 0 && deterministicFailures <= maxRetries && corruptSheets === 0) {
      process.exitCode = 1;
    }
  } finally {
    if (cleanup) {
      await cleanup();
    }
  }
}

main().catch((err) => {
  const apiKeyArg = getArg('hub-api-key', '');
  const msg = err instanceof Error ? err.message : String(err);
  console.error(apiKeyArg ? msg.split(apiKeyArg).join('[REDACTED_HUB_KEY]') : msg);
  process.exit(1);
});
