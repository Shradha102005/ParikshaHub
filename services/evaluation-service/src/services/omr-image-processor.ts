import { PNG } from 'pngjs';

export const OMR_TEMPLATE_ID = 'PARIKSHA_OMR_SHEET_V2';
export const OMR_PROCESSING_VERSION = 'omr-raster-homography-v2';

export const OMR_CANONICAL_WIDTH = 1000;
export const OMR_CANONICAL_HEIGHT = 1400;
export const OMR_FIDUCIAL_SIZE = 28;
export const OMR_TOTAL_QUESTIONS = 150;
export const OMR_OPTIONS = ['A', 'B', 'C', 'D'] as const;

export const OMR_CORNERS = {
  TL: { x: 80, y: 75 },
  TR: { x: 920, y: 75 },
  BL: { x: 80, y: 1325 },
  BR: { x: 920, y: 1325 },
} as const;

const GRID_COL_BASE_X = 135;
const GRID_COL_STEP_X = 170;
const GRID_ROW_BASE_Y = 175;
const GRID_ROW_STEP_Y = 38;
const GRID_BUBBLE_DX = 28;
const GRID_BUBBLE_RADIUS = 9;
const HEADER_Y = 75;
const HEADER_CELL_W = 14;
const HEADER_CELL_H = 14;
const HEADER_X0 = 180;
const HEADER_BIT_COUNT = 32;
const HEADER_MAGIC_PREFIX = 0xa5; // 10100101

export interface OmrThresholdConfig {
  blankMaxFill: number;
  filledMinFill: number;
  ambiguousMargin: number;
  minConfidence: number;
}

export function getDefaultOmrThresholds(): OmrThresholdConfig {
  const numEnv = (name: string, fallback: number): number => {
    const raw = process.env[name];
    if (!raw) return fallback;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : fallback;
  };
  return {
    blankMaxFill: numEnv('OMR_BLANK_MAX_FILL', 0.18),
    filledMinFill: numEnv('OMR_FILLED_MIN_FILL', 0.45),
    ambiguousMargin: numEnv('OMR_AMBIGUOUS_MARGIN', 0.14),
    minConfidence: numEnv('OMR_MIN_CONFIDENCE', 0.65),
  };
}

export interface OmrQuestionFlag {
  questionNumber: number;
  status: 'SELECTED' | 'BLANK' | 'MULTIPLE_MARKED' | 'UNCLEAR_MARKING' | 'LOW_MARGIN';
  selectedOption: string;
  confidence: number;
  bubbleFills: Record<'A' | 'B' | 'C' | 'D', number>;
}

export interface OmrRasterExtractionResult {
  validBinary: boolean;
  machineReadable: boolean;
  errorReason: string | null;
  omrProcessingVersion: string;
  templateId: string;
  averageConfidence: number;
  headerExamTag: number | null;
  headerShiftNum: number | null;
  detectedCorners: {
    tl: { x: number; y: number };
    tr: { x: number; y: number };
    bl: { x: number; y: number };
    br: { x: number; y: number };
  } | null;
  flaggedQuestions: OmrQuestionFlag[];
  responses: Record<string, string>;
}

export function bubbleCenter(
  questionNumber: number,
  optIndex: number,
): { x: number; y: number } {
  const zeroIdx = questionNumber - 1;
  const col = Math.floor(zeroIdx / 30);
  const row = zeroIdx % 30;
  return {
    x: GRID_COL_BASE_X + col * GRID_COL_STEP_X + optIndex * GRID_BUBBLE_DX,
    y: GRID_ROW_BASE_Y + row * GRID_ROW_STEP_Y,
  };
}

/**
 * Computes a 32-bit header word encoding template magic, shift number, and exam tag with parity.
 */
function encodeHeaderWord(shiftNum: number, examTag: number): number {
  const shiftByte = shiftNum & 0x0f;
  const tagWord = examTag & 0xffff;
  const checksum = (OMR_TEMPLATE_ID.length ^ shiftByte ^ (tagWord & 0xff) ^ ((tagWord >> 8) & 0xff)) & 0x0f;
  return (
    ((HEADER_MAGIC_PREFIX & 0xff) << 24) |
    ((shiftByte & 0x0f) << 20) |
    ((checksum & 0x0f) << 16) |
    tagWord
  ) >>> 0;
}

function decodeHeaderWord(word: number): {
  valid: boolean;
  shiftNum: number;
  examTag: number;
} {
  const magic = (word >>> 24) & 0xff;
  const shiftByte = (word >>> 20) & 0x0f;
  const checksum = (word >>> 16) & 0x0f;
  const tagWord = word & 0xffff;
  const expectedChecksum =
    (OMR_TEMPLATE_ID.length ^ shiftByte ^ (tagWord & 0xff) ^ ((tagWord >> 8) & 0xff)) & 0x0f;
  if (magic !== HEADER_MAGIC_PREFIX || checksum !== expectedChecksum) {
    return { valid: false, shiftNum: 0, examTag: 0 };
  }
  return { valid: true, shiftNum: shiftByte, examTag: tagWord };
}

function gaussianSmooth3x3(src: Float32Array, width: number, height: number): Float32Array {
  const tmp = new Float32Array(width * height);
  const dst = new Float32Array(width * height);

  for (let y = 0; y < height; y += 1) {
    const rowOff = y * width;
    for (let x = 0; x < width; x += 1) {
      const xm1 = x > 0 ? x - 1 : 0;
      const xp1 = x + 1 < width ? x + 1 : width - 1;
      tmp[rowOff + x] =
        (src[rowOff + xm1] + 2 * src[rowOff + x] + src[rowOff + xp1]) * 0.25;
    }
  }

  for (let y = 0; y < height; y += 1) {
    const ym1 = y > 0 ? y - 1 : 0;
    const yp1 = y + 1 < height ? y + 1 : height - 1;
    const r0 = ym1 * width;
    const r1 = y * width;
    const r2 = yp1 * width;
    for (let x = 0; x < width; x += 1) {
      dst[r1 + x] = (tmp[r0 + x] + 2 * tmp[r1 + x] + tmp[r2 + x]) * 0.25;
    }
  }
  return dst;
}

function computeOtsuThreshold(lum: Float32Array): number {
  const hist = new Uint32Array(256);
  const n = lum.length;
  for (let i = 0; i < n; i += 1) {
    const bin = Math.max(0, Math.min(255, Math.round(lum[i])));
    hist[bin] += 1;
  }

  let totalSum = 0;
  for (let t = 0; t < 256; t += 1) totalSum += t * hist[t];

  let sumB = 0;
  let wB = 0;
  let maxVar = -1;
  let threshold = 128;

  for (let t = 0; t < 256; t += 1) {
    wB += hist[t];
    if (wB === 0) continue;
    const wF = n - wB;
    if (wF === 0) break;

    sumB += t * hist[t];
    const mB = sumB / wB;
    const mF = (totalSum - sumB) / wF;
    const betweenVar = wB * wF * (mB - mF) * (mB - mF);
    if (betweenVar > maxVar) {
      maxVar = betweenVar;
      threshold = t;
    }
  }
  return threshold;
}

function detectQuadrantFiducial(
  lum: Float32Array,
  width: number,
  height: number,
  threshold: number,
  xMin: number,
  xMax: number,
  yMin: number,
  yMax: number,
): { x: number; y: number; score: number } | null {
  const winHalf = Math.max(8, Math.round((OMR_FIDUCIAL_SIZE * Math.min(width, height)) / 1000 / 2));
  const winSize = winHalf * 2 + 1;
  const qW = xMax - xMin;
  const qH = yMax - yMin;
  if (qW < winSize || qH < winSize) return null;

  // Build binary darkness integral over quadrant
  const stride = qW + 1;
  const integral = new Int32Array((qW + 1) * (qH + 1));
  for (let y = 0; y < qH; y += 1) {
    let rowSum = 0;
    const srcRow = (yMin + y) * width + xMin;
    const dstRow = (y + 1) * stride;
    const prevRow = y * stride;
    for (let x = 0; x < qW; x += 1) {
      const dark = lum[srcRow + x] < threshold ? 1 : 0;
      rowSum += dark;
      integral[dstRow + x + 1] = integral[prevRow + x + 1] + rowSum;
    }
  }

  let bestScore = -1;
  let bestCx = -1;
  let bestCy = -1;
  const winArea = winSize * winSize;

  for (let cy = winHalf; cy < qH - winHalf; cy += 1) {
    const r0 = (cy - winHalf) * stride;
    const r1 = (cy + winHalf + 1) * stride;
    for (let cx = winHalf; cx < qW - winHalf; cx += 1) {
      const x0 = cx - winHalf;
      const x1 = cx + winHalf + 1;
      const darkCount = integral[r1 + x1] - integral[r0 + x1] - integral[r1 + x0] + integral[r0 + x0];
      const fillRatio = darkCount / winArea;
      if (fillRatio > bestScore) {
        bestScore = fillRatio;
        bestCx = xMin + cx;
        bestCy = yMin + cy;
      }
    }
  }

  if (bestScore < 0.6) {
    return null;
  }

  // Refine centroid over dark pixels within 1.4x window around peak
  const refineR = Math.round(winHalf * 1.45);
  let sumX = 0;
  let sumY = 0;
  let weightSum = 0;
  for (let y = Math.max(yMin, bestCy - refineR); y <= Math.min(yMax - 1, bestCy + refineR); y += 1) {
    const rowOff = y * width;
    for (let x = Math.max(xMin, bestCx - refineR); x <= Math.min(xMax - 1, bestCx + refineR); x += 1) {
      if (lum[rowOff + x] < threshold) {
        sumX += x;
        sumY += y;
        weightSum += 1;
      }
    }
  }

  if (weightSum === 0) return null;
  return {
    x: sumX / weightSum,
    y: sumY / weightSum,
    score: bestScore,
  };
}

/**
 * Solves A * x = b (8x8 linear system) using partial-pivot Gaussian elimination
 * to obtain planar homography mapping canonical template (u, v) -> image (x, y).
 */
function solveHomography(
  srcPts: Array<{ u: number; v: number }>,
  dstPts: Array<{ x: number; y: number }>,
): number[] | null {
  const A: number[][] = Array.from({ length: 8 }, () => new Array(9).fill(0));
  for (let i = 0; i < 4; i += 1) {
    const { u, v } = srcPts[i];
    const { x, y } = dstPts[i];
    A[2 * i] = [u, v, 1, 0, 0, 0, -u * x, -v * x, x];
    A[2 * i + 1] = [0, 0, 0, u, v, 1, -u * y, -v * y, y];
  }

  for (let col = 0; col < 8; col += 1) {
    let pivotRow = col;
    let maxAbs = Math.abs(A[col][col]);
    for (let r = col + 1; r < 8; r += 1) {
      const val = Math.abs(A[r][col]);
      if (val > maxAbs) {
        maxAbs = val;
        pivotRow = r;
      }
    }
    if (maxAbs < 1e-10) return null;
    if (pivotRow !== col) {
      const tmp = A[col];
      A[col] = A[pivotRow];
      A[pivotRow] = tmp;
    }
    const diag = A[col][col];
    for (let c = col; c <= 8; c += 1) A[col][c] /= diag;
    for (let r = 0; r < 8; r += 1) {
      if (r === col) continue;
      const factor = A[r][col];
      if (factor === 0) continue;
      for (let c = col; c <= 8; c += 1) {
        A[r][c] -= factor * A[col][c];
      }
    }
  }

  return [
    A[0][8], A[1][8], A[2][8],
    A[3][8], A[4][8], A[5][8],
    A[6][8], A[7][8], 1,
  ];
}

function sampleBilinear(
  lum: Float32Array,
  width: number,
  height: number,
  x: number,
  y: number,
): number {
  const cx = Math.max(0, Math.min(width - 1.001, x));
  const cy = Math.max(0, Math.min(height - 1.001, y));
  const x0 = Math.floor(cx);
  const y0 = Math.floor(cy);
  const dx = cx - x0;
  const dy = cy - y0;
  const p00 = lum[y0 * width + x0];
  const p10 = lum[y0 * width + x0 + 1];
  const p01 = lum[(y0 + 1) * width + x0];
  const p11 = lum[(y0 + 1) * width + x0 + 1];
  return (
    p00 * (1 - dx) * (1 - dy) +
    p10 * dx * (1 - dy) +
    p01 * (1 - dx) * dy +
    p11 * dx * dy
  );
}

function warpToCanonical(
  lum: Float32Array,
  width: number,
  height: number,
  H: number[],
): Float32Array {
  const out = new Float32Array(OMR_CANONICAL_WIDTH * OMR_CANONICAL_HEIGHT);
  const [h0, h1, h2, h3, h4, h5, h6, h7, h8] = H;
  for (let v = 0; v < OMR_CANONICAL_HEIGHT; v += 1) {
    const vOff = v * OMR_CANONICAL_WIDTH;
    for (let u = 0; u < OMR_CANONICAL_WIDTH; u += 1) {
      const denom = h6 * u + h7 * v + h8;
      if (Math.abs(denom) < 1e-8) {
        out[vOff + u] = 255;
        continue;
      }
      const x = (h0 * u + h1 * v + h2) / denom;
      const y = (h3 * u + h4 * v + h5) / denom;
      out[vOff + u] = sampleBilinear(lum, width, height, x, y);
    }
  }
  return out;
}

function measureBubbleFill(canonical: Float32Array, cx: number, cy: number): number {
  let innerDarkSum = 0;
  let innerCount = 0;
  let outerDarkSum = 0;
  let outerCount = 0;

  for (let dy = -13; dy <= 13; dy += 1) {
    const py = Math.round(cy + dy);
    if (py < 0 || py >= OMR_CANONICAL_HEIGHT) continue;
    const rowOff = py * OMR_CANONICAL_WIDTH;
    for (let dx = -13; dx <= 13; dx += 1) {
      const px = Math.round(cx + dx);
      if (px < 0 || px >= OMR_CANONICAL_WIDTH) continue;
      const dist2 = dx * dx + dy * dy;
      const darkness = (255 - canonical[rowOff + px]) / 255;
      if (dist2 <= 5.5 * 5.5) {
        innerDarkSum += darkness;
        innerCount += 1;
      } else if (dist2 >= 10.5 * 10.5 && dist2 <= 13.5 * 13.5) {
        outerDarkSum += darkness;
        outerCount += 1;
      }
    }
  }

  const innerAvg = innerCount > 0 ? innerDarkSum / innerCount : 0;
  const outerAvg = outerCount > 0 ? outerDarkSum / outerCount : 0;
  return Math.max(0, Math.min(1, Number((innerAvg - outerAvg * 0.75).toFixed(4))));
}

/**
 * Processes an actual raster PNG answer sheet using image preprocessing, corner fiducial detection,
 * planar homography deskewing, template bubble ROI extraction, and confidence-based classification.
 */
export function processOmrPngBuffer(
  pngBuffer: Buffer,
  thresholds: OmrThresholdConfig = getDefaultOmrThresholds(),
): OmrRasterExtractionResult {
  let decoded: PNG;
  try {
    decoded = PNG.sync.read(pngBuffer);
  } catch {
    return {
      validBinary: false,
      machineReadable: false,
      errorReason: 'Corrupted or unreadable PNG scan binary',
      omrProcessingVersion: OMR_PROCESSING_VERSION,
      templateId: OMR_TEMPLATE_ID,
      averageConfidence: 0,
      headerExamTag: null,
      headerShiftNum: null,
      detectedCorners: null,
      flaggedQuestions: [],
      responses: {},
    };
  }

  const { width, height, data } = decoded;
  if (width < 400 || height < 500) {
    return {
      validBinary: true,
      machineReadable: false,
      errorReason: `Scan resolution ${width}x${height} is too low for ${OMR_TEMPLATE_ID} processing`,
      omrProcessingVersion: OMR_PROCESSING_VERSION,
      templateId: OMR_TEMPLATE_ID,
      averageConfidence: 0,
      headerExamTag: null,
      headerShiftNum: null,
      detectedCorners: null,
      flaggedQuestions: [],
      responses: {},
    };
  }

  const rawLum = new Float32Array(width * height);
  for (let i = 0; i < width * height; i += 1) {
    const idx = i * 4;
    rawLum[i] = 0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2];
  }

  const smoothed = gaussianSmooth3x3(rawLum, width, height);
  const otsuT = computeOtsuThreshold(smoothed);

  const qW = Math.floor(width * 0.28);
  const qH = Math.floor(height * 0.28);
  const tl = detectQuadrantFiducial(smoothed, width, height, otsuT, 0, qW, 0, qH);
  const tr = detectQuadrantFiducial(smoothed, width, height, otsuT, width - qW, width, 0, qH);
  const bl = detectQuadrantFiducial(smoothed, width, height, otsuT, 0, qW, height - qH, height);
  const br = detectQuadrantFiducial(
    smoothed,
    width,
    height,
    otsuT,
    width - qW,
    width,
    height - qH,
    height,
  );

  if (!tl || !tr || !bl || !br) {
    return {
      validBinary: true,
      machineReadable: false,
      errorReason: 'Unable to locate all 4 corner fiducial registration marks; sheet misaligned or invalid template',
      omrProcessingVersion: OMR_PROCESSING_VERSION,
      templateId: OMR_TEMPLATE_ID,
      averageConfidence: 0,
      headerExamTag: null,
      headerShiftNum: null,
      detectedCorners: null,
      flaggedQuestions: [],
      responses: {},
    };
  }

  const topWidth = Math.hypot(tr.x - tl.x, tr.y - tl.y);
  const botWidth = Math.hypot(br.x - bl.x, br.y - bl.y);
  const leftHeight = Math.hypot(bl.x - tl.x, bl.y - tl.y);
  const rightHeight = Math.hypot(br.x - tr.x, br.y - tr.y);

  if (
    topWidth < width * 0.45 ||
    botWidth < width * 0.45 ||
    leftHeight < height * 0.45 ||
    rightHeight < height * 0.45 ||
    topWidth / botWidth < 0.65 ||
    topWidth / botWidth > 1.55 ||
    leftHeight / rightHeight < 0.65 ||
    leftHeight / rightHeight > 1.55
  ) {
    return {
      validBinary: true,
      machineReadable: false,
      errorReason: 'Detected sheet boundaries are severely distorted beyond perspective correction limits',
      omrProcessingVersion: OMR_PROCESSING_VERSION,
      templateId: OMR_TEMPLATE_ID,
      averageConfidence: 0,
      headerExamTag: null,
      headerShiftNum: null,
      detectedCorners: { tl, tr, bl, br },
      flaggedQuestions: [],
      responses: {},
    };
  }

  const H = solveHomography(
    [
      { u: OMR_CORNERS.TL.x, v: OMR_CORNERS.TL.y },
      { u: OMR_CORNERS.TR.x, v: OMR_CORNERS.TR.y },
      { u: OMR_CORNERS.BL.x, v: OMR_CORNERS.BL.y },
      { u: OMR_CORNERS.BR.x, v: OMR_CORNERS.BR.y },
    ],
    [tl, tr, bl, br],
  );

  if (!H) {
    return {
      validBinary: true,
      machineReadable: false,
      errorReason: 'Singular geometric homography transform during sheet deskewing',
      omrProcessingVersion: OMR_PROCESSING_VERSION,
      templateId: OMR_TEMPLATE_ID,
      averageConfidence: 0,
      headerExamTag: null,
      headerShiftNum: null,
      detectedCorners: { tl, tr, bl, br },
      flaggedQuestions: [],
      responses: {},
    };
  }

  const canonical = warpToCanonical(smoothed, width, height, H);

  // Decode 32-bit template & shift/exam header strip
  let headerWord = 0;
  for (let bit = 0; bit < HEADER_BIT_COUNT; bit += 1) {
    const cx = HEADER_X0 + bit * (HEADER_CELL_W + 4) + HEADER_CELL_W / 2;
    const cy = HEADER_Y;
    let sum = 0;
    let cnt = 0;
    for (let dy = -4; dy <= 4; dy += 1) {
      for (let dx = -4; dx <= 4; dx += 1) {
        const py = Math.round(cy + dy);
        const px = Math.round(cx + dx);
        sum += canonical[py * OMR_CANONICAL_WIDTH + px];
        cnt += 1;
      }
    }
    const meanLum = sum / Math.max(1, cnt);
    if (meanLum < otsuT) {
      headerWord = (headerWord | (1 << (31 - bit))) >>> 0;
    }
  }
  const decodedHeader = decodeHeaderWord(headerWord);
  if (!decodedHeader.valid) {
    return {
      validBinary: true,
      machineReadable: false,
      errorReason: 'Invalid OMR template header bar (sheet may be upside down or wrong format)',
      omrProcessingVersion: OMR_PROCESSING_VERSION,
      templateId: OMR_TEMPLATE_ID,
      averageConfidence: 0,
      headerExamTag: null,
      headerShiftNum: null,
      detectedCorners: { tl, tr, bl, br },
      flaggedQuestions: [],
      responses: {},
    };
  }

  const responses: Record<string, string> = {};
  const flaggedQuestions: OmrQuestionFlag[] = [];
  let confSum = 0;

  for (let q = 1; q <= OMR_TOTAL_QUESTIONS; q += 1) {
    const bubbleFills = { A: 0, B: 0, C: 0, D: 0 } as Record<'A' | 'B' | 'C' | 'D', number>;
    const marked: Array<{ opt: 'A' | 'B' | 'C' | 'D'; fill: number }> = [];
    const unclear: Array<{ opt: 'A' | 'B' | 'C' | 'D'; fill: number }> = [];

    for (let o = 0; o < 4; o += 1) {
      const opt = OMR_OPTIONS[o];
      const center = bubbleCenter(q, o);
      const fill = measureBubbleFill(canonical, center.x, center.y);
      bubbleFills[opt] = fill;
      if (fill >= thresholds.filledMinFill) {
        marked.push({ opt, fill });
      } else if (fill >= thresholds.blankMaxFill) {
        unclear.push({ opt, fill });
      }
    }

    const sortedFills = Object.values(bubbleFills).sort((a, b) => b - a);
    const margin = sortedFills[0] - sortedFills[1];

    if (marked.length > 1) {
      responses[String(q)] = '?';
      const flag: OmrQuestionFlag = {
        questionNumber: q,
        status: 'MULTIPLE_MARKED',
        selectedOption: '?',
        confidence: 0,
        bubbleFills,
      };
      flaggedQuestions.push(flag);
      continue;
    }

    if (unclear.length > 0 && marked.length === 0) {
      responses[String(q)] = '?';
      flaggedQuestions.push({
        questionNumber: q,
        status: 'UNCLEAR_MARKING',
        selectedOption: '?',
        confidence: 0.25,
        bubbleFills,
      });
      confSum += 0.25;
      continue;
    }

    if (marked.length === 1) {
      if (margin < thresholds.ambiguousMargin) {
        responses[String(q)] = '?';
        flaggedQuestions.push({
          questionNumber: q,
          status: 'LOW_MARGIN',
          selectedOption: '?',
          confidence: 0.3,
          bubbleFills,
        });
        confSum += 0.3;
        continue;
      }
      const conf = Math.min(1, Number((0.6 + Math.min(0.4, margin * 0.6)).toFixed(3)));
      responses[String(q)] = marked[0].opt;
      confSum += conf;
    } else {
      responses[String(q)] = '';
      confSum += 1.0;
    }
  }

  const avgConfidence = Number((confSum / OMR_TOTAL_QUESTIONS).toFixed(4));
  const ambiguous =
    flaggedQuestions.length > 0 || avgConfidence < thresholds.minConfidence;

  return {
    validBinary: true,
    machineReadable: !ambiguous,
    errorReason: ambiguous
      ? `OMR optical verification flagged ${flaggedQuestions.length} ambiguous/multi-marked/smudged question(s) (confidence=${avgConfidence}); manual review required`
      : null,
    omrProcessingVersion: OMR_PROCESSING_VERSION,
    templateId: OMR_TEMPLATE_ID,
    averageConfidence: avgConfidence,
    headerExamTag: decodedHeader.examTag,
    headerShiftNum: decodedHeader.shiftNum,
    detectedCorners: {
      tl: { x: Number(tl.x.toFixed(1)), y: Number(tl.y.toFixed(1)) },
      tr: { x: Number(tr.x.toFixed(1)), y: Number(tr.y.toFixed(1)) },
      bl: { x: Number(bl.x.toFixed(1)), y: Number(bl.y.toFixed(1)) },
      br: { x: Number(br.x.toFixed(1)), y: Number(br.y.toFixed(1)) },
    },
    flaggedQuestions,
    responses,
  };
}

export interface GenerateOmrSheetOptions {
  responses: Record<string, string>;
  shiftNum?: number;
  examTag?: number;
  rotationDeg?: number;
  perspectiveSkewX?: number;
  noiseAmplitude?: number;
  brightnessShift?: number;
  multiMarkQuestions?: Array<{ questionNumber: number; options: Array<'A' | 'B' | 'C' | 'D'> }>;
  smudgeQuestions?: Array<{ questionNumber: number; option: 'A' | 'B' | 'C' | 'D'; darkness: number }>;
  omitFiducials?: boolean;
}

/**
 * Generates a real raster PNG OMR answer sheet matching PARIKSHA_OMR_SHEET_V2, optionally applying
 * synthetic rotation, perspective skew, background illumination drift, speckle noise, multi-marks, or smudges.
 */
export function generateOmrSheetPng(options: GenerateOmrSheetOptions): Buffer {
  const w = OMR_CANONICAL_WIDTH;
  const h = OMR_CANONICAL_HEIGHT;
  const canonical = new Float32Array(w * h).fill(252);

  const fillRect = (x0: number, y0: number, rw: number, rh: number, val: number) => {
    for (let y = Math.max(0, Math.round(y0)); y < Math.min(h, Math.round(y0 + rh)); y += 1) {
      const off = y * w;
      for (let x = Math.max(0, Math.round(x0)); x < Math.min(w, Math.round(x0 + rw)); x += 1) {
        canonical[off + x] = val;
      }
    }
  };

  const drawCircle = (cx: number, cy: number, radius: number, fillVal: number, strokeOnly = false) => {
    const rOuter = radius + 1.2;
    const rInner = Math.max(0, radius - 1.2);
    for (let dy = -Math.ceil(rOuter); dy <= Math.ceil(rOuter); dy += 1) {
      const y = Math.round(cy + dy);
      if (y < 0 || y >= h) continue;
      for (let dx = -Math.ceil(rOuter); dx <= Math.ceil(rOuter); dx += 1) {
        const x = Math.round(cx + dx);
        if (x < 0 || x >= w) continue;
        const d = Math.hypot(dx, dy);
        if (strokeOnly) {
          if (d >= rInner && d <= radius) {
            canonical[y * w + x] = Math.min(canonical[y * w + x], fillVal);
          }
        } else if (d <= radius) {
          canonical[y * w + x] = Math.min(canonical[y * w + x], fillVal);
        }
      }
    }
  };

  // 1. Corner fiducial registration squares
  if (!options.omitFiducials) {
    const half = OMR_FIDUCIAL_SIZE / 2;
    for (const c of Object.values(OMR_CORNERS)) {
      fillRect(c.x - half, c.y - half, OMR_FIDUCIAL_SIZE, OMR_FIDUCIAL_SIZE, 12);
    }
  }

  // 2. 32-bit header bar encoding template magic + shift + exam tag
  const headerWord = encodeHeaderWord(options.shiftNum ?? 1, options.examTag ?? 0x2026);
  for (let bit = 0; bit < HEADER_BIT_COUNT; bit += 1) {
    const set = ((headerWord >>> (31 - bit)) & 1) === 1;
    const x0 = HEADER_X0 + bit * (HEADER_CELL_W + 4);
    const y0 = HEADER_Y - HEADER_CELL_H / 2;
    if (set) {
      fillRect(x0, y0, HEADER_CELL_W, HEADER_CELL_H, 16);
    } else {
      // subtle timing outline box
      fillRect(x0, y0, HEADER_CELL_W, 1, 180);
      fillRect(x0, y0 + HEADER_CELL_H - 1, HEADER_CELL_W, 1, 180);
    }
  }

  // 3. Draw 150 questions x 4 bubbles
  const multiMap = new Map<number, string[]>(
    (options.multiMarkQuestions ?? []).map((m) => [m.questionNumber, m.options]),
  );
  const smudgeMap = new Map<number, { option: string; darkness: number }>(
    (options.smudgeQuestions ?? []).map((s) => [s.questionNumber, s]),
  );

  for (let q = 1; q <= OMR_TOTAL_QUESTIONS; q += 1) {
    const resp = (options.responses[String(q)] ?? '').trim().toUpperCase();
    const multiOpts = multiMap.get(q);
    const smudge = smudgeMap.get(q);

    for (let o = 0; o < 4; o += 1) {
      const opt = OMR_OPTIONS[o];
      const { x, y } = bubbleCenter(q, o);
      // Bubble outer outline
      drawCircle(x, y, GRID_BUBBLE_RADIUS, 160, true);

      if (multiOpts?.includes(opt) || resp === opt) {
        drawCircle(x, y, 7, 18, false);
      } else if (smudge && smudge.option === opt) {
        const lum = Math.max(20, Math.min(240, Math.round(255 * (1 - smudge.darkness))));
        drawCircle(x, y, 6.2, lum, false);
      }
    }
  }

  // 4. Optional geometric transform (rotation + perspective skew) & noise/illumination
  const rotRad = ((options.rotationDeg ?? 0) * Math.PI) / 180;
  const skewX = options.perspectiveSkewX ?? 0;
  const noiseAmp = options.noiseAmplitude ?? 0;
  const brightShift = options.brightnessShift ?? 0;

  const png = new PNG({ width: w, height: h });
  const cos = Math.cos(-rotRad);
  const sin = Math.sin(-rotRad);
  const cxMid = w / 2;
  const cyMid = h / 2;

  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      let lum: number;
      if (rotRad === 0 && skewX === 0) {
        lum = canonical[y * w + x];
      } else {
        const dx = x - cxMid;
        const dy = y - cyMid;
        const rx = dx * cos - dy * sin + cxMid - skewX * ((y - cyMid) / h) * 180;
        const ry = dx * sin + dy * cos + cyMid;
        lum = rx >= 0 && rx < w - 1 && ry >= 0 && ry < h - 1 ? sampleBilinear(canonical, w, h, rx, ry) : 250;
      }

      if (noiseAmp > 0) {
        // Deterministic pseudo-random scanner grain
        const hash = ((x * 73856093) ^ (y * 19349663)) & 0xff;
        lum += ((hash / 255) - 0.5) * 2 * noiseAmp;
      }
      lum = Math.max(0, Math.min(255, Math.round(lum + brightShift)));

      const pIdx = (y * w + x) * 4;
      png.data[pIdx] = lum;
      png.data[pIdx + 1] = lum;
      png.data[pIdx + 2] = lum;
      png.data[pIdx + 3] = 255;
    }
  }

  return PNG.sync.write(png);
}
