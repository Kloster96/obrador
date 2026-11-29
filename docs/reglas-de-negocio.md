# Reglas de negocio

> Se completa desde la Fase 1 en adelante. Las reglas de referencia están en la sección 4 de `docs/PROMPT_OBRADOR.md`.

## Supuestos a validar

Cuando una regla es ambigua se anota acá con la opción elegida y el motivo. Todo lo de esta tabla se puede cambiar; confirmalo con el cliente.

| #   | Fase | Supuesto                                                                                                                                                                     | Estado    |
| --- | ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- |
| 1   | 1    | **Bloqueo de login:** 5 intentos fallidos seguidos bloquean el email 15 minutos. La recuperación de contraseña sigue funcionando y un ADMIN puede desbloquear.               | A validar |
| 2   | 1    | **Inactividad:** las sesiones de ADMIN y HSE (PC compartida de oficina) mueren tras 8 h sin uso. SUPERVISOR y VIEWER (teléfono en obra) no tienen límite de inactividad.     | A validar |
| 3   | 1    | **Invitación:** el enlace para activar la cuenta vale 72 horas y se usa una sola vez.                                                                                        | A validar |
| 4   | 1    | **Recuperación de contraseña:** el enlace vale 30 minutos y se usa una sola vez.                                                                                             | A validar |
| 5   | 1    | **Refresh:** la sesión dura 30 días y se renueva en cada uso (deslizante).                                                                                                   | A validar |
| 6   | 1    | **Gracia de refresh:** un token recién renovado se acepta una vez más durante 30 segundos (pestañas simultáneas).                                                            | A validar |
| 7   | 1    | **Política de contraseñas:** mínimo 10 y máximo 128 caracteres, sin reglas de composición; se rechazan las comunes y las iguales a la parte local del email.                 | A validar |
| 8   | 1    | **Vida de los tokens:** access token 15 minutos; sigue válido hasta ese plazo después de cerrar sesión (los cambios de rol y las bajas rigen de inmediato).                  | A validar |
| 9   | 1    | **Usuarios:** no se borran, se desactivan. Cada organización conserva siempre al menos un ADMIN activo. No hay registro público: los usuarios los invita un ADMIN.           | A validar |
| 10  | 1    | **Retención:** la auditoría se conserva mientras dure el contrato más el plazo legal aplicable (a definir); los pedidos de eliminación se resuelven anonimizando al usuario. | A validar |
