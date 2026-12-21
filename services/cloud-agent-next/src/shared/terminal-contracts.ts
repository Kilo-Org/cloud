import { z } from 'zod';

/**
 * Canonical terminal PTY contract shared by the control-plane protocol, tRPC
 * routers, Session DO, wrapper, and web client. Keep this module runtime
 * neutral (zod only) so every runtime can import it.
 */

export const terminalPtyIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9_-]+$/, 'Invalid PTY ID format');

export const terminalSizeSchema = z.object({
  cols: z.number().int().min(2).max(500),
  rows: z.number().int().min(2).max(200),
});

/**
 * Upstream-reported terminal dimensions. The persistent PTY wire protocol only
 * guarantees positive integer geometry, so inbound frames and upstream Kilo v2
 * responses accept dimensions outside the create/resize request bounds.
 */
export const terminalDimensionsSchema = z.object({
  cols: z.number().int().positive(),
  rows: z.number().int().positive(),
});

export const terminalPtyStatusSchema = z.enum(['running', 'exited']);

export const terminalPtySchema = z.object({
  id: terminalPtyIdSchema,
  title: z.string(),
  command: z.string(),
  args: z.array(z.string()),
  cwd: z.string(),
  status: terminalPtyStatusSchema,
  pid: z.number().int(),
});

export const TERMINAL_SIZE_PAIR_MESSAGE = 'cols and rows must be provided together';

export function terminalSizePairProvided(value: { cols?: number; rows?: number }): boolean {
  return (value.cols === undefined) === (value.rows === undefined);
}

export type TerminalPty = z.infer<typeof terminalPtySchema>;
export type TerminalPtySize = z.infer<typeof terminalSizeSchema>;
export type TerminalDimensions = z.infer<typeof terminalDimensionsSchema>;
export type TerminalPtyStatus = z.infer<typeof terminalPtyStatusSchema>;
