import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { normalizeCuit, normalizeCuitShape } from '@obrador/shared';
import { z } from 'zod';
import { buildInviteLink } from '../accounts/links.js';
import { INVITE_TTL_MS } from '../accounts/user-tokens.js';
import { generateToken, hashToken } from '../auth/tokens.js';
import { EnvValidationError, loadEnv } from '../config/env.js';
import { createPrismaClient, type PrismaClient } from '../db/client.js';
import { isPrismaError, prismaErrorForLog } from '../db/prisma-error-log.js';

/**
 * Bootstrap CLI: creates the first organization and its first ADMIN (no password) plus an
 * invitation token, and prints the invitation link ONCE to stdout. The raw token is never
 * stored (only its SHA-256) and never logged. This file uses the UNSCOPED client on purpose
 * (listed in test/unscoped-client-guard.test.ts): there is no organization yet.
 *
 *   npm run create-admin -w @obrador/api -- --org-name "..." --cuit 30-12345678-1 \
 *     --email admin@example.com --first-name Ana --last-name Perez
 */

const inputSchema = z.object({
  orgName: z.string().trim().min(2).max(200),
  // Both 30-12345678-1 and 30123456781 are accepted; the canonical (dashed) form is what is stored.
  // Only the SHAPE is checked here: the check digit is enforced by createAdmin, because an
  // organization stored before the digit rule must still be reachable (see createAdmin).
  cuit: z.string().transform((value, ctx) => {
    const cuit = normalizeCuitShape(value);
    if (cuit === null) {
      ctx.addIssue({
        code: 'custom',
        message: 'must be a valid CUIT (e.g. 30-12345678-1 or 30123456781)',
      });
      return z.NEVER;
    }
    return cuit;
  }),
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

/**
 * Testable core. Throws when the email already exists (in any organization). Organization.taxId
 * is unique and stored canonical, so the organization is found-or-created with an atomic
 * INSERT ... ON CONFLICT DO NOTHING plus a re-find: concurrent runs for the same CUIT, in any
 * spelling, end with a single organization, and a failure later in the transaction rolls the
 * organization back too.
 */
export async function createAdmin(
  prisma: PrismaClient,
  input: CreateAdminInput,
  options: { webBaseUrl: string },
): Promise<CreateAdminResult> {
  const email = input.email.toLowerCase();
  const cuit = normalizeCuitShape(input.cuit);
  if (cuit === null) throw new Error('El CUIT no es válido: no se creó nada.');
  if (await prisma.user.findUnique({ where: { email } })) {
    throw new Error('Ya existe un usuario con ese email: no se creó nada.');
  }

  // The check digit is required only to CREATE an organization. If one already exists with this
  // exact canonical taxId, the ADMIN is added to it even when its stored CUIT predates the digit
  // rule: it is the recovery path for an organization whose ADMINs are all locked out.
  const existing = await prisma.organization.findUnique({ where: { taxId: cuit } });
  if (!existing && normalizeCuit(cuit) === null) {
    throw new Error('El CUIT no es válido (dígito verificador): no se creó nada.');
  }

  const token = generateToken();
  const result = await prisma.$transaction(async (tx) => {
    // INSERT ... ON CONFLICT DO NOTHING (never a unique violation, which would abort the
    // transaction), then read the winner back: it is committed by the time this statement ends.
    const inserted = await tx.organization.createMany({
      data: [{ legalName: input.orgName, taxId: cuit }],
      skipDuplicates: true,
    });
    const organization = await tx.organization.findUniqueOrThrow({ where: { taxId: cuit } });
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
    return {
      organizationId: organization.id,
      userId: user.id,
      organizationCreated: inserted.count === 1,
    };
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
      'Uso: npm run create-admin -w @obrador/api -- --org-name "..." --cuit 30-12345678-1 --email a@b.com --first-name Ana --last-name Perez',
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
    // A Prisma error's message embeds the call's arguments: print only its name and code.
    console.error(
      isPrismaError(err) ? prismaErrorForLog(err) : err instanceof Error ? err.message : err,
    );
    process.exitCode = 1;
  } finally {
    await prisma.$disconnect();
  }
}

// Run only when executed directly (tests import createAdmin without side effects).
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  void main();
}
