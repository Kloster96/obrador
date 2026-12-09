-- DocumentType: catalogue of the documents an organization asks for. Name unique per organization
-- (exact spelling here, case-insensitive in the service); (id, organizationId) is the target of
-- the composite foreign keys of ClientRequirement (ADR-005).

-- CreateEnum
CREATE TYPE "DocumentScope" AS ENUM ('EMPLOYEE', 'COMPANY');

-- CreateTable
CREATE TABLE "DocumentType" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "scope" "DocumentScope" NOT NULL,
    "defaultValidityDays" INTEGER,
    "requiresReview" BOOLEAN NOT NULL DEFAULT true,
    "mandatoryForAll" BOOLEAN NOT NULL DEFAULT false,
    "isMedical" BOOLEAN NOT NULL DEFAULT false,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DocumentType_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "DocumentType_id_organizationId_key" ON "DocumentType"("id", "organizationId");

-- CreateIndex
CREATE UNIQUE INDEX "DocumentType_organizationId_name_key" ON "DocumentType"("organizationId", "name");

-- AddForeignKey
ALTER TABLE "DocumentType" ADD CONSTRAINT "DocumentType_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

