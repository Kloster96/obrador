# Checklist de pendientes

## Antes de empezar la Fase 1

- [x] Crear `infra/scripts/generate-env.sh`: genera un `.env` a partir de `.env.example` reemplazando cada secreto por un valor aleatorio (`openssl rand -hex`), sin pisar un `.env` existente salvo con confirmación explícita.
  - Secretos a generar: `POSTGRES_PASSWORD`, `N8N_DB_PASSWORD`, `N8N_ENCRYPTION_KEY`, `N8N_WEBHOOK_HMAC_SECRET`, `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`.
  - `DATABASE_URL` tiene que armarse con la misma contraseña que `POSTGRES_PASSWORD` (puerto `5434`).
- [ ] Regenerar los secretos reales. **Orden obligatorio**:
  1. `docker compose --env-file .env -f infra/docker-compose.yml down -v` (borra los volúmenes).
  2. Correr `infra/scripts/generate-env.sh --force` (`--force` porque el `.env` ya existe).
  3. `docker compose --env-file .env -f infra/docker-compose.yml up -d` y después `docker compose --env-file .env -f infra/docker-compose.yml ps`: los 5 servicios tienen que estar `healthy` y `s3-init` en `Exited (0)`. No uses `up --wait`: Compose espera que todos los contenedores queden corriendo y toma el `exit 0` del job `s3-init` como falla (sale con código 1 aunque todo esté bien).

**Por qué el `down -v` antes:** Postgres fija la contraseña al inicializar el volumen. Si cambiás `POSTGRES_PASSWORD` con el volumen existente, la base sigue con la contraseña vieja y la app no puede conectarse. Con n8n pasa algo parecido: cambiar `N8N_ENCRYPTION_KEY` deja ilegibles las credenciales ya guardadas. Hoy el `.env` tiene los valores de ejemplo de `.env.example`, así que el stack actual es solo para desarrollo local y no tiene datos que perder.

## Reevaluar más adelante

- [ ] **TypeScript 6.1 o superior**: hoy está fijado en `~5.9.3` porque `typescript-eslint` no lo soporta. Dependabot ignora las versiones major de `typescript` (ver `.github/dependabot.yml`; el PR #4, que subía a 7.0.2, se cerró por esto).
  - Cuándo: cuando `typescript-eslint` declare soporte para TypeScript 6.1 o superior en su `peerDependencies`.
  - Cómo: subir TypeScript en una rama, correr `npm run lint && npm run typecheck && npm test && npm run build`, y recién ahí sacar el `ignore` de `dependabot.yml`.
