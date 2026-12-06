-- CreateTable JobPost
CREATE TABLE IF NOT EXISTS "JobPost" (
  "id" UUID NOT NULL,
  "recruitmentId" UUID NOT NULL,
  "postCode" TEXT NOT NULL,
  "postName" TEXT NOT NULL,
  "departmentName" TEXT NOT NULL,
  "vacancies" INTEGER NOT NULL,
  "minAge" INTEGER NOT NULL DEFAULT 18,
  "maxAge" INTEGER NOT NULL DEFAULT 45,
  "allowedCategories" JSONB,
  "allowedGenders" JSONB,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "JobPost_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "JobPost_recruitmentId_fkey" FOREIGN KEY ("recruitmentId") REFERENCES "Recruitment"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "JobPost_recruitmentId_postCode_key" ON "JobPost"("recruitmentId", "postCode");
CREATE INDEX IF NOT EXISTS "JobPost_recruitmentId_isActive_idx" ON "JobPost"("recruitmentId", "isActive");

-- CreateTable ApplicationJobPost
CREATE TABLE IF NOT EXISTS "ApplicationJobPost" (
  "id" UUID NOT NULL,
  "applicationId" UUID NOT NULL,
  "jobPostId" UUID NOT NULL,
  "preferenceOrder" INTEGER NOT NULL DEFAULT 1,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "ApplicationJobPost_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ApplicationJobPost_applicationId_fkey" FOREIGN KEY ("applicationId") REFERENCES "Application"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "ApplicationJobPost_jobPostId_fkey" FOREIGN KEY ("jobPostId") REFERENCES "JobPost"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "ApplicationJobPost_applicationId_jobPostId_key" ON "ApplicationJobPost"("applicationId", "jobPostId");
CREATE INDEX IF NOT EXISTS "ApplicationJobPost_jobPostId_idx" ON "ApplicationJobPost"("jobPostId");

-- CreateTable SimulatorControlState
CREATE TABLE IF NOT EXISTS "SimulatorControlState" (
  "id" TEXT NOT NULL,
  "failNextSmsCount" INTEGER NOT NULL DEFAULT 0,
  "failNextWhatsappCount" INTEGER NOT NULL DEFAULT 0,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "SimulatorControlState_pkey" PRIMARY KEY ("id")
);

-- CreateTable NotificationSimulationLog
CREATE TABLE IF NOT EXISTS "NotificationSimulationLog" (
  "id" UUID NOT NULL,
  "channel" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "recipient" TEXT NOT NULL,
  "candidateId" UUID,
  "applicationId" UUID,
  "eventType" TEXT NOT NULL,
  "messageBody" TEXT NOT NULL,
  "status" TEXT NOT NULL,
  "attempts" INTEGER NOT NULL DEFAULT 1,
  "lastError" TEXT,
  "sentAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "NotificationSimulationLog_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "NotificationSimulationLog_channel_idempotencyKey_key" ON "NotificationSimulationLog"("channel", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "NotificationSimulationLog_applicationId_idx" ON "NotificationSimulationLog"("applicationId");
CREATE INDEX IF NOT EXISTS "NotificationSimulationLog_status_idx" ON "NotificationSimulationLog"("status");
CREATE INDEX IF NOT EXISTS "NotificationSimulationLog_createdAt_idx" ON "NotificationSimulationLog"("createdAt");
