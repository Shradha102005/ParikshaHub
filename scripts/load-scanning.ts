import { createHash, randomUUID } from 'node:crypto';
import os from 'node:os';
import { PrismaClient as EvalPrismaClient } from '../services/evaluation-service/generated/prisma/index.js';
import { MinioEvaluationStorage } from '../services/evaluation-service/src/storage/minio.js';
import { PrismaClient as ExamPrismaClient } from '../services/examination-service/generated/prisma/index.js';
import { PrismaClient as AppPrismaClient } from '../services/application-service/generated/prisma/index.js';

const noopLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  debug: () => undefined,
  child: () => noopLogger,
} as never;

const EVAL_API_URL = process.env.EVALUATION_API_URL ?? 'http://localhost:3003';
const APP_DATABASE_URL =
  process.env.APPLICATION_DATABASE_URL ??
  'postgresql://pariksha_admin:change_me_postgres_password@localhost:5432/application_db?schema=public';
const EXAM_DATABASE_URL =
  process.env.EXAMINATION_DATABASE_URL ??
  'postgresql://pariksha_admin:change_me_postgres_password@localhost:5432/examination_db?schema=public';
const EVAL_DATABASE_URL =
  process.env.EVALUATION_DATABASE_URL ??
  'postgresql://pariksha_admin:change_me_postgres_password@localhost:5432/evaluation_db?schema=public';
const MINIO_ENDPOINT = process.env.MINIO_ENDPOINT ?? 'http://localhost:9000';
const MINIO_ACCESS_KEY = process.env.MINIO_ROOT_USER ?? 'pariksha_minio';
const MINIO_SECRET_KEY = process.env.MINIO_ROOT_PASSWORD ?? 'change_me_minio_password';
const MINIO_BUCKET = process.env.MINIO_BUCKET ?? 'candidate-documents';
const ADMIN_SECRET =
  process.env.EXAMINATION_ADMIN_SECRET ??
  process.env.PAYMENT_ADMIN_SECRET ??
  'change_me_payment_admin_secret';

const HUB_COUNT = Number(process.env.LOAD_SCANNING_HUBS ?? 5);
const TOTAL_SHEETS = Number(process.env.LOAD_SCANNING_SHEETS ?? 500);
const SHIFT_COUNT = Number(process.env.LOAD_SCANNING_SHIFTS ?? 3);
const CONCURRENCY = Number(process.env.LOAD_SCANNING_CONCURRENCY ?? 20);

const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

function makeScanPng(responses: Record<string, string>) {
  const payload = JSON.stringify({ responses });
  const buf = Buffer.concat([PNG_HEADER, Buffer.from(`PARIKSHA_OMR_V1:${payload}`, 'utf8')]);
  const sha256 = createHash('sha256').update(buf).digest('hex');
  return { buf, sha256 };
}

function build150Responses(seed: number): Record<string, string> {
  const opts = ['A', 'B', 'C', 'D'];
  const out: Record<string, string> = {};
  for (let i = 1; i <= 150; i += 1) {
    out[String(i)] = i % 19 === 0 && seed % 2 === 0 ? '' : opts[(i + seed) % 4];
  }
  return out;
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, idx: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (true) {
      const i = next;
      next += 1;
      if (i >= items.length) return;
      results[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: limit }, () => worker()));
  return results;
}

async function timedJsonFetch<T>(
  path: string,
  init: RequestInit,
): Promise<{ status: number; data: T; latencyMs: number }> {
  const start = performance.now();
  const res = await fetch(`${EVAL_API_URL}${path}`, init);
  const latencyMs = performance.now() - start;
  const text = await res.text();
  let data: unknown = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  return { status: res.status, data: data as T, latencyMs };
}

async function main(): Promise<void> {
  const tag = `loadscan-${Date.now().toString(36)}`;
  const appPrisma = new AppPrismaClient({ datasources: { db: { url: APP_DATABASE_URL } } });
  const examPrisma = new ExamPrismaClient({ datasources: { db: { url: EXAM_DATABASE_URL } } });
  const evalPrisma = new EvalPrismaClient({ datasources: { db: { url: EVAL_DATABASE_URL } } });
  const storage = new MinioEvaluationStorage({
    endpoint: MINIO_ENDPOINT,
    accessKey: MINIO_ACCESS_KEY,
    secretKey: MINIO_SECRET_KEY,
    bucket: MINIO_BUCKET,
    logger: noopLogger,
  });

  const examId = randomUUID();
  const hubCodes: string[] = [];
  let centreId: string | null = null;
  const appIds: string[] = [];

  try {
    const dist = await appPrisma.district.findFirst({ where: { name: 'Hyderabad' } });
    if (!dist) throw new Error('Hyderabad district not found in application_db');

    const startDt = new Date();
    const endDt = new Date(startDt.getTime() + 7 * 86_400_000);
    await appPrisma.recruitment.create({
      data: {
        id: examId,
        title: `Load Scanning Benchmark ${tag}`,
        description: 'Synthetic scanning load test exam',
        totalVacancies: TOTAL_SHEETS,
        applicationStartDate: startDt,
        applicationEndDate: endDt,
        examinationFee: 0,
        status: 'OPEN',
        isTestData: true,
      },
    });

    const centre = await examPrisma.examinationCentre.create({
      data: {
        stateId: dist.stateId,
        districtId: dist.id,
        districtName: dist.name,
        centreName: `Load Test Centre ${tag}`,
        centreCode: `LOAD-CTR-${tag.toUpperCase()}`,
        fullAddress: 'Load Benchmark Campus, Hyderabad',
        totalSeatCapacity: TOTAL_SHEETS + 100,
        isActive: true,
        isTestData: true,
      },
    });
    centreId = centre.id;

    // Seed synthetic allocated candidates across shifts
    const shifts = Array.from({ length: SHIFT_COUNT }, (_, i) => `SHIFT-${i + 1}`);
    const submittedRows = [];
    const allocRows = [];
    const now = new Date();

    for (let i = 0; i < TOTAL_SHEETS; i += 1) {
      const appId = randomUUID();
      const candId = randomUUID();
      const refNo = `PH-LD-${tag.toUpperCase()}-${String(i + 1).padStart(4, '0')}`;
      const shift = shifts[i % shifts.length];
      appIds.push(appId);
      submittedRows.push({
        applicationId: appId,
        candidateId: candId,
        userId: null,
        examId,
        referenceNumber: refNo,
        submittedAt: now,
        isTestData: true,
        paymentStatus: 'PAID',
        paymentSettled: true,
        districtPreferences: [{ districtId: dist.id, preferenceRank: 1 }],
      });
      allocRows.push({
        applicationId: appId,
        candidateId: candId,
        userId: null,
        examId,
        sessionKey: 'DEFAULT',
        examDate: '2026-12-20',
        shift,
        centreId: centre.id,
        preferredDistrictId: dist.id,
        preferenceRankUsed: 1,
        status: 'ALLOCATED' as const,
        allocatedAt: now,
      });
    }
    await examPrisma.submittedApplication.createMany({ data: submittedRows });
    await examPrisma.candidateAllocation.createMany({ data: allocRows });

    // Provision 5 hubs with unique API keys
    const hubs: Array<{ hubCode: string; apiKey: string }> = [];
    for (let h = 0; h < HUB_COUNT; h += 1) {
      const hubCode = `HUB-LD-${tag.toUpperCase()}-${h + 1}`;
      hubCodes.push(hubCode);
      const res = await timedJsonFetch<{ hub: { id: string }; apiKey: string }>('/scanning/hubs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-admin-secret': ADMIN_SECRET },
        body: JSON.stringify({ hubCode, hubName: `Load Hub ${h + 1}`, districtName: 'Hyderabad' }),
      });
      if (res.status !== 201 || !res.data.apiKey) {
        throw new Error(`Failed to register load hub ${hubCode}: ${res.status}`);
      }
      hubs.push({ hubCode, apiKey: res.data.apiKey });
    }

    // Group sheets into (hub x shift) batches
    interface SheetTask {
      seq: number;
      clientSheetId: string;
      refNo: string;
      shiftCode: string;
      hubIdx: number;
      chunked: boolean;
      interruptResume: boolean;
      retryDup: boolean;
      corruptAttempt: boolean;
    }

    const bucketMap = new Map<string, SheetTask[]>();
    for (let i = 0; i < TOTAL_SHEETS; i += 1) {
      const hubIdx = i % HUB_COUNT;
      const shiftCode = shifts[i % shifts.length];
      const key = `${hubIdx}:${shiftCode}`;
      const list = bucketMap.get(key) ?? [];
      const seq = list.length + 1;
      const chunked = i % 7 === 0;
      list.push({
        seq,
        clientSheetId: `LS-${String(i + 1).padStart(4, '0')}`,
        refNo: submittedRows[i].referenceNumber!,
        shiftCode,
        hubIdx,
        chunked,
        interruptResume: chunked && i % 21 === 0,
        retryDup: !chunked && i % 20 === 0,
        corruptAttempt: i % 50 === 49,
      });
      bucketMap.set(key, list);
    }

    const batchEntries: Array<{
      batchId: string;
      hub: { hubCode: string; apiKey: string };
      shiftCode: string;
      tasks: SheetTask[];
      idemKey: string;
    }> = [];

    for (const [key, tasks] of bucketMap.entries()) {
      const [hubIdxStr, shiftCode] = key.split(':');
      const hub = hubs[Number(hubIdxStr)];
      const idemKey = `${tag}-${hub.hubCode}-${shiftCode}`;
      const res = await timedJsonFetch<{ batch: { id: string } }>('/scanning/batches', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Hub ${hub.apiKey}`,
        },
        body: JSON.stringify({
          hubCode: hub.hubCode,
          examId,
          shiftCode,
          idempotencyKey: idemKey,
          expectedSheetCount: tasks.length,
          isTestData: true,
        }),
      });
      if (res.status !== 201) {
        throw new Error(`Failed creating load batch: ${res.status}`);
      }
      batchEntries.push({ batchId: res.data.batch.id, hub, shiftCode, tasks, idemKey });
    }

    const allTasks = batchEntries.flatMap((b) => b.tasks.map((t) => ({ ...t, batch: b })));
    const latencies: number[] = [];
    let successfulUploads = 0;
    let failedUploads = 0;
    let resumedUploads = 0;
    let duplicatesDetected = 0;
    let corruptedDetected = 0;

    const uploadStartMs = performance.now();

    await mapWithConcurrency(allTasks, CONCURRENCY, async (item, idx) => {
      const scan = makeScanPng(build150Responses(idx));
      const auth = `Hub ${item.batch.hub.apiKey}`;

      if (item.corruptAttempt) {
        const badBuf = Buffer.from(`corrupt-payload-${idx}`);
        const badSha = createHash('sha256').update(badBuf).digest('hex');
        const fd = new FormData();
        fd.set('file', new Blob([new Uint8Array(badBuf)]), 'corrupt.png');
        fd.set('clientSheetId', `CORRUPT-${item.clientSheetId}`);
        fd.set('sheetSequence', String(item.batch.tasks.length + 100 + idx));
        fd.set('referenceNumber', item.refNo);
        fd.set('expectedSha256', badSha);
        const badRes = await timedJsonFetch(`/scanning/batches/${item.batch.batchId}/sheets`, {
          method: 'POST',
          headers: { Authorization: auth },
          body: fd,
        });
        latencies.push(badRes.latencyMs);
        if (badRes.status === 400) corruptedDetected += 1;
        else failedUploads += 1;
      }

      if (item.chunked) {
        const half = Math.floor(scan.buf.length / 2);
        const c0 = scan.buf.subarray(0, half);
        const c1 = scan.buf.subarray(half);

        const init1 = await timedJsonFetch<{ sheet: { id: string } }>(
          `/scanning/batches/${item.batch.batchId}/sheets/chunked/init`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: auth },
            body: JSON.stringify({
              clientSheetId: item.clientSheetId,
              sheetSequence: item.seq,
              referenceNumber: item.refNo,
              fileName: `${item.clientSheetId}.png`,
              fileSize: scan.buf.length,
              expectedSha256: scan.sha256,
              totalChunks: 2,
            }),
          },
        );
        latencies.push(init1.latencyMs);
        const sheetId = init1.data.sheet.id;

        const fd0 = new FormData();
        fd0.set('file', new Blob([new Uint8Array(c0)]), 'c0.part');
        const p0 = await timedJsonFetch(`/scanning/sheets/${sheetId}/chunks/0`, {
          method: 'PUT',
          headers: { Authorization: auth },
          body: fd0,
        });
        latencies.push(p0.latencyMs);

        if (item.interruptResume) {
          const resume = await timedJsonFetch<{ missingChunkIndices: number[] }>(
            `/scanning/batches/${item.batch.batchId}/sheets/chunked/init`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: auth },
              body: JSON.stringify({
                clientSheetId: item.clientSheetId,
                sheetSequence: item.seq,
                referenceNumber: item.refNo,
                fileName: `${item.clientSheetId}.png`,
                fileSize: scan.buf.length,
                expectedSha256: scan.sha256,
                totalChunks: 2,
              }),
            },
          );
          latencies.push(resume.latencyMs);
          if (resume.data.missingChunkIndices.length === 1 && resume.data.missingChunkIndices[0] === 1) {
            resumedUploads += 1;
          }
        }

        const fd1 = new FormData();
        fd1.set('file', new Blob([new Uint8Array(c1)]), 'c1.part');
        const p1 = await timedJsonFetch(`/scanning/sheets/${sheetId}/chunks/1`, {
          method: 'PUT',
          headers: { Authorization: auth },
          body: fd1,
        });
        latencies.push(p1.latencyMs);

        const commit = await timedJsonFetch(`/scanning/sheets/${sheetId}/chunked/commit`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: auth },
          body: JSON.stringify({}),
        });
        latencies.push(commit.latencyMs);
        if (commit.status === 200) successfulUploads += 1;
        else failedUploads += 1;
      } else {
        const makeFd = () => {
          const fd = new FormData();
          fd.set('file', new Blob([new Uint8Array(scan.buf)], { type: 'image/png' }), `${item.clientSheetId}.png`);
          fd.set('clientSheetId', item.clientSheetId);
          fd.set('sheetSequence', String(item.seq));
          fd.set('referenceNumber', item.refNo);
          fd.set('expectedSha256', scan.sha256);
          return fd;
        };

        const up = await timedJsonFetch(`/scanning/batches/${item.batch.batchId}/sheets`, {
          method: 'POST',
          headers: { Authorization: auth },
          body: makeFd(),
        });
        latencies.push(up.latencyMs);
        if (up.status === 201 || up.status === 200) successfulUploads += 1;
        else failedUploads += 1;

        if (item.retryDup) {
          const dup = await timedJsonFetch<{ duplicateSheet?: boolean; resumedSkipped?: boolean }>(
            `/scanning/batches/${item.batch.batchId}/sheets`,
            { method: 'POST', headers: { Authorization: auth }, body: makeFd() },
          );
          latencies.push(dup.latencyMs);
          if (dup.data.duplicateSheet && dup.data.resumedSkipped) {
            duplicatesDetected += 1;
            resumedUploads += 1;
          }
        }
      }
    });

    // Complete all batches with bounded concurrency + test duplicate completion protection
    const completeStartMs = performance.now();
    let totalIngested = 0;
    await mapWithConcurrency(batchEntries, Math.min(CONCURRENCY, batchEntries.length), async (b, bIdx) => {
      const comp = await timedJsonFetch<{ answerSheetsCreated: number }>(
        `/scanning/batches/${b.batchId}/complete`,
        { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Hub ${b.hub.apiKey}` }, body: '{}' },
      );
      latencies.push(comp.latencyMs);
      if (comp.status !== 200) {
        throw new Error(`Batch ${b.batchId} complete returned ${comp.status}: ${JSON.stringify(comp.data)}`);
      }
      totalIngested += comp.data.answerSheetsCreated;

      if (bIdx < 5) {
        const dupComp = await timedJsonFetch<{ duplicateCompletion: boolean; answerSheetsCreated: number }>(
          `/scanning/batches/${b.batchId}/complete`,
          { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Hub ${b.hub.apiKey}` }, body: '{}' },
        );
        latencies.push(dupComp.latencyMs);
        if (dupComp.data.duplicateCompletion && dupComp.data.answerSheetsCreated === 0) {
          duplicatesDetected += 1;
        }
      }
    });
    const completeDurationMs = performance.now() - completeStartMs;
    const totalDurationMs = performance.now() - uploadStartMs;

    const storedSheetsCount = await evalPrisma.answerSheet.count({ where: { examId } });
    if (storedSheetsCount !== TOTAL_SHEETS || totalIngested !== TOTAL_SHEETS) {
      throw new Error(
        `Integrity failure: expected ${TOTAL_SHEETS} AnswerSheets, got db=${storedSheetsCount}, ingested=${totalIngested}`,
      );
    }

    const sortedLat = [...latencies].sort((a, b) => a - b);
    const mem = process.memoryUsage();
    const cpus = os.cpus();

    console.log(
      JSON.stringify(
        {
          benchmark: 'load:scanning',
          hardware: {
            cpuModel: cpus[0]?.model ?? 'unknown',
            cpuCores: cpus.length,
            totalMemoryMb: Math.round(os.totalmem() / (1024 * 1024)),
          },
          workload: {
            hubs: HUB_COUNT,
            validSheets: TOTAL_SHEETS,
            shifts: SHIFT_COUNT,
            batches: batchEntries.length,
            concurrency: CONCURRENCY,
          },
          results: {
            totalDurationMs: Math.round(totalDurationMs),
            batchCompletionDurationMs: Math.round(completeDurationMs),
            successfulUploads,
            failedUploads,
            resumedUploads,
            duplicatesDetected,
            corruptedFilesDetected: corruptedDetected,
            persistedAnswerSheetsVerified: storedSheetsCount,
            throughputSheetsPerSec: Number((TOTAL_SHEETS / (totalDurationMs / 1000)).toFixed(2)),
            latencyMs: {
              samples: latencies.length,
              p50: percentile(sortedLat, 50),
              p95: percentile(sortedLat, 95),
              p99: percentile(sortedLat, 99),
            },
            clientMemoryMb: {
              rss: Number((mem.rss / (1024 * 1024)).toFixed(1)),
              heapUsed: Number((mem.heapUsed / (1024 * 1024)).toFixed(1)),
            },
          },
        },
        null,
        2,
      ),
    );
  } finally {
    const sheets = await evalPrisma.answerSheet.findMany({
      where: { examId },
      select: { objectKey: true },
    });
    const uploadSheets = await evalPrisma.scanUploadSheet.findMany({
      where: { examId, objectKey: { not: null } },
      select: { objectKey: true },
    });
    const objKeys = new Set<string>([
      ...sheets.map((s) => s.objectKey),
      ...uploadSheets.map((s) => s.objectKey!).filter(Boolean),
    ]);
    await mapWithConcurrency(Array.from(objKeys), 16, (key) =>
      storage.deleteObject(key).catch(() => undefined),
    );

    await evalPrisma.examResultPublication.deleteMany({ where: { examId } });
    await evalPrisma.examResultVersion.deleteMany({ where: { examId } });
    await evalPrisma.evaluationAuditHistory.deleteMany({ where: { examId } });
    await evalPrisma.candidateResult.deleteMany({ where: { examId } });
    await evalPrisma.normalisationRun.deleteMany({ where: { examId } });
    await evalPrisma.candidateEvaluation.deleteMany({ where: { examId } });
    await evalPrisma.scoringJob.deleteMany({ where: { examId } });
    await evalPrisma.scoringBatch.deleteMany({ where: { examId } });
    await evalPrisma.answerSheet.deleteMany({ where: { examId } });
    await evalPrisma.scanUploadSheet.deleteMany({ where: { examId } });
    await evalPrisma.scanBatch.deleteMany({ where: { examId } });
    await evalPrisma.answerKeyRevision.deleteMany({ where: { examId } });
    if (hubCodes.length > 0) {
      await evalPrisma.scanningHub.deleteMany({ where: { hubCode: { in: hubCodes } } });
    }

    await examPrisma.candidateAllocation.deleteMany({ where: { examId } });
    await examPrisma.submittedApplication.deleteMany({ where: { examId } });
    if (centreId) {
      await examPrisma.examinationCentre.deleteMany({ where: { id: centreId } });
    }
    await appPrisma.recruitment.deleteMany({ where: { id: examId } });

    await Promise.all([appPrisma.$disconnect(), examPrisma.$disconnect(), evalPrisma.$disconnect()]);
  }
}

main().catch((err) => {
  console.error('Scanning load test failed:', err);
  process.exit(1);
});
