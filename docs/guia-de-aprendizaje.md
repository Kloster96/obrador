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

## Fase 1: Autenticación y seguridad base

### Qué se hizo y por qué

- **Prisma + PostgreSQL con migraciones versionadas**: el esquema (organizaciones, usuarios, tokens, auditoría) vive en el repo y se aplica igual en cualquier máquina.
- **Login con JWT corto + refresh rotativo**: el access token dura 15 min y el refresh se rota en cada uso (ADR-004). Si alguien roba una sesión, dura poco y el reuso se detecta.
- **Contraseñas con argon2id** y una política de largo (10 a 128 caracteres), sin reglas de composición.
- **Bloqueo por intentos que no revela qué cuentas existen**: 5 fallos, 15 minutos, misma respuesta para emails reales e inventados.
- **Roles y permisos** (ADMIN, HSE, SUPERVISOR, VIEWER) con una matriz tipada y un test que falla si una ruta queda sin protección.
- **Multi-tenant lógico**: un cliente de Prisma que agrega `organizationId` a toda consulta (ADR-005). Así una contratista nunca ve datos de otra.
- **Invitaciones y recuperación de contraseña por enlace de un solo uso**: nunca se manda una contraseña por mail.
- **Auditoría**: quién hizo qué y cuándo, sin guardar secretos.
- **Regla "siempre un ADMIN activo" a prueba de carreras**, con un candado de filas en la base (única excepción documentada del aislamiento).
- **Script `create-admin`** para crear la primera organización y su primer ADMIN.
- **Tests con base de datos real** (`obrador_test`): 266 tests y cobertura de la API de 95 % en sentencias.

### Conceptos clave

- **Hashing vs cifrado**: cifrar es reversible (con la clave recuperás el texto); hashear no. Una contraseña se **hashea**: ni nosotros podemos leerla. argon2id además es lento y consume memoria a propósito, para que probar millones de contraseñas salga caro.
- **JWT vs sesión**: la sesión clásica guarda el estado en el servidor y se revoca al instante; el JWT lleva sus datos firmados y el servidor no recuerda nada, pero no se puede "anular" antes de que venza. Por eso es corto (15 min).
- **Rotación de refresh y detección de reuso**: cada vez que se usa el refresh token se entrega uno nuevo y el viejo muere. Si el viejo vuelve a aparecer, alguien lo copió: se cierra toda la sesión.
- **Período de gracia**: dos pestañas pueden refrescar a la vez con el mismo token. Aceptamos el segundo una vez durante 30 s para no echar al usuario legítimo; cuesta un uso extra para un ladrón, con un token que ni siquiera se puede renovar. Ojo con lo que **no** cubre: si la respuesta de una rotación se pierde en el camino, el cliente conserva el token viejo y minutos después el servidor lo toma como reuso (límite conocido, se resuelve en la Fase 4).
- **IDOR** (referencia directa e insegura a un objeto): pedir `/users/123` y recibir los datos de alguien de otra organización solo porque adivinaste el id. Se evita filtrando **siempre** por organización y respondiendo 404 (no 403) para no confirmar que existe.
- **Mass assignment**: mandar `role: "ADMIN"` en un formulario normal y que el servidor lo guarde. Se evita con esquemas estrictos (campos de más = error) y copiando campo por campo, nunca `req.body` directo a la base.
- **Multi-tenancy**: varios clientes comparten el sistema; cada fila lleva su `organizationId`. Elegimos un solo esquema con aislamiento en el cliente de Prisma por su bajo costo operativo (con sus límites, ADR-005).
- **HMAC**: una firma que solo se puede calcular con una clave secreta. La usamos para identificar un email en el contador de bloqueo sin guardar el email: sin la clave no se puede revertir.
- **Race condition y bloqueo de filas**: dos pedidos simultáneos leen el mismo estado y deciden mal ("hay otro ADMIN") porque ninguno vio el cambio del otro. `SELECT ... FOR UPDATE` hace que el segundo espere al primero y vuelva a mirar.
- **Tiempo constante y filtración por tiempo (timing leak)**: si "usuario no existe" responde más rápido que "contraseña mal", un atacante descubre qué emails existen midiendo. Por eso se corre un argon2 de relleno aunque el usuario no exista.
- **Defensa en capas**: ninguna medida sola alcanza; la cookie `SameSite=Strict`, el header `X-Requested-With`, el rate limit y el bloqueo se suman.

### Preguntas de entrevista

1. **¿Por qué rotar el refresh token?** Porque un refresh robado sin rotación sirve 30 días sin que nadie lo note. Rotando, el token viejo queda inválido; si alguien lo reusa, el sistema lo detecta y revoca toda la sesión (ADR-004).
2. **¿Por qué no guardar el JWT en `localStorage`?** Cualquier script inyectado (XSS) puede leer `localStorage`. El access token vive en memoria y el refresh en una cookie `httpOnly` que JavaScript no puede leer.
3. **¿Cómo prevenís IDOR?** El código de negocio solo recibe un cliente de base que agrega `organizationId` a toda consulta, un test falla si otro archivo toca el cliente sin aislar, y un objeto de otra organización responde 404. Además hay chequeos de pertenencia (por ejemplo, las sesiones propias).
4. **¿Qué es una race condition en la regla del último ADMIN y cómo la arreglaron?** Dos ADMIN que se desactivan a la vez: cada uno cuenta, ve que "queda otro" y ambos escriben, así que quedan cero. Se arregló con una transacción que bloquea con `SELECT ... FOR UPDATE` las filas de los ADMIN activos de esa organización, vuelve a contar y recién entonces escribe. Es la única consulta cruda del proyecto, con tres condiciones vigiladas por tests (ADR-005).
5. **¿Por qué la misma respuesta para cuentas bloqueadas y emails que no existen?** Para que el bloqueo no sirva de oráculo: si respondiera distinto, un atacante podría listar qué emails están registrados. La clave del bloqueo es un HMAC del email, así que ni la base lo revela. El costo conocido es que alguien puede bloquear a propósito una cuenta cuyo email conozca; se mitiga con recuperación de contraseña habilitada y desbloqueo de un ADMIN.

## Fase 2: Personal y documentación

### Conceptos clave

- **Claves foráneas compuestas para el aislamiento entre organizaciones**: `organizationId` en cada tabla y el cliente aislado de Prisma protegen las _consultas_, pero no impiden que una fila hija apunte a un padre de otra organización (un bug, un script, un `UPDATE` a mano). Con una clave foránea `(userId, organizationId) → User(id, organizationId)` la **base de datos** rechaza esa fila: la consistencia entre organizaciones deja de depender de que cada línea de código esté bien escrita. Requiere un `@@unique([id, organizationId])` en la tabla padre y un test que lea el esquema para que ninguna tabla nueva se olvide de la regla (ADR-005).

- **Autorización a nivel de objeto y 404 en vez de 403**: que un rol _pueda_ listar empleados no significa que pueda ver _a cualquier_ empleado. Un SUPERVISOR solo ve a los suyos, y la regla vive en **un único lugar** (el servicio), no repartida en cada ruta: así una ruta nueva no puede olvidarla. Si pide a alguien que no le corresponde se responde 404, igual que si no existiera, para no confirmar que ese empleado está en el sistema.
- **Minimización de datos personales**: el DNI y el CUIL se enmascaran (`**-****5678-*`) en los listados y para los roles que no los necesitan; el servidor decide qué devuelve, no el frontend. Tampoco se escriben en logs ni en la auditoría, y los errores de validación no repiten lo que el usuario mandó. Lo que no se guarda ni se muestra no se puede filtrar. La misma lógica explica el supuesto del apto médico: se guarda el resultado, no el certificado, que puede traer un diagnóstico.

- **Tabla intermedia explícita en vez de muchos-a-muchos implícito**: "un cliente exige varios tipos de documento y un tipo lo exigen varios clientes" es una relación muchos-a-muchos. Prisma puede generarla sola (`Client[]` y `DocumentType[]` en cada lado), pero esa tabla oculta no tiene `organizationId`, así que ni el cliente aislado ni las claves foráneas compuestas pueden proteger la relación. Con un modelo explícito (`ClientRequirement`) la fila lleva su `organizationId` y dos claves compuestas `(clientId, organizationId)` y `(documentTypeId, organizationId)`: la base rechaza unir un cliente de una organización con un tipo de otra. Como bonus, la tabla puede crecer (quién lo agregó, desde cuándo) sin migrar el modelo. El test que lee el esquema prohíbe los implícitos en tablas con dueño.

- **Los comodines de LIKE en datos del usuario**: Prisma traduce `contains` y `equals` con `mode: 'insensitive'` a `LIKE`/`ILIKE` sin escapar `%` ni `_`. Sin escaparlos, buscar `%` devolvía a todos y el nombre `Curso_altura` "chocaba" con `Curso altura`. Un helper chico (`db/escape-like.ts`) los escapa antes de consultar.
- **Una restricción que el ORM no sabe declarar**: el nombre de un tipo de documento es único sin distinguir mayúsculas. Comparar en el servicio no alcanza (dos altas simultáneas pasan las dos la lectura); la garantía real es un índice único sobre `lower("name")`, escrito a mano en una migración porque Prisma no modela índices por expresión. Antes de quedárselo se verificó que `prisma migrate diff` no lo marque como diferencia.
- **Probar carreras sin depender de la suerte**: dos pedidos con `Promise.all` casi nunca se pisan de verdad. Para el camino "otro pedido actuó entre mi lectura y mi escritura" se envuelve el cliente para que el "otro pedido" ocurra justo en ese hueco (`test/race-paths.test.ts`), y el código responde `404`/`409` en vez de `500`.
- **Efectos de una baja en otras tablas, en la misma transacción**: cuando un SUPERVISOR se desactiva o cambia de rol, sus empleados quedan sin supervisor dentro de la misma transacción que la baja (o se confirman los dos cambios o ninguno), y cada desasignación queda auditada.

- **Magic bytes en vez de extensión o mimetype**: el nombre del archivo y el `Content-Type` los escribe quien manda el request; un atacante sube `foto.png` con un ejecutable adentro y declara `image/png`. Los primeros bytes de un archivo, en cambio, identifican su formato (`%PDF-`, `89 50 4E 47…` para PNG, `FF D8 FF` para JPEG), y es lo único que mira `validateUploadedFile`. Guardamos el tipo **detectado** y servimos con ese tipo, así que un PNG renombrado `.pdf` se trata como PNG. Es una función pura, por eso se prueba con buffers y sin red. Límite honesto: confirma el inicio, no que el archivo esté bien formado ni libre de malware.
- **URLs firmadas (presigned URLs)**: el bucket es privado y la API es el único con credenciales. Para descargar, la API autoriza (sesión, permiso, organización, cuadrilla), audita y recién entonces firma con sus credenciales una URL que vale 5 minutos para **ese** objeto y **ese** método. El navegador baja el archivo directo del storage sin que los bytes pasen por la API, y sin darle credenciales a nadie. Se fuerza `attachment` y un nombre generado para que el navegador no interprete el contenido ni use un nombre elegido por un usuario.
- **Storage primero, base después (y sus huérfanos)**: no hay transacción que abarque un bucket y Postgres. Si se escribe la fila primero y falla el archivo, queda un documento que apunta a la nada (grave: el usuario cree que subió su ART). Si se escribe el archivo primero y falla la fila, queda un objeto sin dueño (basura invisible). Elegimos el segundo fallo, y lo compensamos borrando el objeto; lo que queda sin compensar está documentado en `docs/seguridad.md`.
- **"Hoy" depende de la zona horaria**: `new Date()` es un instante; "hoy" es una fecha de calendario en un lugar. A las 23:30 en Bahía Blanca ya es mañana en UTC. `todayInTimeZone(tz, now)` usa la zona de la organización y recibe el reloj por parámetro, así los tests pueden pararse en el borde de la medianoche.
- **Multipart solo donde hace falta, y después de autenticar**: `multer` bufferea el archivo en memoria, así que se pone únicamente en las dos rutas de carga y después de `requireAuth`, el permiso y el rate limit. Sin eso, cualquiera podría hacer que el servidor reserve 10 MB por request sin sesión.
- **Auditar antes de entregar**: la auditoría de una descarga es el rastro de quién accedió a datos personales. A diferencia de las otras (best-effort, después del cambio), esta se escribe antes de emitir la URL y, si falla, no hay URL: es preferible un error visible a un acceso sin rastro.

- **Fechas de negocio vs. instantes (y la zona horaria)**: "el documento vence el 9 de diciembre" es una **fecha de calendario**, no un momento: no tiene hora ni zona. Por eso la columna es `@db.Date` (sin hora) y viaja como `YYYY-MM-DD`; si fuera un `timestamp`, `2026-12-09T00:00Z` ya sería el 8 a las 21:00 en Buenos Aires. En cambio `reviewedAt` o `createdAt` sí son instantes (`timestamp`, en UTC). Para saber si algo venció hay que comparar una fecha con **el "hoy" de la organización** (`todayInTimeZone`), no con el de UTC ni el del servidor. Y hay que decidir si el límite es inclusivo: acá un documento es válido **hasta el final** de su fecha, así que a las 23:59 de Buenos Aires del día del vencimiento sigue vigente y vence a las 00:00 siguientes (`expiryDate < hoy`). Los tests se paran en esos bordes inyectando el reloj.
- **Una transición de estado sin carreras y sin SQL crudo**: aprobar es "leer, chequear que esté pendiente, escribir", y entre la lectura y la escritura otro revisor puede haber actuado. En vez de bloquear, se escribe **una sola sentencia condicional** (`updateManyAndReturn` donde `status = PENDING_REVIEW`): la base serializa las dos y a la perdedora le devuelve cero filas, que entonces relee solo para decidir entre 404, 409 "ya revisado" o 409 "vencido". El estado `APPROVED` no tiene salida: no se des-aprueba, se carga uno nuevo, y el historial queda.
- **Un job que cruza organizaciones sin romper el aislamiento**: el job de vencimientos tiene que visitar todas las organizaciones y no hay request que le diga cuál. No hace falta ninguna excepción: el job no conoce el cliente sin aislar, recibe dos funciones de la raíz de composición (la lista de organizaciones, solo `id` y `timezone`, y `scopeFor(id)` para el cliente aislado de cada una). Es inyección de dependencias al servicio de la seguridad: el permiso de ver todas las organizaciones queda en el único lugar que ya lo tenía, y el job es código común que el guard normal cubre. Cada organización va en su `try`: una zona horaria inválida en una no frena a las otras. Y como el job corre cada tanto, la habilitación no puede confiar solo en el estado: compara la fecha.

### Preguntas de entrevista

1. **Ya filtran por `organizationId` en cada consulta, ¿para qué agregar claves foráneas compuestas?** Porque filtrar protege lo que el código _lee_, no lo que queda _guardado_. Si un bug o un script escribe un `RefreshToken` de la organización A apuntando a un usuario de la B, ninguna consulta filtrada lo va a notar y el dato inconsistente queda ahí. La clave compuesta hace que esa fila no se pueda ni insertar: es una segunda capa que no depende del código de aplicación, y el costo es un índice único extra y un test que vigila el esquema.
2. **Un supervisor pide `GET /api/employees/:id` de un empleado que no es suyo. ¿403 o 404, y dónde lo resolvés?** 404: un 403 confirma que el id existe y alguien podría recorrer ids para enumerar personal. Y la regla va en el servicio, junto con la consulta (`where supervisorId = yo` para el rol SUPERVISOR), no en un middleware por ruta: cada ruta nueva la hereda sin acordarse. El costo es que el servicio conoce el rol; se compensa con tests que prueban lista, detalle y filtros para cada rol.
3. **Un cliente exige tipos de documento y un tipo lo exigen varios clientes. ¿Cómo modelás eso en un sistema multi-organización y por qué no dejás que el ORM genere la tabla intermedia?** Con un modelo explícito que lleve `organizationId` y claves foráneas compuestas hacia los dos lados. La tabla implícita del ORM tiene solo las dos claves, sin organización: nada impide (ni en la base ni en el cliente aislado) que una fila una un cliente de la organización A con un tipo de la B. Además hay que consultar cada modelo por separado y validar en el servicio que ambos ids son de la organización (404 si no), porque los includes entre relaciones se bloquean en el cliente aislado. El costo es un poco más de código y una consulta más; lo que se gana es que el aislamiento no dependa de recordar filtrar.
4. **¿Por qué validás el tipo de archivo por magic bytes y no por la extensión o el `Content-Type`?** Porque ambos los controla quien envía el request: se pueden mentir con una línea. Los primeros bytes son lo que realmente identifica el formato, así que se leen en el servidor, se guarda el tipo detectado y se ignora lo declarado. Aun así, magic bytes no reemplaza a un antivirus ni valida que el archivo esté completo: es una barrera barata contra el engaño más común, no una garantía de que el contenido sea inofensivo.
5. **¿Cómo entregás un archivo privado sin hacerlo público ni pasarlo por tu API, y qué riesgo queda?** Con una URL firmada de vida corta: la API verifica permisos y organización, audita, y firma una URL válida 5 minutos para ese objeto, con descarga forzada. Los bytes salen directo del storage. El riesgo que queda es que la URL es una credencial al portador durante esa ventana: se acota con el vencimiento corto y con la auditoría de cada emisión (no se audita el uso, porque ocurre fuera de la API).
6. **Un documento vence el 9 de diciembre. ¿Cuándo pasa a estar vencido y cómo lo guardás?** Es una fecha de calendario, así que se guarda como `date` (sin hora ni zona) y se compara con el "hoy" de la organización, no con el de UTC: el 9 de diciembre sigue siendo válido durante todo el día en la zona de la empresa y vence a las 00:00 del 10 (a las 02:30 UTC ya es 10 para el servidor, pero todavía es 9 en Buenos Aires). Guardarlo como `timestamp` introduce una hora arbitraria y se corre un día según quién lo lea. El costo de hacerlo bien es pasar el reloj y la zona como parámetros para poder probar los bordes (23:59:59 y 00:00:00).
