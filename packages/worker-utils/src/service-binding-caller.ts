import { z } from 'zod';

export function serviceBindingCallerSchema<const Callers extends readonly [string, ...string[]]>(
  callers: Callers
) {
  return z.strictObject({ caller: z.enum(callers) });
}

export function serviceBindingProps(context: { executionCtx?: unknown }): unknown {
  try {
    const ctx = context.executionCtx;
    return typeof ctx === 'object' && ctx !== null && 'props' in ctx ? ctx.props : undefined;
  } catch {
    // Hono throws from the executionCtx getter when no context was supplied.
    return undefined;
  }
}

export function bindingCallerAcceptance(mode: string | undefined) {
  switch (mode) {
    case undefined:
    case '':
      return 'legacy-only';
    case 'legacy-only':
    case 'legacy-and-binding':
    case 'binding-only':
      return mode;
    default:
      return null;
  }
}
