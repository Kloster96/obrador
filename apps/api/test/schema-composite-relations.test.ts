import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * Guard: every relation to an organization-owned model must be a composite FK that includes
 * organizationId, so the DATABASE guarantees a child row belongs to its parent's organization
 * (ADR-005). An organization-owned model is one with an `organizationId` field; `Organization`
 * itself is the root and has none. New tables follow `@@unique([id, organizationId])` on the
 * parent plus `fields: [x, organizationId], references: [id, organizationId]` on the child.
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

export function findNonCompositeRelations(schema: string, allowed: string[] = []): Violation[] {
  const models = new Map<string, string[]>();
  for (const match of schema.matchAll(/^model\s+(\w+)\s*\{([\s\S]*?)^\}/gm)) {
    const lines = match[2]!
      .split('\n')
      .map((line) => line.replace(/\/\/.*$/, '').trim())
      .filter(Boolean);
    models.set(match[1]!, lines);
  }
  const owned = new Set(
    [...models]
      .filter(([, lines]) => lines.some((l) => /^organizationId\s/.test(l)))
      .map(([n]) => n),
  );

  const violations: Violation[] = [];
  for (const [model, lines] of models) {
    for (const line of lines) {
      const relation = /^(\w+)\s+(\w+)\??\s+@relation\(([^)]*)\)/.exec(line);
      if (!relation) continue;
      const [, field, target, args] = relation;
      const name = `${model}.${field}`;
      if (!owned.has(target!) || allowed.includes(name)) continue;
      const fields = /fields:\s*\[([^\]]*)\]/.exec(args!)?.[1] ?? '';
      const references = /references:\s*\[([^\]]*)\]/.exec(args!)?.[1] ?? '';
      const has = (list: string) =>
        list
          .split(',')
          .map((s) => s.trim())
          .includes('organizationId');
      if (!has(fields) || !has(references)) {
        violations.push({
          relation: name,
          reason: `relation to ${target} must include organizationId in fields and references`,
        });
      }
    }
  }
  return violations;
}

describe('schema guard: relations to organization-owned models are composite', () => {
  it('the real schema has no relation to an owned model without organizationId', () => {
    expect(findNonCompositeRelations(SCHEMA, ALLOWED_EXCEPTIONS)).toEqual([]);
  });

  it('every allowlisted exception still names an existing relation (no stale entries)', () => {
    for (const name of ALLOWED_EXCEPTIONS) expect(SCHEMA).toContain(name.split('.')[1]);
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
});
