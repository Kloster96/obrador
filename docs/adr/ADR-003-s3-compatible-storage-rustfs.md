# ADR-003: Almacenamiento S3-compatible con RustFS (reemplaza a MinIO)

**Estado:** aceptada · **Fase:** 0 · **Fecha:** 2026-11-28

## Contexto

La spec original elegía MinIO para guardar los documentos (bucket privado). Al levantar el stack, `docker compose up` fallaba: MinIO dejó de publicar imágenes comunitarias y ni `minio/minio`, `minio/mc` ni sus equivalentes en quay.io resuelven, ni siquiera `latest`. Los tags fijados que probamos devolvían 401 o "not found".

Necesitamos un storage S3-compatible para desarrollo local, con imagen oficial en Docker Hub, tag fijable y bucket privado.

## Decisión

1. **RustFS** (`rustfs/rustfs`) como storage de desarrollo, con el tag **`1.0.7`** (release estable; la línea 1.0.x es GA desde 2026-09-16, las `rc`, `beta` y `preview` se descartaron). Se sobreescribe con `S3_IMAGE`. El job de init usa `amazon/aws-cli:2.42.5` (`S3_INIT_IMAGE`). Ambas referencias se verificaron con `docker manifest inspect`. Nunca `latest`.
2. **La app no conoce al proveedor.** Habla la API S3 con `@aws-sdk/client-s3`, endpoint desde `S3_ENDPOINT` y `forcePathStyle` según `S3_FORCE_PATH_STYLE`. Cambiar de proveedor es cambiar configuración.
3. **Variables neutrales**: `S3_ENDPOINT`, `S3_REGION` (default `us-east-1`: el SDK firma con región aunque RustFS la ignore), `S3_FORCE_PATH_STYLE` (default `true`: en `localhost` no hay DNS para `bucket.localhost`, así que hace falta path-style), `S3_ACCESS_KEY` (mín. 3), `S3_SECRET_KEY` (mín. 8) y `S3_BUCKET` (mín. 3). Se eliminaron todas las `MINIO_*`.
4. El bucket se crea con un job one-shot idempotente (`s3-init`, aws-cli contra el endpoint interno) que espera el healthcheck del servicio `s3` (`curl /health` en el puerto 9000). Los buckets nuevos no tienen política ni acceso anónimo: verificado que un GET sin firmar devuelve 403.
5. **El SDK de AWS no se instala en la Fase 0**: todavía no hay código de storage. Se agrega en la Fase 2, cuando se implemente la carga de archivos (sin dependencias sin usar).

Datos de RustFS tomados de su documentación: puertos 9000 (S3) y 9001 (consola), variables `RUSTFS_ACCESS_KEY` / `RUSTFS_SECRET_KEY` / `RUSTFS_ADDRESS` / `RUSTFS_CONSOLE_ADDRESS` / `RUSTFS_CONSOLE_ENABLE`, datos en `/data`, usuario no root `rustfs` (uid/gid 10001; un volumen con nombre hereda el dueño correcto) y la imagen no trae `HEALTHCHECK`, por eso lo definimos en compose. La consola se sirve en `/rustfs/console/` (la raíz responde 403).

## Alternativas

- **SeaweedFS**: tiene gateway S3, pero su arquitectura tiene varios componentes; no la evaluamos a fondo y suma complejidad para un entorno de desarrollo.
- **Garage**: liviano y pensado para self-hosting, pero no evaluamos a fondo su cobertura de la API S3 ni trae consola web; RustFS ya cumplía todo.
- **Compilar MinIO desde el código fuente**: mantenemos nosotros el build y las actualizaciones de seguridad y tendríamos que reconstruir y mantener la imagen. Costo alto para un proyecto de portfolio.
- **S3 administrado (AWS, Cloudflare R2, Backblaze B2)**: es lo razonable para producción, pero para desarrollo agrega cuenta, costos, red y credenciales reales. Con esta decisión queda como camino de migración (solo configuración).
- **LocalStack**: emula S3, pero está pensado para emular AWS completo; es una pieza pesada para un solo servicio y no verificamos su política actual de licencias/imágenes.

## Consecuencias

- `docker compose up` vuelve a funcionar con imágenes que existen en Docker Hub.
- Se verificó en un stack real: bucket privado (403 sin credenciales), `head-bucket` autenticado, y un put/get/delete correcto con aws-cli.
- **Riesgo, madurez**: RustFS 1.0 es reciente (GA en septiembre de 2026). Su README marca como _Preview_ funciones como S3 Tables y la compatibilidad de disco con MinIO; no encontramos una declaración global de "listo para producción" ni de beta. Para desarrollo alcanza; para producción hay que reevaluar (RustFS con réplicas probadas o un S3 administrado) antes de la Fase 8.
- **Licencia**: Apache 2.0 según su README (a diferencia de la AGPL de MinIO).
- **Política de versiones fijadas**: subir el tag es una decisión consciente (`S3_IMAGE`), con prueba de put/get/delete tras el cambio, porque un healthcheck verde no garantiza que el storage funcione.
- Si algún día una operación S3 no es compatible, se detecta con los tests de integración de la Fase 2 y se resuelve cambiando de proveedor, no de código.
