import type { Harness, HarnessReads } from './harness.js';
import { isKiloServerUnreachableError, type WrapperKiloClient } from '../kilo-api.js';

/**
 * A test-only `Harness` over the recorded `WrapperKiloClient` fakes. Production
 * runs one harness (`kilo2-harness.ts`); the unit suites need its contract
 * without a native server.
 */
export function createTestHarness(options: {
  client: WrapperKiloClient;
  onOpen?: (input: Parameters<Harness['open']>[0]) => Promise<boolean> | boolean;
  supportsHistoryPreload?: boolean;
  observe?: Harness['observe'];
  reads?: Partial<Pick<HarnessReads, 'getBackgroundActivity' | 'getAgentBoard'>>;
  terminals?: Partial<Harness['terminals']>;
  release?: Harness['release'];
  compact?: Harness['compact'];
  condense?: Harness['condense'];
  drainSession?: Harness['drainSession'];
}): Harness {
  const client = options.client;
  const reads: HarnessReads = {
    getSessionDetails: (...args) => client.getSessionDetails(...args),
    getSessionStatuses: (...args) => client.getSessionStatuses(...args),
    getSessionTodos: (...args) => client.getSessionTodos(...args),
    getSessionDiff: (...args) => client.getSessionDiff(...args),
    getQuestions: (...args) => client.getQuestions(...args),
    getPermissions: (...args) => client.getPermissions(...args),
    getBackgroundActivity:
      options.reads?.getBackgroundActivity ??
      (async sessionId => ({ sessionID: sessionId, jobs: [], sessions: [], waits: [] })),
    getAgentBoard:
      options.reads?.getAgentBoard ??
      (async sessionId => ({
        ownerSessionID: sessionId,
        revision: 0,
        messages: [],
        hasMore: false,
      })),
  };
  const terminals: Harness['terminals'] = {
    createPty: input => client.createPty({ cwd: input.cwd, title: input.title, env: input.env }),
    resizePty: (id, size, directory) => client.resizePty(id, size, directory),
    deletePty: (id, directory) => client.deletePty(id, directory),
    connectPty: async (id, directory) => ({ socket: client.connectPty(id, directory) }),
    isIdle: async () => true,
    ...options.terminals,
  };
  return {
    clearWakeupInstruction: async () => undefined,
    supportsHistoryPreload: options.supportsHistoryPreload ?? true,
    open: async input => (options.onOpen ? options.onOpen(input) : true),
    submit: async input => {
      await client.sendPromptAsync({
        ...input,
        model: input.model === undefined ? undefined : { providerID: 'kilo', modelID: input.model },
      });
    },
    command: async input => {
      await client.sendCommand({
        ...input,
        model: input.model === undefined ? undefined : { providerID: 'kilo', modelID: input.model },
      });
    },
    compact:
      options.compact ??
      (async input => {
        if (!(await client.summarizeSession({ ...input, model: { modelID: input.model } })))
          throw new Error('Session summarization failed');
        return 'executed';
      }),
    condense: options.condense ?? (async () => ({ success: true, wasAborted: false })),
    answer: ({ reply, directory, interactive, signal }) => {
      if (reply.action === 'permission')
        return client.answerPermission(
          reply.permissionId,
          reply.response,
          reply.message,
          interactive,
          directory,
          signal
        );
      if (reply.action === 'reject')
        return client.rejectQuestion(reply.questionId, directory, signal);
      return client.answerQuestion(reply.questionId, reply.answers, directory, signal);
    },
    interrupt: input => client.abortSession(input),
    drainSession: options.drainSession ?? (async () => true),
    observe: options.observe ?? (async () => []),
    release:
      options.release ??
      (async input => {
        const startedAt = Date.now();
        const signal = AbortSignal.any([input.signal, AbortSignal.timeout(input.deadlineMs)]);
        let failures = 0;
        let sessions = 0;
        const visited = new Set<string>();
        const queue = [{ id: input.sessionId, depth: 0 }];
        while (queue.length > 0 && sessions < 64 && !signal.aborted) {
          const next = queue.shift();
          if (!next || visited.has(next.id)) continue;
          visited.add(next.id);
          sessions++;
          const target = { sessionId: next.id, directory: input.directory, signal };
          try {
            await client.abortSessionForCleanup(target);
          } catch {
            failures++;
          }
          try {
            await client.stopSessionProcesses(target);
          } catch {
            failures++;
          }
          if (next.depth >= 8) continue;
          try {
            for (const child of await client.children(target))
              if (child.directory === input.directory && !visited.has(child.id))
                queue.push({ id: child.id, depth: next.depth + 1 });
          } catch {
            failures++;
          }
        }
        return {
          ok: failures === 0 && !signal.aborted,
          sessions,
          failures,
          elapsedMs: Date.now() - startedAt,
        };
      }),
    listCommands: () => client.listCommands(),
    generateCommitMessage: input => client.generateCommitMessage(input),
    updateCloudAgentMcp: (credential, signal) => client.updateCloudAgentMcp(credential, signal),
    isUnavailableError: isKiloServerUnreachableError,
    reads,
    terminals,
    worktree: {
      listSessionIds: async () => [],
      getSession: async () => null,
      children: async () => [],
      abortSession: async () => undefined,
      stopSessionProcesses: async () => undefined,
      deleteSession: async () => undefined,
      closeTerminals: async () => undefined,
      disposeDirectory: async () => undefined,
    },
  };
}
