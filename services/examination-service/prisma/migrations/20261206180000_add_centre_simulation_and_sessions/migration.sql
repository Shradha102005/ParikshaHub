-- Safe non-destructive migration marking simulated centres and session availability
ALTER TABLE "ExaminationCentre"
  ADD COLUMN IF NOT EXISTS "availableSessions" JSONB,
  ADD COLUMN IF NOT EXISTS "isSimulation" BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS "ExaminationCentre_isSimulation_isTestData_districtId_idx"
  ON "ExaminationCentre"("isSimulation", "isTestData", "districtId");
