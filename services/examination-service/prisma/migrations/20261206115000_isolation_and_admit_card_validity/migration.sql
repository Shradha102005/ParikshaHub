ALTER TABLE "ExaminationCentre" ADD COLUMN IF NOT EXISTS "isTestData" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "SubmittedApplication" ADD COLUMN IF NOT EXISTS "isTestData" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "AdmitCard" ADD COLUMN IF NOT EXISTS "isValid" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "AdmitCard" ADD COLUMN IF NOT EXISTS "invalidatedAt" TIMESTAMP(3);
ALTER TABLE "AdmitCard" ADD COLUMN IF NOT EXISTS "invalidationReason" TEXT;

CREATE INDEX IF NOT EXISTS "ExaminationCentre_isActive_isTestData_districtId_idx"
  ON "ExaminationCentre"("isActive", "isTestData", "districtId");
CREATE INDEX IF NOT EXISTS "SubmittedApplication_examId_isTestData_idx"
  ON "SubmittedApplication"("examId", "isTestData");
CREATE INDEX IF NOT EXISTS "AdmitCard_examId_isValid_idx"
  ON "AdmitCard"("examId", "isValid");

UPDATE "ExaminationCentre"
SET "isTestData" = true
WHERE "centreCode" LIKE 'HYD-SC2-%'
   OR "centreCode" LIKE 'RRD-SC2-%'
   OR "centreCode" LIKE 'WGL-SC2-%'
   OR "centreCode" LIKE 'HYD-SC4-%'
   OR "centreName" LIKE '%Scenario %';
