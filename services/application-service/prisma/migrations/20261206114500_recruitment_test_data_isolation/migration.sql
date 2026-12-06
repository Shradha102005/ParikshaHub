ALTER TABLE "Recruitment" ADD COLUMN IF NOT EXISTS "isTestData" BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS "Recruitment_status_isTestData_idx" ON "Recruitment"("status", "isTestData");

UPDATE "Recruitment"
SET "isTestData" = true
WHERE "title" LIKE 'Scenario %';
