# Checklist de pendientes

## Antes de empezar la Fase 1

- [ ] Crear `infra/scripts/generate-env.sh`: genera un `.env` a partir de `.env.example` reemplazando cada secreto por un valor aleatorio (`openssl rand -hex`), sin pisar un `.env` existente salvo con confirmación explícita.
  - Secretos a generar: `POSTGRES_PASSWORD`, `N8N_DB_PASSWORD`, `N8N_ENCRYPTION_KEY`, `N8N_WEBHOOK_HMAC_SECRET`, `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`.
  - `DATABASE_URL` tiene que armarse con la misma contraseña que `POSTGRES_PASSWORD` (puerto `5434`).
- [ ] Regenerar los secretos reales. **Orden obligatorio**:
  1. `docker compose --env-file .env -f infra/docker-compose.yml down -v` (borra los volúmenes).
  2. Correr `generate-env.sh`.
  3. `docker compose --env-file .env -f infra/docker-compose.yml up -d --wait`.

**Por qué el `down -v` antes:** Postgres fija la contraseña al inicializar el volumen. Si cambiás `POSTGRES_PASSWORD` con el volumen existente, la base sigue con la contraseña vieja y la app no puede conectarse. Con n8n pasa algo parecido: cambiar `N8N_ENCRYPTION_KEY` deja ilegibles las credenciales ya guardadas. Hoy el `.env` tiene los valores de ejemplo de `.env.example`, así que el stack actual es solo para desarrollo local y no tiene datos que perder.
