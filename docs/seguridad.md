# Seguridad

> Documento inicial (Fase 0). La Fase 1 lo completa con modelo de amenazas (STRIDE), controles y matriz de permisos.

## Controles vigentes en la Fase 0

- Secretos solo por variables de entorno; `.env` está en `.gitignore` y `.env.example` solo trae valores de ejemplo.
- Validación de variables de entorno con Zod al arrancar: si falta una, la API no arranca (y el mensaje nunca muestra valores).
- Logs JSON con pino y redacción de `password`, `token`, `authorization` y `cookie`.
- `helmet` y límite de 1 MB en el body JSON.
- `/health` sin datos sensibles.
- Docker Compose de desarrollo con todos los puertos atados a `127.0.0.1`; el Postgres de n8n no publica puerto; bucket S3 (RustFS) privado.
- CI con `npm audit --audit-level=high`, gitleaks y Dependabot.

## Pendiente

Autenticación, autorización (RBAC e IDOR), aislamiento por organización, archivos, links de aprobación, integración con n8n, datos personales (Ley 25.326) y política de retención: Fases 1 a 8.
