/**
 * The sandbox v1 interactive terminal protocol has one definition in the
 * standalone SDK package. The wrapper, the Worker and the SDK client all share
 * these object identities.
 */
export {
  SANDBOX_TERMINAL_ACTIVITY_WINDOW_MS,
  SANDBOX_TERMINAL_CAPABILITY_HEADER,
  SANDBOX_TERMINAL_CLOSE,
  SANDBOX_TERMINAL_LIMITS,
  SANDBOX_TERMINAL_PATH_PREFIX,
  sandboxTerminalClientMessageSchema,
  sandboxTerminalExitMessageSchema,
  sandboxTerminalIdSchema,
  sandboxTerminalSizeSchema,
  sandboxTerminalUrl,
} from '../../../../packages/sandbox-sdk/src/terminal-protocol';
export type { SandboxTerminalExitMessage } from '../../../../packages/sandbox-sdk/src/terminal-protocol';
