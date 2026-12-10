-- AlterTable
ALTER TABLE "CompanyDocument" ADD COLUMN     "idempotencyKey" UUID;

-- AlterTable
ALTER TABLE "EmployeeDocument" ADD COLUMN     "idempotencyKey" UUID;

-- CreateIndex
CREATE UNIQUE INDEX "CompanyDocument_organizationId_uploadedById_idempotencyKey_key" ON "CompanyDocument"("organizationId", "uploadedById", "idempotencyKey");

-- CreateIndex
CREATE UNIQUE INDEX "EmployeeDocument_organizationId_uploadedById_idempotencyKey_key" ON "EmployeeDocument"("organizationId", "uploadedById", "idempotencyKey");

