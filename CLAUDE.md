# Obrador — project conventions

Management system for industrial contractors: timesheets, employee documents, monthly certifications, n8n automations. Full spec: `docs/PROMPT_OBRADOR.md` (Spanish).

## Stack

npm workspaces monorepo, TypeScript `strict`, Node >=22. API: Express + Zod + pino + Prisma 7 (PostgreSQL, driver adapter `@prisma/adapter-pg`). Web: React + Vite + Tailwind (PWA, mobile-first). Files: S3-compatible storage (RustFS in dev, accessed only through the S3 API; env vars `S3_*`). Automation: n8n. Dev emails: Mailpit. Tests: Vitest, Supertest, Playwright (later). CI: GitHub Actions.

## Structure

- `apps/api` Express API (`createApp` is separate from `listen` in `server.ts`)
- `apps/web` React + Vite
- `packages/shared` Zod schemas, roles, constants (built to `dist/`, consumed by api and web)
- `infra/` Docker Compose, scripts · `n8n/workflows/` exported workflows (NO credentials) · `docs/` documentation

## Commands

| Command                                                                                                          | What it does                                                                                   |
| ---------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `npm install`                                                                                                    | Install all workspaces                                                                         |
| `npm run lint` / `format` / `format:check`                                                                       | ESLint (flat config) / Prettier write / Prettier check (part of CI)                            |
| `npm run typecheck`                                                                                              | Builds shared, generates the Prisma client, then `tsc --noEmit` in each package                |
| `npm test`                                                                                                       | Builds shared, generates the Prisma client, Vitest in each package (API tests need Postgres)   |
| `npm run test:coverage -w @obrador/api`                                                                          | API tests with v8 coverage                                                                     |
| `npm run build`                                                                                                  | Builds shared, api and web                                                                     |
| `npm run db:generate -w @obrador/api`                                                                            | Generates the Prisma client into `src/generated/prisma` (gitignored; pre-hooks run it for you) |
| `npm run db:migrate -w @obrador/api`                                                                             | Dev migration (`prisma migrate dev`): creates and applies a migration                          |
| `npm run db:deploy -w @obrador/api`                                                                              | Applies committed migrations (`prisma migrate deploy`)                                         |
| `npm run db:studio -w @obrador/api`                                                                              | Prisma Studio                                                                                  |
| `npm run create-admin -w @obrador/api -- --org-name ... --cuit ... --email ... --first-name ... --last-name ...` | Creates org + first ADMIN, prints the invitation link once                                     |
| `docker compose --env-file .env -f infra/docker-compose.yml up -d`                                               | Local infra                                                                                    |

Notes:

- Scripts load `../../.env` with `--env-file-if-exists`; Prisma CLI does not read `.env` by itself.
- Test database: `obrador_test`. The Vitest global setup creates it (needs `CREATEDB`) and runs the migrations; the test role must also be a superuser (or, on PostgreSQL 15+, have `GRANT SET ON PARAMETER session_replication_role`) because `refresh-grace.test.ts` forges a cross-organization row, and it fails with an explanation otherwise; workers always get `DATABASE_URL` with the database name swapped to `obrador_test`, and the helpers refuse any other name. Tests never touch the dev database `obrador`. Files run sequentially (`fileParallelism: false`) and tables are truncated between tests.
- Email in tests goes through an in-memory fake mailer; tokens are read from it, never from logs.

## Environment variables

Validated with Zod at startup (`apps/api/src/config/env.ts`); the API does not start if one is missing. Never print values.

| Variable                              | Notes                                                                                                                     |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`, `JWT_ACCESS_SECRET`   | Required (secrets: min 32 chars). No refresh signing secret: refresh tokens are opaque and stored as SHA-256              |
| `LOGIN_THROTTLE_SECRET`               | **Required secret**, min 32 chars, no default. Key of the HMAC that identifies an email in the login lockout table        |
| `TRUST_PROXY`                         | Default `false`. `false` or a positive integer (trusted proxy hops, `1` behind Caddy). `true` is rejected (spoofable XFF) |
| `WEB_ORIGIN`, `WEB_BASE_URL`          | Default `http://localhost:5173`. CORS origin / base of links in emails                                                    |
| `SMTP_HOST`, `SMTP_PORT`, `MAIL_FROM` | Default `localhost`, `1025`, `Obrador <no-reply@obrador.local>` (Mailpit in dev)                                          |
| `SMTP_SECURE`, `SMTP_REQUIRE_TLS`     | Default `false`. `NODE_ENV=production` refuses to start unless one is `true` (email links are bearer tokens)              |
| `SMTP_USER`, `SMTP_PASS`              | Optional relay credentials, both or none. `SMTP_PASS` is a secret (redacted in logs)                                      |
| `REQUEST_TIMEOUT_MS`                  | Default 30000                                                                                                             |
| `S3_PUBLIC_ENDPOINT`                  | Optional URL. Host of presigned download URLs (public, behind Caddy); defaults to `S3_ENDPOINT` (internal, put/delete)    |
| `S3_*`, `N8N_*`                       | Storage and automation (later phases)                                                                                     |

## Router convention

- Routers declare FULL paths (`router.post('/api/auth/login', ...)`) and are mounted with `app.use(router)` (no prefix), inside `ApiModule.mount` in `apps/api/src/composition.ts`.
- Every non-public route is `requireAuth` -> `requirePermission('<action>')` -> `validate(...)` -> handler. `test/route-guards.test.ts` walks the router stack and fails if a route lacks the guards; public routes are an explicit allowlist there.
- Read validated input from `req.validated.{body,params,query}` (Express 5: `req.query` is read-only). Never pass `req.body` straight to Prisma.
- Errors: throw `AppError(status, code, message)`. `code` is English UPPER_SNAKE (stable contract), `message` is Spanish. Shape: `{ error: { code, message, details?, requestId } }`.
- New permissions go in `packages/shared/src/permissions.ts` and in the matrix of `docs/seguridad.md`.

## Style rules

- Code, identifiers, comments: English. UI copy and docs: Spanish (rioplatense voseo). README also has an English summary.
- Simple over clever. No library, pattern or layer without a clear need: the author must be able to explain everything.
- Relative imports use `.js` extension in api/shared (NodeNext).
- Business logic lives in the backend. n8n only orchestrates; it never computes hours, amounts or eligibility (see ADR-002).

## Security rules

- Secrets only via environment variables. `.env` is gitignored; keep `.env.example` complete with placeholders.
- Validate env at startup with Zod (fail fast). Validate every endpoint input (body, params, query) with strict Zod schemas.
- Never log passwords, tokens, authorization/cookie headers, full CUIL/DNI or file contents (pino redaction).
- Every business table carries `organizationId`; isolation is enforced centrally in the backend (ADR-005).
- **Scoped-client rule:** business code only gets the scoped client (`req.db`, built by `requireAuth` from `scopedPrisma(prisma, organizationId)`). The unscoped client is only imported by the files in the allowlist of `apps/api/test/unscoped-client-guard.test.ts` (adding one is a security decision). Raw queries are forbidden except the single documented exception `accounts/last-admin-guard.ts` (`$queryRaw` + `Prisma.sql`, explicit `"organizationId"` condition, two-organization isolation test). `$queryRawUnsafe` / `$executeRawUnsafe` never appear in `apps/api/src` (a test scans for them). The scoped client also fails closed on relation traversal: `include`, a `select` of a relation (or `_count`), a `where` or `orderBy` through a relation all throw, so query each model with its own call (ADR-005).
- **Composite-FK rule:** a relation to an org-owned table is a composite FK `(fk, organizationId) -> (id, organizationId)`, which needs `@@unique([id, organizationId])` on the referenced model, so the DATABASE guarantees child and parent share an organization (ADR-005). `test/schema-composite-relations.test.ts` fails otherwise. `AuditLog.actorUserId` deliberately has no FK.
- Users are never deleted, only deactivated. The organization always keeps at least one active ADMIN.
- Money is `Decimal`, never float. Do not use `dangerouslySetInnerHTML`. Escape user text in PDFs and emails.
- Demo data is fictional. Never use real company names.

## Commit rules

- Conventional Commits only (`feat:`, `fix:`, `docs:`, `test:`, `chore:`, `refactor:`, `ci:`), small and frequent, one logical unit per commit with its tests/docs.
- NEVER add `Co-Authored-By` or any AI attribution to commits or PRs.

## Phase workflow

Work phase by phase (0 to 8, see section 10 of the spec). At the end of each phase: everything committed, tests green, docs and `docs/guia-de-aprendizaje.md` updated, summary for the author. Then STOP and wait for approval before starting the next phase.

Ambiguous business rules: pick the most reasonable option, record it in `docs/reglas-de-negocio.md` under "Supuestos a validar" and flag it.
