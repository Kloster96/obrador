import { defineConfig } from 'prisma/config';

// Prisma 7 does not read .env by itself. The npm scripts load it with
// `node --env-file-if-exists=../../.env`, so DATABASE_URL comes from the process environment.
// `generate` does not connect, so a placeholder keeps it working when the variable is absent.
export default defineConfig({
  schema: 'prisma/schema.prisma',
  datasource: {
    url:
      process.env.DATABASE_URL ?? 'postgresql://placeholder:placeholder@localhost:5432/placeholder',
  },
});
