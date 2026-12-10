# ADR-005: Multi-tenant lógico por `organizationId` con extensión de Prisma

**Estado:** aceptada · **Fase:** 1 (claves compuestas y decisión sobre relaciones: Fase 2)

## Contexto

Obrador lo usan varias contratistas (organizaciones) sobre la misma instalación. Una consulta que olvide el filtro por organización mezcla datos de clientes: es el error de seguridad más caro y más fácil de cometer (IDOR). Queremos que el aislamiento no dependa de que cada desarrollador se acuerde del `where`.

## Decisión

**Una sola base y un solo esquema; cada tabla de negocio lleva `organizationId`, y el aislamiento lo aplica un cliente de Prisma extendido.**

- `scopedPrisma(prisma, organizationId)` inyecta la organización en el `where` (find, count, aggregate, update, delete, upsert) y en el `data` de los `create`. Se combina con `AND`, así el llamador no puede pisarla ni ampliarla, tampoco en operaciones por id único.
- El código de negocio **solo recibe el cliente aislado** (`req.db`, creado en `requireAuth` a partir de la organización del token). El cliente sin aislar vive en un puñado de archivos.
- Un usuario de otra organización es **404**, no 403: no se filtra que existe.

### Fail-closed

| Situación                                                          | Comportamiento                                                                                     |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| Consulta cruda (`$queryRaw`, `$executeRaw` y variantes `Unsafe`)   | Lanza error: no se puede aislar                                                                    |
| Escrituras anidadas (`connect`, `create`, `deleteMany` en `data`)  | Lanza error                                                                                        |
| `$transaction` interactiva                                         | Mantiene el aislamiento dentro de la transacción; solo se permite en `auth/session-lock.ts` (test) |
| Operación desconocida                                              | Lanza error (se niega por defecto)                                                                 |
| `include` (con cualquier valor distinto de `undefined`)            | Lanza error                                                                                        |
| `select` que elige un campo de relación (o `_count`)               | Lanza error; el `select` de columnas escalares sigue permitido                                     |
| `where` que filtra por una relación (también dentro de AND/OR/NOT) | Lanza error; el `where` por columnas escalares sigue permitido                                     |
| `orderBy` por una relación                                         | Lanza error; el orden por columnas escalares sigue permitido                                       |

**Qué cubre y qué no (sin vender de más).** El filtro por organización se inyecta en la consulta del modelo que se llama; **no** se propaga a los modelos que se alcanzan por una relación (`include`, `select` de relación, filtros por relación): ahí la consulta tocaría otras tablas sin el filtro. Por eso esos casos **fallan cerrados** (error claro) en lugar de ejecutarse: se consulta cada modelo con su propia llamada, que sí queda aislada. Los campos de relación se leen del modelo de datos en tiempo de ejecución de Prisma (`kind: "object"`), no de una lista escrita a mano, así que un modelo o relación nueva queda cubierto sin tocar la extensión.

### Claves foráneas compuestas (garantía en la base)

El cliente aislado protege las consultas, pero no impide que una fila hija quede apuntando a un padre de **otra** organización (un bug, un script, un `UPDATE` a mano). Por eso la **base de datos** también lo garantiza:

- Cada tabla con dueño de organización que otras tablas referencian declara `@@unique([id, organizationId])`: hoy `User`, `Client`, `Employee` y `DocumentType` (`ClientRequirement` también la declara, por convención, aunque todavía ninguna tabla la referencia).
- Toda relación hacia una tabla con dueño de organización es una **clave foránea compuesta**: `fields: [userId, organizationId], references: [id, organizationId]`. Postgres rechaza una fila cuyo `organizationId` no coincida con el del padre. Hoy: `RefreshToken.userId`, `UserToken.userId` y `UserToken.createdById` (migración `20261209120000_composite_org_foreign_keys`), `Employee.supervisorId` → `User` (migración `20261209150000_employee`), `ClientRequirement.clientId` → `Client` y `ClientRequirement.documentTypeId` → `DocumentType` (migración `20261209170000_client_requirement`), y las de `EmployeeDocument` y `CompanyDocument` hacia el empleado, el tipo y los usuarios que cargaron y revisaron (`uploadedById`, `reviewedById`; migración `20261210040000_documents`). Un documento nunca se borra, así que todas son `Restrict`.
- Las claves a `Organization` siguen siendo simples: es la raíz y no tiene `organizationId`.
- Las claves opcionales (`createdById`) usan el `MATCH SIMPLE` por defecto de Postgres: con el valor en `NULL` no se chequea nada, y es lo buscado. Su `onDelete` es `Restrict` y no `SetNull`, porque `SET NULL` intentaría anular también `organizationId` (obligatorio); los usuarios nunca se borran.
- Todas las claves compuestas usan `onUpdate: Restrict` (las tres primeras desde la migración `20261209130000_composite_fk_on_update_restrict`; las de la Fase 2 nacen así): con `CASCADE`, mover un padre a otra organización arrastraba a sus hijas en silencio; ahora la base rechaza el cambio mientras haya filas apuntándolo. `Employee.supervisorId` es opcional, así que usa `onDelete: Restrict` por el mismo motivo que `createdById`.
- `AuditLog.actorUserId` queda **sin** clave foránea a propósito: la auditoría tiene que sobrevivir a cualquier cambio de los datos que registra.

**Convención para toda tabla nueva con dueño de organización:** `@@unique([id, organizationId])` en la tabla referenciada y claves compuestas en las hijas. `test/schema-composite-relations.test.ts` lee `schema.prisma` y **falla** si una relación hacia un modelo con `organizationId` no incluye `organizationId` en `fields` y en `references`, si lo pone en posiciones distintas en las dos listas, si el `organizationId` de la hija es opcional (con `NULL` no se chequea nada), si un `@relation(...)` ocupa más de una línea (el test no lo podría leer) o si hay un muchos-a-muchos implícito que toca un modelo con dueño (su tabla intermedia oculta no tiene `organizationId`: usá un modelo intermedio explícito). Una excepción justificada se anota en su lista `ALLOWED_EXCEPTIONS` como `Modelo.campo`, con un comentario, y se ve en la revisión; el test también falla si una entrada ya no nombra una relación existente.
Tests de la garantía: `test/composite-foreign-keys.test.ts` (la base rechaza un `RefreshToken` o `UserToken` de la organización A apuntando a un usuario de la B, y mover de organización a un usuario con tokens) y `test/composite-fk-migration.test.ts` (la verificación previa de la migración aborta con un mensaje legible si ya hay filas inconsistentes).

**Convención para migraciones que agregan claves compuestas sobre tablas con datos.** La verificación previa (el bloque `DO` que aborta nombrando las filas inconsistentes) va **precedida** de `LOCK TABLE "Hija", "User" IN SHARE ROW EXCLUSIVE MODE;`. Sin el lock, una fila inconsistente puede entrar entre la verificación y el `ADD CONSTRAINT`, y la migración falla con el error opaco que la verificación quería evitar. Prisma manda el script entero de una vez y Postgres lo corre como una sola transacción implícita, así que el lock dura hasta el final de la migración. La migración `20261209120000_composite_org_foreign_keys` no lo tiene: ya está aplicada y reescribirla cambiaría su checksum (`prisma migrate dev` pediría resetear la base de desarrollo); la convención rige desde la próxima.

**Si la verificación previa aborta un despliegue.** Prisma deja la migración marcada como fallida y `db:deploy` no vuelve a intentarla hasta que la marques como revertida. Pasos: (1) corregí o borrá a mano las filas que nombra el mensaje; (2) desde `apps/api`, marcala como revertida: `node --env-file-if-exists=../../.env ../../node_modules/prisma/build/index.js migrate resolve --rolled-back 20261209120000_composite_org_foreign_keys` (equivale a `npx prisma migrate resolve ...` con las variables de entorno cargadas, porque la CLI de Prisma no lee `.env` sola); (3) corré `npm run db:deploy -w @obrador/api` de nuevo. Como la verificación es lo primero del script, cuando aborta no se aplicó ningún cambio del esquema. El mensaje de error de esa migración no lo menciona porque no se puede editar sin cambiar su checksum; las próximas verificaciones previas incluyen este paso en su mensaje.

### Decisión: el cliente aislado sigue cerrando en falla ante relaciones

Con relaciones reales en el esquema se revisó si convenía soportar `include`, `select` de relaciones o filtros por relación inyectando el filtro de organización en la relación. **Decisión: se mantiene el fail-closed y una consulta por modelo.** Es más simple de explicar y de auditar, no hay ningún caso concreto que lo justifique todavía, y las claves compuestas ya garantizan que padre e hijo comparten organización. Se revisa solo si aparece un caso concreto que justifique inyectar el filtro de forma segura en las relaciones.

**Lo que sigue sin cubrirse:** una base comprometida o una consulta que salte la extensión (por ejemplo, SQL a mano) no tiene más red de seguridad que las claves compuestas y, a futuro, RLS.

### Allowlist del cliente sin aislar

`test/unscoped-client-guard.test.ts` falla si un archivo fuera de la lista importa `db/client` o el cliente generado. Sumar un archivo ahí es una decisión de seguridad que se ve en la revisión. Hoy: lecturas por email o token antes de conocer la organización (login, recuperación, aceptar invitación), el contador de bloqueo (`LoginThrottle`, sin organización), filas de auditoría sin organización, `create-admin`, la raíz de composición y, por las excepciones de abajo, el guard del último ADMIN y el job de vencimientos.

## Alternativas

| Alternativa                     | A favor                                                    | En contra (con honestidad)                                                                                                                                                            |
| ------------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Filtrar a mano en cada consulta | Cero magia                                                 | Un olvido es una filtración; no hay forma de auditarlo salvo leyendo todo                                                                                                             |
| Esquema por organización        | Aislamiento fuerte, backups por cliente                    | Migraciones N veces, pool de conexiones por esquema, complejidad operativa desproporcionada para decenas de clientes                                                                  |
| Base de datos por organización  | El aislamiento más fuerte                                  | Aún más costoso de operar y migrar; reportes entre clientes imposibles                                                                                                                |
| Row Level Security de Postgres  | Defensa en profundidad real: la base misma niega el acceso | Exige `SET` de variable de sesión por conexión (difícil con un pool y el adaptador de Prisma), políticas por tabla y tests de políticas; se puede sumar **después** como segunda capa |

La elegida es la de menor costo operativo que cierra el riesgo principal. **Límite honesto:** el aislamiento depende de código de aplicación (la extensión y la allowlist); una base comprometida o una consulta que salte la extensión no tiene red de seguridad. RLS queda como mejora futura.

## EXCEPCIÓN: el guard del último ADMIN

La regla "la organización conserva al menos un ADMIN activo" no se puede cumplir con contar y después escribir: dos ADMIN que se desactivan o degradan a la vez pasan los dos el chequeo y la organización queda sin ADMIN. Hay que bloquear las filas (`SELECT ... FOR UPDATE`) dentro de una transacción, y el cliente aislado rechaza las consultas crudas a propósito.

**Solución:** un único módulo, `apps/api/src/accounts/last-admin-guard.ts`, usa el cliente sin aislar dentro de `prisma.$transaction`: bloquea los ADMIN activos de la organización, vuelve a contar y recién entonces escribe. Cubre la desactivación y el cambio de rol que saca a alguien de ADMIN. Es una excepción **deliberada y documentada**, válida solo mientras se cumplan estas tres condiciones, **las tres obligatorias**:

1. **Consulta parametrizada.** Se usa `$queryRaw` con la plantilla etiquetada `Prisma.sql` (solo parámetros, nada de concatenar strings). `$queryRawUnsafe` y `$executeRawUnsafe` no pueden aparecer en `apps/api/src`.
   - _Vigilan:_ `test/accounts/last-admin-guard.test.ts` ("no `$queryRawUnsafe` / `$executeRawUnsafe` anywhere" y "raw queries only exist in the guard module, via the `Prisma.sql` tagged template").
2. **Condición de organización explícita.** La consulta lleva `"organizationId" = ${organizationId}` escrita a mano, porque el filtro automático del cliente aislado no se aplica a consultas crudas. Todo lo demás que ocurre dentro de la transacción (`updateMany`, relectura) también filtra explícitamente por organización.
   - _Vigilan:_ `test/accounts/last-admin-guard.test.ts` ("the locking query has the explicit `organizationId` condition") y el test que intenta escribir sobre un usuario de otra organización.
3. **Aislamiento probado entre organizaciones.** Con ADMIN activos en **dos** organizaciones, el guard de A no ve ni bloquea a los ADMIN de B (y al revés), y los ADMIN de B no cuentan para la regla de A.
   - _Vigilan:_ `test/accounts/last-admin-guard.test.ts` ("org A's guard locks org A's ADMIN rows and never org B's", "another organization's guard is never blocked by a held lock", "org B's admins never satisfy org A's last-admin check").

Además, `test/unscoped-client-guard.test.ts` lista el módulo en la allowlist con un comentario, y los tests de concurrencia (`Promise.all` contra la base real) prueban que de dos operaciones simultáneas exactamente una tiene éxito y la otra recibe `409 CONFLICT`.

**Desasignar empleados en la misma transacción.** Cuando un SUPERVISOR se desactiva o cambia de rol, sus empleados quedan sin supervisor (`docs/reglas-de-negocio.md`, supuesto 17). Para que ese cambio y la desactivación (o el cambio de rol) se confirmen juntos, el escritor que el guard le pasa a `apply` también ofrece `unassignSupervisedEmployees()`: un `updateManyAndReturn` de Prisma (no SQL crudo) sobre `Employee` con `"organizationId"` explícito, igual que el resto de lo que corre en la transacción. _Vigilan:_ `test/accounts/last-admin-guard.test.ts` ("org A's guard never unassigns the employees supervised by a user of org B", que llama al guard directo, sin pasar por el `load()` del servicio que respondería 404 antes, y por eso es el que detecta si se borra el `organizationId` del `where`) y `test/users/supervisor-lifecycle.test.ts` (el flujo completo).

**No agregar otras consultas crudas a ese módulo.** Cualquier otra necesidad de SQL crudo es una nueva excepción y requiere su propio ADR.

## EXCEPCIÓN: el job de vencimientos lista las organizaciones

El job que pasa los documentos vencidos a `EXPIRED` (`apps/api/src/documents/expiry-job.ts`) tiene que recorrer **todas** las organizaciones y no hay request (ni organización) que lo origine. Una decisión del autor lo autoriza a usar el cliente sin aislar para **una sola cosa**: leer `organization.findMany({ select: { id, timezone } })`. Con eso arma, por cada organización, `scopedPrisma(prisma, organization.id)` y todo lo demás (los `updateMany` de documentos de empleados y de la empresa) corre aislado. No es SQL crudo y no lee ningún dato de negocio ni personal: el id y la zona horaria de una organización.

Condiciones, **las dos obligatorias**:

1. **Un solo uso del cliente sin aislar:** `prisma.organization.findMany({ select: { id: true, timezone: true } })`. Ninguna otra consulta, ningún `$queryRaw`, `$executeRaw` ni `$transaction` en ese archivo.
2. **Todo lo demás, aislado:** el archivo está en la allowlist de `test/unscoped-client-guard.test.ts` con un comentario que lo explica.

_Vigila:_ el último test de `test/unscoped-client-guard.test.ts` ("lets documents/expiry-job.ts use the unscoped client ONLY to list organization ids and time zones"): lee el archivo sin comentarios y falla si aparece cualquier uso del cliente sin aislar fuera de esos dos fragmentos exactos (el `findMany` con ese `select` y la llamada a `scopedPrisma`), o si aparece SQL crudo o una transacción. Es un escaneo de texto, simple a propósito: no prueba que el código sea correcto, prueba que nadie le sume una consulta sin tocar el test (y el test se ve en la revisión). La independencia entre organizaciones y la falla de una sin frenar a las otras están probadas en `test/documents/expiry-job.test.ts`.

## Consecuencias

- Los endpoints de negocio nuevos son seguros por defecto: usan `req.db` y no pueden mezclar organizaciones.
- Olvidarse del aislamiento falla fuerte (error o test rojo), no en silencio.
- Una fila hija de otra organización que su padre es imposible en la base, no solo en el código; una relación nueva sin clave compuesta hace fallar el test del esquema.
- Hay cuatro lugares donde el código mira más allá de una organización (lookups previos al login, auditoría sin organización, create-admin, y la lista de organizaciones del job de vencimientos); están en la allowlist y se revisan.
- La excepción del último ADMIN agrega una superficie de SQL crudo, mínima y con tres condiciones vigiladas por tests.
- Si el producto crece, RLS puede sumarse como segunda capa sin cambiar el código de negocio.
