import { cloudAgentEntryTicket } from '@/lib/auth/uts-api';
import { trpcClient } from '@/lib/trpc';

import { type TerminalOperations } from './terminal-connection';

type TerminalTarget = Readonly<{
  cloudAgentSessionId: string;
  /** The session's organization; absent for a personal session. */
  organizationId?: string;
}>;

/**
 * Settles a resize or close without surfacing a refusal: the socket is the
 * terminal's liveness, a pty left behind is reaped with its sandbox, and a
 * refused resize is retried on the next geometry or reconnect. Resolves true
 * when the call was accepted, so a resize is only remembered once confirmed.
 */
async function settle(request: Promise<unknown>): Promise<boolean> {
  try {
    await request;
    return true;
  } catch {
    // Dropped on purpose: see above.
    return false;
  }
}

/**
 * The control-plane calls a terminal is made of, against the router that owns
 * the session. The personal and organization routers expose the same
 * underlying calls, so only the client they are read from differs. The Web
 * app creates the pty; its socket ticket is minted at UTS from the app's own
 * grant, so a ticket refresh never round-trips through the Web app.
 */
export function terminalOperations({
  cloudAgentSessionId,
  organizationId,
}: TerminalTarget): TerminalOperations {
  const personal = trpcClient.cloudAgentNext;
  const organization = trpcClient.organizations;

  /** The Worker socket path for one pty, with a fresh one-time UTS ticket for exactly it. */
  async function terminalUrl(ptyId: string): Promise<string> {
    const { ticket } = await cloudAgentEntryTicket(
      { purpose: 'terminal', cloudAgentSessionId, ptyId },
      organizationId
    );
    return `/terminal?${new URLSearchParams({ cloudAgentSessionId, ptyId, ticket }).toString()}`;
  }

  function closeRequest(ptyId: string): Promise<{ success: boolean }> {
    const input = { cloudAgentSessionId, ptyId };
    return organizationId === undefined
      ? personal.closeTerminal.mutate(input)
      : organization.cloudAgentNext.closeTerminal.mutate({ ...input, organizationId });
  }

  return {
    create: async size => {
      const { ptyId } =
        organizationId === undefined
          ? await personal.createTerminal.mutate({
              cloudAgentSessionId,
              mintTicket: false,
              ...size,
            })
          : await organization.cloudAgentNext.createTerminal.mutate({
              cloudAgentSessionId,
              organizationId,
              mintTicket: false,
              ...size,
            });
      try {
        return { ptyId, wsUrl: await terminalUrl(ptyId) };
      } catch (error) {
        // A pty nobody can open would keep the sandbox busy, and a retry would
        // leave a second shell running beside it.
        await settle(closeRequest(ptyId));
        throw error;
      }
    },
    refreshTicket: async ({ ptyId }) => ({ wsUrl: await terminalUrl(ptyId) }),
    verifySession: async () => {
      await (organizationId === undefined
        ? personal.getSession.query({ cloudAgentSessionId })
        : organization.cloudAgentNext.getSession.query({
            cloudAgentSessionId,
            organizationId,
          }));
    },
    resize: ({ ptyId, cols, rows }) => {
      const input = { cloudAgentSessionId, ptyId, cols, rows };
      const request =
        organizationId === undefined
          ? personal.resizeTerminal.mutate(input)
          : organization.cloudAgentNext.resizeTerminal.mutate({ ...input, organizationId });
      return settle(request);
    },
    close: ({ ptyId }) => {
      void settle(closeRequest(ptyId));
    },
  };
}
