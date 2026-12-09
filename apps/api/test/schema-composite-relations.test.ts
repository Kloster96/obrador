import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * Guard: every relation to an organization-owned model must be a composite FK that includes
 * organizationId, so the DATABASE guarantees a child row belongs to its parent's organization
 * (ADR-005). An organization-owned model is one with an `organizationId` field; `Organization`
 * itself is the root and has none. New tables follow `@@unique([id, organizationId])` on the
 * parent plus `fields: [x, organizationId], references: [id, organizationId]` on the child.
 * Also enforced: the child's organizationId is required (a NULL skips the check), it sits at the
 * same position in `fields` and `references`, every `@relation(...)` fits on one line (otherwise
 * the guard could not read it) and no implicit many-to-many touches an owned model (its hidden
 * join table has no organizationId: use an explicit join model).
 */

const SCHEMA = readFileSync(new URL('../prisma/schema.prisma', import.meta.url), 'utf8');

/**
 * Justified exceptions, as "Model.relationField". Keep empty unless a relation truly cannot carry
 * organizationId, and explain why next to the entry.
 */
const ALLOWED_EXCEPTIONS: string[] = [];

interface Violation {
  relation: string;
  reason: string;
}

interface Field {
  model: string;
  name: string;
  type: string;
  list: boolean;
  optional: boolean;
  /** Arguments of `@relation(...)` when the line has one that the parser could read. */
  relationArgs?: string;
}

interface ParsedSchema {
  fields: Field[];
  /** Models that carry an `organizationId` field (Organization, the root, has none). */
  owned: Set<string>;
  models: Set<string>;
  /** Lines with `@relation(` that the single-line regex cannot read (e.g. multi-line). */
  unparsed: { model: string; line: string }[];
}

const FIELD = /^(\w+)\s+(\w+)(\[\])?(\?)?(?=\s|$)/;
const RELATION = /^(\w+)\s+(\w+)(\[\]|\?)?\s+@relation\(([^)]*)\)/;

/** Minimal line-based reader of schema.prisma: models, their fields and their relation arguments. */
export function parseSchema(schema: string): ParsedSchema {
  const fields: Field[] = [];
  const unparsed: ParsedSchema['unparsed'] = [];
  const models = new Set<string>();
  for (const match of schema.matchAll(/^model\s+(\w+)\s*\{([\s\S]*?)^\}/gm)) {
    const model = match[1]!;
    models.add(model);
    const lines = match[2]!
      .split('\n')
      .map((line) => line.replace(/\/\/.*$/, '').trim())
      .filter(Boolean);
    for (const line of lines) {
      const field = FIELD.exec(line);
      const relation = RELATION.exec(line);
      if (line.includes('@relation(') && !relation) unparsed.push({ model, line });
      if (!field) continue;
      fields.push({
        model,
        name: field[1]!,
        type: field[2]!,
        list: field[3] === '[]',
        optional: field[4] === '?',
        ...(relation ? { relationArgs: relation[4]! } : {}),
      });
    }
  }
  const owned = new Set(fields.filter((f) => f.name === 'organizationId').map((f) => f.model));
  return { fields, owned, models, unparsed };
}

const listOf = (args: string, key: string): string[] =>
  (new RegExp(`${key}:\\s*\\[([^\\]]*)\\]`).exec(args)?.[1] ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

const relationName = (args: string | undefined): string =>
  (args && (/^\s*"([^"]*)"/.exec(args) ?? /name:\s*"([^"]*)"/.exec(args))?.[1]) || '';

export function findNonCompositeRelations(schema: string, allowed: string[] = []): Violation[] {
  const { fields, owned, models, unparsed } = parseSchema(schema);
  const violations: Violation[] = unparsed.map(({ model, line }) => ({
    relation: model,
    reason: `cannot parse "${line}": write each @relation(...) on one line`,
  }));

  for (const field of fields) {
    const name = `${field.model}.${field.name}`;
    if (!models.has(field.type) || allowed.includes(name)) continue;
    const involvesOwned = owned.has(field.type) || owned.has(field.model);

    // Implicit many-to-many: both sides are lists and neither has `fields`. Prisma then creates a
    // hidden join table without organizationId, which the composite FKs cannot protect.
    if (field.list) {
      const back = fields.find(
        (f) =>
          f.model === field.type &&
          f.type === field.model &&
          f.list &&
          relationName(f.relationArgs) === relationName(field.relationArgs),
      );
      if (back && involvesOwned) {
        violations.push({
          relation: name,
          reason: `implicit many-to-many with ${field.type}: use an explicit join model`,
        });
      }
      continue;
    }

    // Only the side that holds the foreign key (`fields:`) is checked; back sides have none.
    const fkFields = listOf(field.relationArgs ?? '', 'fields');
    if (fkFields.length === 0 || !owned.has(field.type)) continue;
    const references = listOf(field.relationArgs ?? '', 'references');
    const at = fkFields.indexOf('organizationId');
    const reason = (text: string) => violations.push({ relation: name, reason: text });
    if (at === -1 || !references.includes('organizationId')) {
      reason(`relation to ${field.type} must include organizationId in fields and references`);
    } else if (references.indexOf('organizationId') !== at) {
      reason(`organizationId must be at the same position in fields and references`);
    } else if (
      fields.find((f) => f.model === field.model && f.name === 'organizationId')?.optional !== false
    ) {
      reason(`${field.model}.organizationId must be required (NULL skips the composite check)`);
    }
  }
  return violations;
}

/** Allowlist entries that do not name a relation field ("Model.field" to another model). */
export function findStaleExceptions(schema: string, allowed: string[]): string[] {
  const { fields, models } = parseSchema(schema);
  const relations = new Set(
    fields.filter((f) => models.has(f.type)).map((f) => `${f.model}.${f.name}`),
  );
  return allowed.filter((entry) => !relations.has(entry));
}

describe('schema guard: relations to organization-owned models are composite', () => {
  it('the real schema has no relation to an owned model without organizationId', () => {
    expect(findNonCompositeRelations(SCHEMA, ALLOWED_EXCEPTIONS)).toEqual([]);
  });

  it('every allowlisted exception still names an existing relation (no stale entries)', () => {
    expect(findStaleExceptions(SCHEMA, ALLOWED_EXCEPTIONS)).toEqual([]);
  });

  it('flags a single-column relation to an owned model', () => {
    const schema = `
model Org {
  id String @id
}
model Parent {
  id             String @id
  organizationId String
  @@unique([id, organizationId])
}
model Child {
  id             String @id
  organizationId String
  parentId       String
  parent         Parent @relation(fields: [parentId], references: [id])
}`;
    expect(findNonCompositeRelations(schema).map((v) => v.relation)).toEqual(['Child.parent']);
  });

  it('accepts composite relations, relations to the root and honors the allowlist', () => {
    const schema = `
model Org {
  id String @id
}
model Parent {
  id             String @id
  organizationId String
  org            Org    @relation(fields: [organizationId], references: [id])
}
model Child {
  id             String @id
  organizationId String
  parentId       String
  parent         Parent @relation(fields: [parentId, organizationId], references: [id, organizationId])
}
model Loose {
  id             String @id
  organizationId String
  parentId       String
  parent         Parent @relation(fields: [parentId], references: [id])
}`;
    expect(findNonCompositeRelations(schema).map((v) => v.relation)).toEqual(['Loose.parent']);
    expect(findNonCompositeRelations(schema, ['Loose.parent'])).toEqual([]);
  });

  const PARENT = `
model Parent {
  id             String  @id
  organizationId String
  children       Child[]
  @@unique([id, organizationId])
}`;

  it('flags a child whose organizationId is optional (MATCH SIMPLE would skip the check)', () => {
    const schema = `${PARENT}
model Child {
  id             String  @id
  organizationId String?
  parentId       String
  parent         Parent  @relation(fields: [parentId, organizationId], references: [id, organizationId])
}`;
    expect(findNonCompositeRelations(schema)).toEqual([
      { relation: 'Child.parent', reason: expect.stringMatching(/required/) },
    ]);
  });

  it('flags organizationId at different positions in fields and references', () => {
    const schema = `${PARENT}
model Child {
  id             String @id
  organizationId String
  parentId       String
  parent         Parent @relation(fields: [organizationId, parentId], references: [id, organizationId])
}`;
    expect(findNonCompositeRelations(schema)).toEqual([
      { relation: 'Child.parent', reason: expect.stringMatching(/same position/) },
    ]);
  });

  it('flags a relation the parser cannot read (multi-line @relation)', () => {
    const schema = `${PARENT}
model Child {
  id             String @id
  organizationId String
  parentId       String
  parent         Parent @relation(fields: [parentId],
    references: [id])
}`;
    expect(findNonCompositeRelations(schema)).toEqual([
      { relation: 'Child', reason: expect.stringMatching(/cannot parse/) },
    ]);
  });

  it('flags an implicit many-to-many involving an organization-owned model', () => {
    const schema = `${PARENT}
model Child {
  id             String @id
  organizationId String
  parentId       String
  parent         Parent @relation(fields: [parentId, organizationId], references: [id, organizationId])
}
model Tag {
  id             String   @id
  organizationId String
  posts          Post[]
}
model Post {
  id             String   @id
  organizationId String
  tags           Tag[]
}`;
    expect(findNonCompositeRelations(schema).map((v) => v.relation)).toEqual([
      'Tag.posts',
      'Post.tags',
    ]);
  });

  it('accepts the back side of a named relation and an explicit join model', () => {
    const schema = `${PARENT}
model Child {
  id             String @id
  organizationId String
  parentId       String
  parent         Parent  @relation("Owner", fields: [parentId, organizationId], references: [id, organizationId])
  links          Link[]
}
model Link {
  id             String @id
  organizationId String
  childId        String
  child          Child  @relation(fields: [childId, organizationId], references: [id, organizationId])
}`.replace('children       Child[]', 'children       Child[] @relation("Owner")');
    expect(findNonCompositeRelations(schema)).toEqual([]);
  });

  it('reports allowlist entries that do not name a parsed Model.field relation', () => {
    const schema = `${PARENT}
model Child {
  id             String @id
  organizationId String
  parentId       String
  parent         Parent @relation(fields: [parentId, organizationId], references: [id, organizationId])
}`;
    // "Parent.parent" would pass a substring check ("parent" appears in the schema).
    expect(findStaleExceptions(schema, ['Child.parent', 'Parent.parent', 'Child.id'])).toEqual([
      'Parent.parent',
      'Child.id',
    ]);
  });
});
