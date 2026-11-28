# ADR-002: La lógica de negocio vive en el backend; n8n orquesta

**Estado:** aceptada · **Fase:** 0

## Contexto

n8n permite armar flujos visuales con mucha lógica. Si calcula horas, montos o habilitaciones, esas reglas quedan escondidas en JSON de workflows: difíciles de testear, versionar y auditar.

## Decisión

Toda regla de negocio (habilitación de empleados, validación de horas, cálculo de certificaciones) vive en el **backend**, con tests. n8n solo **programa tareas, envía notificaciones, escala avisos e integra servicios externos**, siempre llamando a la API.

- Backend → n8n: eventos a webhooks firmados con HMAC-SHA256, con `eventId` para idempotencia.
- n8n → backend: cuenta de servicio (API key con rol `SERVICE` y permisos mínimos).

## Alternativas

- **Lógica en n8n**: más rápido de armar, pero sin tests y con reglas duplicadas o dispersas.
- **Sin n8n (cron y emails en el backend)**: más control, pero se pierde la visibilidad y la facilidad de modificar avisos sin desplegar código.

## Consecuencias

- Las reglas se prueban con Vitest y Supertest; los workflows quedan finos y reemplazables.
- Si n8n cae, el sistema sigue funcionando; solo se pausan los avisos.
- Hay que diseñar bien la API que consume n8n y su seguridad (Fase 6).
