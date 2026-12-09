-- ClientRequirement: explicit join model between Client and DocumentType. Composite foreign keys
-- (ADR-005) make the database refuse a client and a type of different organizations.

-- CreateTable
CREATE TABLE "ClientRequirement" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "clientId" UUID NOT NULL,
    "documentTypeId" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ClientRequirement_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ClientRequirement_organizationId_idx" ON "ClientRequirement"("organizationId");

-- CreateIndex
CREATE INDEX "ClientRequirement_documentTypeId_idx" ON "ClientRequirement"("documentTypeId");

-- CreateIndex
CREATE UNIQUE INDEX "ClientRequirement_id_organizationId_key" ON "ClientRequirement"("id", "organizationId");

-- CreateIndex
CREATE UNIQUE INDEX "ClientRequirement_clientId_documentTypeId_key" ON "ClientRequirement"("clientId", "documentTypeId");

-- AddForeignKey
ALTER TABLE "ClientRequirement" ADD CONSTRAINT "ClientRequirement_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ClientRequirement" ADD CONSTRAINT "ClientRequirement_clientId_organizationId_fkey" FOREIGN KEY ("clientId", "organizationId") REFERENCES "Client"("id", "organizationId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ClientRequirement" ADD CONSTRAINT "ClientRequirement_documentTypeId_organizationId_fkey" FOREIGN KEY ("documentTypeId", "organizationId") REFERENCES "DocumentType"("id", "organizationId") ON DELETE RESTRICT ON UPDATE RESTRICT;

