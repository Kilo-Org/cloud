export {
  commandResult,
  createdSession,
  sendNativePrompt,
  transcriptText,
} from '@kilocode/cloud-agent-sdk/native-command';

export type CommandOutcome = { error?: string; commandID?: string };
export type CommandRunner = (key: string, operation: () => Promise<string>) => Promise<boolean>;

/**
 * Runs one command per key at a time. A repeated press on the same control while
 * its command is in flight is ignored, and unrelated controls keep working.
 */
export function commandRunner(settle: (outcome: CommandOutcome) => void): CommandRunner {
  const running = new Set<string>();
  return async (key, operation) => {
    if (running.has(key)) return false;
    running.add(key);
    settle({ error: '' });
    try {
      settle({ commandID: await operation() });
      return true;
    } catch (cause) {
      settle({ error: cause instanceof Error ? cause.message : 'Command failed' });
      return false;
    } finally {
      running.delete(key);
    }
  };
}
