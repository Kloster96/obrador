# ADR-001: PostgreSQL en lugar de MongoDB

**Estado:** aceptada · **Fase:** 0

## Contexto

Los datos de Obrador son fuertemente relacionales: empleados ↔ documentos ↔ clientes ↔ órdenes de trabajo ↔ partes ↔ certificaciones. Hay montos y horas que exigen consistencia, y la generación de una certificación debe ser atómica (se crea la certificación y los partes pasan a `CERTIFIED`, o no pasa nada). n8n también usa PostgreSQL.

## Decisión

Usamos **PostgreSQL** (con Prisma desde la Fase 1) para la aplicación.

## Alternativas

- **MongoDB**: es lo que Luciano ya conoce (MERN) y es flexible, pero las relaciones y los joins quedan a cargo de la aplicación, y las transacciones multi-documento son más incómodas.
- **MySQL/MariaDB**: viable, pero sin ventajas frente a PostgreSQL acá, y n8n ya trae soporte para PostgreSQL.

## Consecuencias

- Integridad referencial y tipos exactos (`Decimal` para montos y horas, `date` para fechas de negocio).
- Transacciones simples para operaciones críticas.
- Esquema rígido: cambiar el modelo exige migraciones (aceptable, y queda versionado).
- Menos flexibilidad para datos sin forma fija; no se espera necesitarla.
- Una sola tecnología de base de datos para la app y n8n (dos instancias separadas).
