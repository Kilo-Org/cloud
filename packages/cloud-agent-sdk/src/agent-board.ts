import { agentBoardSchema, type AgentBoard } from '@kilocode/session-ingest-contracts';
import { createDebouncedReader } from './debounced-reader';

export type AgentBoardState = { status: 'inactive' } | { status: 'current'; board: AgentBoard };

// Failed reads back off from 500 ms, so retries span about 15 s while a runtime attaches.
const MAX_RETRIES = 5;

/**
 * Keeps the newest board page of one root session current. The board lives in
 * the runtime, so an offline runtime or a failed read keeps the last page read.
 */
export function createAgentBoardReader(options: {
  ownerSessionID: string;
  read: (signal: AbortSignal) => Promise<unknown>;
  publish: (state: AgentBoardState) => void;
}) {
  const reader = createDebouncedReader({
    maxRetries: MAX_RETRIES,
    dirtyDelay: 500,
    read: options.read,
    handleValue(value) {
      if (value === null) return false;
      const board = agentBoardSchema.parse(value);
      if (board.ownerSessionID !== options.ownerSessionID)
        throw new Error('Agent board owner mismatch');
      options.publish({ status: 'current', board });
      return true;
    },
  });
  return {
    start: () => reader.start(),
    invalidate: () => reader.invalidate(),
    stop: () => reader.stop(),
  };
}
