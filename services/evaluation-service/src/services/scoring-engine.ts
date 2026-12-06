import { createHash } from 'node:crypto';
import { BadRequestError } from '../errors.js';
import {
  OMR_PROCESSING_VERSION,
  processOmrPngBuffer,
  type OmrQuestionFlag,
} from './omr-image-processor.js';

export const DEFAULT_TOTAL_QUESTIONS = 150;

export type QuestionOutcome = 'CORRECT' | 'WRONG' | 'BLANK' | 'DROPPED_AWARDED';

export interface AnswerKeyQuestionRule {
  questionNumber: number;
  correctOptions: string[];
  isDropped: boolean;
  marksCorrect: number;
  marksWrong: number;
  changeReason?: string | null;
}

export interface QuestionBreakdownItem {
  questionNumber: number;
  candidateAnswer: string | null;
  correctOptions: string[];
  isDropped: boolean;
  outcome: QuestionOutcome;
  marksAwarded: number;
}

export interface SheetScoreSummary {
  rawMarks: number;
  maxMarks: number;
  correctCount: number;
  wrongCount: number;
  blankCount: number;
  droppedAwardedCount: number;
  questionBreakdown: QuestionBreakdownItem[];
}

export interface AnswerKeyQuestionDiff {
  questionNumber: number;
  previousCorrectOptions: string[];
  nextCorrectOptions: string[];
  previousIsDropped: boolean;
  nextIsDropped: boolean;
  changeReason: string | null;
}

export interface ShiftNormalisationStats {
  shiftCode: string;
  candidateCount: number;
  mean: number;
  stdDev: number;
  minRawMarks: number;
  maxRawMarks: number;
}

export interface NormalisationComputationResult {
  totalCandidates: number;
  overallMean: number;
  overallStdDev: number;
  shiftStats: Record<string, ShiftNormalisationStats>;
  normalisedByApplicationId: Record<string, number>;
}

export interface ScanExtractionResult {
  validBinary: boolean;
  machineReadable: boolean;
  errorReason: string | null;
  responses: Record<string, string>;
  omrProcessingVersion?: string;
  omrConfidence?: number | null;
  omrFlags?: OmrQuestionFlag[];
  extractionSource?: 'EXPLICIT_JSON' | 'SIMULATOR_MARKER' | 'RASTER_OMR_IMAGE';
}

export function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

export function sha256Hex(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

export function normalizeShiftCode(shift: string): string {
  return shift.trim();
}

export function hasValidScanSignature(buffer: Buffer, mimeType?: string): boolean {
  if (!buffer || buffer.length < 4) {
    return false;
  }
  const isPng =
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a;
  if (isPng) return true;

  const isJpeg = buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  if (isJpeg) return true;

  const isPdf = buffer.subarray(0, 5).toString('ascii') === '%PDF-';
  if (isPdf) return true;

  if (mimeType === 'application/json') {
    try {
      const parsed = JSON.parse(buffer.toString('utf8'));
      return typeof parsed === 'object' && parsed !== null;
    } catch {
      return false;
    }
  }

  return false;
}

export function normalizeCandidateResponsesMap(
  rawInput: unknown,
): Record<string, string> {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
    return {};
  }
  const output: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawInput as Record<string, unknown>)) {
    const qNum = Number(k);
    if (!Number.isInteger(qNum) || qNum <= 0) continue;
    if (v === null || v === undefined) {
      output[String(qNum)] = '';
    } else if (typeof v === 'string') {
      output[String(qNum)] = v.trim().toUpperCase();
    }
  }
  return output;
}

/**
 * Validates uploaded scan file binary integrity and extracts OMR responses either from
 * an embedded `PARIKSHA_OMR_V1:{...}` payload marker inside the scan or supplied scanner JSON.
 */
export function extractResponsesFromScanBuffer(
  buffer: Buffer,
  options: {
    mimeType?: string;
    explicitResponses?: unknown;
    machineReadable?: boolean;
    unreadableReason?: string;
  } = {},
): ScanExtractionResult {
  if (!hasValidScanSignature(buffer, options.mimeType)) {
    return {
      validBinary: false,
      machineReadable: false,
      errorReason: 'Corrupted or unsupported scan binary format (expected PNG, JPEG, PDF, or OMR JSON)',
      responses: {},
    };
  }

  if (options.machineReadable === false) {
    return {
      validBinary: true,
      machineReadable: false,
      errorReason:
        options.unreadableReason?.trim() ||
        'Scanner flagged answer sheet as skewed/smudged and not machine-readable',
      responses: normalizeCandidateResponsesMap(options.explicitResponses),
    };
  }

  if (options.explicitResponses && typeof options.explicitResponses === 'object') {
    const normalized = normalizeCandidateResponsesMap(options.explicitResponses);
    if (Object.keys(normalized).length > 0) {
      const hasUnreadable = Object.values(normalized).some(
        (val) => val === '?' || val === 'UNREADABLE' || val === 'AMBIGUOUS',
      );
      if (hasUnreadable) {
        return {
          validBinary: true,
          machineReadable: false,
          errorReason: 'One or more OMR bubbles marked AMBIGUOUS/UNREADABLE; manual review required',
          responses: normalized,
        };
      }
      return {
        validBinary: true,
        machineReadable: true,
        errorReason: null,
        responses: normalized,
        omrProcessingVersion: 'scanner-json-v1',
        omrConfidence: 1.0,
        omrFlags: [],
        extractionSource: 'EXPLICIT_JSON',
      };
    }
  }

  const text = buffer.toString('utf8');
  const markerIndex = text.indexOf('PARIKSHA_OMR_V1:');
  if (markerIndex >= 0) {
    const jsonCandidate = text.slice(markerIndex + 'PARIKSHA_OMR_V1:'.length).trim();
    try {
      const parsed = JSON.parse(jsonCandidate) as {
        machineReadable?: boolean;
        reason?: string;
        responses?: Record<string, string | null>;
      };
      if (parsed.machineReadable === false) {
        return {
          validBinary: true,
          machineReadable: false,
          errorReason: parsed.reason || 'Embedded OMR marker flagged sheet for manual review',
          responses: normalizeCandidateResponsesMap(parsed.responses),
          omrProcessingVersion: 'simulator-marker-v1',
          omrConfidence: 0,
          omrFlags: [],
          extractionSource: 'SIMULATOR_MARKER',
        };
      }
      const normalized = normalizeCandidateResponsesMap(parsed.responses);
      if (Object.keys(normalized).length > 0) {
        return {
          validBinary: true,
          machineReadable: true,
          errorReason: null,
          responses: normalized,
          omrProcessingVersion: 'simulator-marker-v1',
          omrConfidence: 1.0,
          omrFlags: [],
          extractionSource: 'SIMULATOR_MARKER',
        };
      }
    } catch {
      return {
        validBinary: true,
        machineReadable: false,
        errorReason: 'Embedded OMR metadata block could not be parsed; manual review required',
        responses: {},
        omrProcessingVersion: 'simulator-marker-v1',
        omrConfidence: 0,
        omrFlags: [],
        extractionSource: 'SIMULATOR_MARKER',
      };
    }
  }

  // Real PNG raster OMR image pipeline (preprocessing, corner fiducials, homography warp, bubble ROI)
  const isPng =
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a;
  if (isPng) {
    const raster = processOmrPngBuffer(buffer);
    return {
      validBinary: raster.validBinary,
      machineReadable: raster.machineReadable,
      errorReason: raster.errorReason,
      responses: raster.responses,
      omrProcessingVersion: raster.omrProcessingVersion ?? OMR_PROCESSING_VERSION,
      omrConfidence: raster.averageConfidence,
      omrFlags: raster.flaggedQuestions,
      extractionSource: 'RASTER_OMR_IMAGE',
    };
  }

  if (options.mimeType === 'application/json') {
    try {
      const parsed = JSON.parse(text) as {
        machineReadable?: boolean;
        reason?: string;
        responses?: Record<string, string | null>;
      };
      if (parsed.machineReadable === false) {
        return {
          validBinary: true,
          machineReadable: false,
          errorReason: parsed.reason || 'OMR JSON flagged sheet as unreadable',
          responses: normalizeCandidateResponsesMap(parsed.responses),
        };
      }
      const normalized = normalizeCandidateResponsesMap(parsed.responses ?? parsed);
      if (Object.keys(normalized).length > 0) {
        return {
          validBinary: true,
          machineReadable: true,
          errorReason: null,
          responses: normalized,
        };
      }
    } catch {
      return {
        validBinary: false,
        machineReadable: false,
        errorReason: 'Invalid JSON OMR payload',
        responses: {},
      };
    }
  }

  return {
    validBinary: true,
    machineReadable: false,
    errorReason: 'No machine-readable OMR bubble responses extracted from image; manual review required',
    responses: {},
  };
}

export function validateAnswerKeyPaperQuestions(
  totalQuestions: number,
  rawQuestions: AnswerKeyQuestionRule[],
): AnswerKeyQuestionRule[] {
  if (!Number.isInteger(totalQuestions) || totalQuestions < 1) {
    throw new BadRequestError('totalQuestions must be a positive integer');
  }

  const byNum = new Map<number, AnswerKeyQuestionRule>();
  for (const q of rawQuestions) {
    if (!Number.isInteger(q.questionNumber) || q.questionNumber < 1 || q.questionNumber > totalQuestions) {
      throw new BadRequestError(
        `Question number ${q.questionNumber} out of range 1..${totalQuestions}`,
      );
    }
    if (byNum.has(q.questionNumber)) {
      throw new BadRequestError(`Duplicate questionNumber ${q.questionNumber} in shift paper`);
    }
    const uniqueOpts = Array.from(
      new Set(q.correctOptions.map((o) => o.trim().toUpperCase()).filter(Boolean)),
    ).sort();
    if (!q.isDropped && uniqueOpts.length === 0) {
      throw new BadRequestError(
        `Question ${q.questionNumber} must specify at least one correct option unless isDropped=true`,
      );
    }
    byNum.set(q.questionNumber, {
      questionNumber: q.questionNumber,
      correctOptions: uniqueOpts,
      isDropped: Boolean(q.isDropped),
      marksCorrect: q.marksCorrect ?? 1.0,
      marksWrong: q.marksWrong ?? -0.25,
      changeReason: q.changeReason ?? null,
    });
  }

  const ordered: AnswerKeyQuestionRule[] = [];
  for (let i = 1; i <= totalQuestions; i += 1) {
    const q = byNum.get(i);
    if (!q) {
      throw new BadRequestError(
        `Incomplete answer key paper: missing questionNumber ${i} (expected 1..${totalQuestions})`,
      );
    }
    ordered.push(q);
  }
  return ordered;
}

export function scoreAnswerSheet(
  questions: AnswerKeyQuestionRule[],
  responsesInput: Record<string, string | null | undefined>,
): SheetScoreSummary {
  const orderedQuestions = [...questions].sort((a, b) => a.questionNumber - b.questionNumber);
  const responses = normalizeCandidateResponsesMap(responsesInput);

  let rawQuarterMarks = 0;
  let maxQuarterMarks = 0;
  let correctCount = 0;
  let wrongCount = 0;
  let blankCount = 0;
  let droppedAwardedCount = 0;

  const questionBreakdown: QuestionBreakdownItem[] = [];

  for (const q of orderedQuestions) {
    const posQ = Math.round(q.marksCorrect * 4);
    const negQ = Math.round(q.marksWrong * 4);
    maxQuarterMarks += posQ;

    const rawAns = responses[String(q.questionNumber)] ?? '';
    const candidateAnswer = rawAns === '' ? null : rawAns;

    if (q.isDropped) {
      droppedAwardedCount += 1;
      rawQuarterMarks += posQ;
      questionBreakdown.push({
        questionNumber: q.questionNumber,
        candidateAnswer,
        correctOptions: q.correctOptions,
        isDropped: true,
        outcome: 'DROPPED_AWARDED',
        marksAwarded: q.marksCorrect,
      });
      continue;
    }

    if (candidateAnswer === null) {
      blankCount += 1;
      questionBreakdown.push({
        questionNumber: q.questionNumber,
        candidateAnswer: null,
        correctOptions: q.correctOptions,
        isDropped: false,
        outcome: 'BLANK',
        marksAwarded: 0,
      });
      continue;
    }

    if (q.correctOptions.includes(candidateAnswer)) {
      correctCount += 1;
      rawQuarterMarks += posQ;
      questionBreakdown.push({
        questionNumber: q.questionNumber,
        candidateAnswer,
        correctOptions: q.correctOptions,
        isDropped: false,
        outcome: 'CORRECT',
        marksAwarded: q.marksCorrect,
      });
    } else {
      wrongCount += 1;
      rawQuarterMarks += negQ;
      questionBreakdown.push({
        questionNumber: q.questionNumber,
        candidateAnswer,
        correctOptions: q.correctOptions,
        isDropped: false,
        outcome: 'WRONG',
        marksAwarded: q.marksWrong,
      });
    }
  }

  return {
    rawMarks: round2(rawQuarterMarks / 4),
    maxMarks: round2(maxQuarterMarks / 4),
    correctCount,
    wrongCount,
    blankCount,
    droppedAwardedCount,
    questionBreakdown,
  };
}

export function diffAnswerKeyPapers(
  prevQuestions: AnswerKeyQuestionRule[],
  nextQuestions: AnswerKeyQuestionRule[],
): AnswerKeyQuestionDiff[] {
  const prevMap = new Map(prevQuestions.map((q) => [q.questionNumber, q]));
  const diffs: AnswerKeyQuestionDiff[] = [];

  for (const nextQ of nextQuestions) {
    const prevQ = prevMap.get(nextQ.questionNumber);
    if (!prevQ) {
      diffs.push({
        questionNumber: nextQ.questionNumber,
        previousCorrectOptions: [],
        nextCorrectOptions: nextQ.correctOptions,
        previousIsDropped: false,
        nextIsDropped: nextQ.isDropped,
        changeReason: nextQ.changeReason ?? 'Added question rule',
      });
      continue;
    }

    const prevOpts = [...prevQ.correctOptions].sort().join(',');
    const nextOpts = [...nextQ.correctOptions].sort().join(',');
    if (prevOpts !== nextOpts || prevQ.isDropped !== nextQ.isDropped) {
      diffs.push({
        questionNumber: nextQ.questionNumber,
        previousCorrectOptions: prevQ.correctOptions,
        nextCorrectOptions: nextQ.correctOptions,
        previousIsDropped: prevQ.isDropped,
        nextIsDropped: nextQ.isDropped,
        changeReason:
          nextQ.changeReason ??
          (nextQ.isDropped
            ? 'Question dropped (+1 awarded to all candidates)'
            : `Updated correct option(s) from [${prevOpts}] to [${nextOpts}]`),
      });
    }
  }

  return diffs;
}

export function describeEvaluationDelta(
  prevBreakdown: QuestionBreakdownItem[],
  nextBreakdown: QuestionBreakdownItem[],
  diffs: AnswerKeyQuestionDiff[],
): { changed: boolean; reasonSummary: string } {
  const prevMap = new Map(prevBreakdown.map((b) => [b.questionNumber, b]));
  const nextMap = new Map(nextBreakdown.map((b) => [b.questionNumber, b]));
  const diffMap = new Map(diffs.map((d) => [d.questionNumber, d]));

  const explanations: string[] = [];
  for (const [qNum, nextItem] of nextMap.entries()) {
    const prevItem = prevMap.get(qNum);
    if (!prevItem) continue;
    if (
      prevItem.outcome !== nextItem.outcome ||
      prevItem.marksAwarded !== nextItem.marksAwarded
    ) {
      const delta = round2(nextItem.marksAwarded - prevItem.marksAwarded);
      const sign = delta > 0 ? `+${delta}` : `${delta}`;
      const diffNote = diffMap.get(qNum)?.changeReason;
      explanations.push(
        `Q${qNum}: ${prevItem.outcome}(${prevItem.marksAwarded}) -> ${nextItem.outcome}(${nextItem.marksAwarded}) [${sign}]${diffNote ? ` (${diffNote})` : ''}`,
      );
    }
  }

  if (explanations.length === 0) {
    return {
      changed: false,
      reasonSummary: 'No raw mark change from revised answer key',
    };
  }

  return {
    changed: true,
    reasonSummary: explanations.join('; '),
  };
}

/**
 * Normalisation formula:
 * normalised = ((raw - shiftMean) / shiftStdDev) * overallStdDev + overallMean
 * Rounded to 2 decimal places.
 *
 * Edge-case behavior:
 * - Population standard deviation is used for both shift and overall cohorts.
 * - If shiftStdDev === 0 (all scores in a shift are identical or single candidate in shift),
 *   z-score defaults to 0 so normalised marks equal round2(overallMean).
 */
export function computeShiftAndOverallNormalisation(
  entries: Array<{ applicationId: string; shiftCode: string; rawMarks: number }>,
): NormalisationComputationResult {
  if (entries.length === 0) {
    throw new BadRequestError('Cannot compute normalisation with zero evaluated answer sheets');
  }

  const totalCandidates = entries.length;
  const overallMean =
    entries.reduce((sum, e) => sum + e.rawMarks, 0) / totalCandidates;
  const overallVariance =
    entries.reduce((sum, e) => sum + (e.rawMarks - overallMean) ** 2, 0) /
    totalCandidates;
  const overallStdDev = Math.sqrt(overallVariance);

  const byShift = new Map<string, Array<{ applicationId: string; rawMarks: number }>>();
  for (const entry of entries) {
    const list = byShift.get(entry.shiftCode) ?? [];
    list.push({ applicationId: entry.applicationId, rawMarks: entry.rawMarks });
    byShift.set(entry.shiftCode, list);
  }

  const shiftStats: Record<string, ShiftNormalisationStats> = {};
  const normalisedByApplicationId: Record<string, number> = {};

  for (const [shiftCode, list] of byShift.entries()) {
    const count = list.length;
    const mean = list.reduce((sum, item) => sum + item.rawMarks, 0) / count;
    const variance =
      list.reduce((sum, item) => sum + (item.rawMarks - mean) ** 2, 0) / count;
    const stdDev = Math.sqrt(variance);
    let minRawMarks = list[0].rawMarks;
    let maxRawMarks = list[0].rawMarks;

    for (const item of list) {
      if (item.rawMarks < minRawMarks) minRawMarks = item.rawMarks;
      if (item.rawMarks > maxRawMarks) maxRawMarks = item.rawMarks;

      const zScore = stdDev === 0 ? 0 : (item.rawMarks - mean) / stdDev;
      const normalised = zScore * overallStdDev + overallMean;
      normalisedByApplicationId[item.applicationId] = round2(normalised);
    }

    shiftStats[shiftCode] = {
      shiftCode,
      candidateCount: count,
      mean: round2(mean),
      stdDev: round2(stdDev),
      minRawMarks: round2(minRawMarks),
      maxRawMarks: round2(maxRawMarks),
    };
  }

  return {
    totalCandidates,
    overallMean: round2(overallMean),
    overallStdDev: round2(overallStdDev),
    shiftStats,
    normalisedByApplicationId,
  };
}
