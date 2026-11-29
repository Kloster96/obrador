# Guía de aprendizaje

Se actualiza al final de cada fase.

## Fase 0: Base

### Qué se hizo y por qué

- **Monorepo con npm workspaces** (`apps/api`, `apps/web`, `packages/shared`): un solo repo y un solo `npm install`, y el código compartido (roles, esquemas Zod) se escribe una vez.
- **TypeScript `strict`, ESLint, Prettier y Vitest**: errores que se detectan antes de ejecutar.
- **API mínima** con `GET /health`, logger con redacción de datos sensibles y validación de variables de entorno que corta el arranque si falta algo.
- **`createApp` separado de `listen`**: así los tests con Supertest levantan la app sin abrir un puerto.
- **Docker Compose**: Postgres (app), Postgres (n8n), almacenamiento S3-compatible (RustFS), n8n y Mailpit, con healthchecks y puertos solo en `127.0.0.1`.
- **CI** (lint, typecheck, test, build, audit, gitleaks) y Dependabot.
- **ADR-001, ADR-002 y ADR-003**: dejan registradas las decisiones más preguntadas. El ADR-003 cuenta por qué se reemplazó MinIO por RustFS durante la Fase 0: MinIO dejó de publicar imágenes comunitarias y `docker compose up` fallaba.
- **Variables `S3_*` y versión fijada**: las variables no llevan el nombre del proveedor y la imagen usa un tag concreto (nunca `latest`), así el entorno se reproduce igual dentro de seis meses.

### Conceptos clave

- **Workspace**: carpeta con su propio `package.json` que npm enlaza con las demás. `@obrador/shared` se importa como cualquier paquete.
- **Fail fast**: si la configuración está mal, mejor que la app no arranque a que falle a medias en producción.
- **Redacción de logs**: los logs terminan en sistemas ajenos; una contraseña ahí es una filtración.
- **Healthcheck**: un comando que Docker corre para saber si un servicio está listo, y `depends_on` lo usa para ordenar el arranque.
- **Idempotencia y HMAC** (se usan en la Fase 6): firmar el mensaje prueba quién lo mandó; el `eventId` evita procesarlo dos veces.
- **gitleaks como CLI y no como acción**: la acción oficial calcula un rango de commits desde el evento del push. En el primer push de una rama no hay commit anterior, el rango es inválido y el escaneo terminaba en error sin revisar nada ("no leaks found" con 0 bytes escaneados). Un CI en verde que no escaneó nada es peor que uno en rojo, porque da una falsa seguridad. El CLI recorre todo el historial.
- **Nota técnica**: se fijó TypeScript 5.9 porque `typescript-eslint` todavía no soporta TypeScript 6.1 o superior.

### Preguntas de entrevista

1. **¿Por qué PostgreSQL y no MongoDB?** Los datos son relacionales, necesitamos transacciones (certificación atómica) y tipos exactos para montos; ver ADR-001.
2. **¿Por qué n8n no calcula horas ni habilitaciones?** Esa lógica tiene que estar en el backend para poder testearla, versionarla y auditarla; n8n solo orquesta (ADR-002).
3. **¿Para qué separar `createApp` de `listen`?** Para testear con Supertest sin ocupar un puerto y mantener el arranque separado de la configuración de la app.
4. **¿Qué hace la validación de entorno al arrancar?** Valida con Zod todas las variables y, si falta alguna, corta con un mensaje claro que lista los nombres (nunca los valores).
5. **¿Cómo evitás subir secretos al repo?** `.env` ignorado, `.env.example` con placeholders, gitleaks en CI y logs con redacción.
6. **¿Por qué el storage se usa por la API S3 y no con un SDK propio de un proveedor?** Porque S3 es el estándar de facto: RustFS, MinIO, AWS, Cloudflare R2 o Backblaze lo hablan. Con `@aws-sdk/client-s3`, `S3_ENDPOINT` y `forcePathStyle` el cambio de proveedor es solo configuración. Nos pasó de verdad: MinIO dejó de publicar imágenes y migramos sin tocar código de la app (ADR-003).
7. **¿Por qué reemplazaron `gitleaks-action` por el CLI?** La acción fallaba en el primer push porque su rango de commits (`antes..después`) era inválido; ese "antes" era `0000…`. El CLI escanea todo el historial, no depende del evento y se fija por versión con checksum. Lección: verificar que un chequeo de seguridad realmente escanea, no solo que termine en verde.
