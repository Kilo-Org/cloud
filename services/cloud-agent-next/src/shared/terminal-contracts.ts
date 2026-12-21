import { z } from 'zod';

/**
 * Canonical terminal PTY contracts shared by the control protocol, worker
 * router/server, wrapper, and web client. Keep validation bounds and wire
 * shapes here so every layer derives from one definition.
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

export type TerminalPtyId = z.infer<typeof terminalPtyIdSchema>;
export type TerminalSize = z.infer<typeof terminalSizeSchema>;
export type TerminalPtyStatus = z.infer<typeof terminalPtyStatusSchema>;
export type TerminalPty = z.infer<typeof terminalPtySchema>;

export const sessionTerminalCreatePayloadSchema = z
  .object({
    operationId: z.string().uuid(),
  })
  .extend(terminalSizeSchema.partial().shape)
  .strict()
  .refine(data => (data.cols === undefined) === (data.rows === undefined), {
    message: 'cols and rows must be provided together',
  });

export const sessionTerminalCreateResultSchema = z
  .object({
    pty: terminalPtySchema,
  })
  .strict();

export const sessionTerminalResizePayloadSchema = z
  .object({
    ptyId: terminalPtyIdSchema,
  })
  .extend(terminalSizeSchema.shape)
  .strict();

export const sessionTerminalResizeResultSchema = z
  .object({
    pty: terminalPtySchema,
  })
  .strict();

export const sessionTerminalClosePayloadSchema = z
  .object({
    ptyId: terminalPtyIdSchema,
  })
  .strict();

export const sessionTerminalCloseResultSchema = z
  .object({
    success: z.boolean(),
  })
  .strict();

export const sessionTerminalConnectPayloadSchema = z
  .object({
    ownerId: z.string().min(1),
    ptyId: terminalPtyIdSchema,
    bridgeGeneration: z.string().uuid(),
    capability: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();

export const sessionTerminalConnectResultSchema = z
  .object({
    connected: z.literal(true),
  })
  .strict();

export type SessionTerminalCreatePayload = z.infer<typeof sessionTerminalCreatePayloadSchema>;
export type SessionTerminalCreateResult = z.infer<typeof sessionTerminalCreateResultSchema>;
export type SessionTerminalResizePayload = z.infer<typeof sessionTerminalResizePayloadSchema>;
export type SessionTerminalResizeResult = z.infer<typeof sessionTerminalResizeResultSchema>;
export type SessionTerminalClosePayload = z.infer<typeof sessionTerminalClosePayloadSchema>;
export type SessionTerminalCloseResult = z.infer<typeof sessionTerminalCloseResultSchema>;
export type SessionTerminalConnectPayload = z.infer<typeof sessionTerminalConnectPayloadSchema>;
export type SessionTerminalConnectResult = z.infer<typeof sessionTerminalConnectResultSchema>;
