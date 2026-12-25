import { reconcileCommandStatuses, type SecurityCommand } from '@/lib/security-agent';

export function makeCommand(overrides: Partial<SecurityCommand> = {}): SecurityCommand {
  return {
    id: 'cmd-1',
    commandType: 'sync',
    origin: 'manual',
    findingId: null,
    repoFullName: null,
    status: 'accepted',
    resultCode: null,
    resultMetadata: null,
    lastErrorRedacted: null,
    acceptedAt: null,
    startedAt: null,
    completedAt: null,
    updatedAt: null,
    ...overrides,
  };
}

export function makeIds(count: number): string[] {
  return Array.from({ length: count }, (_, i) => `id-${i}`);
}

export function trpcError(code: string, message: string): unknown {
  return { message, data: { code } };
}

type QueryKeyStub = { queryKey: (input?: unknown) => readonly unknown[] };
type SecurityAgentQueryKeyStub = Record<
  'getCommandStatuses' | 'listActiveCommands' | 'getRepositories' | 'getRepositoryCount',
  QueryKeyStub
>;
type InvalidationTrpcStub = {
  securityAgent: SecurityAgentQueryKeyStub;
  organizations: { securityAgent: SecurityAgentQueryKeyStub };
};

const makeStub = (key: string[]): QueryKeyStub => ({
  queryKey: (input?: unknown) => (input === undefined ? key : [...key, input]),
});

export function makeTrpcStub(): InvalidationTrpcStub {
  return {
    securityAgent: {
      getCommandStatuses: makeStub(['securityAgent', 'getCommandStatuses']),
      listActiveCommands: makeStub(['securityAgent', 'listActiveCommands']),
      getRepositories: makeStub(['securityAgent', 'getRepositories']),
      getRepositoryCount: makeStub(['securityAgent', 'getRepositoryCount']),
    },
    organizations: {
      securityAgent: {
        getCommandStatuses: makeStub(['organizations', 'securityAgent', 'getCommandStatuses']),
        listActiveCommands: makeStub(['organizations', 'securityAgent', 'listActiveCommands']),
        getRepositories: makeStub(['organizations', 'securityAgent', 'getRepositories']),
        getRepositoryCount: makeStub(['organizations', 'securityAgent', 'getRepositoryCount']),
      },
    },
  };
}

export function reconcile(
  trackedIds: readonly string[],
  overrides: Partial<Parameters<typeof reconcileCommandStatuses>[0]> = {}
) {
  return reconcileCommandStatuses({
    trackedIds,
    batchIds: trackedIds,
    batchSettled: true,
    perCommandResults: [],
    processedTerminalIds: new Set(),
    ...overrides,
  });
}
