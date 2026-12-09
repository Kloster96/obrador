# Proyecto "Obrador" — Sistema de gestión para contratistas industriales

> **Nota (2026-11-28):** durante la Fase 0 cambió la elección de almacenamiento: MinIO dejó de publicar imágenes comunitarias y se reemplazó por RustFS (compatible con S3). Las variables pasaron a ser `S3_*`. Detalle en [ADR-003](adr/ADR-003-s3-compatible-storage-rustfs.md).

> **Nota (2026-11-29):** al planificar la Fase 1 se ajustó el alcance. (1) El **PIN de desbloqueo** pasa de la sección 5 a la **Fase 4**, junto con la pantalla del celular del supervisor, porque depende del dispositivo. (2) **`ApiKey` y el rol `SERVICE`** pasan a la **Fase 6**, porque solo los usa n8n. (3) Se agrega a la Fase 1 un script **`create-admin`** que crea la organización y el primer ADMIN y entrega un link de invitación, porque sin registro público alguien tiene que crear la primera cuenta.

> Prompt inicial para Claude Code. Leelo completo antes de escribir código.
> Trabajá **por fases**, en el orden indicado, y **frená al final de cada fase** para que yo revise y apruebe antes de seguir.

---

## 0. Contexto y cómo quiero que trabajes

Soy Luciano, programador junior de Bahía Blanca (Argentina), con experiencia en MERN (MongoDB, Express, React, Node, Tailwind), SQL básico y testing básico con Vitest/Jest. Este es mi **proyecto principal de portfolio**: quiero mostrar que puedo construir un sistema real, seguro y bien documentado que automatice procesos de una empresa, combinando desarrollo web con automatización en **n8n**.

**Reglas de trabajo para vos (Claude Code):**

1. **Tengo que poder explicar todo lo que se construye.** Priorizá soluciones claras sobre soluciones "ingeniosas". No agregues librerías, patrones o capas que no sean necesarias. Si algo es complejo, explicámelo.
2. **Al terminar cada fase**, escribí en `docs/guia-de-aprendizaje.md`:
   - qué se hizo y por qué,
   - los conceptos clave que tengo que entender (en lenguaje simple),
   - 3 a 5 preguntas que me podrían hacer en una entrevista sobre esa parte, con una respuesta corta.
3. **Decisiones técnicas importantes** → registralas como ADR en `docs/adr/` (formato corto: contexto, decisión, alternativas, consecuencias).
4. **Commits chicos y frecuentes** con Conventional Commits (`feat:`, `fix:`, `docs:`, `test:`, `chore:`, `refactor:`).
5. Si una regla de negocio es ambigua, **no inventes en silencio**: elegí la opción más razonable, dejala anotada en `docs/reglas-de-negocio.md` en la sección "Supuestos a validar" y avisame.
6. **Código e identificadores en inglés. Interfaz de usuario y documentación en español** (el README lleva además un resumen en inglés).
7. Al empezar, creá un `CLAUDE.md` en la raíz con las convenciones del proyecto (stack, estructura, comandos, reglas de estilo, reglas de seguridad) para que futuras sesiones las respeten.

---

## 1. El problema de negocio

En Bahía Blanca hay muchas empresas contratistas (metalmecánicas, mantenimiento industrial, montajes, servicios) que trabajan para las plantas del Polo Petroquímico y el puerto. Hoy, en general:

- Los **partes diarios** (qué empleados trabajaron, cuántas horas, en qué orden de trabajo y en qué tarea) se completan en papel o en Excel.
- A fin de mes, alguien de administración pasa **días armando la certificación de horas** para cada cliente. Recién después se puede facturar, así que la empresa **cobra tarde** y a veces **se pierden horas** que nunca se certificaron.
- Cada planta exige **documentación vigente** de la empresa y de cada empleado (ART, seguro de vida, apto médico, cursos, inducciones). Si algo vence, **el empleado no puede entrar a planta**. Los vencimientos se controlan a mano.

**Obrador** resuelve esto con:

1. Gestión del personal y su documentación, con **estado de habilitación por cliente**.
2. **Partes diarios cargados desde el celular** por los supervisores.
3. **Certificación mensual automática** por cliente y orden de trabajo (PDF + Excel), con **aprobación del cliente mediante un link**.
4. **Automatizaciones en n8n**: alertas de vencimientos, recordatorios de partes no cargados, envío de certificaciones, resúmenes semanales y manejo centralizado de errores.
5. **Dashboard** con métricas del negocio.

Usuarios: una empresa contratista (la "organización") con sus administrativos, su personal de seguridad e higiene (HSE) o RRHH y sus supervisores de obra. Los clientes (las plantas) no tienen cuenta: interactúan solamente mediante links firmados.

---

## 2. Stack y arquitectura

### Stack (decidido)

| Capa | Tecnología |
|---|---|
| Monorepo | npm workspaces |
| Lenguaje | TypeScript en modo `strict` en todo el proyecto |
| Backend | Node.js + Express |
| ORM / DB | Prisma + **PostgreSQL** |
| Validación | **Zod** (esquemas compartidos entre backend y frontend) |
| Frontend | React + Vite + Tailwind + React Router + TanStack Query + React Hook Form |
| Mobile | Sin app nativa: el frontend es **mobile-first** y se instala como **PWA** (ver sección 7, diseño para gente grande) |
| Archivos | Almacenamiento **compatible con S3** (RustFS en desarrollo), bucket privado |
| Automatización | **n8n autohosteado** (Docker), con PostgreSQL propio |
| Emails en desarrollo | **Mailpit** (captura los emails sin enviarlos) |
| Testing | Vitest (unitarios), Supertest (integración contra una DB de test), Playwright (e2e) |
| Logs | pino (JSON estructurado) |
| Infra local | Docker Compose |
| CI | GitHub Actions |

> Justificá en el **ADR-001** por qué PostgreSQL y no MongoDB: los datos son fuertemente relacionales (empleados ↔ documentos ↔ clientes ↔ órdenes ↔ partes ↔ certificaciones), necesitamos transacciones y consistencia para montos y horas, y n8n también usa PostgreSQL.

### Principio de arquitectura clave

**La lógica de negocio vive en el backend. n8n orquesta.**
n8n se encarga de programar tareas, enviar notificaciones, integrarse con servicios externos y escalar avisos, siempre llamando a la API del backend. Nunca calcula horas ni montos, ni decide la habilitación de un empleado. Explicá esto en un ADR, porque es una pregunta típica de entrevista.

Comunicación entre ambos:
- **Backend → n8n**: el backend emite eventos (`document.uploaded`, `daily_report.submitted`, `certification.approved_internal`, etc.) a webhooks de n8n, **firmados con HMAC-SHA256** en un header. Cada evento lleva un `eventId` único para que se pueda procesar de forma idempotente.
- **n8n → backend**: n8n llama a la API con una **cuenta de servicio** (API key con rol `SERVICE` y permisos mínimos, guardada hasheada en la DB).

### Estructura del repo

```
obrador/
├── apps/
│   ├── api/            # Express + Prisma
│   └── web/            # React + Vite (PWA)
├── packages/
│   └── shared/         # Esquemas Zod, tipos, constantes (roles, estados)
├── n8n/
│   └── workflows/      # Workflows exportados en JSON (SIN credenciales)
├── infra/
│   ├── docker-compose.yml
│   ├── docker-compose.prod.yml
│   └── scripts/        # backup/restore de Postgres, seed, etc.
├── docs/
│   ├── adr/
│   ├── arquitectura.md
│   ├── seguridad.md
│   ├── reglas-de-negocio.md
│   ├── n8n.md
│   ├── api.md
│   ├── manual-de-usuario.md
│   ├── despliegue.md
│   └── guia-de-aprendizaje.md
├── .github/workflows/ci.yml
├── CLAUDE.md
├── README.md
└── .env.example
```

---

## 3. Modelo de datos (punto de partida)

Proponé el `schema.prisma` completo a partir de esto. Podés ajustarlo, pero justificá los cambios.

**Todas las tablas de negocio llevan `organizationId`** (multi-tenant lógico). El aislamiento entre organizaciones se aplica en el backend en **todas** las consultas, y está cubierto por tests.

- **Organization**: razón social, CUIT, zona horaria (por defecto `America/Argentina/Buenos_Aires`).
- **User**: email, passwordHash, nombre, rol (`ADMIN`, `HSE`, `SUPERVISOR`, `VIEWER`), activo, intentos fallidos, bloqueado hasta, último login.
- **RefreshToken**: hash del token, userId, expiración, revocado, reemplazado por (para detectar reutilización).
- **ApiKey** (se crea en la **Fase 6**): hash, nombre, rol `SERVICE`, scopes, último uso.
- **Employee**: legajo, nombre, apellido, DNI, CUIL, categoría (ej.: oficial, medio oficial, ayudante, soldador calificado), puesto, fecha de ingreso, activo, supervisor asignado.
- **DocumentType**: nombre (ART, seguro de vida, apto médico, curso de trabajo en altura, inducción de planta…), alcance (`EMPLOYEE` o `COMPANY`), vigencia por defecto en días, si requiere revisión.
- **EmployeeDocument** / **CompanyDocument**: tipo, archivo (key en el bucket S3, mimetype, tamaño, hash SHA-256), fecha de emisión, fecha de vencimiento, estado (`PENDING_REVIEW`, `APPROVED`, `REJECTED`, `EXPIRED`), revisado por, motivo de rechazo.
- **Client**: razón social, CUIT, contacto para certificaciones (email), activo.
- **ClientRequirement**: qué `DocumentType` exige cada cliente.
- **WorkOrder** (orden de trabajo): cliente, número de OC del cliente, descripción, ubicación/planta, fecha de inicio, fecha de fin, estado (`OPEN`, `CLOSED`).
- **Rate** (tarifa): orden de trabajo (o cliente), categoría, valor de hora normal, hora al 50% y hora al 100%, **vigente desde**. Las tarifas se actualizan seguido por inflación, así que **nunca se pisan**: se crea una nueva con fecha de vigencia y la certificación usa la que corresponde a la fecha de cada parte.
- **DailyReport** (parte diario): fecha, orden de trabajo, supervisor, estado (`DRAFT`, `SUBMITTED`, `APPROVED`, `REJECTED`, `CERTIFIED`), observaciones, fotos opcionales, enviado en, aprobado por.
- **DailyReportLine**: empleado, horas normales, horas al 50%, horas al 100%, tarea realizada.
- **Certification**: cliente, orden de trabajo, período (mes), estado (`DRAFT`, `INTERNAL_APPROVED`, `SENT`, `CLIENT_APPROVED`, `CLIENT_OBSERVED`, `INVOICED`), totales, archivo PDF, archivo Excel, observaciones del cliente.
- **CertificationLine**: categoría, horas por tipo, tarifa aplicada, subtotal (snapshot: no se recalcula si cambian las tarifas).
- **ApprovalLink**: certificación, hash del token, expiración, usado en, IP de uso.
- **Holiday** (feriados): fecha, descripción (para sugerir horas al 100%).
- **AuditLog**: usuario o API key, acción, entidad, id de la entidad, datos antes/después (sin datos sensibles), IP, fecha.
- **NotificationLog**: tipo, destinatario, canal, estado, `eventId` (para idempotencia).
- **ProcessedEvent**: `eventId` único, para no procesar dos veces el mismo evento entrante.

**Tipos de datos importantes:**
- Montos: `Decimal(14,2)`. **Nunca `float`.**
- Horas: `Decimal(5,2)`.
- Fechas de negocio (fecha del parte, vencimientos): tipo `date`, sin hora, interpretadas en la zona horaria de la organización.

---

## 4. Reglas de negocio

Documentalas en `docs/reglas-de-negocio.md` y cubrilas con tests unitarios.

**Habilitación**
- Un empleado está **habilitado para un cliente** si tiene todos los documentos que exige ese cliente (más los generales obligatorios) en estado `APPROVED` y vigentes a la fecha consultada.
- Un documento con fecha de vencimiento pasada pasa a `EXPIRED` (un job diario lo marca, y además el cálculo de habilitación nunca considera vigente un documento vencido, aunque el job no haya corrido).
- **No se puede agregar a un parte un empleado no habilitado** para el cliente de esa orden de trabajo. El backend lo rechaza con un mensaje claro que dice qué documento falta o venció.

**Partes diarios**
- Uno por orden de trabajo, por fecha y por supervisor.
- Validaciones: horas ≥ 0; la suma de horas de un empleado en un día, entre todos los partes, ≤ 24; aviso (no bloqueo) si supera 12; un empleado inactivo no se puede cargar; no se aceptan fechas futuras.
- Las horas normales, al 50% y al 100% **las carga el supervisor**. El sistema puede **sugerirlas** (feriados, domingos y sábados después de las 13 h como 100%), pero la regla de sugerencia es **configurable** y no se fija en el código, porque cambia según el convenio colectivo. Dejalo como supuesto a validar.
- Flujo de estados: `DRAFT` → `SUBMITTED` (supervisor) → `APPROVED` o `REJECTED` (ADMIN, con motivo). Un parte aprobado no se edita; para corregirlo hay que reabrirlo, y eso queda auditado. Un parte incluido en una certificación queda `CERTIFIED` y bloqueado.

**Certificaciones**
- Se generan por cliente, orden de trabajo y mes, a partir de los partes `APPROVED` de ese período.
- Totales por categoría y tipo de hora, usando la tarifa vigente en la fecha de cada parte. Las líneas guardan un snapshot de la tarifa aplicada.
- La generación se hace **dentro de una transacción**: se crea la certificación y los partes pasan a `CERTIFIED`. Si algo falla, no queda nada a medias.
- Flujo de estados: `DRAFT` → `INTERNAL_APPROVED` (ADMIN) → `SENT` (se envía el link al cliente) → `CLIENT_APPROVED` o `CLIENT_OBSERVED` → `INVOICED` (marcado manual, sin integrar todavía con facturación electrónica).
- Si el cliente la observa, la certificación vuelve a revisión y la observación queda registrada.

---

## 5. Seguridad (obligatorio en todas las fases)

Tomá como referencia **OWASP Top 10** y **OWASP ASVS nivel 1**. Documentá todo en `docs/seguridad.md`: modelo de amenazas simple (STRIDE por componente), controles implementados y qué queda fuera de alcance.

**Autenticación**
- Contraseñas con **argon2id**. Política mínima: 10 caracteres, sin reglas de composición absurdas, y rechazo de las contraseñas más comunes (alcanza con una lista local de las peores).
- **Access token JWT de vida corta** (15 min), en memoria en el frontend, nunca en localStorage.
- **Refresh token** en cookie `httpOnly`, `Secure`, `SameSite=Strict` y path restringido, guardado **hasheado** en la DB, con **rotación** en cada uso. Si se detecta la reutilización de un token ya rotado, se revoca toda la familia de tokens.
- Protección CSRF en el endpoint de refresh (`SameSite=Strict` más un header custom o un token).
- **Rate limiting** en login y refresh, y **bloqueo temporal** después de N intentos fallidos. Mensajes de error genéricos ("credenciales inválidas"), sin revelar si el email existe.
- El logout revoca el refresh token.

**Gestión de cuentas** (pensada también para gente que se olvida contraseñas)
- **Sin registro público**: solo un ADMIN crea usuarios. El nuevo usuario recibe un **link de invitación** (token aleatorio hasheado, vence en 72 h, de un solo uso) para elegir su contraseña. Nunca se envían contraseñas por email.
- **"Olvidé mi contraseña"**: link de recuperación por email (token hasheado, vence en 30 min, de un solo uso), con mensaje genérico aunque el email no exista. Además, un ADMIN puede **generar un link de recuperación** para entregarlo en persona o por WhatsApp a quien no usa el email.
- Al cambiar o recuperar la contraseña se revocan todas las sesiones abiertas.
- **PIN de desbloqueo** (se implementa en la **Fase 4**): guardado hasheado en el servidor y asociado a un dispositivo. Después de 5 intentos fallidos, se borra el PIN de ese dispositivo y se pide la contraseña.
- **Sesiones activas**: cada usuario ve sus dispositivos conectados y puede cerrarlos. Un ADMIN puede **cerrar todas las sesiones de un usuario** (por ejemplo, si un supervisor pierde el celular) y **desactivar** cuentas. Una cuenta desactivada no puede refrescar su token.
- En PC, la sesión de ADMIN y HSE expira tras 8 h de inactividad (pueden ser computadoras compartidas). En el celular del supervisor, la sesión es larga, como se explica en la sección 7.

**Autorización**
- **RBAC** con middleware por ruta y matriz de permisos documentada (rol × acción).
- **Control por objeto (contra IDOR)**: todo acceso a un recurso verifica que pertenezca a la organización del usuario y, para supervisores, que la orden de trabajo o el parte sean suyos.
- El aislamiento por organización se implementa de forma centralizada (por ejemplo, un helper o una extensión de Prisma que siempre filtre por `organizationId`), no a mano en cada consulta.
- **Tests de seguridad**: un usuario de la organización A no puede leer ni modificar nada de la organización B; un supervisor no puede aprobar partes; un VIEWER no puede escribir; la API key de servicio solo accede a sus scopes.

**Entrada y salida**
- **Validación con Zod en todos los endpoints** (body, params y query). Lo que no valida, se rechaza.
- Prisma con consultas parametrizadas. Prohibido concatenar strings en `$queryRaw`.
- Respuestas de error uniformes, sin stack traces en producción.
- Paginación con límite máximo en todos los listados.
- **Contra asignación masiva**: los esquemas Zod son estrictos (`.strict()`) y nunca se pasa el `body` directo a Prisma. Campos como `role`, `organizationId` o `status` no se pueden modificar desde un formulario común.
- **XSS**: prohibido `dangerouslySetInnerHTML`. Los textos que cargan los usuarios (observaciones, motivos de rechazo) se escapan siempre, también al generar PDFs y emails.
- **Inyección en Excel/CSV**: en las exportaciones, toda celda que empiece con `=`, `+`, `-`, `@`, tabulación o retorno de carro se neutraliza (por ejemplo, anteponiendo `'`).
- Límite de tamaño del body (por ejemplo, 1 MB en JSON) y timeouts en las peticiones.

**Archivos**
- Solo PDF, JPG y PNG, verificados por **magic bytes** (no solo por extensión o mimetype declarado). Máximo 10 MB.
- Se guardan en el bucket S3-compatible, en un bucket **privado**, con nombre UUID. Nunca se usa el nombre original como path.
- La descarga se hace mediante un endpoint autorizado que devuelve una **URL prefirmada de corta duración** (5 min).
- Se guarda el hash SHA-256 de cada archivo.
- Antivirus (ClamAV) como mejora opcional: documentarlo como "fuera de alcance / futuro".

**Links de aprobación del cliente**
- Token aleatorio de 32 bytes o más, guardado **hasheado**, que vence a los 7 días y es **de un solo uso**.
- La página pública muestra solo esa certificación, con rate limiting.
- Se registra la IP y la fecha de la aprobación u observación.

**Integración con n8n**
- Webhooks firmados con **HMAC-SHA256** y verificación de timestamp (rechazar eventos con más de 5 minutos de antigüedad).
- Idempotencia mediante `eventId`.
- n8n con autenticación activada, **no expuesto públicamente** en desarrollo, con `N8N_ENCRYPTION_KEY` definida para cifrar sus credenciales.
- La API key de servicio tiene permisos mínimos (se implementa en la **Fase 6**).

**Headers, transporte y configuración**
- `helmet` con CSP razonable, CORS limitado al origen del frontend y HTTPS en producción (reverse proxy con Caddy).
- **Secretos solo en variables de entorno**: `.env` en `.gitignore`, `.env.example` completo sin valores reales y validación de variables al arrancar (con Zod: si falta una, la app no arranca).
- `npm audit` en CI y Dependabot activado. **gitleaks** (o similar) en CI para detectar secretos commiteados por error.
- **Docker en producción**: contenedores con usuario no root; PostgreSQL, el storage S3 y n8n **sin puertos expuestos a internet** (solo en la red interna de Docker, y n8n detrás de Caddy con autenticación); la app se conecta a la DB con un usuario sin permisos de administrador.
- Endpoint `/health` sin datos sensibles, para monitoreo.

**Datos personales** (Ley 25.326 de Protección de Datos Personales)
- **Minimización**: del apto médico se guarda solo apto o no apto, fecha y vencimiento. **Nunca diagnósticos.**
- DNI y CUIL enmascarados en listados (`20-****5678-9`); el dato completo solo para ADMIN y HSE.
- **Los logs nunca contienen** contraseñas, tokens, CUIL completos ni contenido de archivos.
- **Bajas**: los empleados y usuarios no se borran, se dan de baja (soft delete) para conservar el historial de partes y certificaciones. Documentá en `docs/seguridad.md` una política de retención de datos (qué se guarda, cuánto tiempo y cómo se borra si se pide), como supuesto a validar.
- Una página simple de **política de privacidad** en la app, que explique qué datos se guardan y para qué.
- Los datos de demo y el seed son **ficticios**: nombres inventados, CUIT y CUIL inventados, y clientes ficticios (por ejemplo "Planta Química del Sur S.A.", "Terminal Portuaria Ing. White Demo"). **No usar nombres de empresas reales.**

**Auditoría y backups**
- AuditLog de: login exitoso y fallido, cambios de rol, aprobación y rechazo de documentos, aprobación y reapertura de partes, cambios de tarifas, generación y aprobación de certificaciones, y uso de links de aprobación.
- Script de **backup y restore** de PostgreSQL en `infra/scripts/`, con el restore probado y documentado.

---

## 6. Automatizaciones en n8n

Cada workflow se exporta a `n8n/workflows/` (JSON **sin credenciales**) y se documenta en `docs/n8n.md` con: disparador, pasos, qué pasa si falla y captura del flujo.

1. **Control diario de vencimientos** (8:00, hora de Argentina)
   - Le pide a la API los documentos que vencen en 30, 15, 7 y 0 días, y los ya vencidos.
   - Envía un email de resumen a HSE agrupado por urgencia, y a cada supervisor la lista de sus empleados que quedan inhabilitados y para qué cliente.
   - No repite el mismo aviso para el mismo documento y umbral (se controla con NotificationLog).
2. **Documento cargado** → notifica a HSE que hay documentación pendiente de revisión.
3. **Recordatorio de partes** (19:00, días hábiles) → avisa a los supervisores con órdenes de trabajo abiertas que no enviaron el parte del día.
4. **Envío de certificación**
   - Evento `certification.approved_internal` → pide a la API que genere el link firmado → envía un email al contacto del cliente con PDF, Excel y link.
   - Cuando el cliente aprueba u observa (evento del backend) → avisa a administración: "lista para facturar" u "observada: motivo".
   - Si el cliente no responde en 3 días hábiles, se le manda un recordatorio, y otro a los 5.
5. **Resumen semanal para el dueño** (lunes 8:00): horas por orden de trabajo, certificaciones pendientes de aprobación y de facturación, empleados inhabilitados, partes rechazados.
6. **Workflow global de errores**: cualquier workflow que falle avisa a ADMIN por email (y por Telegram, opcional) con nombre del workflow, nodo y error, y lo registra en la API.

Configuración de cada workflow: reintentos con espera en los nodos HTTP, timeouts definidos y el error workflow asignado.

---

## 7. Frontend

### Plataforma: aplicación web progresiva (PWA), no app nativa

Es **una sola aplicación web** que funciona en celular y en PC. En el celular se instala desde el navegador con "Agregar a pantalla de inicio" y queda con su ícono, como una app. No pasa por Play Store ni App Store, no requiere instalar actualizaciones (siempre se usa la última versión) y hay un solo código para mantener. Justificalo en un ADR frente a las alternativas (React Native o app nativa, app de escritorio).

Uso esperado: **PC** para administración y HSE (tablas, revisión de documentos, certificaciones). **Celular** para los supervisores en obra.

### Diseño para gente grande y poco acostumbrada a la tecnología (obligatorio)

Muchos supervisores de obra son personas mayores que usan el celular casi solo para WhatsApp. **Si la app les cuesta, la van a abandonar y vuelven al papel.** La pantalla del supervisor tiene que ser tan simple como mandar un WhatsApp:

- **Texto grande**: mínimo 18 px en celular, y 22 px o más en títulos y números de horas. Que funcione bien con el zoom del sistema.
- **Botones grandes**: mínimo 56 px de alto, separados entre sí, siempre **ícono + texto** (nunca solo íconos).
- **Alto contraste** (WCAG AA como mínimo, apuntar a AAA en las pantallas del supervisor). Nada de gris claro sobre blanco.
- **Una tarea por pantalla** y pasos guiados: "1. Elegí la obra → 2. Marcá quién vino → 3. Cargá las horas → 4. Enviar".
- **Valores precargados**: la obra de ayer, la cuadrilla de siempre y 8 horas por defecto. Lo normal se hace con 3 o 4 toques; solo se edita lo que cambió.
- **Botones rápidos** para las horas (`8`, `9`, `10`, `+½`) en vez de teclear.
- **Palabras simples**: "Obra" en vez de "Orden de trabajo", "Enviar parte", "Falta el apto médico". Sin siglas ni jerga técnica.
- **Sin menús escondidos** (nada de hamburguesas en la vista del supervisor), sin gestos raros (deslizar o mantener presionado) y sin tablas anchas en el celular: listas con tarjetas.
- **Guardado automático del borrador** en cada cambio, para que no se pierda nada si se corta la señal o cierra la app. Mensaje claro si no hay conexión: "Sin señal. Tu parte está guardado y se envía cuando vuelva la conexión".
- **Confirmaciones claras**: pantalla verde grande con "✓ Parte enviado" y un resumen. Los errores en lenguaje humano, diciendo qué hacer.
- **Que no tenga que loguearse todos los días**: sesión larga en dispositivo de confianza (refresh token de 30 días con rotación) y, como opción, desbloqueo con un **PIN de 4 a 6 dígitos** en ese dispositivo. Documentá el balance entre seguridad y usabilidad en `docs/seguridad.md`.
- **Observaciones por voz**: el campo de texto tiene que funcionar bien con el dictado del teclado del celular (el micrófono del teclado).
- **Plan B**: botón "Sacar foto del parte en papel", que adjunta la foto para que administración lo cargue. Mejor eso a que no se cargue nada.
- En PC, las tablas tienen buen tamaño de letra, filtros simples y botón de exportar a Excel.

**Validación**: en la fase 4, prepará un guion breve de prueba de usabilidad (5 tareas) para que yo lo pruebe con una persona mayor real, y ajustá según lo que salga.

### Ayuda, instalación y comunicación

- **Guía de instalación dentro de la app**: página "Instalar en mi celular", con pasos ilustrados distintos para **Android** y **iPhone** (en iPhone se instala desde Safari con "Compartir → Agregar a inicio"). Un ADMIN puede mostrar un **código QR** que lleva directo a esa página.
- **Primer uso guiado**: la primera vez que entra un supervisor, un recorrido corto de 3 pantallas ("Así se carga un parte"), que se puede saltear y volver a ver desde "Ayuda".
- **Botón "Necesito ayuda"** siempre visible para el supervisor, que abre WhatsApp con el contacto de soporte de la empresa (link `wa.me` configurable, con un mensaje precargado).
- **Avisos dentro de la app**: si a un supervisor le rechazan un parte o le falta documentación a alguien de su cuadrilla, lo ve en un cartel grande al abrir la app. Muchos no revisan el email.
- **Contactar por WhatsApp desde el sistema**: junto a cada supervisor o empleado, ADMIN y HSE tienen un botón que abre WhatsApp con un mensaje precargado (por ejemplo, "Hola Juan, te rechazaron el parte del 12/03 porque…"). Usa links `wa.me`, gratis, sin la API de WhatsApp Business.
- **Ajuste de tamaño de letra** en la app (Normal / Grande / Muy grande), que se recuerda en el dispositivo.

### Formatos y rendimiento

- Formato argentino en toda la app: fechas `dd/mm/aaaa`, números `1.234,56`, moneda `$ 1.234,56`, horas `8,5 h`. Voseo consistente ("Elegí", "Enviá").
- Pensado para **celulares baratos y señal mala** en obra: bundle inicial chico (carga diferida de las pantallas de ADMIN), imágenes comprimidas antes de subirse (las fotos de documentos y partes se reducen en el celular) y apuntar a **Lighthouse ≥ 90** en Performance y Accessibility en la vista del supervisor.
- En PC: navegación completa con teclado, foco visible y etiquetas correctas para lectores de pantalla.
- Nada de tiempos límite cortos para completar un formulario. Antes de una acción que no se puede deshacer, una confirmación clara.

### Pantallas y funcionalidades

- **Mobile-first**, instalable como PWA. La pantalla de **carga de parte diario** tiene que poder usarse con una mano, en obra: elegir la orden de trabajo, agregar empleados (solo los habilitados, y los no habilitados se muestran deshabilitados con el motivo), cargar horas con botones rápidos y enviar.
- Pantallas por rol:
  - **ADMIN**: dashboard, clientes, órdenes de trabajo, tarifas, aprobación de partes, certificaciones, usuarios, auditoría.
  - **HSE**: empleados, documentación, revisión de documentos, matriz de habilitación (empleados × clientes, con semáforo).
  - **SUPERVISOR**: mis órdenes de trabajo, cargar parte, mis partes, estado de habilitación de mi cuadrilla.
  - **Página pública**: aprobación u observación de la certificación por el cliente.
- **Dashboard**: horas del mes por cliente y orden de trabajo, monto certificado contra pendiente, documentos por vencer, empleados inhabilitados y partes pendientes de aprobación.
- Estados de carga, vacío y error en todas las pantallas. Formularios accesibles (labels, foco, contraste).
- El frontend **oculta** lo que el rol no puede hacer, pero **la seguridad real está en el backend**.

---

## 8. Calidad y testing

- ESLint + Prettier + `tsc --noEmit` sin errores.
- **Unitarios (Vitest)**: cálculo de habilitación, validaciones de horas, sugerencia de horas 50/100, cálculo de certificación con cambios de tarifa a mitad de mes y transiciones de estado.
- **Integración (Supertest con DB de test)**: auth completo (login, refresh, rotación, detección de reutilización, logout, bloqueo), aislamiento por organización, permisos por rol, subida de archivos válida e inválida, generación transaccional de certificación y verificación de HMAC.
- **E2E (Playwright)**, 3 flujos: (1) HSE carga y aprueba documentación y el empleado queda habilitado; (2) un supervisor carga un parte desde viewport mobile y ADMIN lo aprueba; (3) ADMIN genera la certificación y el cliente la aprueba desde el link.
- Objetivo de cobertura: 80% o más en la lógica de negocio del backend (no me interesa el número en los componentes visuales).
- Tests de integración adicionales: invitación y recuperación de contraseña (tokens vencidos o reutilizados se rechazan), PIN bloqueado tras 5 intentos, cuenta desactivada sin acceso, asignación masiva rechazada y exportación Excel con celdas peligrosas neutralizadas.
- **Accesibilidad automatizada**: `axe-core` en los tests e2e de las pantallas del supervisor, sin errores críticos.
- **Prueba en dispositivos reales**: antes de cerrar la fase 4, probar en un Android de gama baja y, si es posible, en un iPhone. Documentá el resultado.
- **CI en GitHub Actions**: lint → typecheck → tests (con Postgres como service) → build → `npm audit --audit-level=high`.

---

## 9. Documentación

- **README.md**: el problema en 3 líneas, capturas, link a un video demo (lo grabo yo), diagrama de arquitectura, stack, **quickstart** (`docker compose up` más seed, y usuarios demo por rol), estructura del repo, cómo correr los tests, y una sección "Summary in English".
- **docs/arquitectura.md**: diagramas en **Mermaid** (contexto, contenedores, diagrama entidad-relación y secuencia del flujo de certificación con n8n).
- **docs/adr/**: un ADR por cada decisión importante (stack, PostgreSQL, JWT + refresh rotativo, lógica en backend y n8n como orquestador, multi-tenant por `organizationId`, almacenamiento S3-compatible (RustFS), generación de PDF).
- **docs/seguridad.md**: modelo de amenazas, controles y matriz de permisos.
- **docs/api.md** + **OpenAPI** generado desde los esquemas Zod, con Swagger UI disponible solo en desarrollo.
- **docs/n8n.md**: cada workflow documentado, cómo importarlo y qué credenciales configurar.
- **docs/manual-de-usuario.md**: guía simple por rol, en español, pensada para alguien no técnico.
- **docs/despliegue.md**: despliegue en un VPS con Docker Compose y Caddy (HTTPS automático), backups y actualización.
- **docs/guia-de-aprendizaje.md**: lo que pedí en la sección 0, actualizado en cada fase.
- **docs/guia-rapida-supervisor.md**: una hoja imprimible, con capturas grandes y letra grande, que explica cómo instalar la app y cargar un parte. Pensada para entregarse en papel a los supervisores.
- **CHANGELOG.md**.

---

## 10. Plan por fases

**Al final de cada fase: todo commiteado, tests pasando, documentación actualizada (incluida la guía de aprendizaje) y un resumen para mí. Después esperá mi OK.**

| Fase | Contenido | Listo cuando… |
|---|---|---|
| **0. Base** | Monorepo, TypeScript strict, lint, Docker Compose (Postgres, S3-compatible/RustFS, n8n, Mailpit), validación de env, logger, CI, `CLAUDE.md`, README esqueleto, ADR-001, ADR-003 | `docker compose up` levanta todo y el CI pasa en verde |
| **1. Auth y seguridad base** | Organization, User, roles, login, refresh rotativo, logout, invitaciones, recuperación de contraseña, sesiones activas, rate limiting, bloqueo, RBAC, aislamiento por organización, AuditLog, helmet, CORS, manejo de errores, script `create-admin` (organización y primer ADMIN con link de invitación). _Sin PIN ni ApiKey: pasan a las Fases 4 y 6._ | Tests de auth, permisos y aislamiento pasando; `docs/seguridad.md` inicial |
| **2. Personal y documentación** | Empleados, tipos de documento, carga segura al storage S3, revisión, vencimientos, requisitos por cliente, cálculo de habilitación y matriz. _Incluye un `Client` mínimo (nombre y CUIT normalizado, alta y listado con sus permisos), solo lo necesario para los requisitos y la habilitación._ | Un empleado pasa a habilitado o inhabilitado según sus documentos, con tests |
| **3. Clientes, órdenes y tarifas** | Edición completa de clientes (el alta y el listado básicos llegan en la Fase 2), órdenes de trabajo y tarifas con vigencia, feriados | Tarifas versionadas funcionando y testeadas |
| **4. Partes diarios** | Carga mobile-first con el diseño para gente grande, borrador automático, validaciones, bloqueo de no habilitados, flujo de aprobación, reapertura auditada, **PIN de desbloqueo por dispositivo**, guion de prueba de usabilidad | E2E de carga mobile y aprobación pasando; un parte normal se carga en 4 toques o menos |
| **5. Certificaciones** | Generación transaccional, PDF y Excel, links firmados, página pública de aprobación | E2E de certificación aprobada por el cliente pasando |
| **6. n8n** | Emisión de eventos con HMAC, **modelo `ApiKey` y rol `SERVICE`** (API key de servicio con permisos mínimos), idempotencia, los 6 workflows exportados y documentados | Los workflows corren contra el entorno local y los emails llegan a Mailpit |
| **7. Dashboard y reportes** | Métricas y gráficos, resumen semanal | Dashboard con datos del seed |
| **8. Cierre** | Seed de demo realista (ficticio: 3 clientes, unos 60 empleados, 3 meses de partes, documentos por vencer y vencidos), hardening, revisión de seguridad final, PWA, documentación completa, guía de despliegue | Alguien clona el repo, lo levanta con un comando y entiende el proyecto leyendo el README |

**MVP**: si hay que recortar, las fases 0 a 5 más los workflows 1 y 4 de n8n ya forman un proyecto completo y mostrable.

---

## 10.b Checklist final (revisalo punto por punto antes de dar el proyecto por terminado)

**Seguridad**
- [ ] Ningún endpoint sin validación Zod ni sin chequeo de rol y organización.
- [ ] Tests de aislamiento entre organizaciones y de permisos por rol pasando.
- [ ] Login, refresh, invitación, recuperación y PIN con rate limiting y tokens de un solo uso.
- [ ] Archivos verificados por magic bytes, en bucket privado y servidos con URL prefirmada.
- [ ] Sin secretos en el repo (gitleaks en verde) y `.env.example` completo.
- [ ] Logs sin datos sensibles; AuditLog cubriendo las acciones de la sección 5.
- [ ] Base de datos, storage S3 y n8n sin exposición pública en `docker-compose.prod.yml`.
- [ ] Backup y restore probados.

**Facilidad de uso**
- [ ] Un parte normal se carga en 4 toques o menos desde el celular.
- [ ] Texto ≥ 18 px, botones ≥ 56 px, ícono + texto, contraste AA o mejor.
- [ ] Borrador automático y mensaje claro sin conexión.
- [ ] Guía de instalación para Android e iPhone, primer uso guiado y botón "Necesito ayuda".
- [ ] Mensajes de error en lenguaje simple, diciendo qué hacer.
- [ ] Lighthouse ≥ 90 y axe sin errores críticos en la vista del supervisor.

**Documentación**
- [ ] README con quickstart que funciona desde cero en una máquina limpia.
- [ ] ADRs, seguridad, n8n, manual de usuario, guía rápida imprimible y guía de aprendizaje completos.

Si algún punto no se cumple, avisame qué falta y por qué, en lugar de marcarlo como hecho.

---

## 11. Fuera de alcance (por ahora)

Dejalo listado en el README como "Próximos pasos":
- Facturación electrónica con ARCA.
- Liquidación de sueldos.
- Modo offline completo de la PWA.
- WhatsApp Business API.
- Antivirus en archivos subidos.
- Portal con cuenta propia para los clientes.

---

**Empezá por la Fase 0.** Antes de escribir código, mostrame:
1. Tu plan para la fase 0.
2. Cualquier duda o ajuste que propongas a este documento.
