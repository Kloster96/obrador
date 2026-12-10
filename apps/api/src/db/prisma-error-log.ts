/**
 * Prisma errors must never be logged as they are: the message of a PrismaClientValidationError
 * (and of driver adapter errors, and the `meta` of known request errors) embeds the arguments of
 * the call, which can include a DNI or a CUIL. The stack's first line repeats the message too.
 * This keeps only what helps an operator: name, code, the model and fields of a constraint, and
 * the stack frames.
 */

export const isPrismaError = (err: unknown): err is Error =>
  err instanceof Error &&
  (err.name.startsWith('Prisma') || err.name === 'DriverAdapterError' || 'clientVersion' in err);

const isStringList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string');

export function prismaErrorForLog(err: Error): Record<string, unknown> {
  const { code, meta } = err as { code?: unknown; meta?: unknown };
  const { modelName, target } = (meta ?? {}) as { modelName?: unknown; target?: unknown };
  return {
    name: err.name,
    ...(typeof code === 'string' ? { code } : {}),
    meta: {
      ...(typeof modelName === 'string' ? { modelName } : {}),
      ...(typeof target === 'string' || isStringList(target) ? { target } : {}),
    },
    stack: (err.stack ?? '')
      .split('\n')
      .filter((line) => /^\s+at /.test(line))
      .join('\n'),
  };
}
