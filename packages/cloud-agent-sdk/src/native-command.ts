/**
 * Shared contract for runner commands sent through the native-remote transport.
 *
 * The SDK, web preview, and mobile app must agree on which slash commands can be
 * forwarded to a runner and on the shape of every command outcome. Keeping the
 * allowlist and outcome schema here prevents the surfaces from drifting apart
 * (for example, dropping the optional `error.code` used by model discovery).
 */
import { z } from 'zod';
import type { NativeSessionConnection } from './native-sync';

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

export type NativeCommandErrorMessages = Partial<{
  commandFailed: string;
  commandUnknown: string;
  invalidReply: string;
  creationUnknown: string;
  unsafeCommand: string;
}>;

const DEFAULT_COMMAND_ERROR_MESSAGES = {
  commandFailed: 'Runner command failed',
  commandUnknown: 'Command outcome unknown. Refresh before retrying.',
  invalidReply: 'Invalid runner reply',
  creationUnknown: 'Command outcome unknown. Refresh before retrying.',
  unsafeCommand: 'Use /compact, /new, /skill, /models, /agents or /clear (local only).',
} as const;

function parseOutcome(
  body: unknown,
  messages: NativeCommandErrorMessages | undefined,
  unknownMessage: string
): NativeCommandOutcome {
  const outcome = nativeCommandOutcomeSchema.safeParse(body);
  if (!outcome.success) {
    throw new Error(messages?.invalidReply ?? DEFAULT_COMMAND_ERROR_MESSAGES.invalidReply);
  }
  if (outcome.data.status === 'failed') {
    throw new Error(
      outcome.data.error?.message ??
        messages?.commandFailed ??
        DEFAULT_COMMAND_ERROR_MESSAGES.commandFailed
    );
  }
  if (outcome.data.status === 'unknown') throw new Error(unknownMessage);
  return outcome.data;
}

export function commandResult(body: unknown, messages?: NativeCommandErrorMessages): unknown {
  const outcome = parseOutcome(
    body,
    messages,
    messages?.commandUnknown ?? DEFAULT_COMMAND_ERROR_MESSAGES.commandUnknown
  );
  return outcome.status === 'succeeded' ? outcome.result : undefined;
}

export function createdSession(body: unknown, messages?: NativeCommandErrorMessages): string {
  const outcome = parseOutcome(
    body,
    messages,
    messages?.creationUnknown ?? DEFAULT_COMMAND_ERROR_MESSAGES.creationUnknown
  );
  const created = nativeCreateSessionResultSchema.safeParse(
    outcome.status === 'succeeded' ? outcome.result : undefined
  );
  if (!created.success) {
    throw new Error(messages?.invalidReply ?? DEFAULT_COMMAND_ERROR_MESSAGES.invalidReply);
  }
  return created.data.sessionID;
}

export function transcriptText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(transcriptText).join('\n');
  if (
    content !== null &&
    typeof content === 'object' &&
    'text' in content &&
    typeof content.text === 'string'
  ) {
    return content.text;
  }
  return JSON.stringify(content, null, 2) ?? '';
}

export async function sendNativePrompt(
  connection: Pick<NativeSessionConnection, 'sendMessage' | 'sendCommand' | 'clear'>,
  text: string,
  queueIfOffline: boolean,
  messages?: NativeCommandErrorMessages
): Promise<string> {
  const prompt = text.trim();
  if (prompt === '/clear') {
    connection.clear();
    return '';
  }
  if (!prompt.startsWith('/')) {
    return connection.sendMessage(prompt, { queueIfOffline });
  }
  const [command, ...args] = prompt.slice(1).split(/\s+/);
  if (!isNativeCommand(command)) {
    throw new Error(messages?.unsafeCommand ?? DEFAULT_COMMAND_ERROR_MESSAGES.unsafeCommand);
  }
  return connection.sendCommand(command, args.join(' '));
}
