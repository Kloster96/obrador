# Obrador

> Sistema de gestión para contratistas industriales. **Estado: Fase 1 (autenticación y seguridad base) completa; en construcción.**

## El problema

Las contratistas del Polo Petroquímico y el puerto de Bahía Blanca cargan partes diarios en papel o Excel, y a fin de mes pierden días armando la certificación de horas, así que cobran tarde.
Además, cada planta exige documentación vigente de cada empleado; si algo vence, no puede entrar, y hoy los vencimientos se controlan a mano.
Obrador digitaliza partes, documentación y certificaciones, y automatiza avisos con n8n.

## Stack

| Capa                 | Tecnología                                                    |
| -------------------- | ------------------------------------------------------------- |
| Monorepo             | npm workspaces, TypeScript `strict`                           |
| Backend              | Node.js + Express, Zod, pino, Prisma + PostgreSQL             |
| Frontend             | React + Vite + Tailwind (PWA, mobile-first)                   |
| Archivos             | S3-compatible (RustFS), bucket privado                        |
| Automatización       | n8n autohosteado, con su propio PostgreSQL                    |
| Emails de desarrollo | Mailpit                                                       |
| Calidad              | ESLint, Prettier, Vitest, Supertest, GitHub Actions, gitleaks |

## Estructura

```
apps/api         API Express
apps/web         Frontend React + Vite
packages/shared  Roles, esquemas Zod y constantes compartidas
infra/           Docker Compose y scripts
n8n/workflows/   Workflows exportados (sin credenciales)
docs/            ADRs, seguridad, reglas de negocio, guía de aprendizaje
```

## Quickstart

> Todavía no hay seed ni datos demo. Hoy hay infraestructura, autenticación, usuarios y sesiones (ver [docs/api.md](docs/api.md)).

```bash
infra/scripts/generate-env.sh     # crea .env con secretos aleatorios (no pisa uno existente)
npm install
docker compose --env-file .env -f infra/docker-compose.yml up -d
npm run db:deploy -w @obrador/api # aplica las migraciones a la base de la app
npm run dev -w @obrador/api       # API en http://localhost:4000/health
npm run dev -w @obrador/web       # Web en http://localhost:5173

# Primer ADMIN de una organización (imprime el enlace de invitación una sola vez)
npm run create-admin -w @obrador/api -- --org-name "Montajes del Sur S.R.L." --cuit 30-12345678-1 \
  --email admin@example.com --first-name Mariana --last-name Quiroga
```

El CUIT se acepta con o sin guiones (`30-12345678-1` o `30123456781`) y se guarda siempre como `30-12345678-1`; es único, así que repetir el CUIT agrega otro ADMIN a la misma organización (también si esa organización se guardó antes de la regla del dígito, por ejemplo con `30-12345678-9`: es la vía de recuperación si todos sus ADMIN quedan bloqueados). Para crear una organización NUEVA se valida el dígito verificador: si te equivocás en un dígito, el script lo rechaza y no crea nada. Las migraciones llevan a ese formato los CUIT guardados antes con otras grafías (por ejemplo `30-123456789`); si dos organizaciones quedarían con el mismo CUIT, o un valor no es un CUIT, la migración se corta con un mensaje que nombra los ids de esas organizaciones para que lo resuelvas a mano. El enlace de invitación (72 h, un solo uso) se abre en el navegador para elegir la contraseña. Los mails de invitación y de recuperación de contraseña se pueden leer en Mailpit: <http://localhost:8025>.

> `LOGIN_THROTTLE_SECRET` es obligatorio. Si tu `.env` es anterior a la Fase 1, agregalo (`openssl rand -hex 32`); ver [docs/checklist-pendientes.md](docs/checklist-pendientes.md).

### Variables de entorno nuevas (Fase 1)

| Variable                  | Obligatoria      | Por defecto                        | Para qué sirve                                                                                        |
| ------------------------- | ---------------- | ---------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `LOGIN_THROTTLE_SECRET`   | **Sí (secreto)** | —                                  | Clave del HMAC del bloqueo de login. Mínimo 32 caracteres; nunca la subas al repo.                    |
| `TRUST_PROXY`             | No               | `false`                            | Proxies de confianza delante de la API: `false` o un entero (`1` detrás de Caddy). `true` se rechaza. |
| `WEB_ORIGIN`              | No               | `http://localhost:5173`            | Único origen que CORS permite.                                                                        |
| `WEB_BASE_URL`            | No               | `http://localhost:5173`            | Base de los enlaces de los emails.                                                                    |
| `SMTP_HOST` / `SMTP_PORT` | No               | `localhost` / `1025`               | Servidor de correo (Mailpit en desarrollo).                                                           |
| `MAIL_FROM`               | No               | `Obrador <no-reply@obrador.local>` | Remitente de los emails.                                                                              |
| `SMTP_SECURE`             | No               | `false`                            | TLS implícito (puerto 465). En producción tiene que estar esta o `SMTP_REQUIRE_TLS=true`.             |
| `SMTP_REQUIRE_TLS`        | No               | `false`                            | Exige STARTTLS (puerto 587).                                                                          |
| `SMTP_USER` / `SMTP_PASS` | No (secreto)     | —                                  | Credenciales del relay SMTP; las dos juntas o ninguna.                                                |
| `REQUEST_TIMEOUT_MS`      | No               | `30000`                            | Tiempo máximo de un request (las rutas de carga de archivos tienen 120 s).                            |
| `S3_PUBLIC_ENDPOINT`      | No               | el valor de `S3_ENDPOINT`          | Host al que apuntan las URLs firmadas de descarga (en producción, el host público detrás de Caddy).   |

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
npm run format:check
npm run lint
npm run typecheck
npm test                                 # necesita Postgres y RustFS levantados y DATABASE_URL y S3_* en .env
npm run test:coverage -w @obrador/api    # con cobertura
npm run build
```

Los tests de la API usan una base **aparte**, `obrador_test`: el setup global la crea (si el usuario puede crear bases) y le aplica las migraciones. Nunca corren contra la base de desarrollo `obrador`. Un test de integración (`test/storage/s3-storage.test.ts`) habla con el **RustFS real** de Docker Compose (sube, firma, descarga y borra un objeto, creando el bucket si no existe): si el storage no está levantado o faltan las variables `S3_*`, **falla** en vez de saltearse. El resto de los tests usa un storage en memoria.

## Documentación

[Seguridad](docs/seguridad.md) · [API](docs/api.md) · [Reglas de negocio](docs/reglas-de-negocio.md) · [Guía de aprendizaje](docs/guia-de-aprendizaje.md) · ADRs en `docs/adr/`.

## CI

GitHub Actions corre dos jobs en cada push y pull request: `verify` (lint, typecheck, tests con Postgres y RustFS como services, build y `npm audit --audit-level=high`) y `gitleaks` (busca secretos en todo el historial).

> Por qué gitleaks corre como CLI y no con `gitleaks-action`: la acción arma un rango de commits `antes..después` a partir del evento del push, y en el primer push de una rama ese "antes" no existe (`0000…`), así que `git log` fallaba y escaneaba 0 bytes. El CLI, fijado en la versión 8.24.3 y con checksum verificado, escanea el historial completo y no depende del evento.

## Próximos pasos (fuera de alcance por ahora)

- Facturación electrónica con ARCA.
- Liquidación de sueldos.
- Modo offline completo de la PWA.
- WhatsApp Business API.
- Antivirus en archivos subidos.
- Portal con cuenta propia para los clientes.

## Summary in English

Obrador is a portfolio-grade system for industrial contractors in Bahía Blanca, Argentina. It replaces paper/Excel daily timesheets with a mobile-first PWA, tracks per-employee documents and client eligibility, generates monthly hour certifications, and uses self-hosted n8n for automations (expiry alerts, reminders, certification delivery). Stack: TypeScript monorepo, Express, Prisma + PostgreSQL, React + Vite + Tailwind, S3-compatible storage (RustFS), n8n, Docker Compose, GitHub Actions. Business logic lives in the backend; n8n only orchestrates. Currently at Phase 1: on top of the Phase 0 base (monorepo, tooling, CI, local infrastructure) the API has authentication (short-lived JWT, rotating refresh tokens with reuse detection, argon2id, HMAC-keyed login lockout), role-based permissions, organization isolation through a scoped Prisma client, invitations and password recovery by single-use links (emails readable in Mailpit), session management, an audit log, and a `create-admin` bootstrap script. New required secret: `LOGIN_THROTTLE_SECRET`. Docs are in Spanish; code is in English.
