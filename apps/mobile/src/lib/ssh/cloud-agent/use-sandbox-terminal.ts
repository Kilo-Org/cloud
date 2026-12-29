import { createFeedSource, type FeedSource } from '../../../../modules/kilo-ssh/src';
import { useCallback, useEffect, useRef, useState } from 'react';

import { type SshTerminalOutcome } from '@kilocode/app-shared/analytics';

import { useAuth } from '@/lib/auth/auth-context';
import { CLOUD_AGENT_WS_URL } from '@/lib/config';

import { trackSshSandboxTerminal } from '../analytics';
import { TerminalConnection, type TerminalState } from './terminal-connection';
import { terminalOperations } from './terminal-operations';
import {
  clearTerminalSessionPtyId,
  persistTerminalSessionPtyId,
  readTerminalSessionPtyId,
} from './terminal-session-store';

type UseSandboxTerminalOptions = Readonly<{
  cloudAgentSessionId: string;
  organizationId?: string;
}>;

export type SandboxTerminal = Readonly<{
  /** The native byte source the terminal view draws from; null until it exists. */
  sourceId: string | null;
  state: TerminalState;
  retry: () => void;
}>;

/**
 * One Cloud Agent terminal: a native feed source in the app's terminal view,
 * fed by a JavaScript WebSocket.
 *
 * The feed source is created in an effect, not during render, so a discarded
 * render cannot leave a native source behind. Its input and resize listeners
 * are the terminal's only input path: the native view sends keystrokes and
 * geometry to the source, and the source's listeners carry them to the socket.
 *
 * A reopened screen attaches to the PTY saved for its authenticated user,
 * organization and session with a fresh ticket; closing the screen detaches
 * only the socket, leaving the shell alive for the next open.
 */
export function useSandboxTerminal({
  cloudAgentSessionId,
  organizationId,
}: UseSandboxTerminalOptions): SandboxTerminal {
  const { utsUserId, authEpoch } = useAuth();
  const [feed, setFeed] = useState<FeedSource | null>(null);
  const [state, setState] = useState<TerminalState>({ kind: 'connecting' });
  const connectionRef = useRef<TerminalConnection | null>(null);

  useEffect(() => {
    const created = createFeedSource();
    setFeed(created);
    return () => {
      created.close(null, null);
    };
  }, []);

  useEffect(() => {
    if (feed === null) {
      return () => undefined;
    }

    const activeFeed = feed;
    const cancellation = new Set<'cancelled'>();
    let connection: TerminalConnection | null = null;
    let stopInput: (() => void) | null = null;
    let stopResize: (() => void) | null = null;
    const suppressionStack: true[] = [];

    const owner = utsUserId === undefined ? null : { userId: utsUserId, authEpoch };
    const target =
      organizationId === undefined
        ? { cloudAgentSessionId }
        : { cloudAgentSessionId, organizationId };
    let trackedPtyId: string | null = null;

    async function start(): Promise<void> {
      let restoredPtyId: string | null = null;
      if (owner !== null) {
        restoredPtyId = await readTerminalSessionPtyId(owner, target);
      }
      if (cancellation.size > 0) {
        return;
      }
      trackedPtyId = restoredPtyId;
      const next = new TerminalConnection({
        baseUrl: CLOUD_AGENT_WS_URL,
        operations: terminalOperations(target),
        restoredPtyId,
        onPtyIdChange: ptyId => {
          if (owner === null) {
            return;
          }
          if (ptyId === null) {
            const expected = trackedPtyId;
            trackedPtyId = null;
            if (expected !== null) {
              void clearTerminalSessionPtyId(owner, target, expected);
            }
            return;
          }
          trackedPtyId = ptyId;
          void persistTerminalSessionPtyId(owner, target, ptyId);
        },
        onState: nextState => {
          setState(nextState);
          const outcome = terminalOutcome(nextState);
          if (outcome !== null) {
            trackSshSandboxTerminal(outcome);
          }
        },
        onData: (bytes, suppressResponses = false) => {
          if (!suppressResponses) {
            activeFeed.feed(bytes);
            return;
          }
          // The emulator may answer terminal queries inside a replayed
          // checkpoint; those replies are not user input for the PTY.
          suppressionStack.push(true);
          try {
            activeFeed.feed(bytes);
          } finally {
            suppressionStack.pop();
          }
        },
        onClosed: notice => {
          activeFeed.close(notice.exitStatus, notice.error);
        },
      });
      if (cancellation.size > 0) {
        next.stop();
        return;
      }
      connection = next;
      connectionRef.current = next;

      stopInput = activeFeed.onInput(bytes => {
        if (suppressionStack.length > 0) {
          return;
        }
        next.send(bytes);
      });
      stopResize = activeFeed.onResize(size => {
        next.setSize(size.cols, size.rows);
      });
      next.start();
    }

    void start();

    return () => {
      cancellation.add('cancelled');
      stopInput?.();
      stopResize?.();
      connection?.stop();
      connectionRef.current = null;
    };
  }, [authEpoch, cloudAgentSessionId, feed, organizationId, utsUserId]);

  const retry = useCallback(() => {
    connectionRef.current?.retry();
  }, []);

  return { sourceId: feed?.sourceId ?? null, state, retry };
}

/** A terminal state worth reporting, or null while it is still in motion. */
function terminalOutcome(state: TerminalState): SshTerminalOutcome | null {
  switch (state.kind) {
    case 'connected':
    case 'stopped':
    case 'exited':
    case 'failed': {
      return state.kind;
    }
    case 'connecting':
    case 'reconnecting': {
      return null;
    }
    default: {
      return null;
    }
  }
}
