# ADR-005: Multi-tenant lógico por `organizationId` con extensión de Prisma

**Estado:** aceptada · **Fase:** 1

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

**Lo que sigue sin cubrirse:** la base de datos no garantiza que una fila hija pertenezca a la misma organización que su padre (por ejemplo, que `RefreshToken.organizationId` coincida con el de su `User`): hoy lo garantiza solo el código. Las claves foráneas compuestas `(userId, organizationId)` y la revisión de la cobertura de relaciones quedan al inicio de la Fase 2 (ver [checklist](../checklist-pendientes.md#principio-de-la-fase-2-antes-de-crear-las-primeras-tablas-con-relaciones)).

### Allowlist del cliente sin aislar

`test/unscoped-client-guard.test.ts` falla si un archivo fuera de la lista importa `db/client` o el cliente generado. Sumar un archivo ahí es una decisión de seguridad que se ve en la revisión. Hoy: lecturas por email o token antes de conocer la organización (login, recuperación, aceptar invitación), el contador de bloqueo (`LoginThrottle`, sin organización), filas de auditoría sin organización, `create-admin`, la raíz de composición y, por la excepción de abajo, el guard del último ADMIN.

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

**No agregar otras consultas a ese módulo.** Cualquier otra necesidad de SQL crudo es una nueva excepción y requiere su propio ADR.

## Consecuencias

- Los endpoints de negocio nuevos son seguros por defecto: usan `req.db` y no pueden mezclar organizaciones.
- Olvidarse del aislamiento falla fuerte (error o test rojo), no en silencio.
- Hay tres lugares donde el código mira más allá de una organización (lookups previos al login, auditoría sin organización, create-admin); están en la allowlist y se revisan.
- La excepción del último ADMIN agrega una superficie de SQL crudo, mínima y con tres condiciones vigiladas por tests.
- Si el producto crece, RLS puede sumarse como segunda capa sin cambiar el código de negocio.
