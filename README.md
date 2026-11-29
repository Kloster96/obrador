# Obrador

> Sistema de gestión para contratistas industriales. **Estado: Fase 0 (base del proyecto), en construcción.**

## El problema

Las contratistas del Polo Petroquímico y el puerto de Bahía Blanca cargan partes diarios en papel o Excel, y a fin de mes pierden días armando la certificación de horas, así que cobran tarde.
Además, cada planta exige documentación vigente de cada empleado; si algo vence, no puede entrar, y hoy los vencimientos se controlan a mano.
Obrador digitaliza partes, documentación y certificaciones, y automatiza avisos con n8n.

## Stack

| Capa                 | Tecnología                                                         |
| -------------------- | ------------------------------------------------------------------ |
| Monorepo             | npm workspaces, TypeScript `strict`                                |
| Backend              | Node.js + Express, Zod, pino (Prisma + PostgreSQL desde la Fase 1) |
| Frontend             | React + Vite + Tailwind (PWA, mobile-first)                        |
| Archivos             | S3-compatible (RustFS), bucket privado                             |
| Automatización       | n8n autohosteado, con su propio PostgreSQL                         |
| Emails de desarrollo | Mailpit                                                            |
| Calidad              | ESLint, Prettier, Vitest, Supertest, GitHub Actions, gitleaks      |

## Estructura

```
apps/api         API Express
apps/web         Frontend React + Vite
packages/shared  Roles, esquemas Zod y constantes compartidas
infra/           Docker Compose y scripts
n8n/workflows/   Workflows exportados (sin credenciales)
docs/            ADRs, seguridad, reglas de negocio, guía de aprendizaje
```

## Quickstart (en construcción)

> Todavía no hay seed ni datos demo. Hoy se levanta la infraestructura y la API con `/health`.

```bash
infra/scripts/generate-env.sh     # crea .env con secretos aleatorios (no pisa uno existente)
npm install
docker compose --env-file .env -f infra/docker-compose.yml up -d
npm run dev -w @obrador/api       # API en http://localhost:4000/health
npm run dev -w @obrador/web       # Web en http://localhost:5173

# Primer ADMIN de una organización (imprime el enlace de invitación una sola vez)
npm run create-admin -w @obrador/api -- --org-name "Montajes del Sur S.R.L." --cuit 30-12345678-9 \
  --email admin@example.com --first-name Mariana --last-name Quiroga
```

Para ver si quedó todo sano:

```bash
docker compose --env-file .env -f infra/docker-compose.yml ps
```

Tienen que aparecer Postgres, n8n-db, RustFS, n8n y Mailpit en `healthy`. `s3-init` es un job que crea el bucket y termina, así que figura como `Exited (0)`: es lo correcto. Por eso no se usa `up --wait`: Compose espera que todos los contenedores sigan corriendo y toma ese `exit 0` como un error (devuelve código 1 aunque todo esté bien).

### Puertos

Todo escucha solo en `127.0.0.1`.

| Servicio                | Puerto en el host                |
| ----------------------- | -------------------------------- |
| Postgres de la app      | 5434                             |
| Postgres de n8n         | no se publica (solo red interna) |
| RustFS S3 API / consola | 9000 / 9001                      |
| n8n                     | 5678                             |
| Mailpit UI / SMTP       | 8025 / 1025                      |
| API                     | 4000                             |
| Web (Vite)              | 5173                             |

> La consola de RustFS está en `http://localhost:9001/rustfs/console/` (la raíz `/` responde 403). Entrás con `S3_ACCESS_KEY` / `S3_SECRET_KEY`. El almacenamiento se accede por la API S3, así que RustFS se puede cambiar por otro proveedor sin tocar código: ver [ADR-003](docs/adr/ADR-003-s3-compatible-storage-rustfs.md).

> Por qué 5434 y no 5432/5433: en esta máquina el 5432 lo usa un Postgres nativo y el 5433 otro contenedor local. Se cambia con `POSTGRES_HOST_PORT` en `.env`.

## Cómo correr los tests

```bash
npm run lint
npm run typecheck
npm test
npm run build
```

## CI

GitHub Actions corre dos jobs en cada push y pull request: `verify` (lint, typecheck, tests con Postgres como service, build y `npm audit --audit-level=high`) y `gitleaks` (busca secretos en todo el historial).

> Por qué gitleaks corre como CLI y no con `gitleaks-action`: la acción arma un rango de commits `antes..después` a partir del evento del push, y en el primer push de una rama ese "antes" no existe (`0000…`), así que `git log` fallaba y escaneaba 0 bytes. El CLI, fijado en la versión 8.24.3 y con checksum verificado, escanea el historial completo y no depende del evento.

## Próximos pasos (fuera de alcance por ahora)

- Facturación electrónica con ARCA.
- Liquidación de sueldos.
- Modo offline completo de la PWA.
- WhatsApp Business API.
- Antivirus en archivos subidos.
- Portal con cuenta propia para los clientes.

## Summary in English

Obrador is a portfolio-grade system for industrial contractors in Bahía Blanca, Argentina. It replaces paper/Excel daily timesheets with a mobile-first PWA, tracks per-employee documents and client eligibility, generates monthly hour certifications, and uses self-hosted n8n for automations (expiry alerts, reminders, certification delivery). Stack: TypeScript monorepo, Express, Prisma + PostgreSQL, React + Vite + Tailwind, S3-compatible storage (RustFS), n8n, Docker Compose, GitHub Actions. Business logic lives in the backend; n8n only orchestrates. Currently at Phase 0: monorepo, tooling, CI and local infrastructure are in place. Docs are in Spanish; code is in English.
