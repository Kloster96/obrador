# Guía de aprendizaje

Se actualiza al final de cada fase.

## Fase 0: Base

### Qué se hizo y por qué

- **Monorepo con npm workspaces** (`apps/api`, `apps/web`, `packages/shared`): un solo repo y un solo `npm install`, y el código compartido (roles, esquemas Zod) se escribe una vez.
- **TypeScript `strict`, ESLint, Prettier y Vitest**: errores que se detectan antes de ejecutar.
- **API mínima** con `GET /health`, logger con redacción de datos sensibles y validación de variables de entorno que corta el arranque si falta algo.
- **`createApp` separado de `listen`**: así los tests con Supertest levantan la app sin abrir un puerto.
- **Docker Compose**: Postgres (app), Postgres (n8n), MinIO, n8n y Mailpit, con healthchecks y puertos solo en `127.0.0.1`.
- **CI** (lint, typecheck, test, build, audit, gitleaks) y Dependabot.
- **ADR-001 y ADR-002**: dejan registradas las decisiones más preguntadas.

### Conceptos clave

- **Workspace**: carpeta con su propio `package.json` que npm enlaza con las demás. `@obrador/shared` se importa como cualquier paquete.
- **Fail fast**: si la configuración está mal, mejor que la app no arranque a que falle a medias en producción.
- **Redacción de logs**: los logs terminan en sistemas ajenos; una contraseña ahí es una filtración.
- **Healthcheck**: un comando que Docker corre para saber si un servicio está listo, y `depends_on` lo usa para ordenar el arranque.
- **Idempotencia y HMAC** (se usan en la Fase 6): firmar el mensaje prueba quién lo mandó; el `eventId` evita procesarlo dos veces.
- **Nota técnica**: se fijó TypeScript 5.9 porque `typescript-eslint` todavía no soporta TypeScript 6.1 o superior.

### Preguntas de entrevista

1. **¿Por qué PostgreSQL y no MongoDB?** Los datos son relacionales, necesitamos transacciones (certificación atómica) y tipos exactos para montos; ver ADR-001.
2. **¿Por qué n8n no calcula horas ni habilitaciones?** Esa lógica tiene que estar en el backend para poder testearla, versionarla y auditarla; n8n solo orquesta (ADR-002).
3. **¿Para qué separar `createApp` de `listen`?** Para testear con Supertest sin ocupar un puerto y mantener el arranque separado de la configuración de la app.
4. **¿Qué hace la validación de entorno al arrancar?** Valida con Zod todas las variables y, si falta alguna, corta con un mensaje claro que lista los nombres (nunca los valores).
5. **¿Cómo evitás subir secretos al repo?** `.env` ignorado, `.env.example` con placeholders, gitleaks en CI y logs con redacción.
