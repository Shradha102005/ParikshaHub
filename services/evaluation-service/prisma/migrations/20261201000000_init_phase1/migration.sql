CREATE TABLE IF NOT EXISTS "ServiceMetadata" (
  "id" TEXT NOT NULL,
  "serviceName" TEXT NOT NULL,
  "phase" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ServiceMetadata_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "ServiceMetadata_serviceName_key" ON "ServiceMetadata"("serviceName");
