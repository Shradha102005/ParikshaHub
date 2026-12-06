import { describe, expect, it } from 'vitest';
import {
  computeShiftAndOverallNormalisation,
  describeEvaluationDelta,
  diffAnswerKeyPapers,
  extractResponsesFromScanBuffer,
  scoreAnswerSheet,
  validateAnswerKeyPaperQuestions,
  type AnswerKeyQuestionRule,
} from '../../services/evaluation-service/src/services/scoring-engine.js';

function make150Questions(
  overrides: Partial<Record<number, Partial<AnswerKeyQuestionRule>>> = {},
): AnswerKeyQuestionRule[] {
  const list: AnswerKeyQuestionRule[] = [];
  for (let i = 1; i <= 150; i += 1) {
    const ov = overrides[i] ?? {};
    list.push({
      questionNumber: i,
      correctOptions: ov.correctOptions ?? ['A'],
      isDropped: ov.isDropped ?? false,
      marksCorrect: ov.marksCorrect ?? 1.0,
      marksWrong: ov.marksWrong ?? -0.25,
      changeReason: ov.changeReason ?? null,
    });
  }
  return list;
}

describe('Scoring Engine & Normalisation Unit Tests', () => {
  it('validates complete 150-question paper and rejects missing or optionless non-dropped questions', () => {
    const valid = validateAnswerKeyPaperQuestions(150, make150Questions());
    expect(valid).toHaveLength(150);

    expect(() =>
      validateAnswerKeyPaperQuestions(150, make150Questions().slice(0, 149)),
    ).toThrow(/missing questionNumber 150/);

    expect(() =>
      validateAnswerKeyPaperQuestions(
        150,
        make150Questions({ 10: { correctOptions: [], isDropped: false } }),
      ),
    ).toThrow(/Question 10 must specify at least one correct option/);
  });

  it('scores 150 questions accurately (+1 correct, -0.25 wrong, 0 blank, +1 dropped, multi-correct)', () => {
    const key = make150Questions({
      1: { correctOptions: ['A', 'C'] }, // multi-correct accepts C
      2: { correctOptions: ['B'] }, // wrong (-0.25)
      3: { correctOptions: ['D'], isDropped: true }, // dropped (+1 even though blank)
      4: { correctOptions: ['A'] }, // blank (0)
    });

    const responses: Record<string, string> = {};
    for (let i = 5; i <= 150; i += 1) {
      responses[String(i)] = 'A'; // 146 correct (+146)
    }
    responses['1'] = 'C'; // +1
    responses['2'] = 'D'; // -0.25
    // 3 and 4 blank -> 3 gets +1 (dropped), 4 gets 0 (blank)

    const summary = scoreAnswerSheet(key, responses);
    expect(summary.correctCount).toBe(147);
    expect(summary.wrongCount).toBe(1);
    expect(summary.blankCount).toBe(1);
    expect(summary.droppedAwardedCount).toBe(1);
    // 147 + 1 (dropped) - 0.25 = 147.75
    expect(summary.rawMarks).toBe(147.75);
    expect(summary.maxMarks).toBe(150);
  });

  it('computes multi-shift z-score normalisation rounded to 2 decimals and handles zero shiftStdDev', () => {
    const res = computeShiftAndOverallNormalisation([
      { applicationId: 'a1', shiftCode: 'S1', rawMarks: 100 },
      { applicationId: 'a2', shiftCode: 'S1', rawMarks: 80 },
      { applicationId: 'b1', shiftCode: 'S2', rawMarks: 70 },
      { applicationId: 'b2', shiftCode: 'S2', rawMarks: 50 },
    ]);
    // S1 mean=90, std=10; S2 mean=60, std=10; Overall mean=75, std=sqrt((625+25+25+625)/4)=sqrt(325)=18.027756...
    // a1 z=+1 -> 75 + 18.027756 = 93.03; a2 z=-1 -> 56.97
    expect(res.overallMean).toBe(75);
    expect(res.overallStdDev).toBe(18.03);
    expect(res.normalisedByApplicationId.a1).toBe(93.03);
    expect(res.normalisedByApplicationId.a2).toBe(56.97);
    expect(res.normalisedByApplicationId.b1).toBe(93.03);
    expect(res.normalisedByApplicationId.b2).toBe(56.97);

    // Zero shiftStdDev edge case (only 1 candidate or identical scores in S3)
    const zeroStd = computeShiftAndOverallNormalisation([
      { applicationId: 's1', shiftCode: 'S1', rawMarks: 90 },
      { applicationId: 's2', shiftCode: 'S1', rawMarks: 70 },
      { applicationId: 's3', shiftCode: 'S3', rawMarks: 80 },
    ]);
    expect(zeroStd.shiftStats.S3.stdDev).toBe(0);
    expect(zeroStd.normalisedByApplicationId.s3).toBe(80);
  });

  it('detects corrupted binaries vs machine-unreadable OMR scans vs valid PNG OMR markers', () => {
    const corrupted = extractResponsesFromScanBuffer(Buffer.from('not-a-valid-scan'), {
      mimeType: 'image/png',
    });
    expect(corrupted.validBinary).toBe(false);

    const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const validPng = Buffer.concat([
      pngHeader,
      Buffer.from('PARIKSHA_OMR_V1:{"responses":{"1":"A","2":"C"}}', 'utf8'),
    ]);
    const ok = extractResponsesFromScanBuffer(validPng, { mimeType: 'image/png' });
    expect(ok.validBinary).toBe(true);
    expect(ok.machineReadable).toBe(true);
    expect(ok.responses['1']).toBe('A');

    const unreadable = extractResponsesFromScanBuffer(pngHeader, {
      mimeType: 'image/png',
      machineReadable: false,
      unreadableReason: 'Skews detected',
    });
    expect(unreadable.validBinary).toBe(true);
    expect(unreadable.machineReadable).toBe(false);
    expect(unreadable.errorReason).toBe('Skews detected');
  });

  it('explains exact question deltas when an answer key revision changes marks', () => {
    const v1 = make150Questions();
    const v2 = make150Questions({
      5: { correctOptions: ['A', 'B'], changeReason: 'Accepted option B as valid' },
      12: { correctOptions: ['A'], isDropped: true, changeReason: 'Ambiguous wording dropped' },
    });
    const candResponses: Record<string, string> = {};
    for (let i = 1; i <= 150; i += 1) candResponses[String(i)] = 'A';
    candResponses['5'] = 'B';
    candResponses['12'] = 'D';

    const s1 = scoreAnswerSheet(v1, candResponses);
    const s2 = scoreAnswerSheet(v2, candResponses);
    const diffs = diffAnswerKeyPapers(v1, v2);
    const delta = describeEvaluationDelta(s1.questionBreakdown, s2.questionBreakdown, diffs);

    expect(diffs).toHaveLength(2);
    expect(delta.changed).toBe(true);
    expect(delta.reasonSummary).toContain('Q5: WRONG(-0.25) -> CORRECT(1)');
    expect(delta.reasonSummary).toContain('Q12: WRONG(-0.25) -> DROPPED_AWARDED(1)');
    expect(s2.rawMarks - s1.rawMarks).toBe(2.5);
  });
});
