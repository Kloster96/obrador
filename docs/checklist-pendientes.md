# Checklist de pendientes

## Antes de empezar la Fase 1

- [x] Crear `infra/scripts/generate-env.sh`: genera un `.env` a partir de `.env.example` reemplazando cada secreto por un valor aleatorio (`openssl rand -hex`), sin pisar un `.env` existente salvo con confirmación explícita.
  - Secretos a generar: `POSTGRES_PASSWORD`, `N8N_DB_PASSWORD`, `N8N_ENCRYPTION_KEY`, `N8N_WEBHOOK_HMAC_SECRET`, `JWT_ACCESS_SECRET`, `LOGIN_THROTTLE_SECRET`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`.
  - `DATABASE_URL` tiene que armarse con la misma contraseña que `POSTGRES_PASSWORD` (puerto `5434`).
- [ ] Regenerar los secretos reales. **Orden obligatorio**:
  1. `docker compose --env-file .env -f infra/docker-compose.yml down -v` (borra los volúmenes).
  2. Correr `infra/scripts/generate-env.sh --force` (`--force` porque el `.env` ya existe).
  3. `docker compose --env-file .env -f infra/docker-compose.yml up -d` y después `docker compose --env-file .env -f infra/docker-compose.yml ps`: los 5 servicios tienen que estar `healthy` y `s3-init` en `Exited (0)`. No uses `up --wait`: Compose espera que todos los contenedores queden corriendo y toma el `exit 0` del job `s3-init` como falla (sale con código 1 aunque todo esté bien).

**Por qué el `down -v` antes:** Postgres fija la contraseña al inicializar el volumen. Si cambiás `POSTGRES_PASSWORD` con el volumen existente, la base sigue con la contraseña vieja y la app no puede conectarse. Con n8n pasa algo parecido: cambiar `N8N_ENCRYPTION_KEY` deja ilegibles las credenciales ya guardadas. Hoy el `.env` tiene los valores de ejemplo de `.env.example`, así que el stack actual es solo para desarrollo local y no tiene datos que perder.

## Antes del merge de la Fase 1

- [ ] Agregar `LOGIN_THROTTLE_SECRET` a `.env.example` y a tu `.env` real. Es obligatoria (mínimo 32 caracteres, sin valor por defecto): sin ella la API, los scripts (`create-admin`) y `infra/scripts/generate-env.sh` no arrancan. En `.env.example` va con el estilo de placeholder de la plantilla (por ejemplo `LOGIN_THROTTLE_SECRET=<generate-with-openssl-rand-hex-32>`); en `.env`, un valor real (`openssl rand -hex 32`).
- [ ] Opcional: agregar a `.env.example`, comentadas, las variables SMTP nuevas con sus valores por defecto: `# SMTP_SECURE=false`, `# SMTP_REQUIRE_TLS=false`, `# SMTP_USER=` y `# SMTP_PASS=` (las dos juntas o ninguna).
- [ ] Opcional: agregar `TRUST_PROXY` a `.env.example` comentada con su valor por defecto (`# TRUST_PROXY=false`). Acepta `false` o un entero positivo (cantidad de proxies de confianza); `true` se rechaza a propósito.

## Principio de la Fase 2 (antes de crear las primeras tablas con relaciones)

- [ ] **Claves foráneas compuestas** `(userId, organizationId)` → `User(id, organizationId)` (y lo mismo para toda otra relación entre tablas con dueño de organización), para que la **base de datos** garantice que una fila hija pertenece a la misma organización que su padre. Hoy nada en la base obliga a que `RefreshToken.organizationId` y `UserToken.organizationId` coincidan con los de su `User`: lo garantiza solo el código. Requiere un `@@unique([id, organizationId])` en `User` y una migración que revise los datos existentes.
- [ ] Revisar la cobertura de relaciones del cliente aislado cuando existan relaciones reales: hoy `include`, el `select` de relaciones y los filtros por relación **fallan cerrados** (ver [ADR-005](adr/ADR-005-multi-tenant-logico-por-organizacion.md)); con tablas de negocio de verdad hay que decidir si algún caso justifica soportarse de forma segura (por ejemplo, inyectando el filtro de organización en la relación) o si alcanza con una consulta por modelo.
- [ ] Tests que prueben que **leer relaciones entre organizaciones es imposible**: una fila de la organización A no puede referenciar una de la B (lo rechaza la base), y ninguna consulta, ni siquiera con ids adivinados, devuelve filas de la otra organización a través de una relación.

## Fase 4

- [ ] **PRIORIDAD ALTA: el supervisor con mala señal (respuesta de refresh perdida).**
  - **Escenario:** el servidor confirma una rotación del refresh token pero la respuesta no llega al celular (cobertura débil, o el `503 REQUEST_TIMEOUT` salta después de que la base ya escribió). El cliente sigue con el token viejo. Un reintento dentro de los 30 s recibe la gracia (solo un access token, la cookie no se actualiza); unos 15 minutos después el siguiente refresh presenta ese token viejo fuera de la gracia, el servidor lo toma como reuso, **revoca la sesión y desloguea a la persona**, y se escribe una **alarma falsa** `AUTH_REFRESH_REUSE_DETECTED` en la auditoría (detalle en [seguridad.md](seguridad.md#d-el-período-de-gracia-de-30-s-del-refresh)).
  - **Por qué importa:** los supervisores en obra, con cobertura débil, son el usuario principal del sistema. Quedar deslogueado en el campo a mitad del trabajo, y llenar la auditoría de alarmas falsas que tapan los reusos reales, son justo los costos que no podemos aceptar a largo plazo.
  - **Opciones a decidir en la Fase 4:**
    - (a) Hacer la rotación **idempotente por token presentado** durante una ventana corta: guardar el sucesor recuperable durante la gracia (por ejemplo, cifrado) para que un reintento con el mismo token devuelva el **mismo** sucesor. Cuesta guardar un secreto recuperable por unos segundos y definir su cifrado y su borrado.
    - (b) Que el **cliente** no descarte el estado viejo hasta confirmar la respuesta nueva y trate un refresh fallido como "reintentar con la misma cookie". Ayuda poco si el navegador ya aplicó el `Set-Cookie` o si el que se perdió fue el reintento, y depende de cómo se construya el frontend.
    - (c) **Aceptar el re-login forzado** con un mensaje claro (y distinguir en la auditoría este caso de un reuso real, si se puede). Es lo más simple, pero repite el problema cada vez que se corte la señal.
- [ ] El frontend tiene que refrescar el token **de a uno por vez entre pestañas** (por ejemplo con la Web Locks API, o con BroadcastChannel y elección de líder) y no disparar llamadas de refresh en paralelo. La gracia de 30 s del backend (`REFRESH_GRACE_SECONDS`) es una red de seguridad, no el diseño.
- [ ] **Fecha de inicio de la sesión en la UI.** `GET /api/sessions` calcula `createdAt` como el mínimo de la familia, y la purga de refresh tokens borra las filas rotadas viejas, así que para sesiones de más de unos 30 días la fecha mostrada queda cerca de "hace 30 días" (detalle en [seguridad.md](seguridad.md#política-de-retención-supuesto-a-validar)). No es un problema de seguridad. Revisarlo cuando la UI muestre el inicio de la sesión. Opciones: (a) guardar el inicio de la sesión en la familia o en el token más nuevo, (b) conservar siempre la primera fila de cada familia en la purga, (c) mostrar "activa hace más de 30 días".

## Fase 8

- [ ] Configurar el relay SMTP real de producción: `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`/`SMTP_PASS` (como secretos) y TLS (`SMTP_SECURE=true` en el 465 o `SMTP_REQUIRE_TLS=true` en el 587; sin una de las dos la API no arranca en producción). Probar un envío real de invitación y de recuperación.
- [ ] Configurar `TRUST_PROXY=1` en el servicio de la API de `infra/docker-compose.prod.yml` (detrás de Caddy) y verificar que las IPs reales de los clientes llegan al rate limiter y al registro de auditoría.

## Reevaluar más adelante

- [ ] **TypeScript 6.1 o superior**: hoy está fijado en `~5.9.3` porque `typescript-eslint` no lo soporta. Dependabot ignora las versiones major de `typescript` (ver `.github/dependabot.yml`; el PR #4, que subía a 7.0.2, se cerró por esto).
  - Cuándo: cuando `typescript-eslint` declare soporte para TypeScript 6.1 o superior en su `peerDependencies`.
  - Cómo: subir TypeScript en una rama, correr `npm run lint && npm run typecheck && npm test && npm run build`, y recién ahí sacar el `ignore` de `dependabot.yml`.
