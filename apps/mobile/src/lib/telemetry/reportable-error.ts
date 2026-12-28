import { z } from 'zod';

/** A class name or an error code: one token, never a sentence. */
const identityTokenSchema = z.string().regex(/^[A-Za-z][\w.-]{0,63}$/u);

const errorCodeSchema = z.union([identityTokenSchema, z.number().int()]);

const errorShapeSchema = z.object({
  name: z.unknown().optional(),
  code: z.unknown().optional(),
  cause: z.unknown().optional(),
});

/** How many wrapped causes are searched for the code the driver set. */
const MAX_CAUSE_DEPTH = 5;

/**
 * The part of a stack that names code locations. The stack opens with the whole
 * message, whose own lines can look like frames, so everything up to its end goes.
 * A stack that does not open with the message has no known end of it, so nothing
 * is kept.
 */
function stackAfterMessage(stack: string, message: string): string {
  const start = stack.indexOf(`${message}\n`);
  return start === -1 || stack.slice(0, start).includes('\n')
    ? ''
    : stack.slice(start + message.length);
}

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
    const shape = errorShapeSchema.safeParse(current);
    if (!shape.success) {
      break;
    }
    // A field that is not one token reads as absent, and the search goes on.
    name ??= identityTokenSchema.safeParse(shape.data.name).data;
    code = errorCodeSchema.safeParse(shape.data.code).data;
    current = shape.data.cause;
  }
  const label = name ?? 'Error';
  const reportable = new Error(code === undefined ? label : `${label} (${code})`);
  reportable.name = label;
  if (error instanceof Error && error.stack !== undefined) {
    const frames = stackAfterMessage(error.stack, error.message)
      .split('\n')
      .filter(line => /^\s*at\s/u.test(line));
    reportable.stack = [`${label}: ${reportable.message}`, ...frames].join('\n');
  }
  return reportable;
}
