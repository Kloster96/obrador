# Seguridad

Este documento describe qué protege el sistema hoy (Fases 0 y 1), cómo se verifica y qué límites conocemos. Cada control apunta al test que lo prueba: si el test falla, el control se rompió.

> **Leé primero** la sección [Trade-offs y límites conocidos](#trade-offs-y-límites-conocidos). Son decisiones tomadas a propósito, con su motivo y su mitigación.

## Índice

1. [Modelo de amenazas (STRIDE)](#modelo-de-amenazas-stride)
2. [Controles implementados](#controles-implementados)
3. [Matriz de permisos](#matriz-de-permisos)
4. [Rate limiting](#rate-limiting)
5. [Contraseñas](#contraseñas)
6. [Sesiones](#sesiones)
7. [Trade-offs y límites conocidos](#trade-offs-y-límites-conocidos)
8. [Auditoría best-effort](#auditoría-best-effort-qué-escrituras-pueden-faltar)
9. [Archivos: subida, almacenamiento y descarga](#archivos-subida-almacenamiento-y-descarga)
10. [Fuera de alcance](#fuera-de-alcance)
11. [Política de retención (supuesto a validar)](#política-de-retención-supuesto-a-validar)

## Modelo de amenazas (STRIDE)

Modelo simple, por componente. **S**poofing (suplantación), **T**ampering (alteración), **R**epudiation (repudio), **I**nformation disclosure (filtración), **D**enial of service, **E**levation of privilege.

| Componente                      | Amenaza principal                                                         | Control                                                                                                                               |
| ------------------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| **API**                         | S: adivinar contraseñas, robar un access token                            | argon2id, bloqueo por intentos, rate limit por IP, access token de 15 min                                                             |
|                                 | T: mass assignment, inyección en parámetros                               | Zod `strict` en cada entrada, mapeo explícito de campos, Prisma con parámetros                                                        |
|                                 | R: "yo no hice eso"                                                       | `AuditLog` de eventos de autenticación y administración, con IP y user agent                                                          |
|                                 | I: IDOR (leer datos de otra organización), mensajes de error con detalles | cliente Prisma aislado por `organizationId`, 404 en vez de 403, error uniforme sin stack                                              |
|                                 | D: ráfagas de requests, requests colgados                                 | rate limit, límite de body de 1 MB, timeout por request                                                                               |
|                                 | E: usar una acción de otro rol                                            | `requireAuth` + `requirePermission` en cada ruta (test de enumeración), el rol se lee de la base, no del token                        |
| **Base de datos**               | I/T: una consulta sin filtro de organización mezcla datos de clientes     | extensión de Prisma fail-closed + test de allowlist (ADR-005); hashes de tokens, nunca tokens en claro                                |
|                                 | D: dejar la organización sin ADMIN por una carrera                        | transacción con `SELECT ... FOR UPDATE` (excepción documentada, ADR-005)                                                              |
| **Cookie de refresh/navegador** | S/E: robo del refresh token (XSS, CSRF, red)                              | `httpOnly`, `SameSite=Strict`, `Secure` en producción, `Path=/api/auth`, header `X-Requested-With`, rotación con reuso                |
|                                 | I: access token persistido en el navegador                                | solo en memoria del frontend; nunca en `localStorage`                                                                                 |
| **Email / mailer**              | I: contraseñas por mail, HTML inyectado desde nombres                     | solo enlaces de un solo uso; `escapeHtml` en las plantillas; tokens guardados hasheados                                               |
|                                 | S: enlace de invitación/recuperación interceptado                         | un solo uso, vence (72 h / 30 min), emitir uno nuevo invalida el anterior                                                             |
| **Script `create-admin`**       | E: crear un ADMIN sin control                                             | solo se ejecuta con acceso al servidor y a `.env`; imprime el enlace una vez y no guarda el token en claro (no escribe en `AuditLog`) |
| **Storage (RustFS/S3)**         | S: usar una URL firmada ajena o vencida                                   | URL de 5 min generada solo tras `requireAuth` + permiso + alcance; nada de URLs públicas                                              |
|                                 | T: subir un ejecutable disfrazado de PDF, pisar un archivo ajeno          | tipo por magic bytes (se ignora nombre y mimetype), clave `{organizationId}/{uuid}` generada por el servidor, SHA-256 guardado        |
|                                 | R: "yo no bajé ese documento"                                             | cada URL emitida deja una fila en `AuditLog` antes de entregarse; si la auditoría falla, no hay URL                                   |
|                                 | I: listar el bucket, adivinar claves, URL reenviada                       | bucket privado sin política pública, claves UUID, vencimiento de 5 min, descarga forzada (`attachment`), VIEWER sin descarga          |
|                                 | D: archivos enormes o ráfagas de cargas                                   | 10 MB, un archivo por request, memoria acotada, rate limit por usuario, multer solo en las rutas de carga y después de autenticar     |
|                                 | E: un SUPERVISOR ve la cuadrilla de otro                                  | regla de cuadrilla en el servicio (404) también en el historial y la descarga                                                         |
|                                 | Malware dentro de un PDF válido                                           | **no cubierto** (ClamAV queda fuera de alcance); ver la sección de archivos                                                           |
| **n8n / webhooks**              | _Futuro (Fase 6)_: webhook falsificado o repetido                         | HMAC-SHA256 + `eventId` idempotente; API key con rol `SERVICE`                                                                        |

## Controles implementados

Mapeo a **OWASP Top 10 (2021)** y áreas de **ASVS nivel 1**.

| Área (OWASP / ASVS)                   | Qué hacemos                                                                                                                 | Test que lo prueba                                                                                                            |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| A01 Control de acceso (V4)            | RBAC con matriz tipada; `requireAuth` + `requirePermission` en cada ruta no pública                                         | `test/route-guards.test.ts`, `test/auth/guards.test.ts`, `test/users/security.test.ts`                                        |
| A01 IDOR / aislamiento (V4)           | Cliente Prisma que inyecta `organizationId`; otra organización recibe 404                                                   | `test/scoped-prisma.test.ts`, `test/users/user-admin.test.ts`, `test/users/sessions.test.ts`                                  |
| A01 Cliente sin aislar fuera de lugar | Solo los archivos de una allowlist pueden importar el cliente sin aislar                                                    | `test/unscoped-client-guard.test.ts`                                                                                          |
| A02 Criptografía (V6, V9)             | argon2id; JWT HS256 fijado; tokens aleatorios de 32 bytes guardados como SHA-256; HMAC para el bloqueo                      | `test/auth/password-hasher.test.ts`, `test/auth/jwt.test.ts`, `test/auth/tokens.test.ts`                                      |
| A03 Inyección (V5)                    | Zod `strict` en body, params y query; Prisma con parámetros; consulta cruda solo con `Prisma.sql`                           | `test/http.test.ts` (validate), `test/accounts/last-admin-guard.test.ts` (sin `Unsafe`)                                       |
| A03 Mass assignment (V5)              | Campos extra (`role`, `organizationId`, `isActive`) se rechazan, no se ignoran                                              | `test/users/security.test.ts`, `test/http.test.ts`                                                                            |
| A04 Diseño inseguro (V1)              | Sin registro público; invitación por ADMIN; regla "siempre un ADMIN activo" a prueba de carreras                            | `test/accounts/invite.test.ts`, `test/accounts/last-admin-guard.test.ts`                                                      |
| A05 Configuración (V14)               | helmet con CSP estricta, CORS solo a `WEB_ORIGIN`, `Cache-Control: no-store`, env validado con Zod, `TRUST_PROXY` explícito | `test/http.test.ts`, `test/env.test.ts`, `test/trust-proxy.test.ts`                                                           |
| A06 Componentes vulnerables (V14)     | `npm audit --audit-level=high`, Dependabot, versiones fijadas                                                               | CI (`verify`)                                                                                                                 |
| A07 Autenticación (V2, V3)            | Error genérico, tiempo constante con argon2 de relleno, bloqueo por HMAC, sesiones rotativas con detección de reuso         | `test/auth/login.test.ts`, `test/auth/login-throttle.test.ts`, `test/auth/session.test.ts`, `test/auth/refresh-grace.test.ts` |
| A07 Recuperación de cuenta (V2)       | Respuesta idéntica exista o no el email; token de un solo uso; el reset revoca todas las sesiones                           | `test/accounts/recovery.test.ts`                                                                                              |
| A07 Gestión de sesión (V3)            | Cookie `httpOnly`/`SameSite=Strict`/`Secure`; CSRF por header; revocar sesiones                                             | `test/auth/session.test.ts`, `test/users/sessions.test.ts`                                                                    |
| A08 Integridad (V10)                  | Lockfile, CI, gitleaks; tokens de un solo uso con claim atómico                                                             | CI (`gitleaks`), `test/accounts/invite.test.ts`                                                                               |
| A09 Logs y monitoreo (V7)             | pino con redacción de secretos; `AuditLog` con allowlist de campos (nunca hashes ni tokens); request id                     | `test/logger.test.ts`, `test/audit/audit.test.ts`, `test/http.test.ts`                                                        |
| A04/A05 Abuso de recursos (V11)       | Rate limit por endpoint, límite de body, paginación con tope de 100, timeout                                                | `test/auth/rate-limit.test.ts`, `test/accounts/*.test.ts`, `test/http.test.ts`                                                |
| Privacidad de respuestas (V8)         | Las respuestas no incluyen hashes ni secretos; auditoría sin datos sensibles                                                | `test/users/security.test.ts`                                                                                                 |
| Minimización de datos personales (V8) | DNI y CUIL enmascarados en listados y para SUPERVISOR/VIEWER; fuera de logs (pino) y de la auditoría (allowlist)            | `test/employees/visibility.test.ts`, `test/logger.test.ts`, `test/employees/employees.test.ts`                                |
| A01 Acceso a nivel de objeto (V4)     | SUPERVISOR solo ve a sus empleados asignados; el resto responde 404 (no 403); regla central en el servicio                  | `test/employees/visibility.test.ts`, `test/employees/isolation.test.ts`                                                       |
| A04/A08 Archivos subidos (V12)        | Solo PDF/JPG/PNG por magic bytes (415 si no), 10 MB (413), tipo detectado guardado, SHA-256, clave UUID, bucket privado     | `test/files/file-validation.test.ts`, `test/documents/employee-upload.test.ts`, `test/storage/s3-storage.test.ts`             |
| A01 Descarga de archivos (V4, V12)    | URL firmada de 5 min tras permiso y alcance; VIEWER sin descarga; cada enlace auditado; otra organización recibe 404        | `test/documents/list-download.test.ts`, `test/documents/isolation.test.ts`                                                    |
| Emails (V5)                           | HTML escapado; sin contraseñas en los mensajes                                                                              | `test/mail/mail.test.ts`                                                                                                      |
| Bootstrap (V2)                        | `create-admin` crea el primer ADMIN sin contraseña y sin guardar el token                                                   | `test/scripts/create-admin.test.ts`                                                                                           |

## Matriz de permisos

Fuente única: `PERMISSIONS` en `packages/shared/src/permissions.ts`. Lo que no figura, está denegado. `SERVICE` (cuentas de máquina, Fase 6) no tiene ningún permiso todavía.

| Acción (permiso)                                                         | ADMIN | HSE | SUPERVISOR | VIEWER |
| ------------------------------------------------------------------------ | :---: | :-: | :--------: | :----: |
| Ver mi perfil (`auth.me`)                                                |  Sí   | Sí  |     Sí     |   Sí   |
| Cambiar mi contraseña (`auth.change-password`)                           |  Sí   | Sí  |     Sí     |   Sí   |
| Ver mis sesiones (`sessions.read-own`)                                   |  Sí   | Sí  |     Sí     |   Sí   |
| Cerrar una de mis sesiones (`sessions.revoke-own`)                       |  Sí   | Sí  |     Sí     |   Sí   |
| Listar y ver usuarios (`users.read`)                                     |  Sí   | No  |     No     |   No   |
| Crear usuarios / invitar (`users.create`)                                |  Sí   | No  |     No     |   No   |
| Editar nombre y rol (`users.update`)                                     |  Sí   | No  |     No     |   No   |
| Desactivar y reactivar (`users.deactivate`)                              |  Sí   | No  |     No     |   No   |
| Generar enlace de recuperación (`users.recovery-link`)                   |  Sí   | No  |     No     |   No   |
| Revocar todas las sesiones de un usuario (`users.revoke-sessions`)       |  Sí   | No  |     No     |   No   |
| Desbloquear una cuenta (`users.unlock`)                                  |  Sí   | No  |     No     |   No   |
| Listar supervisores activos (`supervisors.read`)                         |  Sí   | Sí  |     No     |   No   |
| Ver clientes (`clients.read`)                                            |  Sí   | Sí  |     Sí     |   Sí   |
| Crear clientes (`clients.create`)                                        |  Sí   | No  |     No     |   No   |
| Ver empleados (`employees.read`) (1)                                     |  Sí   | Sí  |     Sí     |   Sí   |
| Crear empleados (`employees.create`)                                     |  Sí   | Sí  |     No     |   No   |
| Editar empleados (`employees.update`)                                    |  Sí   | Sí  |     No     |   No   |
| Desactivar y reactivar empleados (`employees.deactivate`)                |  Sí   | Sí  |     No     |   No   |
| Ver empleados sin supervisor (`employees.read-unassigned`)               |  Sí   | Sí  |     No     |   No   |
| Ver tipos de documento (`document-types.read`)                           |  Sí   | Sí  |     Sí     |   Sí   |
| Crear tipos de documento (`document-types.create`)                       |  Sí   | Sí  |     No     |   No   |
| Editar tipos de documento (`document-types.update`)                      |  Sí   | Sí  |     No     |   No   |
| Desactivar y reactivar tipos (`document-types.deactivate`)               |  Sí   | Sí  |     No     |   No   |
| Ver requisitos de un cliente (`client-requirements.read`)                |  Sí   | Sí  |     Sí     |   Sí   |
| Agregar y quitar requisitos (`client-requirements.manage`)               |  Sí   | Sí  |     No     |   No   |
| Ver documentos de empleados (`employee-documents.read`) (2)              |  Sí   | Sí  |     Sí     |   Sí   |
| Cargar documentos de empleados (`employee-documents.upload`) (2)         |  Sí   | Sí  |     Sí     |   No   |
| Descargar documentos de empleados (`employee-documents.download`) (2)    |  Sí   | Sí  |     Sí     |   No   |
| Ver documentos de la empresa (`company-documents.read`)                  |  Sí   | Sí  |     Sí     |   Sí   |
| Cargar documentos de la empresa (`company-documents.upload`)             |  Sí   | Sí  |     No     |   No   |
| Descargar documentos de la empresa (`company-documents.download`)        |  Sí   | Sí  |     No     |   No   |
| Aprobar y rechazar documentos de empleados (`employee-documents.review`) |  Sí   | Sí  |     No     |   No   |
| Aprobar y rechazar documentos de la empresa (`company-documents.review`) |  Sí   | Sí  |     No     |   No   |
| Ver la cola de revisión (`documents.review-queue`)                       |  Sí   | Sí  |     No     |   No   |
| Ver documentos por vencer y vencidos (`documents.expiring`)              |  Sí   | Sí  |     No     |   No   |

(1) SUPERVISOR ve **solo** los empleados que tiene asignados (el detalle de los demás responde 404; editar, desactivar y reactivar son 403 para el rol, sea cual sea el id), y DNI y CUIL salen enmascarados para SUPERVISOR y VIEWER. Ver [Datos personales de empleados](#datos-personales-de-empleados).

(2) SUPERVISOR actúa **solo** sobre los empleados de su cuadrilla (el resto, `404`) y lo que carga queda siempre `PENDING_REVIEW`. VIEWER ve los metadatos (tipo, fechas, estado, resultado) pero **no descarga archivos**: un documento puede traer datos personales y quien solo consulta no los necesita.

### Datos personales de empleados

El DNI y el CUIL son datos personales (Ley 25.326): se muestran completos solo a quien los necesita para trabajar.

| Respuesta                          | ADMIN y HSE | SUPERVISOR y VIEWER |
| ---------------------------------- | ----------- | ------------------- |
| Listado (`GET /api/employees`)     | enmascarado | enmascarado         |
| Detalle (`GET /api/employees/:id`) | completo    | enmascarado         |

Máscaras: CUIL `20-12345678-6` se ve `**-****5678-*` (solo los últimos 4 dígitos del número: el prefijo y el verificador también se ocultan, porque junto con esos 4 dígitos acotan mucho el CUIL completo); DNI `12345678` se ve `****5678` (últimos 4). Si un valor no tiene el formato esperado, la máscara lo oculta entero. Los valores completos nunca van a los logs (pino los redacta) ni a la auditoría (la lista de campos permitidos no los incluye). Los errores de Prisma tampoco se loguean tal cual, porque su mensaje (y el `meta` de los errores del adaptador) repite los argumentos de la consulta, que pueden traer un DNI o un CUIL: se guarda solo el nombre, el código, el modelo y los campos de la restricción, y las líneas del stack sin el mensaje (`apps/api/src/db/prisma-error-log.ts`, probado en `test/http.test.ts`).

Rutas públicas (sin sesión): `POST /api/auth/login`, `refresh`, `logout`, `forgot-password`, `reset-password`, `accept-invite` y `GET /health`. La lista de rutas públicas está en `test/route-guards.test.ts`: agregar una es una decisión explícita.

## Rate limiting

Por IP del cliente (salvo que se indique otra clave), en memoria (por instancia). Los números reales están en `DEFAULT_RATE_LIMITS` (`apps/api/src/auth/auth-config.ts`).

| Endpoint                                               | Límite       | Ventana |
| ------------------------------------------------------ | ------------ | ------- |
| `POST /api/auth/login`                                 | 100 requests | 15 min  |
| `POST /api/auth/refresh`                               | 300 requests | 15 min  |
| `POST /api/auth/logout`                                | 120 requests | 15 min  |
| `POST /api/auth/change-password`                       | 10 requests  | 15 min  |
| `POST /api/auth/accept-invite`                         | 10 requests  | 15 min  |
| `POST /api/auth/forgot-password`                       | 5 requests   | 15 min  |
| `POST /api/auth/reset-password`                        | 10 requests  | 15 min  |
| `POST /api/users` (por usuario autenticado, no por IP) | 30 requests  | 1 h     |
| Carga de documentos (por usuario autenticado)          | 120 requests | 1 h     |

**Trade-off de los números:** los límites son **por IP** y **en memoria por instancia**. Una planta entera detrás de un NAT (o un operador móvil con CGNAT) comparte una sola IP, y con límites ajustados sus usuarios recibirían `429` y quedarían efectivamente deslogueados (el refresh es automático, cada 15 min por sesión). Por eso `login` y `refresh` son generosos: el límite por IP solo frena ráfagas, y la protección real de la cuenta es el **bloqueo por email** (5 fallos, 15 min; ver más abajo), que no depende de la IP. Los límites siguen siendo configurables (`buildAuthConfig({ rateLimits })`).

Al superarlo: `429 RATE_LIMITED` con el error uniforme. Es una capa distinta del bloqueo por cuenta (ver más abajo). Ver también [TRUST_PROXY](#c-trust_proxy) y [límite por instancia](#i-el-rate-limit-en-memoria-es-por-instancia).

## Contraseñas

| Tema            | Decisión                                                                                                                                                                             |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Algoritmo       | argon2id                                                                                                                                                                             |
| Parámetros prod | memoria 19 456 KiB (19 MiB), 2 pasadas, paralelismo 1 (mínimo recomendado por OWASP)                                                                                                 |
| Parámetros test | memoria 1 024 KiB, 1 pasada: **solo** con `NODE_ENV=test`, para que los tests no tarden minutos                                                                                      |
| Política        | mínimo 10 y máximo 128 caracteres; **sin reglas de composición** (estilo NIST 800-63B); se rechazan las de una lista de contraseñas comunes y las iguales a la parte local del email |
| Almacenamiento  | solo el hash; el hash nunca sale en una respuesta, un log ni la auditoría                                                                                                            |
| Cambio/recupero | cambiar o recuperar la contraseña revoca **todas** las sesiones del usuario                                                                                                          |

## Sesiones

| Elemento                      | Valor                                                                                                               |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Access token                  | JWT HS256, **15 min**, claims `sub`, `org`, `role`, `sid`; vive en memoria del frontend                             |
| Refresh token                 | 32 bytes aleatorios, guardado como SHA-256, **rotado en cada uso**                                                  |
| Vida del refresh              | **30 días deslizantes** (se renueva en cada rotación)                                                               |
| Inactividad ADMIN y HSE       | la sesión muere tras **8 h** sin refresh                                                                            |
| Inactividad SUPERVISOR/VIEWER | solo los 30 días (teléfono en obra)                                                                                 |
| Reuso detectado               | si vuelve un token ya rotado, se revoca **toda la familia** y se audita `AUTH_REFRESH_REUSE_DETECTED`               |
| Período de gracia             | **30 s**: un token recién rotado se acepta una vez (ver [trade-off d](#d-el-período-de-gracia-de-30-s-del-refresh)) |
| Cookie                        | `refresh_token`: `httpOnly`, `SameSite=Strict`, `Path=/api/auth`, `Secure` si `NODE_ENV=production`                 |
| CSRF                          | refresh y logout exigen `X-Requested-With: obrador` además de `SameSite=Strict`                                     |

> En desarrollo por `http://localhost` la cookie no puede ser `Secure`; por eso se deriva de `NODE_ENV`. Nunca levantes producción con `NODE_ENV` distinto de `production`.

## Trade-offs y límites conocidos

Cada ítem dice qué se decidió, por qué y cómo se mitiga.

### a) El access token sigue válido hasta 15 min después de cerrar sesión

- **Por qué:** el access token es un JWT sin estado; validar cada request contra una lista de revocados sería volver a tener sesiones en servidor.
- **Qué sí es inmediato:** desactivar a un usuario y cambiarle el rol, porque `requireAuth` recarga al usuario de la base en cada request y toma el rol de ahí, no del token.
- **Mitigación:** vida corta (15 min) y rotación del refresh: sin refresh válido, el atacante pierde la sesión a los 15 min como máximo.

### b) Bloqueo de login por intentos

- **Diseño:** la clave es `HMAC-SHA256(LOGIN_THROTTLE_SECRET, email normalizado)`. La tabla `LoginThrottle` nunca guarda el email. **5 fallos seguidos bloquean 15 min** y devuelven `423 ACCOUNT_LOCKED` con **la misma respuesta** para emails existentes y no existentes (también para usuarios inactivos o sin activar), así el bloqueo no revela qué cuentas existen.
- **Ráfagas en paralelo:** cada intento **reserva su lugar antes** de verificar la contraseña (un incremento condicional y atómico en la base). Con 5 intentos ya en curso o con la cuenta bloqueada, el resto recibe `423` de inmediato. Así una ráfaga de N intentos simultáneos verifica como máximo 5 contraseñas, y una contraseña correcta cuya verificación termina después de que otro intento fallido bloqueó la cuenta tampoco inicia sesión.
- **Lugares abandonados (heurística, no garantía):** si un intento reservó su lugar y nunca llegó a registrar su fallo (por ejemplo, el proceso se cayó a mitad del request), la fila queda en 5 intentos sin bloqueo. Se reinicia a 0 recién cuando pasó **más del doble de `REQUEST_TIMEOUT_MS`** desde su última escritura (60 s con el valor por defecto de 30 s). El umbral se deriva de la configuración (`requestTimeoutMs` en `buildAuthConfig`, que `server.ts` toma de `REQUEST_TIMEOUT_MS`). Es una **heurística**: asume que un intento en curso no vive más que ese umbral, y eso no está garantizado. El timeout de request solo manda un `503` al cliente y **no cancela el handler**: con el threadpool de argon2 o la base saturados, un intento puede seguir vivo después del umbral. Si eso pasa, el contador se reinicia a 0 y se abren hasta 5 intentos más antes de que se registre el bloqueo. El riesgo residual está acotado (hace falta saturación sostenida del servidor, y siguen aplicando el rate limit y el bloqueo de 15 minutos del intento que sí se registra) y se aceptó a propósito: un plazo real (`AbortSignal` o descartar intentos viejos antes del verify) agrega complejidad que hoy no se justifica. Test: `test/auth/login-throttle-stuck.test.ts`.
- **Orden en el camino de fallo:** el intento fallido se **registra primero** (eso fija el bloqueo en el 5.º) y **después** se audita, en modo de mejor esfuerzo: si la escritura de auditoría falla, se registra en el log solo el nombre y el código del error, y ni la respuesta (`401`/`423`) ni el bloqueo cambian. Antes, un fallo de auditoría en el 5.º intento lo dejaba sin registrar y la fila quedaba trabada en 5 sin bloqueo.
- **Límite conocido:** quien conozca un email puede bloquear esa cuenta a propósito (5 intentos fallidos, 15 min, repetible).
- **Por qué no clave por IP:** no frena un ataque distribuido y castiga a quienes comparten una IP (NAT de una planta).
- **Mitigaciones:** la recuperación de contraseña **funciona estando bloqueado** (y completarla desbloquea), un ADMIN puede desbloquear (`POST /api/users/:id/unlock`) y el login tiene rate limit por IP (100 cada 15 min, generoso a propósito por los NAT compartidos).
- **Limpieza:** los contadores sin actividad se vencen a las 24 h.
- **Tests:** `test/auth/login-throttle.test.ts`, `test/auth/lockout.test.ts`.

### c) `TRUST_PROXY`

- **Qué hace:** define cuántos proxies de confianza hay delante de la API. Determina `req.ip`, la clave del rate limit y la IP de la auditoría.
- **Valores:** `false` (por defecto: se ignora `X-Forwarded-For`) o un entero positivo (saltos de confianza). **`true` se rechaza** al arrancar: confía en toda la cadena de `X-Forwarded-For`, que cualquier cliente puede falsificar para esquivar el rate limit o falsear la IP de auditoría.
- **Producción:** `TRUST_PROXY=1` detrás de Caddy. **Pendiente de la Fase 8** (`infra/docker-compose.prod.yml`), anotado en `docs/checklist-pendientes.md`.
- **Test:** `test/trust-proxy.test.ts`.

### d) El período de gracia de 30 s del refresh

- **Qué cubre:** los refresh **concurrentes con la misma cookie**, típicamente varias pestañas del mismo navegador. Dos pestañas leen la misma cookie y refrescan casi a la vez; la primera rota el token y la segunda llega con un token que ya no es el vigente. Sin gracia, la segunda parecería un reuso y cerraría la sesión del usuario legítimo.
- **Cómo:** un token recién rotado se acepta **una sola vez** dentro de los 30 s; la respuesta trae solo un access token (sin refresh nuevo y sin tocar la cookie) y se audita `AUTH_REFRESH_GRACE_USED`. Un segundo uso o uno pasados los 30 s es reuso: se revoca la familia. Funciona porque en ese caso el navegador **ya recibió** el token sucesor (la cookie compartida la actualizó la primera pestaña).
- **Qué NO cubre: una respuesta perdida.** Si el servidor confirma una rotación pero la respuesta no llega al navegador (red móvil inestable, o un `503 REQUEST_TIMEOUT` que salta después de que la base ya escribió), el cliente **sigue teniendo el token viejo**. Un reintento dentro de los 30 s recibe la gracia (solo un access token, la cookie no se toca, así que el cliente sigue con el token viejo). Unos 15 minutos después, cuando vence ese access token, el siguiente refresh presenta **el mismo token viejo, ya fuera de la gracia**: el servidor lo trata como reuso, **revoca la familia**, la persona queda deslogueada y se escribe una **alarma falsa** `AUTH_REFRESH_REUSE_DETECTED`. La gracia no resuelve esto porque no entrega el token sucesor en el reintento (hacerlo exigiría poder recuperarlo, y hoy solo se guarda su hash).
- **Por qué se acepta por ahora:** corregirlo bien es una decisión de diseño que depende del cliente (el frontend de la Fase 4), y las opciones tienen costos de seguridad y de usabilidad (ver el ítem de prioridad alta en [`docs/checklist-pendientes.md`](checklist-pendientes.md), Fase 4). La consecuencia es acotada: un re-login, y la alarma falsa queda en la auditoría. Es un límite conocido, no un comportamiento deseado.
- **Qué cuesta:** un refresh token robado y recién rotado se puede usar **una vez** en esos 30 s para obtener un access token (15 min). No obtiene refresh token, así que no puede persistir.
- **Pendiente:** el frontend igual tiene que serializar los refresh entre pestañas (Fase 4, `docs/checklist-pendientes.md`). La gracia es una red de seguridad, no el diseño.
- **Test:** `test/auth/refresh-grace.test.ts` prueba la gracia de un solo uso, que un token rotado presentado pasada la gracia revoca la familia y los casos en que no hay gracia. **No hay un test que simule la respuesta perdida de punta a punta**: lo descripto arriba sobre ese caso sale de combinar esos comportamientos, no de una prueba propia.

### e) El tiempo de "olvidé mi contraseña" es de mejor esfuerzo

- La respuesta es idéntica exista o no el email, y para igualar tiempos se envía el mail sin esperar y se hacen consultas señuelo en la rama del email inexistente.
- **No está garantizado:** no hay test de tiempos (serían inestables) y un observador muy preciso podría distinguir ramas. Mitigan el rate limit (5 cada 15 min) y que la respuesta nunca confirma nada.

### f) Los requests bloqueados igual hacen trabajo de argon2

- Cuando una cuenta está bloqueada, igual se corre una verificación argon2 de relleno. **Costo:** CPU que un atacante puede provocar (acotado por el rate limit de login). **Beneficio:** el tiempo de respuesta no distingue "bloqueada" de "no bloqueada". Elegimos no filtrar información.

### g) Si falla el mail de invitación, el request no falla

- `POST /api/users` responde `201` con `invitationEmailSent: false`; el usuario ya fue creado. Fallar el request dejaría un usuario creado y un error confuso.
- **Mitigación:** el ADMIN usa `POST /api/users/:id/recovery-link` y comparte el enlace por otro canal.

### h) Excepción de consulta cruda en el guard del último ADMIN

- La regla "la organización conserva al menos un ADMIN activo" necesita bloquear filas con una consulta cruda (`SELECT ... FOR UPDATE`), que el cliente aislado rechaza a propósito. Es **la única excepción de SQL crudo**, en un solo módulo (`accounts/last-admin-guard.ts`), con tres condiciones obligatorias y tests que las vigilan. Detalle en [ADR-005](adr/ADR-005-multi-tenant-logico-por-organizacion.md).

### i) El rate limit en memoria es por instancia

- Con varias instancias de la API el límite efectivo se multiplica. Hoy hay una sola instancia. **Mitigación futura:** store compartido (Redis o Postgres) si se escala horizontalmente. Ver [fuera de alcance](#fuera-de-alcance).

### j) SMTP sin TLS en desarrollo, TLS obligatorio en producción

- **Por qué importa:** los mails de invitación y de recuperación llevan enlaces con tokens al portador; quien los lea en tránsito puede activar o tomar la cuenta.
- **Desarrollo:** Mailpit en `localhost:1025`, sin TLS y sin credenciales (`SMTP_SECURE=false`, `SMTP_REQUIRE_TLS=false` por defecto). El tráfico no sale de la máquina.
- **Producción:** la API **no arranca** con `NODE_ENV=production` si no está `SMTP_SECURE=true` (TLS implícito, puerto 465) o `SMTP_REQUIRE_TLS=true` (STARTTLS obligatorio, puerto 587). Para un relay autenticado van `SMTP_USER` y `SMTP_PASS`, las dos juntas o ninguna; `SMTP_PASS` es un secreto y se redacta en los logs.
- **Pendiente:** configurar el relay real en la Fase 8 (`docs/checklist-pendientes.md`).
- **Tests:** `test/env.test.ts`, `test/mail/mail.test.ts`, `test/logger.test.ts`.

### k) El alta de usuarios revela si un email ya está registrado

- **Qué pasa:** `POST /api/users` responde `409 CONFLICT` si el email ya existe **en cualquier organización** y `201` si no. Cualquier ADMIN de cualquier organización puede usarlo para saber si un email está registrado en Obrador. El mensaje no dice en qué organización, pero el código de estado alcanza.
- **Por qué:** el email es único en todo el sistema (es la clave del login, que no pide organización). Ocultar el `409` rompería esa restricción o dejaría al ADMIN sin saber por qué no se creó el usuario.
- **Mitigaciones:** es una acción autenticada y solo de ADMIN; cada intento fallido queda auditado como `AUTH_USER_CREATE_CONFLICT` (actor e IP, **sin** el email), así el sondeo se puede detectar; cada sondeo que "no acierta" crea un usuario real y le manda una invitación, lo que es ruidoso y queda auditado como `AUTH_USER_CREATED`; y el endpoint tiene rate limit por usuario (30 por hora).
- **Arreglo futuro:** unicidad del email por organización (el login tendría que identificar la organización) o un flujo de alta solo por invitación en el que la persona reclama la cuenta sin que el ADMIN sepa si ya existía.
- **Test:** `test/accounts/invite.test.ts`.

### l) Rotación y revocación serializadas por usuario

- **Qué pasaba:** la rotación del refresh marca el token viejo y recién después inserta el sucesor. Si un logout, un cambio o recupero de contraseña, una baja, una revocación de sesiones (propia o del ADMIN) o la detección de reuso caía justo entre esos dos pasos, no veía al sucesor y el sucesor nacía **vivo por 30 días**. Ejemplo: cerrás sesión en una pestaña mientras otra está refrescando; el logout responde `204` y la otra pestaña recibe una cookie válida.
- **Cómo se arregló:** la rotación y **todas** las revocaciones corren dentro de una transacción del cliente aislado que **primero escribe la fila del usuario** (`auth/session-lock.ts`). Esa escritura toma el bloqueo de fila de Postgres, así que la segunda operación espera a que la primera confirme: una revocación que llega después ve al sucesor y lo revoca; una rotación que llega después relee su token y lo encuentra revocado. Una transacción sola no alcanzaba: con READ COMMITTED la revocación no ve un sucesor sin confirmar. Sin consultas crudas: el cliente aislado sigue filtrando por organización dentro de la transacción.
- **El login también:** el login verifica la contraseña con argon2 **fuera** del bloqueo (es lento) y después, **bajo** el bloqueo, relee al usuario y emite la familia nueva solo si sigue activo y su hash de contraseña es el mismo que se verificó. Si en ese hueco se confirmó un recupero o cambio de contraseña o una baja, responde el mismo `401 INVALID_CREDENTIALS` que cualquier login fallido (auditado como fallo) y no queda ningún token vivo. Una revocación de sesiones del ADMIN sola (misma contraseña, usuario activo) no frena ese login: revoca las sesiones que existían y el login crea una sesión nueva, igual que si hubiera entrado un segundo después. Test: `test/auth/login-serialization.test.ts`.
- **Qué cuesta:** cada rotación hace **una** escritura sobre la fila del usuario (el bloqueo, que toca `User.updatedAt`) además de las escrituras de `RefreshToken` (marcar el token viejo e insertar el sucesor), y los refresh de un mismo usuario se atienden de a uno. argon2 se calcula **antes** de tomar el bloqueo y la auditoría se escribe **después** de confirmar, para no retener la fila.
- **Auditoría después del commit (best-effort):** si esa escritura de auditoría falla (login exitoso, reuso detectado, gracia usada, logout, cambio de contraseña, y los fallos de login y bloqueos de cuenta, que se auditan **después** de registrar el intento), el error se registra en el log (solo nombre y código del error, sin datos del evento ni tokens), se descarta y se siguen corriendo los trabajos pendientes. La respuesta no cambia: una gracia confirmada sigue respondiendo `200` con el access token y la detección de reuso sigue respondiendo `401`. La consecuencia honesta es que **puede faltar esa fila de auditoría**. Test: `test/auth/deferred-jobs.test.ts`. El alcance completo de lo que es best-effort está en [la sección de auditoría](#auditoría-best-effort-qué-escrituras-pueden-faltar).
- **Tests:** `test/auth/session-serialization.test.ts` frena una rotación entre la marca y el inserto, dispara cada revocación en ese hueco y comprueba que no queda ningún token vivo. Sin el bloqueo fallan logout, cambio de contraseña, revocación de la sesión propia y detección de reuso; las revocaciones de todas las sesiones (recupero, baja, revocación del ADMIN) pasan igual por otro motivo (esperan el bloqueo de fila del token marcado y su segunda sentencia ve al sucesor), pero fallaban antes del arreglo.

### m) El job de vencimientos recorre las organizaciones sin tocar el cliente sin aislar

- `documents/expiry-job.ts` marca como `EXPIRED` los documentos vencidos de **todas** las organizaciones. **No** es una excepción al aislamiento: el archivo no importa el cliente sin aislar ni está en la allowlist. La raíz de composición (`server.ts`) le inyecta `listOrganizations()` (solo `id` y `timezone`) y `scopeFor(organizationId)` (el cliente aislado de una organización), y todo lo que toca documentos corre con este último (detalle en [ADR-005](adr/ADR-005-multi-tenant-logico-por-organizacion.md)). El guard normal lo vigila como a cualquier otro archivo. Una organización que falla (por ejemplo, una zona horaria inválida) se informa en el log con solo el nombre y el código del error y no frena a las demás.
- **Por qué no alcanza con el estado:** corre en el proceso de la API, se revisa cada 15 minutos y se ejecuta como máximo una vez por hora, así que un documento puede seguir `APPROVED` hasta una hora después de pasada su fecha. Quien decida la habilitación (tanda siguiente) tiene que comparar `expiryDate >= hoy` y no confiar solo en el estado.

## Auditoría best-effort: qué escrituras pueden faltar

Toda escritura de auditoría que ocurre **después** de que el cambio auditado ya quedó confirmado es de **mejor esfuerzo** (`audit/best-effort.ts`, el mismo mecanismo que usan los trabajos diferidos del bloqueo de sesión): si la escritura falla, el error se registra en el log con **solo su nombre y su código** (nunca el evento, el mensaje ni tokens) y se descarta. **Ninguna de estas escrituras puede cambiar el resultado de una operación**: ni convertir un éxito en `500` (el cliente podría reintentar una operación no idempotente) ni reemplazar un error intencional (por ejemplo, el `409` uniforme de un alta duplicada). Consecuencia honesta: **si el almacén de auditoría falla, puede faltar esa fila**.

Son best-effort hoy:

- **Autenticación** (`auth-service`): éxito y fallo de login, bloqueo de cuenta (se registra el intento primero y se audita después), reuso detectado, gracia usada, logout, cambio de contraseña.
- **Cuentas** (`account-service`): aceptar invitación, pedir y completar el recupero de contraseña.
- **Administración de usuarios** (`user-admin-service`): alta (y el intento duplicado), cambio de rol y de nombres, desactivar, activar, enlace de recupero, revocar sesiones, desbloquear.
- **Sesión propia** (`session-service`): revocar una sesión.
- **Revisión de documentos** (`review-service`): `*_DOCUMENT_APPROVED` y `*_DOCUMENT_REJECTED`, después de confirmar la transición. Se eligió best-effort porque el cambio de estado ya ocurrió: fallar la respuesta daría un `500` por algo que sí pasó e invitaría a reintentar, y el reintento solo podría recibir `409`. La fila guarda quién cargó el documento y si el revisor es la misma persona (`selfReview`); el motivo del rechazo queda en el documento, no en la auditoría.
- **Vencimientos** (`expiry-job`): `DOCUMENTS_EXPIRED`, una fila por organización y corrida (solo si venció algo, con las cantidades y el "hoy" de la organización; sin datos de documentos). El vencimiento ya ocurrió cuando se audita.
- **Carga de documentos** (`document-service`): `EMPLOYEE_DOCUMENT_UPLOADED` y `COMPANY_DOCUMENT_UPLOADED`. **No** es best-effort la auditoría de los enlaces de descarga (se escribe antes de entregar la URL; ver [Archivos](#archivos-subida-almacenamiento-y-descarga)).

No hay hoy ninguna escritura de auditoría **dentro** de la misma transacción que su cambio, así que no existe un caso en que auditoría y cambio se confirmen juntos. Si en el futuro se agrega uno (por ejemplo, una acción en la que la auditoría sea parte del contrato), debe escribirse dentro de la transacción y **no** usar este mecanismo. Test: `test/audit/best-effort-audit.test.ts`.

## Archivos: subida, almacenamiento y descarga

Código: `apps/api/src/files/` (validación y multer), `apps/api/src/storage/` (S3 y fake de tests) y `apps/api/src/documents/` (reglas y rutas).

| Control                        | Cómo funciona                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tipo por contenido             | Se leen los **primeros bytes** (magic bytes, escritos a mano): `%PDF-`, `89 50 4E 47 0D 0A 1A 0A` (PNG) y `FF D8 FF` (JPEG). El nombre y el mimetype que declara el cliente **no se leen nunca**; el tipo que se guarda es el detectado. Un PNG renombrado `.pdf` se guarda (y se sirve) como `image/png`. Cualquier otra cosa: `415`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| HEIC (iPhone)                  | Se reconoce por la marca `ftyp` (`heic`, `heix`, `hevc`, `heim`, `heis`, `mif1`) para dar un mensaje útil: subir desde la galería o poner la cámara en "Más compatible". Sigue siendo `415`: no se convierte.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Tamaño y forma                 | 10 MB (`413`), un solo archivo, pocos campos de texto cortos. `multer` con memoria (nada toca el disco antes de validar) y **solo en las rutas de carga**, después de `requireAuth`, el permiso y el rate limit: sin sesión y rol no se bufferea nada.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Cargas simultáneas             | Como cada archivo vive en memoria hasta validarse y guardarse, se admiten **4 cargas a la vez por proceso** (`MAX_CONCURRENT_UPLOADS`, unos 40 MB de archivos en memoria como máximo). La quinta recibe `503 UPLOADS_BUSY` con `Retry-After: 5` **antes** de leer el cuerpo; el lugar se libera al terminar, al fallar o si el cliente corta. Un `Content-Length` declarado mayor a 10 MB más 64 KB de formulario se rechaza con `413` sin leer un byte (sin `Content-Length`, el límite de multer corta igual mientras llega). Con varias instancias, cada una tiene sus 4. Tests: `test/files/upload-gate.test.ts`, `test/documents/employee-upload.test.ts`, `test/route-guards.test.ts`.                                                                                                                                                                                                                                                                                                            |
| Reintentos (`Idempotency-Key`) | En obra la señal es mala: el celular sube el archivo, el servidor lo guarda y la respuesta se pierde (corte, `503`, timeout). Sin una clave, el reintento crea **otro** documento con el mismo archivo (duplicados en la revisión y en el storage). Con `Idempotency-Key` (UUID por intento, el mismo en cada reintento) el reintento recibe el documento ya creado y no se guarda nada más. La clave es por organización **y** usuario (índice único `organizationId, uploadedById, idempotencyKey`; sin clave, `NULL`, no choca), así una clave ajena no sirve para ver documentos de otro, y una clave reusada para otro destino da `422`, nunca otro recurso. Dos pedidos simultáneos con la misma clave: el índice deja entrar uno, al otro se le borra el objeto ya subido (compensación de siempre) y responde con el documento ganador. Test: `test/documents/idempotency.test.ts`.                                                                                                             |
| Tiempo de carga                | Las dos rutas de carga tienen **120 s** (`UPLOAD_REQUEST_TIMEOUT_MS`) en vez de los 30 s del resto: 10 MB en 120 s pide unos 0,7 Mbps sostenidos, un celular con poca señal en obra. El timer de la app se re-arma solo en esas rutas, antes de leer el cuerpo. El límite de Node (`server.requestTimeout`) es **por servidor**, así que queda en 120 s; el resto de las rutas sigue respondiendo `503` a los 30 s por el timer de la app. Si el timer salta mientras el cuerpo todavía está llegando, la respuesta lleva `Connection: close` y el pedido se destruye al terminar de enviarla (`dropSlowBodyAfterResponse`), así que un cuerpo que gotea no retiene el socket los 120 s en las rutas que no son de carga (en el mejor esfuerzo: un cliente que sigue mandando puede ver un reset en vez del `503`). El storage corta un `put` colgado a los 30 s (`S3_REQUEST_TIMEOUT_MS`), antes que la ruta, para que la compensación corra. Tests: `test/http.test.ts`, `test/route-guards.test.ts`. |
| Nombre en el bucket            | `{organizationId}/{uuid}` generado por el servidor. **Nunca** el nombre original (evita path traversal, colisiones y filtrar datos en la clave). La clave no sale de la API.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Hash                           | SHA-256 calculado en el servidor y guardado (lo ven solo ADMIN y HSE). Sirve para detectar duplicados o alteraciones.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Bucket privado                 | Sin política ni ACL públicas (el job `s3-init` lo deja así): un GET sin firma de un objeto guardado recibe `403` (probado contra RustFS real en `test/storage/s3-storage.test.ts`). Solo la API tiene credenciales. En producción la **API S3 con credenciales de escritura no se expone a internet**: la API la usa por la red interna (`S3_ENDPOINT`) para subir y borrar. Lo único público es un **host de descarga** detrás de Caddy (`S3_PUBLIC_ENDPOINT`) que solo deja pasar GET firmados; las URLs firmadas se generan para ese host (firmar no hace ninguna llamada de red). Sin `S3_PUBLIC_ENDPOINT`, las URLs apuntan a `S3_ENDPOINT` (lo correcto en desarrollo). Pendiente de la Fase 8 (`docs/checklist-pendientes.md`).                                                                                                                                                                                                                                                                  |
| Descarga                       | `GET .../download` valida sesión, permiso, organización y cuadrilla, **audita**, y recién entonces devuelve una URL firmada de **5 minutos** con `Content-Disposition: attachment` (nombre generado, solo ASCII) y `Content-Type` fijo al guardado. El nombre del archivo nunca sale de lo que escribió un usuario.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Médicos sin archivo            | Los tipos médicos rechazan el archivo (`422`): se guarda solo apto o no apto y las fechas (minimización, Ley 25.326; supuesto 12). Ese apto o no apto es igual un **dato de salud** (categoría sensible de la Ley 25.326): `medicalResult` solo viaja a ADMIN, HSE y el SUPERVISOR de la cuadrilla; al VIEWER no le llega, ni tampoco `rejectionReason` (texto libre). Test: `test/documents/list-download.test.ts`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Aislamiento                    | Cliente aislado (`req.db`) y claves foráneas compuestas en `EmployeeDocument` y `CompanyDocument` (`test/documents/composite-fk.test.ts`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

**Orden de escritura y huérfanos.** Primero se escribe el objeto en el storage y después la fila; si la fila falla, se borra el objeto (mejor esfuerzo, con un log de solo nombre y código del error, sin datos del archivo). Lo que esto **garantiza**: si el `put` falla, no se crea la fila; y si la base rechaza la fila, se intenta borrar el objeto. Lo que **no** garantiza (casos residuales, raros pero posibles):

- **Fila sin archivo:** la base confirma la fila pero la conexión se corta antes de que llegue la respuesta. La API ve un error, borra el objeto y responde `500`, y la fila confirmada queda apuntando a un archivo que ya no existe (la descarga daría un enlace a un objeto inexistente).
- **Objeto huérfano:** el `put` excede el tiempo de la API (`S3_REQUEST_TIMEOUT_MS`) pero el storage lo termina igual después, o falla la fila **y** también el borrado, o el proceso muere entre una escritura y la otra. Queda un objeto en el bucket que ninguna fila referencia. Es basura, no una filtración: nadie tiene su clave y el bucket es privado.

Mitigación futura (pendiente, en `docs/checklist-pendientes.md`): un job de reconciliación que compare el bucket con las tablas, borre los objetos sin fila de más de un día y marque las filas cuyo objeto no existe.

**Auditoría de descargas, no best-effort.** A diferencia de las demás auditorías, la de "enlace de descarga emitido" se escribe **antes** de entregar la URL y, si falla, la petición falla y no se emite enlace: es el rastro de quién accedió a datos personales y no puede faltar en silencio. La de carga (`*_DOCUMENT_UPLOADED`) sí es best-effort, como el resto, porque ocurre después de confirmar el cambio.

**Límites conocidos.** (1) Una URL firmada es una credencial al portador durante 5 minutos: quien la reciba la puede usar. Se acepta por la ventana corta y porque ya está auditada su emisión (no su uso). (2) Un PDF o una imagen válidos pueden contener contenido malicioso: **no hay antivirus** (ClamAV queda fuera de alcance, ver abajo). El `attachment` y el tipo fijo evitan que el navegador lo interprete como HTML. (3) El rate limit es en memoria, por instancia. (4) La verificación por magic bytes confirma el inicio del archivo, no que sea un PDF o una imagen completos y bien formados.

## Fuera de alcance

| Tema                               | Cuándo / por qué                                                                                                |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Antivirus de archivos (ClamAV)     | Fuera de alcance / futuro: ver README "Próximos pasos" y [Archivos](#archivos-subida-almacenamiento-y-descarga) |
| WAF                                | Lo cubre la infraestructura delante de la app, no la app                                                        |
| MFA / segundo factor               | No planificado; la política de contraseñas y el bloqueo mitigan                                                 |
| PIN de fichaje                     | Fase 4                                                                                                          |
| API keys y cuentas `SERVICE` (n8n) | Fase 6                                                                                                          |
| Rate limiting distribuido          | Solo si se escala a varias instancias                                                                           |
| Datos personales (Ley 25.326)      | Fases siguientes, junto con los datos de empleados                                                              |

## Política de retención (supuesto a validar)

> **Supuesto a validar con el cliente.** Se registra también en `docs/reglas-de-negocio.md`.

| Dato                       | Política propuesta                                                                                                                |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Usuarios                   | **No se borran: se desactivan** (`isActive = false`). Se conserva la trazabilidad de quién hizo qué.                              |
| Auditoría (`AuditLog`)     | Se conserva mientras dure el contrato más el plazo legal aplicable (a definir); no se edita ni se borra desde la app.             |
| Refresh tokens / sesiones  | **Se purgan solos:** se borran las filas revocadas hace más de 30 días o vencidas hace más de 1 día (ver abajo).                  |
| Tokens de invitación/reset | Se pueden purgar al vencer o usarse; solo se guarda el hash.                                                                      |
| Contadores de bloqueo      | Se descartan solos a las 24 h sin actividad (no guardan el email).                                                                |
| Pedido de eliminación      | **Propuesta, no implementada:** anonimizar al usuario (nombre, email) conservando su `id` para la auditoría; no se borra la fila. |

**Purga de refresh tokens.** La rotación escribe una fila por refresh (unas 96 por día por sesión activa), así que la tabla crece sola. Una purga oportunista (`auth/refresh-token-cleanup.ts`) borra las filas **revocadas hace más de 30 días** o **vencidas hace más de 1 día**. Cada corrida selecciona lotes de **como mucho 1000** filas que cumplen la condición (con los índices sobre `expiresAt` y `revokedAt`) y las borra por `id`; mientras un lote venga lleno sigue con el siguiente, hasta **20 lotes por corrida** (`MAX_BATCHES_PER_RUN`), y se detiene en el primer lote que no viene lleno. Corre como mucho **una vez por hora por proceso** y nunca dos corridas en paralelo; se dispara después de un refresh exitoso, fuera de la sección crítica de la rotación, y **no se espera** (fire-and-forget): una purga lenta o fallida no puede demorar ni hacer fallar un refresh que ya se confirmó. Si falla, el error se registra por el mismo camino de mejor esfuerzo que el resto (`reportBestEffortFailure`, con su propio mensaje `Refresh token purge failed` para no confundirlo con una auditoría fallida: solo nombre y código del error, sin datos de tokens, y un logger roto no puede convertirlo en una promesa rechazada sin manejar) y se reintenta a la hora siguiente. **Caudal real:** hasta 20 lotes × 1000 filas = **20.000 filas por corrida**, y una corrida por hora por proceso, o sea unas **480.000 filas por día por proceso**. Como la rotación escribe unas 96 filas por día por sesión activa, la purga alcanza para unas **5.000 sesiones activas por proceso**; por encima de eso se escribirían más filas de las que se borran y el atraso crecería (para ese volumen ya hace falta el programador externo de la Fase 6). Un atraso mayor que una corrida se vacía **corrida a corrida, hasta 20.000 filas cada una**, y cada corrida necesita que haya pasado una hora desde la anterior **y** que llegue un refresh que la dispare: por ejemplo, 100.000 filas atrasadas necesitan 5 corridas; con refreshes constantes, la última arranca unas 4 horas después de la primera, y sin tráfico de refresh no corre ninguna. No toca lo que la seguridad necesita: la detección de reuso y la gracia de 30 s solo miran tokens recién rotados, y una fila viva (sin revocar y sin vencer) nunca cumple ninguna de las dos condiciones. Sí borra filas viejas de familias todavía activas, y eso tiene un efecto de visualización (ver el párrafo siguiente). Un token rotado hace más de 30 días ya está vencido, así que presentarlo da `INVALID_TOKEN` igual. Un programador externo (n8n o cron) queda para la Fase 6.

**Limitación de visualización: fecha de inicio de la sesión.** El `createdAt` que informa `GET /api/sessions` se calcula como el **mínimo** `createdAt` de las filas de la familia. Como la purga borra las filas rotadas más viejas de la familia (revocadas hace más de 30 días), para sesiones de más de unos 30 días ese mínimo queda **acotado a la ventana de retención**: la fecha de inicio mostrada avanza con el tiempo y se queda alrededor de hace 30 días. Es una limitación de lo que se muestra, **no un problema de seguridad**: no afecta la autenticación, la rotación ni la detección de reuso. Pendiente de revisar en la Fase 4, cuando la UI muestre el inicio de la sesión (ver `docs/checklist-pendientes.md`).
