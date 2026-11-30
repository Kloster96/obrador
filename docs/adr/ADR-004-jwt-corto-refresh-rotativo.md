# ADR-004: JWT corto + refresh rotativo con detección de reuso, argon2id y bloqueo por HMAC

**Estado:** aceptada · **Fase:** 1

## Contexto

El frontend es una SPA (PWA) que habla con la API por HTTP. Necesitamos sesiones que sirvan en una PC compartida de oficina y en el teléfono de un supervisor en obra, que se puedan revocar y que un robo de credenciales dure lo menos posible. Además hay que frenar la adivinación de contraseñas sin revelar qué emails existen.

## Decisión

| Tema               | Decisión                                                                                                                                                                                                                                              |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Access token       | JWT HS256 de **15 min** (`sub`, `org`, `role`, `sid`), en la memoria del frontend y en el header `Authorization`. Nunca en `localStorage`.                                                                                                            |
| Refresh token      | 32 bytes aleatorios, guardado como **SHA-256**, en cookie `httpOnly`, `SameSite=Strict`, `Path=/api/auth`, `Secure` en producción. **Se rota en cada uso.** Es un valor opaco (no un JWT), así que no existe un secreto de firma para refresh tokens. |
| Detección de reuso | Si llega un refresh ya rotado, se revoca **toda la familia** (la sesión) y se audita `AUTH_REFRESH_REUSE_DETECTED`.                                                                                                                                   |
| Período de gracia  | Un token recién rotado se acepta **una vez** durante **30 s** para refresh **concurrentes con la misma cookie** (varias pestañas): devuelve solo un access token, sin cookie nueva. **No cubre una respuesta perdida** (ver abajo).                   |
| Concurrencia       | La rotación y toda revocación (logout, cambio/recupero de contraseña, baja, revocación de sesiones, detección de reuso) se **serializan por usuario**: cada una escribe primero la fila del usuario dentro de una transacción (bloqueo de fila).      |
| CSRF               | `SameSite=Strict` + header obligatorio `X-Requested-With: obrador` en refresh y logout.                                                                                                                                                               |
| Vida de la sesión  | Refresh de 30 días deslizantes; ADMIN y HSE mueren tras 8 h sin actividad.                                                                                                                                                                            |
| Contraseñas        | **argon2id** (19 MiB, 2 pasadas, 1 hilo en producción), política de largo sin reglas de composición y lista de contraseñas comunes.                                                                                                                   |
| Bloqueo de login   | Clave `HMAC-SHA256(LOGIN_THROTTLE_SECRET, email normalizado)`; 5 fallos, 15 min; `423` idéntico para emails existentes e inexistentes.                                                                                                                |
| Rol del usuario    | `requireAuth` recarga al usuario en cada request: el rol y la baja se aplican ya, aunque el token siga vigente.                                                                                                                                       |

## Alternativas

| Alternativa                                    | Por qué no                                                                                                                               |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Sesión en servidor con cookie de sesión        | Revocación inmediata y simple, pero exige estado compartido y el access token ya queda atado a una cookie (CSRF en todos los endpoints). |
| JWT largo (días) sin refresh                   | Un token robado sirve días y no se puede revocar.                                                                                        |
| Guardar el JWT en `localStorage`               | Cualquier XSS lo lee. En memoria se pierde al recargar, pero el refresh en cookie `httpOnly` lo recupera.                                |
| Refresh sin rotación                           | Un token robado sirve 30 días sin que nadie se entere. Con rotación, el reuso delata el robo.                                            |
| bcrypt o PBKDF2                                | Funcionan, pero argon2id es memory-hard (cuesta memoria a un atacante con GPU) y es la recomendación actual de OWASP.                    |
| Bloqueo por IP                                 | No frena ataques distribuidos y castiga NATs compartidos.                                                                                |
| Bloqueo guardando el email en claro por cuenta | Revela qué cuentas existen y guarda datos de más; el HMAC no se puede revertir sin el secreto.                                           |
| Lista de revocación de access tokens           | Vuelve a introducir estado en cada request; el token de 15 min acota el daño.                                                            |

## Consecuencias

**A favor**

- Un access token robado vale 15 min; un refresh robado se detecta al primer reuso.
- Desactivar a alguien o cambiarle el rol funciona al instante.
- El bloqueo no distingue cuentas existentes de inexistentes.

**En contra / límites** (detalle y mitigaciones en [`docs/seguridad.md`](../seguridad.md#trade-offs-y-límites-conocidos))

- El access token sigue válido hasta 15 min después de cerrar sesión o revocarla.
- Quien sepa un email puede bloquear esa cuenta a propósito (mitiga: recuperación habilitada, desbloqueo de ADMIN, rate limit por IP).
- La gracia de 30 s permite **un** uso extra de un refresh recién rotado (solo access token). El frontend debe serializar los refresh entre pestañas (Fase 4).
- **La gracia no cubre una respuesta perdida.** Si el servidor confirma la rotación pero la respuesta no llega al navegador (red móvil inestable, o el `503 REQUEST_TIMEOUT` disparado después de escribir en la base), el cliente conserva el token viejo. Un reintento dentro de los 30 s recibe gracia (solo access token, cookie intacta); unos 15 min después el siguiente refresh presenta ese mismo token fuera de la gracia, se interpreta como reuso, se revoca la familia, la persona queda deslogueada y se escribe una alarma falsa `AUTH_REFRESH_REUSE_DETECTED`. Se acepta por ahora; las opciones para resolverlo se deciden en la Fase 4 ([checklist](../checklist-pendientes.md)).
- Serializar rotación y revocación por usuario cuesta **una** escritura por rotación sobre la fila del usuario (el bloqueo toca `User.updatedAt`), además de las escrituras de `RefreshToken` (marcar el token viejo e insertar el sucesor), y atiende de a uno los refresh de un mismo usuario. Sin eso, una revocación que cae entre la marca del token viejo y el inserto del sucesor deja al sucesor vivo 30 días ([trade-off l](../seguridad.md#l-rotación-y-revocación-serializadas-por-usuario)).
- La auditoría que se escribe después de confirmar la transacción con bloqueo (reuso detectado, gracia usada, logout, cambio de contraseña) es **best-effort**: si esa escritura falla, el error se registra en el log (sin datos del evento ni tokens) y se descarta, y la respuesta es la misma que sin el fallo. Consecuencia: en ese caso **falta esa fila de auditoría**. Se eligió así porque convertir en `500` un cambio ya confirmado es peor: por ejemplo, tras una gracia confirmada el reintento del cliente se tomaría como reuso y mataría la sesión.
- `LOGIN_THROTTLE_SECRET` es un secreto obligatorio; si se rota, los contadores vigentes se pierden (aceptable).
- argon2id consume ~19 MiB por verificación: el rate limit de login protege de usarlo como vector de DoS.
