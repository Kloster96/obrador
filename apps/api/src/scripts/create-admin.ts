import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { buildInviteLink } from '../accounts/links.js';
import { INVITE_TTL_MS } from '../accounts/user-tokens.js';
import { generateToken, hashToken } from '../auth/tokens.js';
import { EnvValidationError, loadEnv } from '../config/env.js';
import { createPrismaClient, type PrismaClient } from '../db/client.js';

/**
 * Bootstrap CLI: creates the first organization and its first ADMIN (no password) plus an
 * invitation token, and prints the invitation link ONCE to stdout. The raw token is never
 * stored (only its SHA-256) and never logged. This file uses the UNSCOPED client on purpose
 * (listed in test/unscoped-client-guard.test.ts): there is no organization yet.
 *
 *   npm run create-admin -w @obrador/api -- --org-name "..." --cuit 30-00000000-0 \
 *     --email admin@example.com --first-name Ana --last-name Perez
 */

const inputSchema = z.object({
  orgName: z.string().trim().min(2).max(200),
  cuit: z
    .string()
    .trim()
    .regex(/^\d{2}-?\d{8}-?\d$/, 'must look like 30-12345678-9'),
  email: z.string().trim().toLowerCase().pipe(z.email().max(254)),
  firstName: z.string().trim().min(1).max(100),
  lastName: z.string().trim().min(1).max(100),
});

export type CreateAdminInput = z.infer<typeof inputSchema>;

const FLAGS = {
  'org-name': 'orgName',
  cuit: 'cuit',
  email: 'email',
  'first-name': 'firstName',
  'last-name': 'lastName',
} as const;

/** Parses and validates the CLI flags; throws a readable Error naming the offending flag. */
export function parseCreateAdminArgs(argv: string[]): CreateAdminInput {
  const { values } = parseArgs({
    args: argv,
    options: Object.fromEntries(Object.keys(FLAGS).map((flag) => [flag, { type: 'string' }])),
    strict: true,
  });
  const raw = Object.fromEntries(
    Object.entries(FLAGS).map(([flag, key]) => [key, values[flag as keyof typeof FLAGS]]),
  );
  const parsed = inputSchema.safeParse(raw);
  if (parsed.success) return parsed.data;

  const flagOf = (key: string) => Object.entries(FLAGS).find(([, k]) => k === key)?.[0] ?? key;
  const problems = parsed.error.issues.map((issue) => {
    const flag = flagOf(String(issue.path[0]));
    return raw[String(issue.path[0])] === undefined
      ? `--${flag} is required`
      : `--${flag}: ${issue.message}`;
  });
  throw new Error(problems.join('\n'));
}

export interface CreateAdminResult {
  link: string;
  organizationId: string;
  userId: string;
  organizationCreated: boolean;
}

/** Testable core. Throws when the email already exists (in any organization). */
export async function createAdmin(
  prisma: PrismaClient,
  input: CreateAdminInput,
  options: { webBaseUrl: string },
): Promise<CreateAdminResult> {
  const email = input.email.toLowerCase();
  if (await prisma.user.findUnique({ where: { email } })) {
    throw new Error('Ya existe un usuario con ese email: no se creó nada.');
  }

  const token = generateToken();
  const result = await prisma.$transaction(async (tx) => {
    const existing = await tx.organization.findFirst({ where: { taxId: input.cuit } });
    const organization =
      existing ??
      (await tx.organization.create({ data: { legalName: input.orgName, taxId: input.cuit } }));
    const user = await tx.user.create({
      data: {
        organizationId: organization.id,
        email,
        firstName: input.firstName,
        lastName: input.lastName,
        role: 'ADMIN',
      },
    });
    await tx.userToken.create({
      data: {
        organizationId: organization.id,
        userId: user.id,
        type: 'INVITE',
        tokenHash: hashToken(token),
        expiresAt: new Date(Date.now() + INVITE_TTL_MS),
      },
    });
    return { organizationId: organization.id, userId: user.id, organizationCreated: !existing };
  });

  return { ...result, link: buildInviteLink(options.webBaseUrl, token) };
}

async function main(): Promise<void> {
  let input: CreateAdminInput;
  try {
    input = parseCreateAdminArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    console.error(
      'Uso: npm run create-admin -w @obrador/api -- --org-name "..." --cuit 30-00000000-0 --email a@b.com --first-name Ana --last-name Perez',
    );
    process.exit(1);
  }

  let env;
  try {
    env = loadEnv();
  } catch (err) {
    console.error(err instanceof EnvValidationError ? err.message : err);
    process.exit(1);
  }

  const prisma = createPrismaClient(env.DATABASE_URL);
  try {
    const result = await createAdmin(prisma, input, { webBaseUrl: env.WEB_BASE_URL });
    console.log(
      `${result.organizationCreated ? 'Organización creada' : 'Organización existente reutilizada'}. ADMIN creado: ${input.email.toLowerCase()}`,
    );
    console.log('Enlace de invitación (válido 72 h, un solo uso; no se vuelve a mostrar):');
    console.log(result.link);
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  } finally {
    await prisma.$disconnect();
  }
}

// Run only when executed directly (tests import createAdmin without side effects).
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  void main();
}
