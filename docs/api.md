# API

Referencia de los endpoints implementados hasta la Fase 1. Base: `http://localhost:4000` en desarrollo. Todo lo de negocio cuelga de `/api`; `GET /health` es público y está fuera de `/api`.

> Los códigos de error (`code`) están en inglés y no cambian; los `message` están en español y pueden ajustarse. Programá contra el `code`.

## Cómo se autentica

| Elemento      | Detalle                                                                                                                                             |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Access token  | JWT de 15 min. Se manda en cada request protegido: `Authorization: Bearer <accessToken>`. El frontend lo guarda **en memoria**.                     |
| Refresh token | Cookie `refresh_token` (`httpOnly`, `SameSite=Strict`, `Path=/api/auth`, `Secure` en producción). El navegador la manda solo; JavaScript no la lee. |
| CSRF          | `POST /api/auth/refresh` y `POST /api/auth/logout` exigen el header `X-Requested-With: obrador`. Sin él: `403 CSRF_REJECTED`.                       |
| CORS          | Solo el origen `WEB_ORIGIN`, con credenciales. Métodos `GET, POST, PATCH, DELETE`.                                                                  |
| Content-Type  | `application/json`, body máximo 1 MB.                                                                                                               |

Flujo típico: `login` → usar el access token → cuando vence (`401 UNAUTHENTICATED`) llamar a `refresh` → si responde `401 INVALID_TOKEN`, volver a iniciar sesión.

## Formato de error (uniforme)

```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Los datos enviados no son válidos.",
    "details": [{ "location": "body", "path": "email", "message": "Invalid email" }],
    "requestId": "9f3c1c2e-6d0a-4a56-a5e0-2b6f4f1d9c11"
  }
}
```

- `details` es opcional (hoy solo lo trae `VALIDATION_ERROR`) y **nunca repite los valores enviados**.
- `requestId` también viaja en el header `X-Request-Id`; si lo mandás con formato `[A-Za-z0-9-]{8,64}` se respeta. Citalo al reportar un problema.
- Los errores inesperados devuelven siempre `INTERNAL_ERROR` genérico: nunca hay stack ni mensajes internos.

## Códigos de error comunes

| HTTP | `code`                                          | Cuándo                                                                                                                                                                  |
| ---- | ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 400  | `VALIDATION_ERROR`                              | Body, params o query inválidos, o campos de más (los esquemas son estrictos). También contraseña que no cumple la política (`details.path = password` o `newPassword`). |
| 400  | `INVALID_JSON`                                  | El body no es JSON válido.                                                                                                                                              |
| 400  | `BAD_REQUEST`                                   | Otro error del cliente al leer el body (petición abortada, `Content-Length` inválido). Mensaje fijo, sin detalles internos.                                             |
| 400  | `INVALID_CREDENTIALS`                           | En `change-password`: la contraseña actual es incorrecta (400 y no 401, para que el cliente no crea que la sesión venció).                                              |
| 400  | `INVALID_OR_EXPIRED_TOKEN`                      | Enlace de invitación o recuperación inexistente, vencido, ya usado o reemplazado. Un solo mensaje para todos los casos.                                                 |
| 400  | `FILE_REQUIRED`                                 | Subida de un documento no médico sin el campo `file`.                                                                                                                   |
| 400  | `FILE_EMPTY`                                    | El archivo llegó vacío (0 bytes).                                                                                                                                       |
| 401  | `UNAUTHENTICATED`                               | Falta el access token, es inválido, venció, o el usuario está desactivado.                                                                                              |
| 401  | `INVALID_CREDENTIALS`                           | En `login`: email o contraseña incorrectos. **Idéntico** para email inexistente, contraseña mal, usuario inactivo o sin activar.                                        |
| 401  | `INVALID_TOKEN`                                 | Refresh token ausente, vencido, ya rotado, revocado o por inactividad. La cookie se limpia.                                                                             |
| 403  | `FORBIDDEN`                                     | El rol no tiene el permiso (ver la matriz en [seguridad.md](seguridad.md#matriz-de-permisos)).                                                                          |
| 403  | `CSRF_REJECTED`                                 | Falta `X-Requested-With: obrador` en refresh o logout.                                                                                                                  |
| 404  | `NOT_FOUND`                                     | La ruta no existe, o el recurso no existe **o es de otra organización** (no se distingue).                                                                              |
| 404  | `DOCUMENT_HAS_NO_FILE`                          | Se pidió descargar un documento que no tiene archivo (los aptos médicos no llevan).                                                                                     |
| 409  | `CLIENT_TAX_ID_TAKEN`                           | Ya existe un cliente con ese CUIT en la organización.                                                                                                                   |
| 409  | `EMPLOYEE_FILE_NUMBER_TAKEN`                    | Ya existe un empleado con ese legajo en la organización.                                                                                                                |
| 409  | `EMPLOYEE_CUIL_TAKEN`                           | Ya existe un empleado con ese CUIL en la organización.                                                                                                                  |
| 409  | `DOCUMENT_TYPE_NAME_TAKEN`                      | Ya existe un tipo de documento con ese nombre en la organización (sin distinguir mayúsculas).                                                                           |
| 409  | `CLIENT_REQUIREMENT_ALREADY_EXISTS`             | El cliente ya exige ese tipo de documento.                                                                                                                              |
| 409  | `EMPLOYEE_INACTIVE`                             | Se intentó cargar un documento a un empleado dado de baja.                                                                                                              |
| 409  | `CONFLICT`                                      | Email ya usado, regla "siempre un ADMIN activo", estado que no admite la acción, o un cambio simultáneo que impidió guardar (reintentá).                                |
| 413  | `PAYLOAD_TOO_LARGE`                             | Body de más de 1 MB.                                                                                                                                                    |
| 413  | `FILE_TOO_LARGE`                                | El archivo pesa más de 10 MB (o el `Content-Length` declarado supera 10 MB más el formulario: se rechaza sin leer el cuerpo).                                           |
| 415  | `UNSUPPORTED_FILE_TYPE`                         | El contenido del archivo no es PDF, JPG ni PNG (se mira el contenido, no el nombre). Si es HEIC, el mensaje explica cómo sacar la foto en JPG desde el iPhone.          |
| 415  | `UNSUPPORTED_MEDIA_TYPE`                        | Charset distinto de UTF-8 (`charset=latin1`) o `Content-Encoding` no soportado. Se envía JSON en UTF-8.                                                                 |
| 422  | `INVALID_SUPERVISOR`                            | El supervisor asignado no existe en la organización, está desactivado o no tiene rol `SUPERVISOR`.                                                                      |
| 422  | `DOCUMENT_TYPE_MEDICAL_REQUIRES_EMPLOYEE_SCOPE` | `isMedical: true` con alcance `COMPANY`: un tipo médico es siempre de empleado.                                                                                         |
| 422  | `DOCUMENT_TYPE_INACTIVE`                        | Se intentó exigir a un cliente, o cargar un documento de, un tipo desactivado.                                                                                          |
| 422  | `DOCUMENT_TYPE_SCOPE_MISMATCH`                  | Tipo de empresa en un documento de empleado, o al revés.                                                                                                                |
| 422  | `FILE_NOT_ALLOWED_FOR_MEDICAL_TYPE`             | Se mandó un archivo con un tipo médico: no lo aceptan.                                                                                                                  |
| 422  | `MEDICAL_RESULT_REQUIRED`                       | Tipo médico sin `medicalResult`.                                                                                                                                        |
| 422  | `MEDICAL_RESULT_NOT_ALLOWED`                    | `medicalResult` con un tipo que no es médico.                                                                                                                           |
| 422  | `ISSUE_DATE_IN_FUTURE`                          | La fecha de emisión es posterior a hoy (en la zona horaria de la organización).                                                                                         |
| 422  | `EXPIRY_BEFORE_ISSUE`                           | El vencimiento es anterior a la fecha de emisión.                                                                                                                       |
| 422  | `EXPIRY_DATE_REQUIRED`                          | El tipo no tiene vigencia por defecto y no se mandó `expiryDate`.                                                                                                       |
| 423  | `ACCOUNT_LOCKED`                                | Login con la cuenta bloqueada: 5 fallos seguidos, 15 min. Misma respuesta para emails inexistentes.                                                                     |
| 429  | `RATE_LIMITED`                                  | Se superó el límite del endpoint (ver [seguridad.md](seguridad.md#rate-limiting)).                                                                                      |
| 500  | `INTERNAL_ERROR`                                | Error inesperado (genérico).                                                                                                                                            |
| 503  | `REQUEST_TIMEOUT`                               | El request tardó más del tiempo máximo (`REQUEST_TIMEOUT_MS`, 30 s por defecto; las dos rutas de carga tienen 120 s).                                                   |
| 400  | `INVALID_IDEMPOTENCY_KEY`                       | El encabezado `Idempotency-Key` de una carga no es un UUID.                                                                                                             |
| 422  | `IDEMPOTENCY_KEY_REUSED`                        | Esa `Idempotency-Key` ya se usó para otra carga (otro empleado, otro tipo, o empresa en vez de empleado).                                                               |
| 408  | `UPLOAD_TOO_SLOW`                               | El cuerpo de la carga llegó a menos de 32 KB cada 15 s y se cortó la conexión. Reintentá con mejor señal y el mismo `Idempotency-Key`.                                  |
| 429  | `UPLOADS_IN_PROGRESS`                           | La cuenta ya tiene 2 cargas de archivos en curso. Trae `Retry-After: 5`; esperá a que termine una.                                                                      |
| 503  | `UPLOADS_BUSY`                                  | Hay demasiadas cargas de archivos en curso en el servidor (4 a la vez). Trae `Retry-After: 5`; reintentá con el mismo `Idempotency-Key`.                                |

## Paginación

Los listados aceptan `page` (desde 1, por defecto 1) y `limit` (por defecto 20, **máximo 100**: un valor mayor se recorta a 100). `page` tiene un **máximo de 10000** (evita OFFSET enormes y desbordes de entero en la base). Valores no numéricos, menores que 1 o `page` mayor que 10000 dan `400` (`VALIDATION_ERROR`). Respuesta:

```json
{
  "data": [],
  "meta": { "page": 1, "limit": 20, "total": 0, "totalPages": 0 }
}
```

## Endpoints

Leyenda de permiso: **pública** = sin sesión (protegida por token de un solo uso y rate limit); el resto exige `Authorization: Bearer` y el permiso indicado (ver [matriz](seguridad.md#matriz-de-permisos)).

### Resumen

| Método y ruta                                                | Permiso                       | Éxito |
| ------------------------------------------------------------ | ----------------------------- | ----- |
| `GET /health`                                                | pública                       | 200   |
| `POST /api/auth/login`                                       | pública                       | 200   |
| `POST /api/auth/refresh`                                     | pública (cookie + CSRF)       | 200   |
| `POST /api/auth/logout`                                      | pública (cookie + CSRF)       | 204   |
| `POST /api/auth/forgot-password`                             | pública                       | 200   |
| `POST /api/auth/reset-password`                              | pública (token)               | 204   |
| `POST /api/auth/accept-invite`                               | pública (token)               | 204   |
| `POST /api/auth/change-password`                             | `auth.change-password`        | 204   |
| `GET /api/auth/me`                                           | `auth.me`                     | 200   |
| `GET /api/sessions`                                          | `sessions.read-own`           | 200   |
| `DELETE /api/sessions/:id`                                   | `sessions.revoke-own`         | 204   |
| `POST /api/users`                                            | `users.create`                | 201   |
| `GET /api/users`                                             | `users.read`                  | 200   |
| `GET /api/users/:id`                                         | `users.read`                  | 200   |
| `PATCH /api/users/:id`                                       | `users.update`                | 200   |
| `POST /api/users/:id/deactivate`                             | `users.deactivate`            | 200   |
| `POST /api/users/:id/activate`                               | `users.deactivate`            | 200   |
| `POST /api/users/:id/recovery-link`                          | `users.recovery-link`         | 200   |
| `POST /api/users/:id/revoke-sessions`                        | `users.revoke-sessions`       | 200   |
| `POST /api/users/:id/unlock`                                 | `users.unlock`                | 204   |
| `GET /api/supervisors`                                       | `supervisors.read`            | 200   |
| `POST /api/clients`                                          | `clients.create`              | 201   |
| `GET /api/clients`                                           | `clients.read`                | 200   |
| `POST /api/employees`                                        | `employees.create`            | 201   |
| `GET /api/employees`                                         | `employees.read`              | 200   |
| `GET /api/employees/unassigned`                              | `employees.read-unassigned`   | 200   |
| `GET /api/employees/:id`                                     | `employees.read`              | 200   |
| `PATCH /api/employees/:id`                                   | `employees.update`            | 200   |
| `POST /api/employees/:id/deactivate`                         | `employees.deactivate`        | 200   |
| `POST /api/employees/:id/activate`                           | `employees.deactivate`        | 200   |
| `POST /api/document-types`                                   | `document-types.create`       | 201   |
| `GET /api/document-types`                                    | `document-types.read`         | 200   |
| `GET /api/document-types/:id`                                | `document-types.read`         | 200   |
| `PATCH /api/document-types/:id`                              | `document-types.update`       | 200   |
| `POST /api/document-types/:id/deactivate`                    | `document-types.deactivate`   | 200   |
| `GET /api/clients/:clientId/requirements`                    | `client-requirements.read`    | 200   |
| `POST /api/clients/:clientId/requirements`                   | `client-requirements.manage`  | 201   |
| `DELETE /api/clients/:clientId/requirements/:documentTypeId` | `client-requirements.manage`  | 204   |
| `POST /api/document-types/:id/activate`                      | `document-types.deactivate`   | 200   |
| `POST /api/employees/:id/documents`                          | `employee-documents.upload`   | 201   |
| `GET /api/employees/:id/documents`                           | `employee-documents.read`     | 200   |
| `GET /api/employee-documents/:id/download`                   | `employee-documents.download` | 200   |
| `POST /api/company-documents`                                | `company-documents.upload`    | 201   |
| `GET /api/company-documents`                                 | `company-documents.read`      | 200   |
| `GET /api/company-documents/:id/download`                    | `company-documents.download`  | 200   |
| `GET /api/employees/:id/eligibility`                         | `eligibility.read`            | 200   |
| `GET /api/eligibility/matrix`                                | `eligibility.matrix`          | 200   |

Todas las rutas autenticadas pueden dar además `401 UNAUTHENTICATED` y `403 FORBIDDEN`; no se repiten abajo.

### Autenticación

#### `GET /health`

`200` → `{ "status": "ok", "uptimeSeconds": 12.3 }`. Sin datos sensibles.

#### `POST /api/auth/login`

| Campo      | Tipo   | Notas                     |
| ---------- | ------ | ------------------------- |
| `email`    | string | se normaliza a minúsculas |
| `password` | string | 1 a 128 caracteres        |

`200` y cookie `refresh_token`:

```json
{
  "accessToken": "eyJ...",
  "expiresIn": 900,
  "user": {
    "id": "…",
    "organizationId": "…",
    "email": "…",
    "firstName": "…",
    "lastName": "…",
    "role": "ADMIN"
  }
}
```

Errores: `400 VALIDATION_ERROR`, `401 INVALID_CREDENTIALS`, `423 ACCOUNT_LOCKED`, `429 RATE_LIMITED`.

#### `POST /api/auth/refresh`

Sin body. Necesita la cookie `refresh_token` y `X-Requested-With: obrador`. Rota el refresh token (cookie nueva) y devuelve:

```json
{ "accessToken": "eyJ...", "expiresIn": 900 }
```

Si el token es uno recién rotado y está dentro de los 30 s de gracia, se acepta **una vez** y la respuesta trae solo el access token, **sin tocar la cookie**. Errores: `401 INVALID_TOKEN` (limpia la cookie), `403 CSRF_REJECTED`, `429 RATE_LIMITED`. Un token ya rotado fuera de la gracia revoca toda la sesión.

#### `POST /api/auth/logout`

Sin body; cookie + `X-Requested-With: obrador`. Revoca el refresh token actual y limpia la cookie. `204` siempre (aunque la cookie falte o ya no sirva). Errores: `403 CSRF_REJECTED`, `429 RATE_LIMITED`.

#### `POST /api/auth/forgot-password`

Body: `{ "email": "…" }`. Respuesta `200` **idéntica** exista o no la cuenta:

```json
{
  "message": "Si el email corresponde a una cuenta activa, te enviamos un enlace para restablecer la contraseña."
}
```

El enlace vence en 30 min y sirve una vez. Funciona aunque la cuenta esté bloqueada. Errores: `400 VALIDATION_ERROR`, `429 RATE_LIMITED`.

#### `POST /api/auth/reset-password`

Body: `{ "token": "…", "password": "…" }`. `204`. Cambia la contraseña, revoca **todas** las sesiones y desbloquea la cuenta. Errores: `400 INVALID_OR_EXPIRED_TOKEN`, `400 VALIDATION_ERROR` (política de contraseña; el token **no** se consume), `429 RATE_LIMITED`.

#### `POST /api/auth/accept-invite`

Body: `{ "token": "…", "password": "…" }`. `204`; **no inicia sesión**: la persona entra después con `login`. La invitación vence en 72 h y sirve una vez. Errores: `400 INVALID_OR_EXPIRED_TOKEN`, `400 VALIDATION_ERROR`, `429 RATE_LIMITED`.

#### `POST /api/auth/change-password`

Body: `{ "currentPassword": "…", "newPassword": "…" }`. `204`; revoca **todas** las sesiones (incluida la actual) y limpia la cookie: hay que volver a iniciar sesión. Errores: `400 INVALID_CREDENTIALS` (la actual está mal), `400 VALIDATION_ERROR` (política), `429 RATE_LIMITED`.

#### `GET /api/auth/me`

`200` → `{ "user": { id, organizationId, email, firstName, lastName, role } }`.

### Sesiones propias

Una sesión es una "familia" de refresh tokens: su `id` es el `familyId`.

#### `GET /api/sessions`

`200`:

```json
{
  "data": [
    {
      "id": "…",
      "device": "Chrome en Windows",
      "ip": "203.0.113.7",
      "createdAt": "2026-11-29T12:00:00.000Z",
      "lastUsedAt": "2026-11-29T12:30:00.000Z",
      "current": true
    }
  ]
}
```

Solo las sesiones activas **del propio usuario**: las que todavía pueden refrescar. No aparecen las revocadas, las vencidas ni, para ADMIN y HSE, las que llevan más de 8 h sin uso (esas ya no pueden refrescar).

#### `DELETE /api/sessions/:id`

`204`. Cierra una sesión propia (también puede ser la actual: el access token sigue valendo hasta 15 min). `404 NOT_FOUND` si la sesión ya no existe: está revocada, vencida, es de ADMIN/HSE con más de 8 h sin uso (las mismas que `GET /api/sessions` no lista) o es de otro usuario. En esos casos no se escribe fila de auditoría.

### Administración de usuarios (solo ADMIN)

Todo está acotado a la organización del ADMIN: un usuario de otra organización es `404`.

El objeto usuario (`UserDto`):

```json
{
  "id": "…",
  "email": "…",
  "firstName": "…",
  "lastName": "…",
  "role": "HSE",
  "isActive": true,
  "invitationPending": false,
  "lastLoginAt": "2026-11-29T12:00:00.000Z",
  "createdAt": "2026-11-29T11:00:00.000Z"
}
```

#### `POST /api/users`

| Campo       | Tipo   | Notas                                   |
| ----------- | ------ | --------------------------------------- |
| `email`     | string | único en todo el sistema                |
| `firstName` | string | 1 a 100                                 |
| `lastName`  | string | 1 a 100                                 |
| `role`      | enum   | `ADMIN`, `HSE`, `SUPERVISOR` o `VIEWER` |

Cualquier otro campo (`organizationId`, `isActive`, `passwordHash`…) da `400`. `201`:

```json
{ "user": { "…": "UserDto" }, "invitationEmailSent": true }
```

Crea al usuario sin contraseña y le envía un enlace de invitación (72 h). Si el mail falla, igual es `201` con `invitationEmailSent: false`: usá `recovery-link`. Errores: `400 VALIDATION_ERROR`, `409 CONFLICT` si el email ya está registrado, `429 RATE_LIMITED` (30 altas por hora por ADMIN). El mensaje del `409` es el mismo exista el email en esta u otra organización, pero **el `409` en sí revela que el email está registrado en alguna**: los emails son únicos en todo el sistema (trade-off documentado en [seguridad.md](seguridad.md#k-el-alta-de-usuarios-revela-si-un-email-ya-está-registrado)). Cada `409` se audita como `AUTH_USER_CREATE_CONFLICT` con el actor, sin guardar el email.

#### `GET /api/users`

Query: `page`, `limit` (ver [paginación](#paginación)), `role` (enum), `isActive` (`true` o `false`). `200` → `{ "data": [UserDto], "meta": { … } }`, ordenado por fecha de creación descendente.

#### `GET /api/users/:id`

`200` → `{ "user": UserDto }`. `:id` tiene que ser un UUID (si no, `400`). `404 NOT_FOUND`.

#### `PATCH /api/users/:id`

Body con al menos uno de: `firstName`, `lastName`, `role`. `200` → `{ "user": UserDto }`. Errores: `400 VALIDATION_ERROR`, `404`, `409 CONFLICT` si el cambio deja a la organización sin ADMIN activo (regla a prueba de carreras, [ADR-005](adr/ADR-005-multi-tenant-logico-por-organizacion.md)). El cambio de rol rige desde el siguiente request del usuario afectado. Si el usuario deja de ser SUPERVISOR, sus empleados quedan sin supervisor en la misma transacción (`EMPLOYEE_SUPERVISOR_UNASSIGNED`, `reason: supervisor_role_changed`). Reactivarlo o volver a hacerlo SUPERVISOR no le reasigna a nadie.

#### `POST /api/users/:id/deactivate`

Sin body. Desactiva y **revoca todas sus sesiones**. Si era SUPERVISOR, sus empleados quedan **sin supervisor** en la misma transacción (cada uno se audita con `EMPLOYEE_SUPERVISOR_UNASSIGNED`, `reason: supervisor_deactivated`); eso nunca impide la desactivación. `200` → `{ "user": UserDto }`. Si ya estaba inactivo, devuelve el usuario sin cambios. Errores: `404`, `409 CONFLICT` (último ADMIN activo).

#### `POST /api/users/:id/activate`

Sin body. Reactiva y limpia su bloqueo de login. `200` → `{ "user": UserDto }`. Error: `404`.

#### `POST /api/users/:id/recovery-link`

Sin body. Genera un enlace de restablecimiento (30 min, un solo uso; reemplaza al anterior). Se devuelve **una sola vez** (solo se guarda el hash):

```json
{
  "link": "http://localhost:5173/restablecer-contrasena?token=…",
  "expiresAt": "2026-11-29T12:30:00.000Z"
}
```

Sirve también para activar a alguien con invitación pendiente. Errores: `404`, `409 CONFLICT` (usuario desactivado).

#### `POST /api/users/:id/revoke-sessions`

Sin body. `200` → `{ "revoked": 2 }`: cantidad de sesiones que **estaban vivas** y se cerraron. No cuenta tokens vencidos, ya revocados ni (ADMIN/HSE) inactivos más de 8 h, aunque también los marca como revocados. El mismo número queda en la auditoría como `sessionsRevoked` (también en la baja de un usuario). Error: `404`.

#### `POST /api/users/:id/unlock`

Sin body. `204`. Limpia el bloqueo de login del email del usuario. Error: `404`.

### Supervisores

#### `GET /api/supervisors`

Para elegir el supervisor de un empleado (HSE no puede listar usuarios). Solo ADMIN y HSE (`supervisors.read`). Query: `page`, `limit` (ver [paginación](#paginación)); cualquier otro parámetro da `400`. `200` → `{ "data": [{ "id", "firstName", "lastName" }], "meta": { … } }`: solo los usuarios **activos** con rol `SUPERVISOR` de la organización, ordenados por apellido y nombre. No incluye email, rol ni estado.

### Clientes

Las empresas para las que trabaja el contratista. En la Fase 2 solo se crean y se listan; la edición completa llega en la Fase 3. Todo está acotado a la organización: el mismo CUIT puede existir como cliente en dos organizaciones, pero no dos veces en la misma.

El objeto cliente (`ClientDto`):

```json
{
  "id": "…",
  "name": "Planta Norte S.A.",
  "taxId": "30-11111111-8",
  "active": true,
  "createdAt": "2026-12-09T12:00:00.000Z"
}
```

#### `POST /api/clients`

| Campo   | Tipo   | Notas                                                                                                           |
| ------- | ------ | --------------------------------------------------------------------------------------------------------------- |
| `name`  | string | 2 a 200 caracteres (se recortan los espacios)                                                                   |
| `taxId` | string | CUIT, con o sin guiones (`30-11111111-8` o `30111111118`), con dígito verificador válido; se guarda con guiones |

Cualquier otro campo (`organizationId`, `active`, `id`…) da `400`. `201` → `{ "client": ClientDto }`. Errores: `400 VALIDATION_ERROR` (también si el dígito verificador del CUIT no es válido; el error no repite el valor), `409 CLIENT_TAX_ID_TAKEN` (mismo CUIT en la organización, en cualquier grafía).

#### `GET /api/clients`

Query: `page`, `limit` (ver [paginación](#paginación)), `active` (`true` o `false`). `200` → `{ "data": [ClientDto], "meta": { … } }`, ordenado por fecha de creación descendente.

### Empleados

Todo está acotado a la organización: un empleado de otra organización es `404`. Dos reglas más, centralizadas en el servicio (ver [seguridad.md](seguridad.md#datos-personales-de-empleados)):

- **SUPERVISOR ve solo a los empleados que tiene asignados.** En el listado los demás no aparecen (un filtro `supervisorId` ajeno devuelve vacío) y el detalle de un empleado que no es suyo responde `404 NOT_FOUND`, nunca `403`: no se confirma que existe. Editar, desactivar y reactivar no son acciones de SUPERVISOR: responden `403 FORBIDDEN` para ese rol, sea cual sea el id (el permiso se chequea antes de buscar al empleado).
- **DNI y CUIL enmascarados.** En todos los listados y, en el detalle, para SUPERVISOR y VIEWER. Solo ADMIN y HSE los ven completos en el detalle (y en la respuesta de alta o edición). `personalDataMasked` avisa si la respuesta viene enmascarada.

El objeto empleado (`EmployeeDto`):

```json
{
  "id": "…",
  "fileNumber": "L-0001",
  "firstName": "Juan",
  "lastName": "Pérez",
  "dni": "12345678",
  "cuil": "20-12345678-6",
  "personalDataMasked": false,
  "category": "Oficial",
  "position": "Soldador",
  "hireDate": "2026-03-15",
  "active": true,
  "supervisorId": null,
  "createdAt": "2026-12-09T12:00:00.000Z"
}
```

Enmascarado: `"dni": "****5678"`, `"cuil": "**-****5678-*"`, `"personalDataMasked": true`.

#### `POST /api/employees`

| Campo          | Tipo        | Notas                                                                                                                                      |
| -------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `fileNumber`   | string      | legajo, 1 a 30; único en la organización                                                                                                   |
| `firstName`    | string      | 1 a 100                                                                                                                                    |
| `lastName`     | string      | 1 a 100                                                                                                                                    |
| `dni`          | string      | 7 u 8 dígitos, con o sin puntos (`12.345.678`); se guarda solo con dígitos; tiene que ser el número que está dentro del CUIL               |
| `cuil`         | string      | con o sin guiones; **se valida el dígito verificador** y el prefijo (20, 23, 24 o 27); se guarda `NN-NNNNNNNN-N`; único en la organización |
| `category`     | string      | texto libre, 1 a 100 (la categoría depende del convenio: oficial, medio oficial, ayudante, soldador calificado…)                           |
| `position`     | string      | texto libre, 1 a 100                                                                                                                       |
| `hireDate`     | string      | fecha `YYYY-MM-DD` (fechas imposibles como `2026-02-30` dan `400`)                                                                         |
| `supervisorId` | uuid o null | opcional; usuario **activo** con rol `SUPERVISOR` de la organización                                                                       |

Cualquier otro campo (`organizationId`, `active`, `id`, `role`…) da `400`. `201` → `{ "employee": EmployeeDto }` (el alta nace activa). Errores: `400 VALIDATION_ERROR` (los valores enviados, incluidos DNI y CUIL, no se repiten en `details`; si el DNI no coincide con los 8 dígitos del medio del CUIL, completado con ceros a la izquierda, el detalle es `{ "location": "body", "path": "dni", "message": "must be the DNI contained in the CUIL" }`), `409 EMPLOYEE_FILE_NUMBER_TAKEN`, `409 EMPLOYEE_CUIL_TAKEN` (también si el CUIL es de un empleado **desactivado**: para recontratarlo, reactivalo con `POST /api/employees/:id/activate` y actualizá sus datos con `PATCH`), `409 CONFLICT` (un cambio simultáneo impidió guardar y no se pudo identificar el campo; reintentá), `422 INVALID_SUPERVISOR`.

#### `GET /api/employees`

Query: `page`, `limit` (ver [paginación](#paginación)), `active` (`true` o `false`), `supervisorId` (uuid) y `search` (palabras que se buscan, sin distinguir mayúsculas, en nombre, apellido y legajo; todas tienen que coincidir; `%`, `_` y `\` se buscan como caracteres literales, no como comodines). `200` → `{ "data": [EmployeeDto], "meta": { … } }`, ordenado por apellido y nombre. Siempre con DNI y CUIL enmascarados. Para SUPERVISOR el resultado se limita a sus empleados, sin importar los filtros.

#### `GET /api/employees/unassigned`

Empleados **sin supervisor** (por ejemplo, porque el suyo se desactivó o cambió de rol), para reasignarlos. Solo ADMIN y HSE (`employees.read-unassigned`); SUPERVISOR y VIEWER reciben `403`. Query: `page`, `limit` y `active` (`true` o `false`); cualquier otro parámetro (incluido `supervisorId` o `search`) da `400`. `200` → `{ "data": [EmployeeDto], "meta": { … } }`, ordenado por apellido y nombre, con DNI y CUIL enmascarados como todo listado.

#### `GET /api/employees/:id`

`200` → `{ "employee": EmployeeDto }`. `404 NOT_FOUND` si no existe, es de otra organización o (SUPERVISOR) no está asignado a quien consulta.

#### `PATCH /api/employees/:id`

Body con al menos uno de: `fileNumber`, `firstName`, `lastName`, `dni`, `cuil`, `category`, `position`, `hireDate`, `supervisorId` (con `null` se quita el supervisor). **No** acepta `active` ni `organizationId`: el estado cambia solo con `deactivate` y `activate`. Si mandás solo el DNI o solo el CUIL, se compara con el valor guardado del otro (mismo `400 VALIDATION_ERROR` que en el alta). `200` → `{ "employee": EmployeeDto }`. Errores: `400`, `404`, `409` (legajo o CUIL de otro empleado), `422 INVALID_SUPERVISOR` (solo si `supervisorId` **cambia**: reenviar el supervisor guardado no lo vuelve a validar, así un formulario que manda todos los campos no falla porque ese usuario dejó de ser supervisor).

#### `POST /api/employees/:id/deactivate` y `POST /api/employees/:id/activate`

Sin body. Los empleados no se borran: se desactivan. `200` → `{ "employee": EmployeeDto }`. Son idempotentes (si ya estaba en ese estado devuelven el empleado sin cambios y sin auditar de nuevo). Error: `404`.

### Tipos de documento

El catálogo de documentos que pide la organización (ART, seguro de vida, apto médico, curso de trabajo en altura…). Todo está acotado a la organización: un tipo de otra organización es `404`. Los tipos no se borran: se desactivan.

El objeto tipo de documento (`DocumentTypeDto`):

```json
{
  "id": "…",
  "name": "ART vigente",
  "scope": "EMPLOYEE",
  "defaultValidityDays": 365,
  "requiresReview": true,
  "mandatoryForAll": false,
  "isMedical": false,
  "active": true,
  "createdAt": "2026-12-09T12:00:00.000Z"
}
```

#### `POST /api/document-types`

| Campo                 | Tipo             | Notas                                                                                                                                                     |
| --------------------- | ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`                | string           | 2 a 100; único en la organización **sin distinguir mayúsculas** (`ART` y `art` son el mismo)                                                              |
| `scope`               | string           | `EMPLOYEE` (documento de una persona) o `COMPANY` (de la empresa contratista)                                                                             |
| `defaultValidityDays` | entero, opcional | de 1 a 3650. Sin valor, el tipo no tiene vigencia fija y el vencimiento se carga al subir cada documento                                                  |
| `requiresReview`      | boolean          | por defecto `true`: los documentos de este tipo pasan por revisión                                                                                        |
| `mandatoryForAll`     | boolean          | por defecto `false`: `true` = documento general obligatorio, lo necesita todo empleado (o la empresa, si el alcance es `COMPANY`) sin importar el cliente |
| `isMedical`           | boolean          | por defecto `false`: tipo médico (no acepta archivo, solo resultado y fechas; se aplica en la carga de documentos). Solo con `scope: EMPLOYEE`            |

Cualquier otro campo (`organizationId`, `active`, `id`…) da `400`. `201` → `{ "documentType": DocumentTypeDto }` (nace activo). Errores: `400 VALIDATION_ERROR`, `409 DOCUMENT_TYPE_NAME_TAKEN`, `422 DOCUMENT_TYPE_MEDICAL_REQUIRES_EMPLOYEE_SCOPE`.

#### `GET /api/document-types`

Query: `page`, `limit` (ver [paginación](#paginación)), `scope` (`EMPLOYEE` o `COMPANY`) y `active` (`true` o `false`). `200` → `{ "data": [DocumentTypeDto], "meta": { … } }`, ordenado por nombre.

#### `GET /api/document-types/:id`

`200` → `{ "documentType": DocumentTypeDto }`. `404 NOT_FOUND` si no existe o es de otra organización.

#### `PATCH /api/document-types/:id`

Body con al menos uno de: `name`, `defaultValidityDays` (con `null` se quita la vigencia fija), `requiresReview`, `mandatoryForAll`. **No** acepta `scope`, `isMedical`, `active` ni `organizationId` (`400`): el alcance y el carácter médico no cambian después de crear el tipo porque los documentos van a referenciarlo, y el estado cambia solo con `deactivate` y `activate`. `200` → `{ "documentType": DocumentTypeDto }`. Errores: `400`, `404`, `409 DOCUMENT_TYPE_NAME_TAKEN`.

#### `POST /api/document-types/:id/deactivate` y `POST /api/document-types/:id/activate`

Sin body. `200` → `{ "documentType": DocumentTypeDto }`. Idempotentes (si ya estaba en ese estado no se audita de nuevo). Error: `404`.

### Requisitos de un cliente

Qué tipos de documento exige cada cliente. Es la tabla que más adelante permite decidir si un empleado está habilitado para ese cliente. El cliente y el tipo tienen que ser de tu organización (si no, `404`, y además la base de datos lo rechaza con claves foráneas compuestas).

Los tipos con `mandatoryForAll` (documentos generales obligatorios) se exigen siempre a todos los empleados: **no hace falta agregarlos** como requisito de cada cliente.

El objeto requisito (`ClientRequirementDto`) trae el tipo ya resuelto:

```json
{
  "id": "…",
  "clientId": "…",
  "documentTypeId": "…",
  "documentType": { "id": "…", "name": "ART vigente", "scope": "EMPLOYEE", "…": "…" },
  "createdAt": "2026-12-09T12:00:00.000Z"
}
```

#### `GET /api/clients/:clientId/requirements`

Query: `page`, `limit` (ver [paginación](#paginación)). `200` → `{ "data": [ClientRequirementDto], "meta": { … } }`, en el orden en que se agregaron. Puede incluir tipos que se desactivaron después (`documentType.active: false`). Error: `404` si el cliente no existe o es de otra organización.

#### `POST /api/clients/:clientId/requirements`

Body `{ "documentTypeId": "<uuid>" }`; cualquier otro campo da `400`. `201` → `{ "requirement": ClientRequirementDto }`. Se aceptan tipos de alcance empleado y de empresa. Errores: `404` (cliente o tipo inexistente o de otra organización), `409 CLIENT_REQUIREMENT_ALREADY_EXISTS`, `422 DOCUMENT_TYPE_INACTIVE`.

#### `DELETE /api/clients/:clientId/requirements/:documentTypeId`

Sin body. `204`. Borra la fila: un requisito es configuración, no historial (queda registrado en la auditoría). Error: `404` si el cliente no existe o no exige ese tipo (de dos bajas simultáneas del mismo requisito, una da `204` y la otra `404`).

### Documentos de empleados y de la empresa

Carga y consulta de documentos (PDF, JPG o PNG) y descarga por enlace firmado. Todo está acotado a la organización (de otra, `404`); un SUPERVISOR solo llega a los empleados de su cuadrilla (los demás, `404`). El archivo se guarda en un bucket **privado**: la API nunca devuelve su clave de almacenamiento, solo `hasFile`. Las reglas de negocio están en [reglas-de-negocio.md](reglas-de-negocio.md) (supuestos 23 a 28) y los controles en [seguridad.md](seguridad.md#archivos-subida-almacenamiento-y-descarga).

El objeto documento (`DocumentDto`):

```json
{
  "id": "…",
  "employeeId": "…",
  "documentTypeId": "…",
  "scope": "EMPLOYEE",
  "hasFile": true,
  "mimeType": "image/png",
  "sizeBytes": 183422,
  "sha256": "…",
  "issueDate": "2026-12-01",
  "expiryDate": "2027-11-30",
  "medicalResult": null,
  "status": "PENDING_REVIEW",
  "uploadedById": "…",
  "reviewedById": null,
  "reviewedAt": null,
  "rejectionReason": null,
  "createdAt": "2026-12-09T12:00:00.000Z"
}
```

`employeeId` es `null` en los documentos de la empresa. `mimeType` es el tipo **detectado** por el contenido, no el que declaró el cliente. `sha256` solo se incluye para ADMIN y HSE. `medicalResult` (dato de salud) y `rejectionReason` (texto libre) solo se incluyen para ADMIN, HSE y SUPERVISOR (que solo llega a su cuadrilla); para el VIEWER esas dos claves **no vienen** en la respuesta (supuesto 27). En los documentos médicos `hasFile` es `false` y `mimeType`, `sizeBytes` y `sha256` son `null`. `status` es `PENDING_REVIEW`, `APPROVED`, `REJECTED` o `EXPIRED`.

#### `POST /api/employees/:id/documents` y `POST /api/company-documents`

`multipart/form-data` con estos campos (cualquier otro, o más de un archivo, da `400`):

| Campo            | Tipo            | Notas                                                                                                                                                                                                                                                                                        |
| ---------------- | --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `file`           | archivo         | PDF, JPG o PNG, **hasta 10 MB**, verificado por sus primeros bytes. Obligatorio salvo en tipos médicos, donde **no se acepta**                                                                                                                                                               |
| `documentTypeId` | uuid            | tipo activo del alcance correcto (`EMPLOYEE` para empleados, `COMPANY` para la empresa)                                                                                                                                                                                                      |
| `issueDate`      | `YYYY-MM-DD`    | no puede ser posterior a hoy (hoy se calcula en la zona horaria de la organización)                                                                                                                                                                                                          |
| `expiryDate`     | `YYYY-MM-DD`    | opcional si el tipo tiene vigencia por defecto (se calcula `issueDate` + días − 1: el día de emisión cuenta, así una vigencia de N días da exactamente N días corridos, y con 1 vence el mismo día; supuesto 25, a validar); obligatorio si no la tiene; no puede ser anterior a `issueDate` |
| `medicalResult`  | `FIT` o `UNFIT` | obligatorio con tipos médicos, prohibido con los demás                                                                                                                                                                                                                                       |

Un campo de texto en blanco cuenta como ausente. En un tipo médico, una parte `file` vacía (0 bytes, la que manda un formulario sin archivo elegido) también cuenta como ausente; en los demás tipos sigue siendo `400 FILE_EMPTY`. Los tipos médicos también se pueden mandar sin `multipart`: alcanza con los campos. `status`, `uploadedById` y `organizationId` no se pueden mandar. `201` → `{ "document": DocumentDto }`. El estado inicial es `PENDING_REVIEW` si carga un SUPERVISOR (siempre) o si el tipo exige revisión; si no, `APPROVED`. Si el `expiryDate` (explícito o calculado) es anterior a hoy en la zona de la organización, el documento se crea directamente como `EXPIRED` (sin revisión; un vencimiento de hoy sigue vigente).

**Reintentos seguros (`Idempotency-Key`).** Las dos rutas aceptan un encabezado opcional `Idempotency-Key` con un **UUID que genera la aplicación** una vez por intento de carga y reenvía **igual** en cada reintento (por ejemplo, después de un `503` o de un corte por tiempo). La clave es única por organización **y** por usuario. Si llega una clave que ese usuario ya usó para la misma carga (mismo empleado y tipo, o mismo tipo de la empresa), la respuesta es **la misma que la original**: `201` con el `DocumentDto` del documento ya creado, en su estado **actual** (puede haber sido revisado), sin volver a guardar el archivo ni crear otra fila. La clave se mira después de leer el formulario (ahí viene el destino) y **antes** de guardar nada. Si la misma clave llega para otro destino (otro empleado, otro tipo, o empresa en vez de empleado), `422 IDEMPOTENCY_KEY_REUSED`: nunca se devuelve otro recurso. Una clave que no es un UUID da `400 INVALID_IDEMPOTENCY_KEY` antes de leer el cuerpo. Dos pedidos simultáneos con la misma clave: crea uno y el otro recibe ese mismo documento (su archivo, ya subido, se borra). Sin el encabezado, cada pedido es una carga nueva.

Errores: `400 VALIDATION_ERROR` (campos), `400 BAD_REQUEST` (formulario ilegible, más de un archivo, archivo en otro campo), `400 FILE_REQUIRED` / `FILE_EMPTY`, `400 INVALID_IDEMPOTENCY_KEY`, `404` (empleado o tipo inexistente, de otra organización, o fuera de la cuadrilla del SUPERVISOR), `409 EMPLOYEE_INACTIVE`, `413 FILE_TOO_LARGE`, `415 UNSUPPORTED_FILE_TYPE`, `422` (`DOCUMENT_TYPE_SCOPE_MISMATCH`, `DOCUMENT_TYPE_INACTIVE`, `FILE_NOT_ALLOWED_FOR_MEDICAL_TYPE`, `MEDICAL_RESULT_REQUIRED`, `MEDICAL_RESULT_NOT_ALLOWED`, `ISSUE_DATE_IN_FUTURE`, `EXPIRY_BEFORE_ISSUE`, `EXPIRY_DATE_REQUIRED`, `IDEMPOTENCY_KEY_REUSED`), `429 RATE_LIMITED` (120 cargas por hora por usuario), `503 UPLOADS_BUSY`. Si falla la escritura en la base, el archivo ya subido se borra y la respuesta es `500`.

#### `GET /api/employees/:id/documents` y `GET /api/company-documents`

Query: `page`, `limit` (ver [paginación](#paginación)), `status` y `documentTypeId`. `200` → `{ "data": [DocumentDto], "meta": { … } }`, del más nuevo al más viejo (el historial completo, también los reemplazados). Los ve cualquier rol humano; el VIEWER recibe solo metadatos: sin `sha256`, `medicalResult` ni `rejectionReason`.

#### `GET /api/employee-documents/:id/download` y `GET /api/company-documents/:id/download`

Sin body. `200` → `{ "url": "https://…", "expiresIn": 300 }`: una URL firmada **de 5 minutos** que fuerza la descarga (`Content-Disposition: attachment`) con un nombre generado (`<tipo>-<legajo>.<ext>`, solo letras minúsculas, números, `.` y `-`) y el tipo de contenido guardado. Cada enlace emitido queda en la auditoría. Errores: `404` (documento inexistente, de otra organización, de un empleado fuera de la cuadrilla del SUPERVISOR, o de la otra clase de documento), `404 DOCUMENT_HAS_NO_FILE` (apto médico), `403` (el VIEWER no descarga; los documentos de la empresa solo los descargan ADMIN y HSE).

#### `POST /api/employee-documents/:id/approve` y `POST /api/company-documents/:id/approve`

Sin body. Solo ADMIN y HSE. Pasa un documento `PENDING_REVIEW` a `APPROVED` y registra `reviewedById` y `reviewedAt`. `200` → `{ "document": DocumentDto }`. Es una sola sentencia condicional: dos revisiones simultáneas no pueden ganar las dos.

Errores: `404` (inexistente o de otra organización), `409 DOCUMENT_NOT_PENDING_REVIEW` (ya estaba aprobado, rechazado o vencido: un aprobado no se des-aprueba), `409 DOCUMENT_EXPIRED` (el vencimiento es anterior a hoy en la zona de la organización; un vencimiento de hoy se puede aprobar), `403`. Aprobar un apto médico `UNFIT` está permitido (supuesto 31).

#### `POST /api/employee-documents/:id/reject` y `POST /api/company-documents/:id/reject`

Body estricto `{ "reason": "…" }` (3 a 500 caracteres, se recorta). Pasa un `PENDING_REVIEW` a `REJECTED` y guarda el motivo en `rejectionReason`. Mismas respuestas y errores que aprobar, salvo que rechazar un documento vencido sí se puede. **El motivo es texto libre: quien lo muestre (web, PDF, email) tiene que escaparlo; la API solo lo devuelve en JSON.**

#### `GET /api/documents/pending-review`

Cola de revisión. Solo ADMIN y HSE. Query: `kind` (**obligatorio**: `EMPLOYEE` o `COMPANY`), `page`, `limit`. Devuelve los documentos `PENDING_REVIEW` del tipo pedido, **del más viejo al más nuevo** (por fecha de carga), así nada queda olvidado. No incluye los que ya vencieron (`expiryDate` anterior a hoy en la zona de la organización): no se pueden aprobar y el job los pasa a `EXPIRED` dentro de la hora. `200` → `{ "data": [ReviewQueueItem], "meta": { … } }`. Query estricta: cualquier otro parámetro o un `kind` inválido da `400 VALIDATION_ERROR`.

Los documentos de empleados y de la empresa viven en tablas distintas y una lista mezclada con paginación exacta pediría un `UNION` (SQL crudo, prohibido) o traer todo y ordenar en memoria; por eso se pide **un `kind` por vez** (la web hace dos llamadas). Un `ReviewQueueItem`:

```json
{
  "kind": "EMPLOYEE",
  "id": "…",
  "documentTypeId": "…",
  "documentTypeName": "Seguro ART",
  "employeeId": "…",
  "employeeFileNumber": "L-0007",
  "employeeName": "Ana Pérez",
  "hasFile": true,
  "medicalResult": null,
  "issueDate": "2026-12-01",
  "expiryDate": "2027-12-01",
  "status": "PENDING_REVIEW",
  "daysToExpiry": 357,
  "uploadedAt": "2026-12-01T10:00:00.000Z",
  "uploadedById": "…",
  "uploadedByName": "Sergio Gómez"
}
```

Los campos del empleado son `null` en los documentos de la empresa. **Nunca** incluye DNI ni CUIL (solo legajo y nombre). `daysToExpiry` son los días corridos desde hoy (zona de la organización) hasta el vencimiento; negativo si ya pasó.

#### `GET /api/documents/expiring`

Documentos por vencer y vencidos: la base del flujo de avisos de n8n (los umbrales 30/15/7/0 se definen en la fase de automatización). Solo ADMIN y HSE. Query: `kind` (**obligatorio**), `days` (0 a 365, por defecto 30), `includeExpired` (`true` por defecto), `includeSuperseded` (`false` por defecto), `page`, `limit`. Devuelve los `APPROVED` con `expiryDate` de hoy a `hoy + days` (inclusive; "hoy" en la zona horaria de la organización) y, con `includeExpired=true`, también los `EXPIRED`. Los `APPROVED` cuya fecha ya pasó pero el job todavía no marcó (hasta una hora) se listan igual, con `daysToExpiry` negativo. Orden: vencimiento ascendente. Misma forma de respuesta que la cola de revisión. Por defecto **no** lista los documentos **reemplazados**: los que tienen otro documento del mismo empleado y tipo (en la empresa, del mismo tipo) `APPROVED`, vigente hoy y con un vencimiento **posterior**. Así un ART vencido o por vencer que ya se renovó no aparece como pendiente de aviso. Un documento pendiente o rechazado no reemplaza a nadie, y dos con el mismo vencimiento no se reemplazan entre sí. Con `includeSuperseded=true` vuelve todo el historial de la ventana. El filtro corre en la base dentro del mismo `where` de la página y del total, así que la paginación es exacta: primero se leen los documentos vigentes (solo columnas, sin relaciones), se elige el mejor de cada empleado y tipo, y cada grupo se vuelve una condición `NOT (mismo empleado, mismo tipo, vence antes que el mejor)` (supuesto 33).

### Habilitación

Responde "¿puede trabajar este empleado para este cliente en esta fecha?". Solo lectura, sin auditoría. Las reglas están en [reglas-de-negocio.md](reglas-de-negocio.md) (supuestos 35 a 43). La habilitación es binaria (`ELIGIBLE` / `INELIGIBLE`), no hay estado "por vencer".

#### `GET /api/employees/:id/eligibility`

Query: `clientId` (**obligatorio**, UUID) y `date` (`YYYY-MM-DD`, opcional: por defecto hoy en la zona de la organización; hasta 31 días atrás, nunca futura). SUPERVISOR solo para su cuadrilla. Respuesta `200`:

```json
{
  "eligibility": {
    "employeeId": "…",
    "clientId": "…",
    "date": "2026-12-09",
    "eligible": false,
    "status": "INELIGIBLE",
    "reason": "MISSING",
    "blockedByCompany": false,
    "requirements": [
      {
        "documentTypeId": "…",
        "documentTypeName": "Seguro ART",
        "scope": "EMPLOYEE",
        "source": "CLIENT",
        "status": "BLOCKING",
        "reason": "MISSING"
      }
    ]
  }
}
```

`source` es `CLIENT`, `MANDATORY` (obligatorio para todos) o `BOTH`. Un requisito `OK` trae `expiryDate`; uno `BLOCKING`, `reason` (`MEDICAL_NOT_FIT`, `PENDING_REVIEW`, `EXPIRED`, `REJECTED` o `MISSING`). `reason` del resultado es el del primer requisito bloqueante (los de empresa primero), o `EMPLOYEE_INACTIVE` / `CLIENT_INACTIVE`; `null` si está habilitado. Errores: `404` (empleado o cliente inexistente, de otra organización, o un empleado ajeno para un SUPERVISOR), `422 ELIGIBILITY_DATE_TOO_OLD`, `422 ELIGIBILITY_DATE_IN_FUTURE`, `400`.

#### `GET /api/eligibility/matrix`

Query: `date` (igual que arriba), `clientId` (opcional: una sola columna, aunque el cliente esté inactivo), `page`, `limit` (máximo 100) e `includeInactive` (`false` por defecto). Filas: empleados (solo id, legajo, nombre y apellido: **nunca** DNI ni CUIL); columnas: clientes activos, hasta 50 (`422 ELIGIBILITY_TOO_MANY_CLIENTS` si hay más: filtrá con `clientId`). Respuesta `200`:

```json
{
  "date": "2026-12-09",
  "clients": [{ "id": "…", "name": "Cliente A" }],
  "data": [
    {
      "employeeId": "…",
      "fileNumber": "L-0001",
      "firstName": "…",
      "lastName": "…",
      "active": true,
      "cells": { "<clientId>": { "eligible": false, "blockingCount": 1, "reason": "MISSING" } }
    }
  ],
  "meta": { "page": 1, "limit": 20, "total": 1, "totalPages": 1 }
}
```

SUPERVISOR ve solo las filas de su cuadrilla. También da `422 ELIGIBILITY_DATE_*` y `404` si `clientId` no existe.

## Auditoría de estos endpoints

Cada acción relevante deja una fila en `AuditLog` con actor, IP y user agent: login (éxito, fallo, bloqueo, desbloqueo), refresh (reuso detectado, uso de gracia), logout, cambio y recuperación de contraseña, alta (y alta rechazada por email ya registrado), edición, cambio de rol, baja y alta de usuarios, invitación aceptada y sesiones revocadas; alta de clientes (`CLIENT_CREATED`, con nombre y CUIT del cliente); alta, edición, baja y reactivación de tipos de documento (`DOCUMENT_TYPE_CREATED`, `DOCUMENT_TYPE_UPDATED`, `DOCUMENT_TYPE_DEACTIVATED`, `DOCUMENT_TYPE_ACTIVATED`; la edición guarda solo los campos que cambiaron); alta y baja de requisitos de un cliente (`CLIENT_REQUIREMENT_ADDED`, `CLIENT_REQUIREMENT_REMOVED`, con el cliente y el tipo); y alta, edición, baja y reactivación de empleados (`EMPLOYEE_CREATED`, `EMPLOYEE_UPDATED`, `EMPLOYEE_DEACTIVATED`, `EMPLOYEE_ACTIVATED`), más `EMPLOYEE_SUPERVISOR_UNASSIGNED` por cada empleado que quedó sin supervisor porque el suyo se desactivó o cambió de rol. En las filas de empleados **nunca** figuran el DNI ni el CUIL: si cambian, la edición queda registrada con `reason: identity_document_changed` y sin los valores. El job de vencimientos audita `DOCUMENTS_EXPIRED` (una fila por organización y corrida, sin actor, con las cantidades). Las revisiones auditan `EMPLOYEE_DOCUMENT_APPROVED`, `EMPLOYEE_DOCUMENT_REJECTED`, `COMPANY_DOCUMENT_APPROVED` y `COMPANY_DOCUMENT_REJECTED` (con `uploadedById` y `selfReview`; sin el motivo). Los documentos auditan `EMPLOYEE_DOCUMENT_UPLOADED` y `COMPANY_DOCUMENT_UPLOADED` (ids, tipo, estado, tipo de archivo y tamaño; nunca el contenido, la clave de almacenamiento ni el hash) y cada enlace de descarga emitido (`EMPLOYEE_DOCUMENT_DOWNLOAD_LINK_ISSUED`, `COMPANY_DOCUMENT_DOWNLOAD_LINK_ISSUED`). Los campos guardados pasan por una allowlist: nunca hashes ni tokens.
