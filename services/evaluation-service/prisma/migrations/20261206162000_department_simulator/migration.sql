-- CreateTable DepartmentSimulatorState
CREATE TABLE IF NOT EXISTS "DepartmentSimulatorState" (
  "id" TEXT NOT NULL,
  "failNextRequests" INTEGER NOT NULL DEFAULT 0,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "DepartmentSimulatorState_pkey" PRIMARY KEY ("id")
);

-- CreateTable DepartmentMeritSubmission
CREATE TABLE IF NOT EXISTS "DepartmentMeritSubmission" (
  "id" UUID NOT NULL,
  "examId" UUID NOT NULL,
  "resultVersion" INTEGER NOT NULL,
  "applicationId" UUID NOT NULL,
  "candidateId" UUID NOT NULL,
  "referenceNumber" TEXT NOT NULL,
  "rawMarks" DOUBLE PRECISION NOT NULL,
  "normalisedMarks" DOUBLE PRECISION NOT NULL,
  "selectedJobPosts" JSONB,
  "deliveryStatus" TEXT NOT NULL DEFAULT 'DELIVERED',
  "attempts" INTEGER NOT NULL DEFAULT 1,
  "lastError" TEXT,
  "deliveredAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "DepartmentMeritSubmission_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "DepartmentMeritSubmission_examId_resultVersion_applicationId_key" ON "DepartmentMeritSubmission"("examId", "resultVersion", "applicationId");
CREATE INDEX IF NOT EXISTS "DepartmentMeritSubmission_examId_deliveryStatus_idx" ON "DepartmentMeritSubmission"("examId", "deliveryStatus");
