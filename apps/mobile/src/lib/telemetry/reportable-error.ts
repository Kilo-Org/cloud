import { z } from 'zod';

/** A class name or an error code: one token, never a sentence. */
const identityTokenSchema = z.string().regex(/^[A-Za-z][\w.-]{0,63}$/u);

const errorIdentitySchema = z.object({
  name: identityTokenSchema.optional().catch(undefined),
  code: z
    .union([identityTokenSchema, z.number().int()])
    .optional()
    .catch(undefined),
  cause: z.unknown().optional(),
});

/** How many wrapped causes are searched for the code the driver set. */
const MAX_CAUSE_DEPTH = 5;

/**
 * The form of a caught error that is safe to report when its text is not.
 *
 * A native or driver error can quote what it was working on: a SQL statement
 * with its bound parameters, or the URI of a picked file. This keeps the class
 * name and the first code in the cause chain, which are what tell two defects
 * apart, and drops the message, the cause and every own property.
 */
export function reportableError(error: unknown): Error {
  let name: string | undefined = undefined;
  let code: string | number | undefined = undefined;
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && code === undefined; depth += 1) {
    const identity = errorIdentitySchema.safeParse(current);
    if (!identity.success) {
      break;
    }
    name ??= identity.data.name;
    code = identity.data.code;
    current = identity.data.cause;
  }
  const label = name ?? 'Error';
  const reportable = new Error(code === undefined ? label : `${label} (${code})`);
  reportable.name = label;
  // The stack names code locations, but its first line repeats the message.
  if (error instanceof Error && error.stack !== undefined) {
    const frames = error.stack.split('\n').filter(line => /^\s*at\s/u.test(line));
    reportable.stack = [`${label}: ${reportable.message}`, ...frames].join('\n');
  }
  return reportable;
}
