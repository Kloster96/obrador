import type { PrismaClient } from './client.js';

/**
 * Logical multi-tenancy: returns a Prisma client that can only see and write rows of ONE organization.
 * Business code receives this client from the request context and never the unscoped one.
 *
 * Covered operations
 *  - Reads with a free-form where (findFirst, findFirstOrThrow, findMany, count, aggregate, groupBy)
 *    and bulk writes (updateMany, updateManyAndReturn, deleteMany): `where` becomes
 *    `AND: [original, { organizationId }]`, so an `OR` or an explicit organizationId cannot widen it.
 *  - Unique-key operations (findUnique, findUniqueOrThrow, update, delete, upsert): `organizationId`
 *    is added to the unique where (it overrides any value the caller passed). A row of another
 *    organization is "not found": reads return null, update/delete reject with P2025.
 *  - create, createMany, createManyAndReturn, upsert.create: `organizationId` is forced.
 *  - update, updateMany, upsert.update: `organizationId` is stripped from `data`
 *    (a row cannot be moved to another organization).
 *  - The Organization model is filtered by `id = organizationId` and cannot be created.
 *
 * Rejected (fail closed: they throw instead of running unscoped)
 *  - Relation traversal in READ args, on every operation: `include` (any value other than
 *    undefined), a `select` that selects a relation field (or `_count`, which counts relations), a
 *    `where` that filters through a relation field (also inside AND / OR / NOT, in any depth) and
 *    an `orderBy` that sorts through a relation. They would reach other models without the
 *    organization filter. Scalar select, where and orderBy stay allowed. Query each model with its
 *    own call. Which fields are relations comes from Prisma's runtime data model, not from a list.
 *  - Raw queries ($queryRaw, $executeRaw and the Unsafe variants) cannot be scoped: they throw.
 *    Raw SQL is forbidden in business code.
 *  - Nested relation writes (connect, create, deleteMany... inside `data`) throw, because they
 *    would reach other models without the injection. Write each model with its own call.
 *  - Operations this extension does not know.
 *
 * NOT covered by this extension (covered elsewhere)
 *  - That a child row belongs to the same organization as its parent: the database enforces it with
 *    composite foreign keys (`[x, organizationId]` -> `[id, organizationId]`), see ADR-005 and
 *    test/schema-composite-relations.test.ts.
 *  - Interactive transactions ($transaction(async tx => ...)) keep the same scope inside `tx`, but
 *    business code must not open them: the only allowed one is the per-user session lock in
 *    auth/session-lock.ts (enforced by test/auth/session-serialization.test.ts).
 */

const RAW_OPERATIONS = [
  '$queryRaw',
  '$executeRaw',
  '$queryRawUnsafe',
  '$executeRawUnsafe',
] as const;

const NESTED_WRITE_KEYS = new Set([
  'create',
  'createMany',
  'connect',
  'connectOrCreate',
  'disconnect',
  'set',
  'update',
  'updateMany',
  'upsert',
  'delete',
  'deleteMany',
]);

type Data = Record<string, unknown>;

interface RuntimeDataModel {
  models: Record<string, { fields: { name: string; kind: string }[] }>;
}

/**
 * Relation field names per model, read from Prisma's runtime data model (kind "object"). Unknown
 * models throw: the scoped client never guesses.
 */
function relationFieldsReader(prisma: PrismaClient) {
  const runtime = (prisma as unknown as { _runtimeDataModel?: RuntimeDataModel })._runtimeDataModel;
  const cache = new Map<string, ReadonlySet<string>>();
  return (model: string): ReadonlySet<string> => {
    const cached = cache.get(model);
    if (cached) return cached;
    const fields = runtime?.models[model]?.fields;
    if (!fields) throw new Error(`Unknown model "${model}": cannot scope it.`);
    const relations = new Set(fields.filter((f) => f.kind === 'object').map((f) => f.name));
    cache.set(model, relations);
    return relations;
  };
}

const LOGICAL_OPERATORS = ['AND', 'OR', 'NOT'] as const;

/** Throws when `where` filters through a relation field, at any depth of AND / OR / NOT. */
function assertNoRelationFilter(model: string, where: unknown, relations: ReadonlySet<string>) {
  if (where === null || typeof where !== 'object') return;
  for (const clause of [where].flat() as Data[]) {
    for (const [field, value] of Object.entries(clause)) {
      if ((LOGICAL_OPERATORS as readonly string[]).includes(field)) {
        assertNoRelationFilter(model, value, relations);
      } else if (relations.has(field)) {
        throw new Error(
          `Filtering "${model}" through the relation "${field}" is not allowed on the scoped client.`,
        );
      }
    }
  }
}

/** Throws on `include`, relation `select` (or `_count`), relation `where` and relation `orderBy`. */
function assertNoRelationTraversal(model: string, args: Data, relations: ReadonlySet<string>) {
  if (args.include !== undefined) {
    throw new Error(`"include" on "${model}" is not allowed on the scoped client (relation).`);
  }
  if (args.select && typeof args.select === 'object') {
    for (const [field, value] of Object.entries(args.select as Data)) {
      if (value && (relations.has(field) || field === '_count')) {
        throw new Error(
          `Selecting the relation "${model}.${field}" is not allowed on the scoped client.`,
        );
      }
    }
  }
  assertNoRelationFilter(model, args.where, relations);
  if (args.orderBy && typeof args.orderBy === 'object') {
    for (const entry of [args.orderBy].flat() as Data[]) {
      for (const field of Object.keys(entry)) {
        if (relations.has(field)) {
          throw new Error(
            `Ordering "${model}" through the relation "${field}" is not allowed on the scoped client.`,
          );
        }
      }
    }
  }
}

function assertNoNestedWrites(model: string, data: Data, relations: ReadonlySet<string>): void {
  for (const [field, value] of Object.entries(data)) {
    if (!relations.has(field)) continue;
    if (
      value &&
      typeof value === 'object' &&
      Object.keys(value).some((k) => NESTED_WRITE_KEYS.has(k))
    ) {
      throw new Error(`Nested writes on "${model}.${field}" are not allowed on the scoped client.`);
    }
  }
}

/** Removes anything that could point a row at another organization. */
function stripOrganization(data: Data): Data {
  const { organizationId: _organizationId, organization: _organization, ...rest } = data;
  void _organizationId;
  void _organization;
  return rest;
}

export function scopedPrisma(prisma: PrismaClient, organizationId: string) {
  if (typeof organizationId !== 'string' || organizationId.length === 0) {
    throw new Error('scopedPrisma requires a non-empty organizationId.');
  }

  const relationsOf = relationFieldsReader(prisma);

  const scopeKey = (model: string): Data =>
    model === 'Organization' ? { id: organizationId } : { organizationId };

  const forCreate = (model: string, data: Data): Data => {
    if (model === 'Organization') {
      throw new Error('The scoped client cannot create an Organization.');
    }
    assertNoNestedWrites(model, data, relationsOf(model));
    return { ...stripOrganization(data), organizationId };
  };

  const forUpdate = (model: string, data: Data): Data => {
    assertNoNestedWrites(model, data, relationsOf(model));
    return stripOrganization(data);
  };

  const rejectRaw = () => {
    throw new Error('Raw queries are not allowed on the scoped client (they cannot be scoped).');
  };

  return prisma.$extends({
    name: 'organization-scope',
    query: {
      $allModels: {
        async $allOperations({ model, operation, args, query: rawQuery }) {
          // The extension builds the args dynamically, so the strongly typed query is widened here.
          const query = rawQuery as (args: unknown) => Promise<unknown>;
          const a = (args ?? {}) as Data;
          assertNoRelationTraversal(model, a, relationsOf(model));
          const key = scopeKey(model);
          const where = { AND: [(a.where as Data | undefined) ?? {}, key] };
          const callerWhere = (a.where as Data | undefined) ?? {};
          const callerAnd = callerWhere.AND === undefined ? [] : [callerWhere.AND].flat();
          // The scope goes into AND, so it can neither be overridden nor widened by the caller.
          const uniqueWhere = { ...callerWhere, AND: [...callerAnd, key] };

          switch (operation) {
            case 'findFirst':
            case 'findFirstOrThrow':
            case 'findMany':
            case 'count':
            case 'aggregate':
            case 'groupBy':
            case 'deleteMany':
              return query({ ...a, where });
            case 'updateMany':
            case 'updateManyAndReturn':
              return query({ ...a, where, data: forUpdate(model, a.data as Data) });
            case 'findUnique':
            case 'findUniqueOrThrow':
            case 'delete':
              return query({ ...a, where: uniqueWhere });
            case 'update':
              return query({ ...a, where: uniqueWhere, data: forUpdate(model, a.data as Data) });
            case 'upsert':
              return query({
                ...a,
                where: uniqueWhere,
                create: forCreate(model, a.create as Data),
                update: forUpdate(model, a.update as Data),
              });
            case 'create':
              return query({ ...a, data: forCreate(model, a.data as Data) });
            case 'createMany':
            case 'createManyAndReturn': {
              const rows = Array.isArray(a.data) ? (a.data as Data[]) : [a.data as Data];
              return query({ ...a, data: rows.map((row) => forCreate(model, row)) });
            }
            default:
              // Fail closed: an operation this extension does not know is never executed unscoped.
              throw new Error(`Operation "${operation}" is not supported on the scoped client.`);
          }
        },
      },
      ...Object.fromEntries(RAW_OPERATIONS.map((op) => [op, rejectRaw])),
    },
  });
}

export type ScopedPrisma = ReturnType<typeof scopedPrisma>;
