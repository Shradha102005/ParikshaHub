# ParikshaHub OMR Sheet Template Specification (`PARIKSHA_OMR_SHEET_V2`)

## Overview

ParikshaHub processes genuine raster OMR answer sheet PNG images uploaded by Scanning Hubs in `evaluation-service` using `omr-raster-homography-v2` (`services/evaluation-service/src/services/omr-image-processor.ts`, backed by `pngjs`).

## Canonical Sheet Geometry

- **Canonical Dimensions:** `1200 × 1700` px grayscale PNG.
- **Corner Fiducials (4 square black alignment markers):**
  - Top-Left (`TL`): `(36, 36)` size `48 × 48` px
  - Top-Right (`TR`): `(1116, 36)` size `48 × 48` px
  - Bottom-Left (`BL`): `(36, 1616)` size `48 × 48` px
  - Bottom-Right (`BR`): `(1116, 1616)` size `48 × 48` px
- **32-Bit Binary Sheet Header Band (`y = 140..176`, `x = 220..920`):**
  - Encodes `examTag` and `shiftNum` as dark/light cells used to verify sheet alignment and header readability.
- **150-Question Response Grid:**
  - Arranged in `5` vertical columns (`30` questions per column = `150` questions total).
  - Options per question: `A`, `B`, `C`, `D` rendered as circular annular bubbles (`radius = 12` px).

## Image Processing Pipeline

1. **Grayscale Conversion & Noise Suppression:** Converts RGBA PNG buffer to luminance and applies a `3×3` Gaussian filter.
2. **Adaptive Thresholding:** Computes global Otsu threshold over luminance histogram.
3. **Fiducial Detection:** Locates `TL`, `TR`, `BL`, `BR` corner centroid coordinates inside expected corner quadrants. If any fiducial is missing, returns `machineReadable: false` (`MISSING_FIDUCIALS`).
4. **Planar Homography Rectification:** Solves exact `8×8` projective homography transform mapping detected corners back to canonical `(1200 × 1700)` coordinates using bilinear sampling (tolerates skew, translation, brightness shift, and rotation).
5. **Annular ROI Scoring & Confidence Check:** Measures interior fill density vs configurable thresholds (`getDefaultOmrThresholds()`, overridable via `OMR_BLANK_MAX_FILL`, `OMR_FILLED_MIN_FILL`, `OMR_AMBIGUOUS_MARGIN`, `OMR_MIN_CONFIDENCE`):
   - **Clear single fill:** Emits `A` / `B` / `C` / `D` with fill confidence.
   - **All options below `blankMaxFill`:** Recorded as blank (`""`).
   - **Multiple dark bubbles / smudge / narrow margin:** Flagged in `omrFlags` (`MULTIPLE_MARKED`, `UNCLEAR_MARKING`, `LOW_MARGIN`), sets `machineReadable: false`, and transitions `ScanUploadSheet` to `MANUAL_REVIEW_REQUIRED` for operator adjudication via `POST /scanning/sheets/:sheetId/manual-review`.

## Traceability Persistence

Each ingested `AnswerSheet` persists:
- `omrProcessingVersion` (`"omr-raster-homography-v2"` or `"simulator-omr-v1"`)
- `omrConfidence` (mean bubble separation confidence in `[0, 1]`)
- `omrFlags` (JSON array of per-question ambiguity/multi-mark diagnostics)
- `imageProcessedAt` (UTC timestamp)

## Sample Generated Sheets

Reproducible sample raster sheets generated with `generateOmrSheetPng` are stored under `docs/samples/omr/`:
- Clean upright sheet (`sample-omr-clean.png`)
- Skewed/rotated sheet (`sample-omr-skewed.png`)
- Multi-mark/smudged sheet triggering manual review (`sample-omr-multimark.png`)
