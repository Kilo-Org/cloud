import { browser } from '#imports';
import {
  LOCAL_AGENTS_COMMAND_MESSAGE,
  localAgentCommandResponseSchema,
  localAgentPanelCommandSchema,
} from '@/src/shared/local-agents/commands';
import type { LocalAgentPanelCommandPayload } from '@/src/shared/local-agents/commands';

export type LocalAgentsCommand = LocalAgentPanelCommandPayload;

export const LOCAL_AGENTS_COMMAND_ERRORS = {
  disconnect: "Couldn't disconnect the agent. Try again.",
  stop_all: "Couldn't stop the agents. Try again.",
} satisfies Record<LocalAgentsCommand['kind'], string>;

/** An unreadable answer counts as a failure: only `{ ok: true }` proves the background ran the command. */
export const sendLocalAgentCommand = async (command: LocalAgentsCommand): Promise<boolean> => {
  try {
    const message = localAgentPanelCommandSchema.safeParse({
      ...command,
      type: LOCAL_AGENTS_COMMAND_MESSAGE,
    });

    if (!message.success) {
      return false;
    }

    const response = localAgentCommandResponseSchema.safeParse(
      await browser.runtime.sendMessage(message.data)
    );

    return response.success && response.data.ok;
  } catch {
    return false;
  }
};
