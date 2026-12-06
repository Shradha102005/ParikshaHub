import { randomUUID } from 'node:crypto';
import os from 'node:os';
import jwt from 'jsonwebtoken';
import {
  AnswerSheetProcessingStatus,
  PrismaClient as EvalPrismaClient,
  ResultPublicationStatus,
  ResultVersionStatus,
} from '../services/evaluation-service/generated/prisma/index.js';

const EVAL_API_URL = process.env.EVALUATION_API_URL ?? 'http://localhost:3003';
const EVAL_DATABASE_URL =
  process.env.EVALUATION_DATABASE_URL ??
  'postgresql://pariksha_admin:change_me_postgres_password@localhost:5432/evaluation_db?schema=public';
const JWT_SECRET =
  process.env.JWT_SECRET ?? 'change_me_jwt_signing_secret_at_least_32_chars';

const CANDIDATE_COUNT = Number(process.env.LOAD_RESULTS_CANDIDATES ?? 100);
const TOTAL_REQUESTS = Number(process.env.LOAD_RESULTS_REQUESTS ?? 1000);
const CONCURRENCY = Number(process.env.LOAD_RESULTS_CONCURRENCY ?? 25);

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx]!.toFixed(2));
}

async function runPool<T>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  let cursor = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const idx = cursor;
      cursor += 1;
      if (idx >= items.length) return;
      await worker(items[idx]!, idx);
    }
  });
  await Promise.all(runners);
}

async function main() {
  const evalPrisma = new EvalPrismaClient({ datasources: { db: { url: EVAL_DATABASE_URL } } });
  await evalPrisma.$connect();

  const tag = randomUUID().slice(0, 8);
  const examId = randomUUID();
  const hubCode = `HUB-LR-${tag.toUpperCase()}`;

  try {
    const hub = await evalPrisma.scanningHub.create({
      data: {
        hubCode,
        hubName: 'Load Results Test Hub',
        apiKeyHash: `hash-${tag}`,
      },
    });

    const batch = await evalPrisma.scanBatch.create({
      data: {
        hubId: hub.id,
        examId,
        shiftCode: 'SHIFT-1',
        idempotencyKey: `lr-${tag}`,
        expectedSheetCount: CANDIDATE_COUNT,
        uploadedSheetCount: CANDIDATE_COUNT,
        ingestedSheetCount: CANDIDATE_COUNT,
        isTestData: true,
      },
    });

    const keyRev = await evalPrisma.answerKeyRevision.create({
      data: {
        examId,
        versionNumber: 1,
        changeSummary: 'Result lookup load test key',
        papers: {
          create: {
            examId,
            shiftCode: 'SHIFT-1',
            totalQuestions: 150,
          },
        },
      },
    });

    const normRun = await evalPrisma.normalisationRun.create({
      data: {
        examId,
        normalisationVersion: 1,
        answerKeyVersion: 1,
        totalCandidates: CANDIDATE_COUNT,
        overallMean: 120,
        overallStdDev: 10,
        shiftStatsJson: {
          'SHIFT-1': { shiftCode: 'SHIFT-1', candidateCount: CANDIDATE_COUNT, mean: 120, stdDev: 10 },
        },
      },
    });

    const resVer = await evalPrisma.examResultVersion.create({
      data: {
        examId,
        resultVersion: 1,
        answerKeyRevisionId: keyRev.id,
        answerKeyVersion: 1,
        normalisationRunId: normRun.id,
        normalisationVersion: 1,
        totalCandidates: CANDIDATE_COUNT,
        overallMean: 120,
        overallStdDev: 10,
        status: ResultVersionStatus.ACTIVE,
        publishedAt: new Date(),
      },
    });

    await evalPrisma.examResultPublication.create({
      data: {
        examId,
        resultVersion: 1,
        activeResultVersion: 1,
        status: ResultPublicationStatus.PUBLISHED,
        answerKeyVersion: 1,
        normalisationVersion: 1,
        publishedAt: new Date(),
      },
    });

    const candidates = Array.from({ length: CANDIDATE_COUNT }, (_, i) => {
      const userId = randomUUID();
      const candidateId = randomUUID();
      const applicationId = randomUUID();
      const refNo = `PH-LR-${tag.toUpperCase()}-${String(i + 1).padStart(4, '0')}`;
      const token = jwt.sign(
        { sub: userId, role: 'CANDIDATE', email: `lr.${tag}.${i}@parikshahub.test` },
        JWT_SECRET,
        { expiresIn: '1h' },
      );
      return {
        idx: i,
        userId,
        candidateId,
        applicationId,
        refNo,
        token,
        rawMarks: 110 + (i % 35),
        normalisedMarks: 112 + (i % 35) * 0.9,
      };
    });

    for (const c of candidates) {
      const shaHex = `sha-${tag}-${String(c.idx + 1).padStart(4, '0')}`.padEnd(64, '0');
      const sheet = await evalPrisma.scanUploadSheet.create({
        data: {
          batchId: batch.id,
          hubId: hub.id,
          examId,
          shiftCode: 'SHIFT-1',
          clientSheetId: `LR-${c.idx + 1}`,
          sheetSequence: c.idx + 1,
          applicationId: c.applicationId,
          candidateId: c.candidateId,
          userId: c.userId,
          referenceNumber: c.refNo,
          fileName: `lr-${c.idx + 1}.png`,
          mimeType: 'image/png',
          fileSize: 1024,
          expectedSha256: shaHex,
          actualSha256: shaHex,
          objectKey: `load-results/${tag}/${c.idx + 1}.png`,
          ingestionStatus: 'INGESTED',
        },
      });

      const answerSheet = await evalPrisma.answerSheet.create({
        data: {
          examId,
          shiftCode: 'SHIFT-1',
          applicationId: c.applicationId,
          candidateId: c.candidateId,
          userId: c.userId,
          referenceNumber: c.refNo,
          hubId: hub.id,
          batchId: batch.id,
          uploadSheetId: sheet.id,
          bucket: 'candidate-documents',
          objectKey: sheet.objectKey!,
          fileSha256: shaHex,
          responses: { '1': 'A' },
          processingStatus: AnswerSheetProcessingStatus.SCORED,
        },
      });

      const evaluation = await evalPrisma.candidateEvaluation.create({
        data: {
          examId,
          shiftCode: 'SHIFT-1',
          answerSheetId: answerSheet.id,
          applicationId: c.applicationId,
          candidateId: c.candidateId,
          userId: c.userId,
          referenceNumber: c.refNo,
          answerKeyRevisionId: keyRev.id,
          answerKeyVersion: 1,
          rawMarks: c.rawMarks,
          maxMarks: 150,
          correctCount: Math.round(c.rawMarks),
          wrongCount: 0,
          blankCount: 150 - Math.round(c.rawMarks),
          droppedAwardedCount: 0,
          questionBreakdown: [],
        },
      });

      await evalPrisma.candidateResultSnapshot.create({
        data: {
          resultVersionId: resVer.id,
          examId,
          resultVersion: 1,
          shiftCode: 'SHIFT-1',
          answerSheetId: answerSheet.id,
          applicationId: c.applicationId,
          candidateId: c.candidateId,
          userId: c.userId,
          referenceNumber: c.refNo,
          answerKeyRevisionId: keyRev.id,
          answerKeyVersion: 1,
          normalisationRunId: normRun.id,
          normalisationVersion: 1,
          evaluationId: evaluation.id,
          rawMarks: c.rawMarks,
          maxMarks: 150,
          correctCount: Math.round(c.rawMarks),
          wrongCount: 0,
          blankCount: 150 - Math.round(c.rawMarks),
          droppedAwardedCount: 0,
          normalisedMarks: c.normalisedMarks,
        },
      });
    }

    const requestIndices = Array.from({ length: TOTAL_REQUESTS }, (_, i) => i);
    const latenciesMs: number[] = [];
    let successfulAppReads = 0;
    let successfulMeReads = 0;
    let failedReads = 0;
    let inconsistentReads = 0;

    const startMs = Date.now();
    await runPool(requestIndices, CONCURRENCY, async (reqIdx) => {
      const c = candidates[reqIdx % candidates.length]!;
      const useMe = reqIdx % 4 === 0;
      const url = useMe
        ? `${EVAL_API_URL}/results/me`
        : `${EVAL_API_URL}/results/application/${c.applicationId}`;

      const t0 = performance.now();
      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${c.token}` },
      });
      const elapsed = performance.now() - t0;
      latenciesMs.push(elapsed);

      if (!res.ok) {
        failedReads += 1;
        return;
      }

      const body = (await res.json()) as Record<string, unknown>;
      if (useMe) {
        const list = Array.isArray(body.results)
          ? (body.results as Array<Record<string, unknown>>)
          : [];
        const match = list.find((r) => r.applicationId === c.applicationId);
        if (
          !match ||
          match.published !== true ||
          match.resultVersion !== 1 ||
          (match.result as { rawMarks?: number } | undefined)?.rawMarks !== c.rawMarks
        ) {
          inconsistentReads += 1;
        } else {
          successfulMeReads += 1;
        }
      } else {
        if (
          body.published !== true ||
          body.resultVersion !== 1 ||
          (body.result as { rawMarks?: number } | undefined)?.rawMarks !== c.rawMarks
        ) {
          inconsistentReads += 1;
        } else {
          successfulAppReads += 1;
        }
      }
    });
    const totalDurationMs = Date.now() - startMs;

    latenciesMs.sort((a, b) => a - b);
    const totalSuccess = successfulAppReads + successfulMeReads;
    const throughputRequestsPerSec = Number(
      ((TOTAL_REQUESTS / Math.max(1, totalDurationMs)) * 1000).toFixed(2),
    );
    const cpus = os.cpus();
    const mem = process.memoryUsage();

    const report = {
      benchmark: 'load:results',
      hardware: {
        cpuModel: cpus[0]?.model ?? 'unknown',
        cpuCores: cpus.length,
        totalMemoryMb: Math.round(os.totalmem() / (1024 * 1024)),
      },
      workload: {
        seededCandidates: CANDIDATE_COUNT,
        totalRequests: TOTAL_REQUESTS,
        concurrency: CONCURRENCY,
        appEndpointMixPct: 75,
        meEndpointMixPct: 25,
      },
      results: {
        totalDurationMs,
        successfulReads: totalSuccess,
        successfulApplicationReads: successfulAppReads,
        successfulMeReads,
        failedReads,
        inconsistentReads,
        throughputRequestsPerSec,
        latencyMs: {
          samples: latenciesMs.length,
          p50: percentile(latenciesMs, 50),
          p95: percentile(latenciesMs, 95),
          p99: percentile(latenciesMs, 99),
        },
        clientMemoryMb: {
          rss: Number((mem.rss / (1024 * 1024)).toFixed(1)),
          heapUsed: Number((mem.heapUsed / (1024 * 1024)).toFixed(1)),
        },
      },
    };

    console.log(JSON.stringify(report, null, 2));

    if (failedReads > 0 || inconsistentReads > 0 || totalSuccess !== TOTAL_REQUESTS) {
      throw new Error(
        `Result-lookup load check failed: success=${totalSuccess}/${TOTAL_REQUESTS}, failed=${failedReads}, inconsistent=${inconsistentReads}`,
      );
    }
  } finally {
    await evalPrisma.candidateResultSnapshot.deleteMany({ where: { examId } }).catch(() => undefined);
    await evalPrisma.examResultPublication.deleteMany({ where: { examId } }).catch(() => undefined);
    await evalPrisma.examResultVersion.deleteMany({ where: { examId } }).catch(() => undefined);
    await evalPrisma.normalisationRun.deleteMany({ where: { examId } }).catch(() => undefined);
    await evalPrisma.candidateEvaluation.deleteMany({ where: { examId } }).catch(() => undefined);
    await evalPrisma.answerSheet.deleteMany({ where: { examId } }).catch(() => undefined);
    await evalPrisma.scanUploadSheet.deleteMany({ where: { examId } }).catch(() => undefined);
    await evalPrisma.scanBatch.deleteMany({ where: { examId } }).catch(() => undefined);
    await evalPrisma.answerKeyRevision.deleteMany({ where: { examId } }).catch(() => undefined);
    await evalPrisma.scanningHub.deleteMany({ where: { hubCode } }).catch(() => undefined);
    await evalPrisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
