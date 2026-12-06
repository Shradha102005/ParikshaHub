-- AlterTable ExaminationAllocationState
ALTER TABLE "ExaminationAllocationState"
  ADD COLUMN IF NOT EXISTS "applicationDeadline" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "autoAllocationScheduledAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "autoAllocationJobId" TEXT;

-- AlterTable AdmitCardBatch
ALTER TABLE "AdmitCardBatch"
  ADD COLUMN IF NOT EXISTS "batchKind" TEXT NOT NULL DEFAULT 'BULK',
  ADD COLUMN IF NOT EXISTS "priority" INTEGER NOT NULL DEFAULT 1;
