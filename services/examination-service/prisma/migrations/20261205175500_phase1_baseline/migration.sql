-- Phase 1 Baseline for examination_db
CREATE TABLE "ServiceMetadata" (
    "id" TEXT NOT NULL,
    "serviceName" TEXT NOT NULL,
    "phase" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ServiceMetadata_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ServiceMetadata_serviceName_key" ON "ServiceMetadata"("serviceName");

CREATE TABLE "ProcessedEvent" (
    "eventId" UUID NOT NULL,
    "eventType" TEXT NOT NULL,
    "processedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ProcessedEvent_pkey" PRIMARY KEY ("eventId")
);

CREATE TABLE "ExaminationCentre" (
    "id" UUID NOT NULL,
    "stateId" UUID NOT NULL,
    "districtId" UUID NOT NULL,
    "centreName" TEXT NOT NULL,
    "centreCode" TEXT NOT NULL,
    "fullAddress" TEXT NOT NULL,
    "totalSeatCapacity" INTEGER NOT NULL,
    "accessibilityFacilities" JSONB,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ExaminationCentre_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ExaminationCentre_centreCode_key" ON "ExaminationCentre"("centreCode");
CREATE INDEX "ExaminationCentre_stateId_idx" ON "ExaminationCentre"("stateId");
CREATE INDEX "ExaminationCentre_districtId_idx" ON "ExaminationCentre"("districtId");
