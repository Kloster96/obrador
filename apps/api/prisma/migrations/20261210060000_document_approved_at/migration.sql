-- AlterTable: the moment a document BECAME approved. `status` only says where it is now (the expiry
-- job turns APPROVED into EXPIRED), so eligibility for a past date needs this separate fact.
ALTER TABLE "EmployeeDocument" ADD COLUMN "approvedAt" TIMESTAMP(3);
ALTER TABLE "CompanyDocument" ADD COLUMN "approvedAt" TIMESTAMP(3);

-- Backfill (same semantics for both tables):
--  * APPROVED: it was approved at its review, or, if it was never reviewed (auto-approved upload),
--    when it was uploaded.
--  * EXPIRED with a review: a REJECTED document never becomes EXPIRED, so reviewed + EXPIRED means
--    it was approved first. EXPIRED without a review is ambiguous (auto-approved, swept while
--    pending, or expired on upload) and stays NULL: it never enables a past date (supuesto 40).
--  * Everything else stays NULL.
UPDATE "EmployeeDocument"
SET "approvedAt" = CASE
  WHEN "status" = 'APPROVED' THEN COALESCE("reviewedAt", "createdAt")
  WHEN "status" = 'EXPIRED' AND "reviewedAt" IS NOT NULL THEN "reviewedAt"
END;

UPDATE "CompanyDocument"
SET "approvedAt" = CASE
  WHEN "status" = 'APPROVED' THEN COALESCE("reviewedAt", "createdAt")
  WHEN "status" = 'EXPIRED' AND "reviewedAt" IS NOT NULL THEN "reviewedAt"
END;

-- Guard: no code path may write APPROVED without recording when. Hand-written: Prisma cannot
-- express CHECK constraints (it neither creates nor drops them, so `migrate diff` stays clean).
ALTER TABLE "EmployeeDocument"
  ADD CONSTRAINT "EmployeeDocument_approved_has_approvedAt_check"
  CHECK ("status" <> 'APPROVED' OR "approvedAt" IS NOT NULL);

ALTER TABLE "CompanyDocument"
  ADD CONSTRAINT "CompanyDocument_approved_has_approvedAt_check"
  CHECK ("status" <> 'APPROVED' OR "approvedAt" IS NOT NULL);
