-- Organization.taxId becomes unique and is stored in ONE canonical form (NN-NNNNNNNN-N),
-- the same one normalizeCuit() in @obrador/shared produces.

-- 1. Normalize existing rows. Only values that are exactly 11 digits (with or without the two
--    dashes) are rewritten; anything else is left untouched. An empty table is a no-op.
UPDATE "Organization"
SET "taxId" = substr(btrim("taxId"), 1, 2) || '-' || substr(btrim("taxId"), 3, 8) || '-' || substr(btrim("taxId"), 11, 1)
WHERE btrim("taxId") ~ '^[0-9]{11}$';

UPDATE "Organization"
SET "taxId" = btrim("taxId")
WHERE btrim("taxId") ~ '^[0-9]{2}-[0-9]{8}-[0-9]$' AND "taxId" <> btrim("taxId");

-- 2. Fail with a readable message (instead of a bare index error) if two organizations were the
--    same company under different spellings: those need a human decision, not an automatic merge.
DO $$
DECLARE
  duplicated text;
BEGIN
  SELECT string_agg("taxId", ', ') INTO duplicated
  FROM (
    SELECT "taxId" FROM "Organization" GROUP BY "taxId" HAVING count(*) > 1
  ) d;
  IF duplicated IS NOT NULL THEN
    RAISE EXCEPTION 'Duplicate Organization.taxId after normalization (%): merge or fix these organizations before migrating.', duplicated;
  END IF;
END $$;

-- 3. Enforce uniqueness.
CREATE UNIQUE INDEX "Organization_taxId_key" ON "Organization"("taxId");
