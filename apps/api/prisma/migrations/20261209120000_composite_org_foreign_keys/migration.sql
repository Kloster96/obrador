-- Composite foreign keys (ADR-005): the database guarantees that a RefreshToken / UserToken belongs
-- to the same organization as its user (and as its creator). Needs a unique (id, organizationId)
-- on "User" as the target of the composite references.

-- Precheck: adding the constraints would fail with an opaque error if some rows already disagree
-- with their user's organization. Abort first, naming the rows, so they can be fixed by hand.
DO $$
DECLARE
  bad_refresh text;
  bad_user_token text;
BEGIN
  SELECT string_agg(r.id::text, ', ' ORDER BY r.id) INTO bad_refresh
  FROM "RefreshToken" r
  JOIN "User" u ON u.id = r."userId"
  WHERE r."organizationId" <> u."organizationId";

  SELECT string_agg(t.id::text, ', ' ORDER BY t.id) INTO bad_user_token
  FROM "UserToken" t
  LEFT JOIN "User" owner ON owner.id = t."userId"
  LEFT JOIN "User" creator ON creator.id = t."createdById"
  WHERE t."organizationId" <> owner."organizationId"
     OR (t."createdById" IS NOT NULL AND t."organizationId" <> creator."organizationId");

  IF bad_refresh IS NOT NULL OR bad_user_token IS NOT NULL THEN
    RAISE EXCEPTION 'Cannot add composite organization foreign keys: rows whose organizationId differs from their user''s organization. RefreshToken ids: [%]. UserToken ids: [%]. Fix or delete them and run the migration again.',
      coalesce(bad_refresh, ''), coalesce(bad_user_token, '');
  END IF;
END $$;
-- PRECHECK_END

-- DropForeignKey
ALTER TABLE "RefreshToken" DROP CONSTRAINT "RefreshToken_userId_fkey";

-- DropForeignKey
ALTER TABLE "UserToken" DROP CONSTRAINT "UserToken_createdById_fkey";

-- DropForeignKey
ALTER TABLE "UserToken" DROP CONSTRAINT "UserToken_userId_fkey";

-- CreateIndex
CREATE UNIQUE INDEX "User_id_organizationId_key" ON "User"("id", "organizationId");

-- AddForeignKey
ALTER TABLE "RefreshToken" ADD CONSTRAINT "RefreshToken_userId_organizationId_fkey" FOREIGN KEY ("userId", "organizationId") REFERENCES "User"("id", "organizationId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UserToken" ADD CONSTRAINT "UserToken_userId_organizationId_fkey" FOREIGN KEY ("userId", "organizationId") REFERENCES "User"("id", "organizationId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
-- createdById is optional: with a NULL value Postgres (MATCH SIMPLE) skips the check, on purpose.
-- RESTRICT instead of SET NULL: SET NULL would also try to null the required "organizationId".
ALTER TABLE "UserToken" ADD CONSTRAINT "UserToken_createdById_organizationId_fkey" FOREIGN KEY ("createdById", "organizationId") REFERENCES "User"("id", "organizationId") ON DELETE RESTRICT ON UPDATE CASCADE;
