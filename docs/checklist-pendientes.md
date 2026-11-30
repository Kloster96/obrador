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
- [ ] Borrar la línea `JWT_REFRESH_SECRET=` de `.env.example` (y, si querés, de tu `.env`). Ya no se usa: los refresh tokens son valores aleatorios opacos guardados como SHA-256, así que no hay secreto de firma para ellos. Mientras siga ahí no rompe nada (la API la ignora y `generate-env.sh` la copia tal cual), pero sugiere un diseño que el código no tiene.
- [ ] Opcional: agregar `TRUST_PROXY` a `.env.example` comentada con su valor por defecto (`# TRUST_PROXY=false`). Acepta `false` o un entero positivo (cantidad de proxies de confianza); `true` se rechaza a propósito.

## Fase 4

- [ ] El frontend tiene que refrescar el token **de a uno por vez entre pestañas** (por ejemplo con la Web Locks API, o con BroadcastChannel y elección de líder) y no disparar llamadas de refresh en paralelo. La gracia de 30 s del backend (`REFRESH_GRACE_SECONDS`) es una red de seguridad, no el diseño.

## Fase 8

- [ ] Configurar el relay SMTP real de producción: `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`/`SMTP_PASS` (como secretos) y TLS (`SMTP_SECURE=true` en el 465 o `SMTP_REQUIRE_TLS=true` en el 587; sin una de las dos la API no arranca en producción). Probar un envío real de invitación y de recuperación.
- [ ] Configurar `TRUST_PROXY=1` en el servicio de la API de `infra/docker-compose.prod.yml` (detrás de Caddy) y verificar que las IPs reales de los clientes llegan al rate limiter y al registro de auditoría.

## Reevaluar más adelante

- [ ] **TypeScript 6.1 o superior**: hoy está fijado en `~5.9.3` porque `typescript-eslint` no lo soporta. Dependabot ignora las versiones major de `typescript` (ver `.github/dependabot.yml`; el PR #4, que subía a 7.0.2, se cerró por esto).
  - Cuándo: cuando `typescript-eslint` declare soporte para TypeScript 6.1 o superior en su `peerDependencies`.
  - Cómo: subir TypeScript en una rama, correr `npm run lint && npm run typecheck && npm test && npm run build`, y recién ahí sacar el `ignore` de `dependabot.yml`.
