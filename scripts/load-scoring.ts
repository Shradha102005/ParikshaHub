import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import jwt from 'jsonwebtoken';
import { PrismaClient as EvalPrismaClient } from '../services/evaluation-service/generated/prisma/index.js';
import { MinioEvaluationStorage } from '../services/evaluation-service/src/storage/minio.js';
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
const EVAL_DATABASE_URL =
  process.env.EVALUATION_DATABASE_URL ??
  'postgresql://pariksha_admin:change_me_postgres_password@localhost:5432/evaluation_db?schema=public';
const MINIO_ENDPOINT = process.env.MINIO_ENDPOINT ?? 'http://localhost:9000';
const MINIO_ACCESS_KEY = process.env.MINIO_ROOT_USER ?? 'pariksha_minio';
const MINIO_SECRET_KEY = process.env.MINIO_ROOT_PASSWORD ?? 'change_me_minio_password';
const MINIO_BUCKET = process.env.MINIO_BUCKET ?? 'candidate-documents';
const JWT_SECRET =
  process.env.JWT_SECRET ?? 'change_me_jwt_signing_secret_at_least_32_chars';
const ADMIN_SECRET =
  process.env.EXAMINATION_ADMIN_SECRET ??
  process.env.PAYMENT_ADMIN_SECRET ??
  'change_me_payment_admin_secret';

const TOTAL_SHEETS = Number(process.env.LOAD_SCORING_SHEETS ?? 600);
const SHIFT_COUNT = Number(process.env.LOAD_SCORING_SHIFTS ?? 3);
const EXTRA_WORKERS = Number(process.env.LOAD_SCORING_WORKERS ?? 2);
const WORKER_PREFETCH = Number(process.env.LOAD_SCORING_PREFETCH ?? 16);

const TSX_CLI_PATH = path.resolve('node_modules/tsx/dist/cli.mjs');
const SCORING_WORKER_ENTRY = path.resolve('workers/scoring-worker/src/index.ts');
const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

function build150Questions(
  overrides: Partial<Record<number, { correctOptions: string[]; isDropped?: boolean; changeReason?: string }>> = {},
) {
  return Array.from({ length: 150 }, (_, idx) => {
    const qNum = idx + 1;
    const ov = overrides[qNum];
    return {
      questionNumber: qNum,
      correctOptions: ov?.correctOptions ?? ['A'],
      isDropped: ov?.isDropped ?? false,
      ...(ov?.changeReason ? { changeReason: ov.changeReason } : {}),
    };
  });
}

function build150Responses(seed: number): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 1; i <= 150; i += 1) {
    if (i === 5 && seed % 2 === 0) out[String(i)] = 'B';
    else if (i === 12 && seed % 3 === 0) out[String(i)] = '';
    else if (i === 8 && seed % 4 === 0) out[String(i)] = 'D';
    else out[String(i)] = i % 25 === seed % 25 ? 'C' : 'A';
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

async function pollUntil<T>(
  fn: () => Promise<T>,
  predicate: (val: T) => boolean,
  timeoutMs = 120000,
  intervalMs = 200,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (predicate(val)) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

async function apiJson<T>(pathStr: string, init: RequestInit): Promise<{ status: number; data: T; latencyMs: number }> {
  const start = performance.now();
  const res = await fetch(`${EVAL_API_URL}${pathStr}`, init);
  const latencyMs = performance.now() - start;
  const text = await res.text();
  return {
    status: res.status,
    data: (text ? JSON.parse(text) : {}) as T,
    latencyMs,
  };
}

async function main(): Promise<void> {
  const cpuStart = process.cpuUsage();
  const tag = `loadscore-${Date.now().toString(36)}`;
  const appPrisma = new AppPrismaClient({ datasources: { db: { url: APP_DATABASE_URL } } });
  const evalPrisma = new EvalPrismaClient({ datasources: { db: { url: EVAL_DATABASE_URL } } });
  const storage = new MinioEvaluationStorage({
    endpoint: MINIO_ENDPOINT,
    accessKey: MINIO_ACCESS_KEY,
    secretKey: MINIO_SECRET_KEY,
    bucket: MINIO_BUCKET,
    logger: noopLogger,
  });

  const examId = randomUUID();
  const hubCode = `HUB-LDSCR-${tag.toUpperCase()}`;
  const batchId = randomUUID();
  const spawnedWorkers: ChildProcess[] = [];
  const minioKeys: string[] = [];

  const spawnWorker = (portOffset: number) => {
    const child = spawn(process.execPath, [TSX_CLI_PATH, SCORING_WORKER_ENTRY], {
      env: {
        ...process.env,
        HEALTH_PORT: String(3150 + portOffset),
        EVALUATION_SERVICE_URL: EVAL_API_URL,
        EXAMINATION_ADMIN_SECRET: ADMIN_SECRET,
        SCORING_WORKER_PREFETCH: String(WORKER_PREFETCH),
        SCORING_JOB_DELAY_MS: '0',
        LOG_LEVEL: 'error',
      },
      stdio: 'ignore',
    });
    spawnedWorkers.push(child);
    return child;
  };

  try {
    const startDt = new Date();
    const endDt = new Date(startDt.getTime() + 7 * 86_400_000);
    await appPrisma.recruitment.create({
      data: {
        id: examId,
        title: `Load Scoring Benchmark ${tag}`,
        description: 'Synthetic scoring & re-scoring load benchmark',
        totalVacancies: TOTAL_SHEETS,
        applicationStartDate: startDt,
        applicationEndDate: endDt,
        examinationFee: 0,
        status: 'OPEN',
        isTestData: true,
      },
    });

    const hub = await evalPrisma.scanningHub.create({
      data: {
        hubCode,
        hubName: `Load Scoring Hub ${tag}`,
        districtName: 'Hyderabad',
        isActive: true,
      },
    });

    const shifts = Array.from({ length: SHIFT_COUNT }, (_, i) => `SHIFT-${i + 1}`);
    await evalPrisma.scanBatch.create({
      data: {
        id: batchId,
        hubId: hub.id,
        examId,
        shiftCode: 'SHIFT-1',
        idempotencyKey: `ld-${tag}`,
        expectedSheetCount: TOTAL_SHEETS,
        uploadedSheetCount: TOTAL_SHEETS,
        verifiedSheetCount: TOTAL_SHEETS,
        ingestedSheetCount: TOTAL_SHEETS,
        status: 'INGESTED',
        isTestData: true,
      },
    });

    // Prepare 10 candidate sample users for concurrent live API consistency polling
    const sampleCandidates: Array<{ applicationId: string; userId: string; token: string }> = [];
    const uploadSheetsData = [];
    const answerSheetsData = [];

    const seeded = Array.from({ length: TOTAL_SHEETS }, (_, i) => {
      const appId = randomUUID();
      const candId = randomUUID();
      const userId = randomUUID();
      const shiftCode = shifts[i % shifts.length];
      const refNo = `PH-SC-${tag.toUpperCase()}-${String(i + 1).padStart(4, '0')}`;
      const responses = build150Responses(i);
      const buf = Buffer.concat([PNG_HEADER, Buffer.from(JSON.stringify({ responses }), 'utf8')]);
      const sha256 = createHash('sha256').update(buf).digest('hex');
      const key = `scanning/${examId}/${shiftCode}/${batchId}/${refNo}.png`;
      minioKeys.push(key);
      if (i < 10) {
        const token = jwt.sign({ sub: userId, role: 'CANDIDATE' }, JWT_SECRET, {
          algorithm: 'HS256',
          expiresIn: '1h',
        });
        sampleCandidates.push({ applicationId: appId, userId, token });
      }
      return { i, appId, candId, userId, shiftCode, refNo, responses, buf, sha256, key };
    });

    // Seed MinIO objects in parallel bounded batches
    await mapWithConcurrency(seeded, 24, (item) =>
      storage.uploadObject({ key: item.key, body: item.buf, contentType: 'image/png' }),
    );

    const now = new Date();
    for (const item of seeded) {
      const uploadId = randomUUID();
      uploadSheetsData.push({
        id: uploadId,
        batchId,
        hubId: hub.id,
        examId,
        shiftCode: item.shiftCode,
        clientSheetId: `LS-${item.i + 1}`,
        sheetSequence: item.i + 1,
        applicationId: item.appId,
        candidateId: item.candId,
        userId: item.userId,
        referenceNumber: item.refNo,
        fileName: `${item.refNo}.png`,
        fileSize: item.buf.length,
        expectedSha256: item.sha256,
        actualSha256: item.sha256,
        bucket: MINIO_BUCKET,
        objectKey: item.key,
        uploadStatus: 'UPLOADED' as const,
        ingestionStatus: 'INGESTED' as const,
      });
      answerSheetsData.push({
        examId,
        shiftCode: item.shiftCode,
        applicationId: item.appId,
        candidateId: item.candId,
        userId: item.userId,
        referenceNumber: item.refNo,
        hubId: hub.id,
        batchId,
        uploadSheetId: uploadId,
        bucket: MINIO_BUCKET,
        objectKey: item.key,
        fileSha256: item.sha256,
        responses: item.responses,
        processingStatus: 'PENDING_SCORING' as const,
        ingestedAt: now,
      });
    }

    await evalPrisma.scanUploadSheet.createMany({ data: uploadSheetsData });
    await evalPrisma.answerSheet.createMany({ data: answerSheetsData });

    // Start extra scoring workers alongside running container worker
    for (let w = 0; w < EXTRA_WORKERS; w += 1) {
      spawnWorker(w);
    }
    await new Promise((r) => setTimeout(r, 1000));

    // Phase 1: Publish Provisional Key v1 across all shifts
    const v1StartMs = performance.now();
    const pubV1 = await apiJson<{ scoringBatchId: string; jobsQueued: number }>(
      '/answer-keys/provisional',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-admin-secret': ADMIN_SECRET },
        body: JSON.stringify({
          examId,
          changeSummary: `Load Key v1 (${TOTAL_SHEETS} sheets)`,
          papers: shifts.map((shiftCode) => ({
            shiftCode,
            totalQuestions: 150,
            questions: build150Questions(),
          })),
        }),
      },
    );
    if (pubV1.status !== 201 || pubV1.data.jobsQueued !== TOTAL_SHEETS) {
      throw new Error(`Provisional key failed: ${pubV1.status}`);
    }
    const v1BatchId = pubV1.data.scoringBatchId;

    let maxQueueBacklog = TOTAL_SHEETS;
    await pollUntil(
      async () => {
        const b = await evalPrisma.scoringBatch.findUnique({ where: { id: v1BatchId } });
        if (b) {
          maxQueueBacklog = Math.max(maxQueueBacklog, b.totalJobs - b.completedJobs);
        }
        return b;
      },
      (b) => Boolean(b && b.status === 'COMPLETED' && b.completedJobs === TOTAL_SHEETS),
    );

    const v1Version = await pollUntil(
      () => evalPrisma.examResultVersion.findFirst({ where: { examId, answerKeyVersion: 1 } }),
      (v) => Boolean(v),
    );
    const v1DurationMs = performance.now() - v1StartMs;
    if (!v1Version) throw new Error('v1 result version missing');

    // Simulate duplicate job claim calls (verify idempotency + 0 extra rows)
    const sampleJobs = await evalPrisma.scoringJob.findMany({
      where: { batchId: v1BatchId },
      take: 15,
    });
    let duplicateClaimsSkipped = 0;
    for (const j of sampleJobs) {
      const claimDup = await apiJson<{ alreadyCompleted: boolean }>(
        `/internal/scoring/jobs/${j.id}/claim`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-admin-secret': ADMIN_SECRET },
          body: JSON.stringify({ workerId: 'dup-replay-check', redelivered: true }),
        },
      );
      if (claimDup.data.alreadyCompleted) duplicateClaimsSkipped += 1;
    }

    // Verify premature publication check isn't bypassed & publish v1 cleanly
    const pubV1Res = await apiJson<{ publication: { activeResultVersion: number } }>(
      `/results/exams/${examId}/publish`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-admin-secret': ADMIN_SECRET },
        body: '{}',
      },
    );
    if (pubV1Res.status !== 200 || pubV1Res.data.publication.activeResultVersion !== 1) {
      throw new Error('Failed publishing v1 result');
    }

    // Phase 2: Introduce Key v2 + active candidate result reads + worker SIGKILL interruption + recovery!
    const v2StartMs = performance.now();
    const reviseV2 = await apiJson<{ rescoringBatch: { id: string } }>(
      `/answer-keys/exams/${examId}/revise`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-admin-secret': ADMIN_SECRET },
        body: JSON.stringify({
          changeSummary: 'Load v2 key: multi-correct Q5 [A,B] + dropped Q12 + S2 Q8->D',
          papers: [
            {
              shiftCode: 'SHIFT-1',
              totalQuestions: 150,
              questions: [
                { questionNumber: 5, correctOptions: ['A', 'B'], changeReason: 'Multi-correct' },
                { questionNumber: 12, correctOptions: ['A'], isDropped: true, changeReason: 'Dropped' },
              ],
            },
            {
              shiftCode: 'SHIFT-2',
              totalQuestions: 150,
              questions: [{ questionNumber: 8, correctOptions: ['D'], changeReason: 'Changed to D' }],
            },
          ],
          autoTriggerRescoring: true,
        }),
      },
    );
    const v2BatchId = reviseV2.data.rescoringBatch.id;

    // Poll candidate reads concurrently DURING v2 re-scoring & simulate worker kill + recovery!
    let killedWorker = false;
    let recoveredCallDone = false;
    let consistentV1Reads = 0;
    let inconsistentReads = 0;
    const readLatencies: number[] = [];

    const readPollPromise = (async () => {
      while (true) {
        const b = await evalPrisma.scoringBatch.findUnique({ where: { id: v2BatchId } });
        if (!killedWorker && b && b.completedJobs >= Math.min(50, Math.floor(TOTAL_SHEETS / 4))) {
          killedWorker = true;
          const victim = spawnedWorkers.pop();
          if (victim && victim.exitCode === null) victim.kill('SIGKILL');
        }
        if (killedWorker && !recoveredCallDone && b && b.completedJobs < TOTAL_SHEETS) {
          recoveredCallDone = true;
          await apiJson('/internal/scoring/recover', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-admin-secret': ADMIN_SECRET },
            body: JSON.stringify({ examId }),
          });
          spawnWorker(99);
        }

        await Promise.all(
          sampleCandidates.slice(0, 5).map(async (c) => {
            const view = await apiJson<{
              published: boolean;
              resultVersion: number;
              result: { answerKeyVersion: number } | null;
            }>(`/results/application/${c.applicationId}`, {
              headers: { Authorization: `Bearer ${c.token}` },
            });
            readLatencies.push(view.latencyMs);
            if (
              view.status === 200 &&
              view.data.published &&
              view.data.resultVersion === 1 &&
              view.data.result?.answerKeyVersion === 1
            ) {
              consistentV1Reads += 1;
            } else {
              inconsistentReads += 1;
            }
          }),
        );

        if (b && b.status === 'COMPLETED' && b.completedJobs === TOTAL_SHEETS) {
          break;
        }
        await new Promise((r) => setTimeout(r, 150));
      }
    })();

    await readPollPromise;

    const v2Version = await pollUntil(
      () => evalPrisma.examResultVersion.findFirst({ where: { examId, answerKeyVersion: 2 } }),
      (v) => Boolean(v),
    );
    const v2DurationMs = performance.now() - v2StartMs;

    if (inconsistentReads > 0) {
      throw new Error(`Detected ${inconsistentReads} inconsistent candidate reads during v2 re-scoring!`);
    }

    // Atomically promote v2 and verify candidate endpoints now serve v2
    const promoV2 = await apiJson<{ publication: { activeResultVersion: number } }>(
      `/results/exams/${examId}/publish`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-admin-secret': ADMIN_SECRET },
        body: '{}',
      },
    );
    if (promoV2.status !== 200 || promoV2.data.publication.activeResultVersion !== 2) {
      throw new Error('Failed atomic promotion to v2');
    }

    const postPromo = await apiJson<{ resultVersion: number; result: { answerKeyVersion: number } }>(
      `/results/application/${sampleCandidates[0].applicationId}`,
      { headers: { Authorization: `Bearer ${sampleCandidates[0].token}` } },
    );
    if (postPromo.data.resultVersion !== 2 || postPromo.data.result.answerKeyVersion !== 2) {
      throw new Error('Candidate read after promotion did not switch atomically to v2');
    }

    const [evalsV1Count, evalsV2Count, snapV1Count, snapV2Count, v2Batch] = await Promise.all([
      evalPrisma.candidateEvaluation.count({ where: { examId, answerKeyVersion: 1 } }),
      evalPrisma.candidateEvaluation.count({ where: { examId, answerKeyVersion: 2 } }),
      evalPrisma.candidateResultSnapshot.count({ where: { examId, resultVersion: 1 } }),
      evalPrisma.candidateResultSnapshot.count({ where: { examId, resultVersion: 2 } }),
      evalPrisma.scoringBatch.findUniqueOrThrow({ where: { id: v2BatchId } }),
    ]);

    if (
      evalsV1Count !== TOTAL_SHEETS ||
      evalsV2Count !== TOTAL_SHEETS ||
      snapV1Count !== TOTAL_SHEETS ||
      snapV2Count !== TOTAL_SHEETS
    ) {
      throw new Error(
        `Count mismatch: evalV1=${evalsV1Count}, evalV2=${evalsV2Count}, snapV1=${snapV1Count}, snapV2=${snapV2Count}`,
      );
    }

    const sortedReads = [...readLatencies].sort((a, b) => a - b);
    const totalJobsProcessed = TOTAL_SHEETS * 2;
    const totalScoringMs = v1DurationMs + v2DurationMs;
    const cpuDelta = process.cpuUsage(cpuStart);
    const mem = process.memoryUsage();
    const cpus = os.cpus();

    console.log(
      JSON.stringify(
        {
          benchmark: 'load:scoring',
          hardware: {
            cpuModel: cpus[0]?.model ?? 'unknown',
            cpuCores: cpus.length,
            totalMemoryMb: Math.round(os.totalmem() / (1024 * 1024)),
          },
          workload: {
            answerSheets: TOTAL_SHEETS,
            questionsPerSheet: 150,
            shifts: SHIFT_COUNT,
            totalJobsAcrossV1AndV2: totalJobsProcessed,
            workerConsumers: EXTRA_WORKERS + 1,
            workerPrefetch: WORKER_PREFETCH,
          },
          results: {
            v1ScoringAndNormDurationMs: Math.round(v1DurationMs),
            v2RescoringRecoveryAndNormDurationMs: Math.round(v2DurationMs),
            totalScoringDurationMs: Math.round(totalScoringMs),
            jobsProcessed: totalJobsProcessed,
            duplicateClaimsIdempotent: duplicateClaimsSkipped,
            failedJobs: v2Batch.failedJobs,
            peakQueueBacklog: maxQueueBacklog,
            throughputJobsPerSec: Number((totalJobsProcessed / (totalScoringMs / 1000)).toFixed(2)),
            consistentV1ReadsDuringRescoring: consistentV1Reads,
            inconsistentReadsDuringRescoring: inconsistentReads,
            v1EvaluationsVerified: evalsV1Count,
            v2EvaluationsVerified: evalsV2Count,
            v1SnapshotsVerified: snapV1Count,
            v2SnapshotsVerified: snapV2Count,
            v2ResultVersionId: v2Version?.id ?? null,
            candidateReadLatencyMs: {
              samples: readLatencies.length,
              p50: percentile(sortedReads, 50),
              p95: percentile(sortedReads, 95),
              p99: percentile(sortedReads, 99),
            },
            clientProcessStats: {
              userCpuMs: Math.round(cpuDelta.user / 1000),
              systemCpuMs: Math.round(cpuDelta.system / 1000),
              rssMb: Number((mem.rss / (1024 * 1024)).toFixed(1)),
              heapUsedMb: Number((mem.heapUsed / (1024 * 1024)).toFixed(1)),
            },
          },
        },
        null,
        2,
      ),
    );
  } finally {
    for (const child of spawnedWorkers) {
      if (child.exitCode === null && !child.killed) child.kill('SIGKILL');
    }
    await mapWithConcurrency(minioKeys, 24, (k) => storage.deleteObject(k).catch(() => undefined));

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
    await evalPrisma.scanningHub.deleteMany({ where: { hubCode } });
    await appPrisma.recruitment.deleteMany({ where: { id: examId } });

    await Promise.all([appPrisma.$disconnect(), evalPrisma.$disconnect()]);
  }
}

main().catch((err) => {
  console.error('Scoring load test failed:', err);
  process.exit(1);
});
