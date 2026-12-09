-- Canonicalizes the Organization.taxId spellings that 20261130120000_organization_taxid_unique
-- left untouched. The old create-admin validator (^\d{2}-?\d{8}-?\d$) also accepted mixed forms
-- such as 30-123456789 and 3012345678-9, stored as typed; they never collide with the canonical
-- row in the unique index, so a later create-admin with the canonical CUIT would create a second
-- organization for the same company.
--
-- Every value is reduced to its digits (dashes and whitespace removed) and rewritten as
-- NN-NNNNNNNN-N, the form normalizeCuit() in @obrador/shared produces. Idempotent (canonical rows
-- are not rewritten) and a no-op on an empty table. It aborts, changing nothing, when:
--   - a value is not 11 digits after removing dashes and whitespace (needs a human fix), or
--   - two organizations would collapse into the same CUIT (needs a human decision, not an
--     automatic merge).
DO $$
DECLARE
  invalid text;
  collisions text;
BEGIN
  SELECT string_agg(id::text, ', ' ORDER BY id) INTO invalid
  FROM "Organization"
  WHERE regexp_replace("taxId", '[-[:space:]]', '', 'g') !~ '^[0-9]{11}$';
  IF invalid IS NOT NULL THEN
    RAISE EXCEPTION 'Organization.taxId is not a normalizable CUIT (11 digits) for organizations: %. Fix these values by hand before migrating.', invalid;
  END IF;

  SELECT string_agg(canonical || ' (' || ids || ')', '; ' ORDER BY canonical) INTO collisions
  FROM (
    SELECT canonical, string_agg(id::text, ', ' ORDER BY id) AS ids
    FROM (
      SELECT id,
        substr(digits, 1, 2) || '-' || substr(digits, 3, 8) || '-' || substr(digits, 11, 1) AS canonical
      FROM (
        SELECT id, regexp_replace("taxId", '[-[:space:]]', '', 'g') AS digits FROM "Organization"
      ) d
    ) c
    GROUP BY canonical
    HAVING count(*) > 1
  ) dup;
  IF collisions IS NOT NULL THEN
    RAISE EXCEPTION 'Organizations would collide on the same Organization.taxId after normalization: %. Merge or fix these organizations before migrating.', collisions;
  END IF;
END $$;

UPDATE "Organization" o
SET "taxId" = substr(d.digits, 1, 2) || '-' || substr(d.digits, 3, 8) || '-' || substr(d.digits, 11, 1)
FROM (
  SELECT id, regexp_replace("taxId", '[-[:space:]]', '', 'g') AS digits FROM "Organization"
) d
WHERE o.id = d.id
  AND o."taxId" <> substr(d.digits, 1, 2) || '-' || substr(d.digits, 3, 8) || '-' || substr(d.digits, 11, 1);
