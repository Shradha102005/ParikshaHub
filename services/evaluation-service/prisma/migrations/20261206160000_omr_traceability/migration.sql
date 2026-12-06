-- Non-destructive OMR image processing traceability columns
ALTER TABLE "AnswerSheet"
  ADD COLUMN IF NOT EXISTS "omrProcessingVersion" TEXT,
  ADD COLUMN IF NOT EXISTS "omrConfidence" DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS "omrFlags" JSONB,
  ADD COLUMN IF NOT EXISTS "imageProcessedAt" TIMESTAMP(3);
