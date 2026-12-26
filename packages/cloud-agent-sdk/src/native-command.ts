/**
 * Shared contract for runner commands sent through the native-remote transport.
 *
 * The SDK, web preview, and mobile app must agree on which slash commands can be
 * forwarded to a runner and on the shape of every command outcome. Keeping the
 * allowlist and outcome schema here prevents the surfaces from drifting apart
 * (for example, dropping the optional `error.code` used by model discovery).
 */
import { z } from 'zod';

export const NATIVE_COMMANDS = ['compact', 'new', 'skill', 'models', 'agents'] as const;
export type NativeCommand = (typeof NATIVE_COMMANDS)[number];

export function isNativeCommand(name: string | undefined): name is NativeCommand {
  return name !== undefined && (NATIVE_COMMANDS as readonly string[]).includes(name);
}

export const nativeCommandOutcomeSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('succeeded'), result: z.unknown().optional() }),
  z.object({
    status: z.literal('failed'),
    error: z.object({ message: z.string(), code: z.string().optional() }).optional(),
  }),
  z.object({ status: z.literal('unknown') }),
]);
export type NativeCommandOutcome = z.infer<typeof nativeCommandOutcomeSchema>;

export const nativeCreateSessionResultSchema = z.object({ sessionID: z.string().min(1) });
export type NativeCreateSessionResult = z.infer<typeof nativeCreateSessionResultSchema>;
