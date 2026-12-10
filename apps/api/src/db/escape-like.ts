/**
 * Escapes the LIKE wildcards (`%`, `_`) and the escape character itself (`\`) so a user value is
 * matched literally. Needed because Prisma turns `contains` and `equals` with
 * `mode: 'insensitive'` into LIKE / ILIKE on PostgreSQL without escaping them (backslash is
 * PostgreSQL's default LIKE escape character).
 */
export const escapeLike = (value: string): string =>
  value.replace(/[\\%_]/g, (char) => `\\${char}`);
