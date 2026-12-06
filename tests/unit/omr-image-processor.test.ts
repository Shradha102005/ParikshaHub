import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  OMR_PROCESSING_VERSION,
  OMR_TEMPLATE_ID,
  generateOmrSheetPng,
  processOmrPngBuffer,
} from '../../services/evaluation-service/src/services/omr-image-processor.js';
import { extractResponsesFromScanBuffer } from '../../services/evaluation-service/src/services/scoring-engine.js';

function build150SampleResponses(overrides: Record<number, string> = {}): Record<string, string> {
  const opts = ['A', 'B', 'C', 'D'];
  const map: Record<string, string> = {};
  for (let i = 1; i <= 150; i += 1) {
    if (overrides[i] !== undefined) {
      map[String(i)] = overrides[i];
    } else if (i % 15 === 0) {
      map[String(i)] = '';
    } else {
      map[String(i)] = opts[i % 4];
    }
  }
  return map;
}

describe('Phase 2: Raster PNG Image-Based OMR Processor (PARIKSHA_OMR_SHEET_V2)', () => {
  it('reads all 150 bubbles accurately from a canonical OMR PNG image', () => {
    const expected = build150SampleResponses({ 1: 'C', 42: 'D', 150: 'B' });
    const pngBuf = generateOmrSheetPng({
      responses: expected,
      shiftNum: 2,
      examTag: 0x1a2b,
    });

    // Save deterministic sample fixture under docs/samples/omr for repository documentation
    const sampleDir = path.resolve('docs/samples/omr');
    fs.mkdirSync(sampleDir, { recursive: true });
    fs.writeFileSync(path.join(sampleDir, 'sample-clean-150q.png'), pngBuf);

    const result = processOmrPngBuffer(pngBuf);
    expect(result.validBinary).toBe(true);
    expect(result.machineReadable).toBe(true);
    expect(result.templateId).toBe(OMR_TEMPLATE_ID);
    expect(result.omrProcessingVersion).toBe(OMR_PROCESSING_VERSION);
    expect(result.headerShiftNum).toBe(2);
    expect(result.headerExamTag).toBe(0x1a2b);
    expect(result.flaggedQuestions).toHaveLength(0);
    expect(result.averageConfidence).toBeGreaterThanOrEqual(0.85);

    for (let q = 1; q <= 150; q += 1) {
      expect(result.responses[String(q)]).toBe(expected[String(q)]);
    }
  });

  it('deskews rotated, perspective-skewed, noisy scans with exposure drift and extracts 150/150 answers', () => {
    const expected = build150SampleResponses({ 7: 'B', 88: 'A', 120: '' });
    const skewedBuf = generateOmrSheetPng({
      responses: expected,
      shiftNum: 1,
      examTag: 0x3344,
      rotationDeg: 3.5,
      perspectiveSkewX: 0.1,
      noiseAmplitude: 18,
      brightnessShift: -10,
    });

    const sampleDir = path.resolve('docs/samples/omr');
    fs.mkdirSync(sampleDir, { recursive: true });
    fs.writeFileSync(path.join(sampleDir, 'sample-rotated-skewed-150q.png'), skewedBuf);

    const extracted = extractResponsesFromScanBuffer(skewedBuf, { mimeType: 'image/png' });
    expect(extracted.validBinary).toBe(true);
    expect(extracted.machineReadable).toBe(true);
    expect(extracted.extractionSource).toBe('RASTER_OMR_IMAGE');
    expect(extracted.omrProcessingVersion).toBe(OMR_PROCESSING_VERSION);

    for (let q = 1; q <= 150; q += 1) {
      expect(extracted.responses[String(q)]).toBe(expected[String(q)]);
    }
  });

  it('detects multiple-marked and smudged/unclear bubbles without guessing and flags manual review', () => {
    const expected = build150SampleResponses();
    const ambigBuf = generateOmrSheetPng({
      responses: expected,
      multiMarkQuestions: [{ questionNumber: 12, options: ['A', 'C'] }],
      smudgeQuestions: [{ questionNumber: 45, option: 'B', darkness: 0.34 }],
    });

    const sampleDir = path.resolve('docs/samples/omr');
    fs.mkdirSync(sampleDir, { recursive: true });
    fs.writeFileSync(path.join(sampleDir, 'sample-ambiguous-manual-review.png'), ambigBuf);

    const result = processOmrPngBuffer(ambigBuf);
    expect(result.validBinary).toBe(true);
    expect(result.machineReadable).toBe(false);
    expect(result.errorReason).toContain('manual review');
    expect(result.flaggedQuestions.some((f) => f.questionNumber === 12 && f.status === 'MULTIPLE_MARKED')).toBe(true);
    expect(result.flaggedQuestions.some((f) => f.questionNumber === 45 && f.status === 'UNCLEAR_MARKING')).toBe(true);
    expect(result.responses['12']).toBe('?');
    expect(result.responses['45']).toBe('?');
  });

  it('rejects sheets missing corner fiducial marks cleanly to manual review', () => {
    const buf = generateOmrSheetPng({
      responses: build150SampleResponses(),
      omitFiducials: true,
    });
    const result = processOmrPngBuffer(buf);
    expect(result.validBinary).toBe(true);
    expect(result.machineReadable).toBe(false);
    expect(result.errorReason).toContain('fiducial');
  });

  it('preserves PARIKSHA_OMR_V1 simulator path alongside raster PNG detection', () => {
    const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const simBuf = Buffer.concat([
      pngHeader,
      Buffer.from('PARIKSHA_OMR_V1:' + JSON.stringify({ responses: { '1': 'D', '2': 'B' } })),
    ]);
    const res = extractResponsesFromScanBuffer(simBuf, { mimeType: 'image/png' });
    expect(res.validBinary).toBe(true);
    expect(res.machineReadable).toBe(true);
    expect(res.extractionSource).toBe('SIMULATOR_MARKER');
    expect(res.responses['1']).toBe('D');
    expect(res.responses['2']).toBe('B');
  });
});
