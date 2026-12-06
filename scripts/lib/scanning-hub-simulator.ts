import { createHash, randomUUID } from 'node:crypto';
import { generateOmrSheetPng } from '../../services/evaluation-service/src/services/omr-image-processor.js';

export type NetworkFailureMode = '503' | 'timeout' | 'connection' | 'mixed';

export interface SimulationCandidateTarget {
  applicationId?: string;
  referenceNumber: string;
}

export interface ScanningHubSimulatorOptions {
  baseUrl?: string;
  hubCode: string;
  hubApiKey: string;
  examId: string;
  shiftCode?: string;
  candidates: SimulationCandidateTarget[];
  batches?: number;
  sheetsPerBatch?: number;
  chunkSizeBytes?: number;
  interruptAfterChunk?: number | null;
  latencyMs?: number;
  failProbability?: number;
  deterministicFailures?: number;
  failureMode?: NetworkFailureMode;
  maxRetries?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  duplicateBatchCount?: number;
  unreadableSheets?: number;
  corruptSheets?: number;
  seed?: number;
  isTestData?: boolean;
  completeBatches?: boolean;
  onLog?: (message: string) => void;
  fetchFn?: typeof fetch;
}

export interface SimulatedSheetReport {
  batchIndex: number;
  batchId: string;
  clientSheetId: string;
  sheetSequence: number;
  referenceNumber: string;
  sheetKind: 'READABLE_OMR' | 'UNREADABLE_MULTIMARK' | 'UNREADABLE_SMUDGE' | 'UNREADABLE_MISSING_FIDUCIALS' | 'CORRUPT_BINARY';
  uploadMode: 'SINGLE' | 'CHUNKED';
  interruptedAndResumed: boolean;
  missingChunksOnResume: number[];
  retryAttemptsUsed: number;
  injectedFailuresHit: number;
  outcome: 'UPLOADED_VERIFIED' | 'CORRUPT_REJECTED' | 'FAILED_AFTER_RETRIES';
  backendIngestionStatus?: string;
  error?: string;
}

export interface SimulatedBatchReport {
  batchIndex: number;
  batchId: string;
  idempotencyKey: string;
  duplicateBatchCalls: number;
  duplicateBatchDetected: boolean;
  duplicateCompletionDetected: boolean;
  completionStatus: string;
  ingestedSheetCount: number;
  manualReviewCount: number;
  failedSheetCount: number;
}

export interface ScanningHubSimulationReport {
  hubCode: string;
  examId: string;
  shiftCode: string;
  seed: number;
  totalBatches: number;
  totalSheetsAttempted: number;
  successfulUploads: number;
  failedUploads: number;
  interruptedResumedCount: number;
  duplicateBatchesInjected: number;
  duplicateBatchesBlocked: number;
  networkFailuresInjected: number;
  totalRetriesPerformed: number;
  backendCounts: {
    ingestedSheets: number;
    manualReviewSheets: number;
    failedSheets: number;
  };
  batches: SimulatedBatchReport[];
  sheets: SimulatedSheetReport[];
}

export function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sanitizeMessage(msg: string, hubApiKey: string): string {
  if (!hubApiKey) return msg;
  return msg.split(hubApiKey).join('[REDACTED_HUB_KEY]');
}

function build150Answers(seedOffset: number): Record<string, string> {
  const opts = ['A', 'B', 'C', 'D'];
  const answers: Record<string, string> = {};
  for (let q = 1; q <= 150; q += 1) {
    answers[String(q)] = opts[(q + seedOffset) % 4]!;
  }
  return answers;
}

class FaultInjectingHubHttpClient {
  private readonly baseUrl: string;
  private readonly hubApiKey: string;
  private readonly latencyMs: number;
  private readonly failProbability: number;
  private remainingDeterministicFailures: number;
  private readonly failureMode: NetworkFailureMode;
  private readonly maxRetries: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly rng: () => number;
  private readonly fetchImpl: typeof fetch;
  private readonly log: (msg: string) => void;

  public totalInjectedFailures = 0;
  public totalRetries = 0;

  constructor(params: {
    baseUrl: string;
    hubApiKey: string;
    latencyMs: number;
    failProbability: number;
    deterministicFailures: number;
    failureMode: NetworkFailureMode;
    maxRetries: number;
    baseBackoffMs: number;
    maxBackoffMs: number;
    rng: () => number;
    fetchImpl: typeof fetch;
    log: (msg: string) => void;
  }) {
    this.baseUrl = params.baseUrl.replace(/\/+$/, '');
    this.hubApiKey = params.hubApiKey;
    this.latencyMs = params.latencyMs;
    this.failProbability = params.failProbability;
    this.remainingDeterministicFailures = params.deterministicFailures;
    this.failureMode = params.failureMode;
    this.maxRetries = params.maxRetries;
    this.baseBackoffMs = params.baseBackoffMs;
    this.maxBackoffMs = params.maxBackoffMs;
    this.rng = params.rng;
    this.fetchImpl = params.fetchImpl;
    this.log = params.log;
  }

  private pickFailureKind(): '503' | 'timeout' | 'connection' {
    if (this.failureMode !== 'mixed') {
      return this.failureMode;
    }
    const r = this.rng();
    if (r < 0.45) return '503';
    if (r < 0.75) return 'timeout';
    return 'connection';
  }

  private shouldInjectFailure(): boolean {
    if (this.remainingDeterministicFailures > 0) {
      this.remainingDeterministicFailures -= 1;
      return true;
    }
    if (this.failProbability > 0 && this.rng() < this.failProbability) {
      return true;
    }
    return false;
  }

  public async requestJson<T>(
    urlPath: string,
    makeInit: () => RequestInit,
    options: { allowFaultInjection?: boolean } = {},
  ): Promise<{
    status: number;
    data: T;
    attempts: number;
    retriesUsed: number;
    injectedFailures: number;
  }> {
    let retriesUsed = 0;
    let injectedFailures = 0;
    const allowFaults = options.allowFaultInjection ?? true;

    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      if (this.latencyMs > 0) {
        await sleep(this.latencyMs);
      }

      if (allowFaults && this.shouldInjectFailure()) {
        injectedFailures += 1;
        this.totalInjectedFailures += 1;
        const kind = this.pickFailureKind();
        const transientMsg =
          kind === '503'
            ? `Simulated HTTP 503 Service Unavailable on ${urlPath}`
            : kind === 'timeout'
              ? `Simulated request timeout after ${Math.max(50, this.latencyMs)}ms on ${urlPath}`
              : `Simulated ECONNRESET socket failure on ${urlPath}`;

        this.log(`[fault] ${transientMsg} (attempt ${attempt + 1}/${this.maxRetries + 1})`);

        if (attempt < this.maxRetries) {
          retriesUsed += 1;
          this.totalRetries += 1;
          const backoff = Math.min(this.maxBackoffMs, this.baseBackoffMs * 2 ** attempt);
          await sleep(backoff);
          continue;
        }

        throw new Error(`Exceeded maxRetries (${this.maxRetries}): ${transientMsg}`);
      }

      try {
        const init = makeInit();
        const existingHeaders = new Headers(init.headers);
        existingHeaders.set('Authorization', `Hub ${this.hubApiKey}`);
        const res = await this.fetchImpl(`${this.baseUrl}${urlPath}`, {
          ...init,
          headers: existingHeaders,
        });

        const text = await res.text();
        let parsed: unknown = {};
        try {
          parsed = text ? JSON.parse(text) : {};
        } catch {
          parsed = { raw: text };
        }

        if (res.status >= 500 || res.status === 429) {
          const msg = `Server HTTP ${res.status} on ${urlPath}`;
          if (attempt < this.maxRetries) {
            retriesUsed += 1;
            this.totalRetries += 1;
            const backoff = Math.min(this.maxBackoffMs, this.baseBackoffMs * 2 ** attempt);
            this.log(`[retry] ${msg}; backing off ${backoff}ms`);
            await sleep(backoff);
            continue;
          }
          throw new Error(`Exceeded maxRetries (${this.maxRetries}): ${msg}`);
        }

        return {
          status: res.status,
          data: parsed as T,
          attempts: attempt + 1,
          retriesUsed,
          injectedFailures,
        };
      } catch (err) {
        const errMsg = sanitizeMessage(err instanceof Error ? err.message : String(err), this.hubApiKey);
        if (errMsg.startsWith('Exceeded maxRetries')) {
          throw new Error(errMsg);
        }
        if (attempt < this.maxRetries) {
          retriesUsed += 1;
          this.totalRetries += 1;
          const backoff = Math.min(this.maxBackoffMs, this.baseBackoffMs * 2 ** attempt);
          this.log(`[retry] Network error on ${urlPath}: ${errMsg}; backoff ${backoff}ms`);
          await sleep(backoff);
          continue;
        }
        throw new Error(`Exceeded maxRetries (${this.maxRetries}): ${errMsg}`);
      }
    }

    throw new Error(`Exhausted retries on ${urlPath}`);
  }
}

export async function runScanningHubSimulation(
  opts: ScanningHubSimulatorOptions,
): Promise<ScanningHubSimulationReport> {
  const seed = opts.seed ?? 20261206;
  const rng = createSeededRng(seed);
  const baseUrl = opts.baseUrl ?? 'http://localhost:3003';
  const shiftCode = opts.shiftCode ?? 'SHIFT-1';
  const batchesCount = Math.max(1, opts.batches ?? 1);
  const sheetsPerBatch = Math.max(1, opts.sheetsPerBatch ?? opts.candidates.length);
  const chunkSizeBytes = Math.max(512, opts.chunkSizeBytes ?? 32768);
  const interruptAfterChunk =
    opts.interruptAfterChunk !== undefined ? opts.interruptAfterChunk : null;
  const duplicateBatchCount = Math.max(0, opts.duplicateBatchCount ?? 0);
  const unreadableTarget = Math.max(0, opts.unreadableSheets ?? 0);
  const corruptTarget = Math.max(0, opts.corruptSheets ?? 0);
  const log = opts.onLog ?? (() => undefined);

  const client = new FaultInjectingHubHttpClient({
    baseUrl,
    hubApiKey: opts.hubApiKey,
    latencyMs: Math.max(0, opts.latencyMs ?? 0),
    failProbability: Math.max(0, Math.min(1, opts.failProbability ?? 0)),
    deterministicFailures: Math.max(0, opts.deterministicFailures ?? 0),
    failureMode: opts.failureMode ?? '503',
    maxRetries: Math.max(0, opts.maxRetries ?? 3),
    baseBackoffMs: Math.max(5, opts.baseBackoffMs ?? 40),
    maxBackoffMs: Math.max(50, opts.maxBackoffMs ?? 800),
    rng,
    fetchImpl: opts.fetchFn ?? fetch,
    log,
  });

  if (opts.candidates.length === 0) {
    throw new Error('At least 1 target candidate referenceNumber is required for simulation');
  }

  const batchReports: SimulatedBatchReport[] = [];
  const sheetReports: SimulatedSheetReport[] = [];
  let successfulUploads = 0;
  let failedUploads = 0;
  let interruptedResumedCount = 0;
  let duplicateBatchesBlocked = 0;

  const totalSheetsPlanned = batchesCount * sheetsPerBatch;
  const corruptStart = Math.max(0, totalSheetsPlanned - corruptTarget);
  const unreadableStart = Math.max(0, corruptStart - unreadableTarget);
  let candCursor = 0;

  for (let bIdx = 0; bIdx < batchesCount; bIdx += 1) {
    const idempotencyKey = `sim-${opts.hubCode.toLowerCase()}-${seed}-b${bIdx + 1}-${randomUUID().slice(0, 6)}`;

    const createRes = await client.requestJson<{
      batch: { id: string; status: string };
      duplicateBatch: boolean;
      message?: string;
    }>(
      '/scanning/batches',
      () => ({
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          hubCode: opts.hubCode,
          examId: opts.examId,
          shiftCode,
          idempotencyKey,
          expectedSheetCount: sheetsPerBatch,
          isTestData: opts.isTestData ?? true,
        }),
      }),
      { allowFaultInjection: false },
    );

    if (createRes.status < 200 || createRes.status >= 300) {
      throw new Error(
        `Failed to create batch on scanning API (HTTP ${createRes.status}): ${JSON.stringify(createRes.data)}`,
      );
    }

    const batchId = createRes.data.batch.id;
    let duplicateBatchDetected = false;

    for (let d = 0; d < duplicateBatchCount; d += 1) {
      const dupRes = await client.requestJson<{
        batch: { id: string };
        duplicateBatch: boolean;
      }>('/scanning/batches', () => ({
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          hubCode: opts.hubCode,
          examId: opts.examId,
          shiftCode,
          idempotencyKey,
          expectedSheetCount: sheetsPerBatch,
          isTestData: opts.isTestData ?? true,
        }),
      }));
      if (dupRes.data.duplicateBatch && dupRes.data.batch.id === batchId) {
        duplicateBatchDetected = true;
        duplicateBatchesBlocked += 1;
      }
    }

    for (let sIdx = 0; sIdx < sheetsPerBatch; sIdx += 1) {
      const candidate = opts.candidates[candCursor % opts.candidates.length]!;
      candCursor += 1;

      const sheetSequence = sIdx + 1;
      const clientSheetId = `SIM-${seed}-B${bIdx + 1}-S${sheetSequence}`;

      // Assign realistic sheet artifacts (readable first, then unreadable, then corrupt)
      const globalSheetIdx = bIdx * sheetsPerBatch + sIdx;
      let sheetKind: SimulatedSheetReport['sheetKind'] = 'READABLE_OMR';
      let pngBuffer: Buffer;
      if (globalSheetIdx >= corruptStart) {
        sheetKind = 'CORRUPT_BINARY';
        // Valid PNG magic signature followed by truncated/corrupted IDAT bytes so
        // MinIO upload succeeds and ingestion-time OMR PNG decoding flags FAILED.
        pngBuffer = Buffer.concat([
          Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
          Buffer.from(`CORRUPTED_PNG_PAYLOAD_${seed}_${sheetSequence}`, 'utf8'),
        ]);
      } else if (globalSheetIdx >= unreadableStart) {
        const unreadableOrd = globalSheetIdx - unreadableStart;
        const modeMod = unreadableOrd % 3;
        const baseAnswers = build150Answers(candCursor);
        if (modeMod === 0) {
          sheetKind = 'UNREADABLE_MULTIMARK';
          pngBuffer = generateOmrSheetPng({
            responses: baseAnswers,
            multiMarkQuestions: [
              { questionNumber: 1, options: ['A', 'B'] },
              { questionNumber: 2, options: ['C', 'D'] },
            ],
          });
        } else if (modeMod === 1) {
          sheetKind = 'UNREADABLE_SMUDGE';
          pngBuffer = generateOmrSheetPng({
            responses: baseAnswers,
            smudgeQuestions: [
              { questionNumber: 1, option: baseAnswers['1'] === 'A' ? 'B' : 'A', darkness: 95 },
            ],
            noiseAmplitude: 32,
          });
        } else {
          sheetKind = 'UNREADABLE_MISSING_FIDUCIALS';
          pngBuffer = generateOmrSheetPng({
            responses: baseAnswers,
            omitFiducials: true,
          });
        }
      } else {
        const answers = build150Answers(candCursor);
        pngBuffer = generateOmrSheetPng({
          responses: answers,
          rotationDeg: Number(((rng() - 0.5) * 1.4).toFixed(2)),
          brightnessShift: Math.round((rng() - 0.5) * 10),
        });
      }

      const fileSha256 = createHash('sha256').update(pngBuffer).digest('hex');
      const useChunked =
        (interruptAfterChunk !== null && sIdx === 0) || pngBuffer.length > chunkSizeBytes;

      const retriesBeforeSheet = client.totalRetries;
      const faultsBeforeSheet = client.totalInjectedFailures;
      let missingOnResume: number[] = [];
      let interruptedAndResumed = false;

      try {
        if (useChunked) {
          const effectiveChunkSize =
            interruptAfterChunk !== null && sIdx === 0
              ? Math.max(512, Math.floor(pngBuffer.length / Math.max(2, interruptAfterChunk + 1)))
              : chunkSizeBytes;

          const totalChunks = Math.max(1, Math.ceil(pngBuffer.length / effectiveChunkSize));
          const init1 = await client.requestJson<{
            sheet: { id: string };
            missingChunkIndices: number[];
          }>(`/scanning/batches/${batchId}/sheets/chunked/init`, () => ({
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              clientSheetId,
              sheetSequence,
              ...(candidate.applicationId ? { applicationId: candidate.applicationId } : {}),
              referenceNumber: candidate.referenceNumber,
              fileName: `${clientSheetId}.png`,
              fileSize: pngBuffer.length,
              expectedSha256: fileSha256,
              totalChunks,
            }),
          }));
          if (init1.status >= 400) {
            throw new Error(`Chunk init failed with HTTP ${init1.status}: ${JSON.stringify(init1.data)}`);
          }

          const sheetId = init1.data.sheet.id;
          const stopAt =
            interruptAfterChunk !== null && sIdx === 0
              ? Math.min(totalChunks - 1, Math.max(1, interruptAfterChunk))
              : totalChunks;

          for (let c = 0; c < stopAt; c += 1) {
            const slice = pngBuffer.subarray(c * effectiveChunkSize, (c + 1) * effectiveChunkSize);
            const cSha = createHash('sha256').update(slice).digest('hex');
            const putRes = await client.requestJson<Record<string, unknown>>(
              `/scanning/sheets/${sheetId}/chunks/${c}`,
              () => {
                const fd = new FormData();
                fd.set('file', new Blob([new Uint8Array(slice)]), `chunk-${c}.part`);
                fd.set('expectedChunkSha256', cSha);
                return { method: 'PUT', body: fd };
              },
            );
            if (putRes.status >= 400) {
              throw new Error(`Chunk ${c} upload failed with HTTP ${putRes.status}`);
            }
          }

          if (interruptAfterChunk !== null && sIdx === 0 && stopAt < totalChunks) {
            interruptedAndResumed = true;
            interruptedResumedCount += 1;
            log(`[interrupt] Connection paused on ${clientSheetId} after ${stopAt}/${totalChunks} chunks; resuming...`);

            const initResume = await client.requestJson<{
              sheet: { id: string };
              missingChunkIndices: number[];
            }>(`/scanning/batches/${batchId}/sheets/chunked/init`, () => ({
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                clientSheetId,
                sheetSequence,
                ...(candidate.applicationId ? { applicationId: candidate.applicationId } : {}),
                referenceNumber: candidate.referenceNumber,
                fileName: `${clientSheetId}.png`,
                fileSize: pngBuffer.length,
                expectedSha256: fileSha256,
                totalChunks,
              }),
            }));
            missingOnResume = initResume.data.missingChunkIndices ?? [];

            for (const c of missingOnResume) {
              const slice = pngBuffer.subarray(c * effectiveChunkSize, (c + 1) * effectiveChunkSize);
              const cSha = createHash('sha256').update(slice).digest('hex');
              const putRes = await client.requestJson<Record<string, unknown>>(
                `/scanning/sheets/${sheetId}/chunks/${c}`,
                () => {
                  const fd = new FormData();
                  fd.set('file', new Blob([new Uint8Array(slice)]), `chunk-${c}.part`);
                  fd.set('expectedChunkSha256', cSha);
                  return { method: 'PUT', body: fd };
                },
              );
              if (putRes.status >= 400) {
                throw new Error(`Resumed chunk ${c} failed with HTTP ${putRes.status}`);
              }
            }
          }

          const commitRes = await client.requestJson<Record<string, unknown>>(
            `/scanning/sheets/${sheetId}/chunked/commit`,
            () => ({
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({}),
            }),
          );
          if (commitRes.status >= 400) {
            throw new Error(`Chunk commit returned HTTP ${commitRes.status}`);
          }
        } else {
          const uploadRes = await client.requestJson<Record<string, unknown>>(
            `/scanning/batches/${batchId}/sheets`,
            () => {
              const fd = new FormData();
              fd.set('file', new Blob([new Uint8Array(pngBuffer)], { type: 'image/png' }), `${clientSheetId}.png`);
              fd.set('clientSheetId', clientSheetId);
              fd.set('sheetSequence', String(sheetSequence));
              if (candidate.applicationId) fd.set('applicationId', candidate.applicationId);
              fd.set('referenceNumber', candidate.referenceNumber);
              fd.set('expectedSha256', fileSha256);
              return { method: 'POST', body: fd };
            },
          );
          if (uploadRes.status >= 400) {
            throw new Error(`Sheet upload returned HTTP ${uploadRes.status}: ${JSON.stringify(uploadRes.data)}`);
          }
        }

        successfulUploads += 1;
        sheetReports.push({
          batchIndex: bIdx + 1,
          batchId,
          clientSheetId,
          sheetSequence,
          referenceNumber: candidate.referenceNumber,
          sheetKind,
          uploadMode: useChunked ? 'CHUNKED' : 'SINGLE',
          interruptedAndResumed,
          missingChunksOnResume: missingOnResume,
          retryAttemptsUsed: client.totalRetries - retriesBeforeSheet,
          injectedFailuresHit: client.totalInjectedFailures - faultsBeforeSheet,
          outcome: 'UPLOADED_VERIFIED',
        });
      } catch (err) {
        failedUploads += 1;
        sheetReports.push({
          batchIndex: bIdx + 1,
          batchId,
          clientSheetId,
          sheetSequence,
          referenceNumber: candidate.referenceNumber,
          sheetKind,
          uploadMode: useChunked ? 'CHUNKED' : 'SINGLE',
          interruptedAndResumed,
          missingChunksOnResume: missingOnResume,
          retryAttemptsUsed: client.totalRetries - retriesBeforeSheet,
          injectedFailuresHit: client.totalInjectedFailures - faultsBeforeSheet,
          outcome: 'FAILED_AFTER_RETRIES',
          error: sanitizeMessage(err instanceof Error ? err.message : String(err), opts.hubApiKey),
        });
      }
    }

    let completionStatus = createRes.data.batch.status;
    let ingestedSheetCount = 0;
    let manualReviewCount = 0;
    let failedSheetCount = 0;
    let duplicateCompletionDetected = false;

    if (opts.completeBatches ?? true) {
      const compRes = await client.requestJson<{
        batch: {
          status: string;
          ingestedSheetCount: number;
          manualReviewCount: number;
          failedSheetCount: number;
        };
        duplicateCompletion: boolean;
      }>(`/scanning/batches/${batchId}/complete`, () => ({
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      }));

      if (compRes.status >= 200 && compRes.status < 300) {
        completionStatus = compRes.data.batch.status;
        ingestedSheetCount = compRes.data.batch.ingestedSheetCount;
        manualReviewCount = compRes.data.batch.manualReviewCount;
        failedSheetCount = compRes.data.batch.failedSheetCount;

        for (let d = 0; d < duplicateBatchCount; d += 1) {
          const dupComp = await client.requestJson<{
            duplicateCompletion: boolean;
            answerSheetsCreated: number;
          }>(`/scanning/batches/${batchId}/complete`, () => ({
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({}),
          }));
          if (dupComp.data.duplicateCompletion && dupComp.data.answerSheetsCreated === 0) {
            duplicateCompletionDetected = true;
            duplicateBatchesBlocked += 1;
          }
        }
      }

      // Fetch authoritative sheet ingestion statuses from backend API
      const detailRes = await client.requestJson<{
        sheets: Array<{ clientSheetId: string; ingestionStatus: string }>;
      }>(`/scanning/batches/${batchId}?includeSheets=true`, () => ({ method: 'GET' }), {
        allowFaultInjection: false,
      });
      if (detailRes.status === 200 && Array.isArray(detailRes.data.sheets)) {
        const statusByClientId = new Map(
          detailRes.data.sheets.map((s) => [s.clientSheetId, s.ingestionStatus]),
        );
        for (const sr of sheetReports) {
          if (sr.batchId === batchId) {
            sr.backendIngestionStatus = statusByClientId.get(sr.clientSheetId);
          }
        }
      }
    }

    batchReports.push({
      batchIndex: bIdx + 1,
      batchId,
      idempotencyKey,
      duplicateBatchCalls: duplicateBatchCount,
      duplicateBatchDetected,
      duplicateCompletionDetected,
      completionStatus,
      ingestedSheetCount,
      manualReviewCount,
      failedSheetCount,
    });
  }

  return {
    hubCode: opts.hubCode,
    examId: opts.examId,
    shiftCode,
    seed,
    totalBatches: batchReports.length,
    totalSheetsAttempted: sheetReports.length,
    successfulUploads,
    failedUploads,
    interruptedResumedCount,
    duplicateBatchesInjected: duplicateBatchCount * batchReports.length,
    duplicateBatchesBlocked,
    networkFailuresInjected: client.totalInjectedFailures,
    totalRetriesPerformed: client.totalRetries,
    backendCounts: {
      ingestedSheets: batchReports.reduce((acc, b) => acc + b.ingestedSheetCount, 0),
      manualReviewSheets: batchReports.reduce((acc, b) => acc + b.manualReviewCount, 0),
      failedSheets: batchReports.reduce((acc, b) => acc + b.failedSheetCount, 0),
    },
    batches: batchReports,
    sheets: sheetReports,
  };
}
