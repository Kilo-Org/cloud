/* eslint-disable typescript-eslint/consistent-type-definitions -- AGENTS.md prefers type over interface */
import { z } from 'zod';
import type { LocalAgentBrowserBridge } from './browser-bridge';
import { LocalAgentRpcError, LOCAL_AGENT_ERROR_CODES, SESSION_LOST_MESSAGE } from './jsonrpc';
import type { JsonRpcParams, JsonRpcResult } from './jsonrpc';
import type { LocalAgentControllerRegistry } from './registry';

/*
 * Method dispatch for protocol v1. Session bookkeeping lives in the registry
 * (the panel's connected-agents list); everything that touches a tab, a lease
 * or the agent gate goes through the browser bridge, so one session handle
 * reaches exactly the tabs its own session group holds.
 */

export type LocalAgentDispatcher = {
  handle(controllerId: string, method: string, params: JsonRpcParams): Promise<JsonRpcResult>;
};

const sessionOpenSchema = z.object({
  cliVersion: z.string(),
  cwd: z.string(),
  sessionId: z.string().min(1),
  title: z.string(),
});

const sessionHandleSchema = z.object({ sessionHandle: z.uuid() });

const toolCallSessionSchema = z.object({ sessionHandle: z.string().min(1) });

const invalidParams = (message: string): LocalAgentRpcError =>
  new LocalAgentRpcError(LOCAL_AGENT_ERROR_CODES.invalidParams, message);

const userStopped = (): LocalAgentRpcError =>
  new LocalAgentRpcError(
    LOCAL_AGENT_ERROR_CODES.userStopped,
    'The user stopped this agent session.'
  );

export const createLocalAgentDispatcher = ({
  bridge,
  registry,
}: {
  bridge: LocalAgentBrowserBridge;
  registry: LocalAgentControllerRegistry;
}): LocalAgentDispatcher => {
  /**
   * A session handle is usable only by the controller that opened it. Any other
   * handle is one this extension no longer holds for that controller (the
   * connection that opened it dropped, or the hub came back with new
   * controllers): nothing runs, and the CLI may open a new session.
   */
  const ownedBy = async (controllerId: string, sessionHandle: string): Promise<void> => {
    const session = await registry.lookupSession(sessionHandle);

    if (session.kind === 'stopped') {
      throw userStopped();
    }

    if (session.kind !== 'owned' || session.controllerId !== controllerId) {
      throw new LocalAgentRpcError(LOCAL_AGENT_ERROR_CODES.sessionLost, SESSION_LOST_MESSAGE);
    }
  };

  return {
    handle: async (controllerId, method, params) => {
      if (method === 'session.open') {
        const input = sessionOpenSchema.safeParse(params);

        if (!input.success) {
          throw invalidParams('Invalid session.open parameters.');
        }

        const { sessionHandle } = await registry.openSession(controllerId, input.data);

        try {
          await bridge.openSession({ controllerId, sessionHandle, title: input.data.title });
        } catch (error) {
          // No half-open session in the panel's list when the browser cannot take one.
          await registry.closeSession(controllerId, sessionHandle, { discard: true });
          throw error;
        }

        return { sessionHandle };
      }

      if (method === 'session.close') {
        const input = sessionHandleSchema.safeParse(params);

        if (!input.success) {
          throw invalidParams('Invalid session.close parameters.');
        }

        await ownedBy(controllerId, input.data.sessionHandle);

        // The runtime ends first: dropping the row before a failed close would strand a live group.
        // Its lease and refs would have no owner left for Stop all or disconnect to sweep.
        await bridge.closeSession({
          controllerId,
          sessionHandle: input.data.sessionHandle,
        });

        if (!(await registry.closeSession(controllerId, input.data.sessionHandle))) {
          throw invalidParams('Unknown session handle.');
        }

        return {};
      }

      if (method === 'session.adopt' || method === 'session.shareActiveTab') {
        const input = sessionHandleSchema.safeParse(params);

        if (!input.success) {
          throw invalidParams(`Invalid ${method} parameters.`);
        }

        const ref = { controllerId, sessionHandle: input.data.sessionHandle };

        await ownedBy(controllerId, ref.sessionHandle);

        return method === 'session.adopt' ? bridge.adopt(ref) : bridge.shareActiveTab(ref);
      }

      if (method === 'tools.list') {
        return bridge.listTools();
      }

      if (method === 'tools.call') {
        const input = toolCallSessionSchema.safeParse(params);

        if (!input.success) {
          throw invalidParams('Invalid tools.call parameters.');
        }

        await ownedBy(controllerId, input.data.sessionHandle);

        try {
          const result = await bridge.callTool(controllerId, params);

          // The registry may have ended the session while the call ran: report the stop or the loss, not a stale result.
          await ownedBy(controllerId, input.data.sessionHandle);

          return result;
        } catch (error) {
          // A stop can race the call: only the registry knows whether the user stopped the session.
          const session = await registry.lookupSession(input.data.sessionHandle);

          if (session.kind === 'stopped') {
            throw userStopped();
          }

          throw error;
        }
      }

      if (method === 'upload.begin' || method === 'upload.chunk' || method === 'upload.end') {
        // The extension does not intercept the page file chooser, so browser_file_upload is unavailable and always fails; the hub upload transfer path is not served.
        throw new LocalAgentRpcError(
          LOCAL_AGENT_ERROR_CODES.unsupportedInBrowser,
          'File upload transfer is not supported by this browser.'
        );
      }

      throw new LocalAgentRpcError(LOCAL_AGENT_ERROR_CODES.methodNotFound, 'Unknown method.');
    },
  };
};
