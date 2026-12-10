-- DocumentType: the name is unique per organization WITHOUT distinguishing case, guaranteed by the
-- database (until now only the service compared case-insensitively, so two simultaneous creations
-- that differ only in case could both pass). Expression index written by hand: Prisma's schema
-- cannot model it, so it lives only in this migration (see docs/reglas-de-negocio.md, rule 19).
--
-- Pre-check (convention of ADR-005): lock the table so no row can slip in between the check and the
-- index, then abort with a readable message naming the organizations with clashing names.
-- If it aborts: rename one of the clashing types by hand, mark this migration as rolled back
-- (`prisma migrate resolve --rolled-back 20261209180000_document_type_name_ci_unique`, with the
-- environment loaded as the npm scripts do) and run `npm run db:deploy -w @obrador/api` again.

LOCK TABLE "DocumentType" IN SHARE ROW EXCLUSIVE MODE;

DO $$
DECLARE
  clashes text;
BEGIN
  SELECT string_agg(DISTINCT "organizationId"::text, ', ')
    INTO clashes
    FROM (
      SELECT "organizationId"
        FROM "DocumentType"
       GROUP BY "organizationId", lower("name")
      HAVING count(*) > 1
    ) AS dup;
  IF clashes IS NOT NULL THEN
    RAISE EXCEPTION 'DocumentType names that differ only in case exist in organizations: %. Rename them, mark this migration as rolled back (prisma migrate resolve --rolled-back 20261209180000_document_type_name_ci_unique) and deploy again.', clashes;
  END IF;
END $$;

-- CreateIndex
CREATE UNIQUE INDEX "DocumentType_organizationId_lower_name_key"
  ON "DocumentType" ("organizationId", lower("name"));
