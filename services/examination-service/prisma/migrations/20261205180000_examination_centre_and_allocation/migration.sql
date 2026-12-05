-- Block 2: Examination Centre Management and Deterministic Candidate Allocation

CREATE TYPE "AllocationStatus" AS ENUM ('ALLOCATED', 'UNALLOCATED');

ALTER TABLE "ExaminationCentre"
    ADD COLUMN "districtName" TEXT;

CREATE INDEX "ExaminationCentre_isActive_districtId_idx"
    ON "ExaminationCentre"("isActive", "districtId");

ALTER TABLE "ExaminationCentre"
    ADD CONSTRAINT "ExaminationCentre_totalSeatCapacity_check"
    CHECK ("totalSeatCapacity" > 0);

CREATE TABLE "SubmittedApplication" (
    "id" UUID NOT NULL,
    "applicationId" TEXT NOT NULL,
    "candidateId" TEXT NOT NULL,
    "userId" TEXT,
    "examId" TEXT NOT NULL,
    "referenceNumber" TEXT,
    "submittedAt" TIMESTAMP(3) NOT NULL,
    "disabilityStatus" BOOLEAN NOT NULL DEFAULT false,
    "requiresScribe" BOOLEAN NOT NULL DEFAULT false,
    "districtPreferences" JSONB NOT NULL,
    "sourceEventId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "SubmittedApplication_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "SubmittedApplication_applicationId_key"
    ON "SubmittedApplication"("applicationId");
CREATE INDEX "SubmittedApplication_examId_submittedAt_applicationId_idx"
    ON "SubmittedApplication"("examId", "submittedAt", "applicationId");
CREATE INDEX "SubmittedApplication_userId_idx"
    ON "SubmittedApplication"("userId");
CREATE INDEX "SubmittedApplication_candidateId_examId_idx"
    ON "SubmittedApplication"("candidateId", "examId");

CREATE TABLE "ExaminationSchedule" (
    "id" UUID NOT NULL,
    "examId" TEXT NOT NULL,
    "examDate" TEXT,
    "shift" TEXT,
    "sessionKey" TEXT NOT NULL DEFAULT 'DEFAULT',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ExaminationSchedule_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ExaminationSchedule_examId_key"
    ON "ExaminationSchedule"("examId");

CREATE TABLE "CandidateAllocation" (
    "id" UUID NOT NULL,
    "applicationId" TEXT NOT NULL,
    "candidateId" TEXT NOT NULL,
    "userId" TEXT,
    "examId" TEXT NOT NULL,
    "sessionKey" TEXT NOT NULL DEFAULT 'DEFAULT',
    "examDate" TEXT,
    "shift" TEXT,
    "centreId" UUID,
    "preferredDistrictId" UUID,
    "preferenceRankUsed" INTEGER,
    "status" "AllocationStatus" NOT NULL,
    "reason" TEXT,
    "accessibilityRequired" BOOLEAN NOT NULL DEFAULT false,
    "accessibilitySatisfied" BOOLEAN NOT NULL DEFAULT true,
    "allocatedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "CandidateAllocation_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "CandidateAllocation_applicationId_key"
    ON "CandidateAllocation"("applicationId");
CREATE UNIQUE INDEX "CandidateAllocation_candidateId_examId_key"
    ON "CandidateAllocation"("candidateId", "examId");
CREATE INDEX "CandidateAllocation_examId_status_idx"
    ON "CandidateAllocation"("examId", "status");
CREATE INDEX "CandidateAllocation_centreId_examId_sessionKey_status_idx"
    ON "CandidateAllocation"("centreId", "examId", "sessionKey", "status");
CREATE INDEX "CandidateAllocation_userId_idx"
    ON "CandidateAllocation"("userId");

ALTER TABLE "CandidateAllocation"
    ADD CONSTRAINT "CandidateAllocation_applicationId_fkey"
    FOREIGN KEY ("applicationId") REFERENCES "SubmittedApplication"("applicationId")
    ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "CandidateAllocation"
    ADD CONSTRAINT "CandidateAllocation_centreId_fkey"
    FOREIGN KEY ("centreId") REFERENCES "ExaminationCentre"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "CandidateAllocation"
    ADD CONSTRAINT "CandidateAllocation_status_centre_check"
    CHECK (
        ("status" = 'ALLOCATED' AND "centreId" IS NOT NULL AND "allocatedAt" IS NOT NULL)
        OR ("status" = 'UNALLOCATED' AND "centreId" IS NULL)
    );
