import { z } from 'zod';

/** The size-prefixed input frames of OpenCode's persistent PTY protocol. */
export const PERSISTENT_PTY_INPUT_PROTOCOL = 1;

export const persistentPtySizeSchema = z.object({
  cols: z.number().int().positive(),
  rows: z.number().int().positive(),
});

export type PersistentPtySize = z.infer<typeof persistentPtySizeSchema>;

/**
 * The first message the browser receives on every connection: the screen at
 * `size`, encoded as base64 terminal output. The socket then streams output
 * from where the snapshot ends.
 */
export const persistentPtySnapshotSchema = z.object({
  type: z.literal('snapshot'),
  size: persistentPtySizeSchema,
  checkpoint: z.string(),
});

export type PersistentPtySnapshotMessage = z.infer<typeof persistentPtySnapshotSchema>;
