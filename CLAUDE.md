# Obrador — project conventions

Management system for industrial contractors: timesheets, employee documents, monthly certifications, n8n automations. Full spec: `docs/PROMPT_OBRADOR.md` (Spanish).

## Stack

npm workspaces monorepo, TypeScript `strict`, Node >=22. API: Express + Zod + pino (Prisma + PostgreSQL from Phase 1). Web: React + Vite + Tailwind (PWA, mobile-first). Files: S3-compatible storage (RustFS in dev, accessed only through the S3 API; env vars `S3_*`). Automation: n8n. Dev emails: Mailpit. Tests: Vitest, Supertest, Playwright (later). CI: GitHub Actions.

## Structure

- `apps/api` Express API (`createApp` is separate from `listen` in `server.ts`)
- `apps/web` React + Vite
- `packages/shared` Zod schemas, roles, constants (built to `dist/`, consumed by api and web)
- `infra/` Docker Compose, scripts · `n8n/workflows/` exported workflows (NO credentials) · `docs/` documentation

## Commands

| Command                                                                                                          | What it does                                       |
| ---------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| `npm install`                                                                                                    | Install all workspaces                             |
| `npm run lint` / `format`                                                                                        | ESLint (flat config) / Prettier                    |
| `npm run typecheck`                                                                                              | Builds shared, then `tsc --noEmit` in each package |
| `npm test`                                                                                                       | Builds shared, then Vitest in each package         |
| `npm run build`                                                                                                  | Builds shared, api and web                         |
| `npm run create-admin -w @obrador/api -- --org-name ... --cuit ... --email ... --first-name ... --last-name ...` | Creates org + first ADMIN, prints invite link once |
| `docker compose --env-file .env -f infra/docker-compose.yml up -d`                                               | Local infra                                        |

## Style rules

- Code, identifiers, comments: English. UI copy and docs: Spanish (rioplatense voseo). README also has an English summary.
- Simple over clever. No library, pattern or layer without a clear need: the author must be able to explain everything.
- Relative imports use `.js` extension in api/shared (NodeNext).
- Business logic lives in the backend. n8n only orchestrates; it never computes hours, amounts or eligibility (see ADR-002).

## Security rules

- Secrets only via environment variables. `.env` is gitignored; keep `.env.example` complete with placeholders.
- Validate env at startup with Zod (fail fast). Validate every endpoint input (body, params, query) with strict Zod schemas.
- Never log passwords, tokens, authorization/cookie headers, full CUIL/DNI or file contents (pino redaction).
- Every business table carries `organizationId`; isolation is enforced centrally in the backend.
- Money is `Decimal`, never float. Do not use `dangerouslySetInnerHTML`. Escape user text in PDFs and emails.
- Demo data is fictional. Never use real company names.

## Commit rules

- Conventional Commits only (`feat:`, `fix:`, `docs:`, `test:`, `chore:`, `refactor:`, `ci:`), small and frequent, one logical unit per commit with its tests/docs.
- NEVER add `Co-Authored-By` or any AI attribution to commits or PRs.

## Phase workflow

Work phase by phase (0 to 8, see section 10 of the spec). At the end of each phase: everything committed, tests green, docs and `docs/guia-de-aprendizaje.md` updated, summary for the author. Then STOP and wait for approval before starting the next phase.

Ambiguous business rules: pick the most reasonable option, record it in `docs/reglas-de-negocio.md` under "Supuestos a validar" and flag it.
