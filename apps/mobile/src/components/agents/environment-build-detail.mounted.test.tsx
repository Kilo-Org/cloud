/* eslint-disable max-lines -- mounted suite keeps the cache harness and scoped invalidation cases together. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QueryClientProvider, useQuery } from '@tanstack/react-query';

import { TestRenderer } from '@/test/renderer';
import { createTestQueryClient, waitFor } from '@/test/render-with-providers';
import {
  type EnvironmentBuildStatusRow,
  type EnvironmentBuildSummaryRow,
} from '@/lib/cloud-environments/environment-build-copy';
import { type EnvironmentSummaryRow } from '@/lib/cloud-environments/environment-selection';

import { EnvironmentBuildDetail } from './environment-build-detail';

vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('expo-crypto', () => ({ randomUUID: () => '00000000-0000-4000-8000-000000000099' }));
vi.mock('sonner-native', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('./environment-build-detail-parts', () => ({
  BuildControl: 'BuildControl',
  BuildLogSection: 'BuildLogSection',
  BuildStatusPending: 'BuildStatusPending',
}));

type ActiveQuery = { id: string; key: unknown[] };
type PendingMutation = { resolve: (result: unknown) => void };

const state = vi.hoisted<{
  count: Record<string, number>;
  active: ActiveQuery[];
  inputs: Record<string, unknown>[];
  pending: PendingMutation | null;
}>(() => ({ count: {}, active: [], inputs: [], pending: null }));

vi.mock('@/lib/trpc', () => {
  const sameInput = (left: unknown, right: unknown) => {
    if (left === undefined || right === undefined) {
      return left === right;
    }
    const leftEntries = Object.entries(left as Record<string, unknown>);
    const rightEntries = Object.entries(right as Record<string, unknown>);
    return (
      leftEntries.length === rightEntries.length &&
      leftEntries.every(([key, value]) => (right as Record<string, unknown>)[key] === value)
    );
  };
  const keyFor = (name: string) => (input?: unknown) =>
    input === undefined ? ['cloudEnvironments', name] : ['cloudEnvironments', name, input];
  const queryOptions = (name: string, key: (input?: unknown) => unknown[], input: unknown) => ({
    queryKey: key(input),
    queryFn: () => {
      const target = state.active.find(
        query => query.key[1] === name && sameInput(query.key[2], input)
      );
      if (target) {
        state.count[target.id] = (state.count[target.id] ?? 0) + 1;
      }
      return Promise.resolve(null);
    },
  });
  const mutationOptions = (options: Record<string, unknown>) => ({
    ...options,
    mutationFn: (variables: Record<string, unknown>) => {
      state.inputs.push(variables);
      return new Promise(resolve => {
        state.pending = { resolve };
      });
    },
  });
  const withOptions = (options: Record<string, unknown> | undefined, base: object) => ({
    ...options,
    ...base,
  });
  return {
    useTRPC: () => ({
      cloudAgentSettings: {
        canManage: {
          queryOptions: (input: unknown) => ({
            queryKey: ['cloudAgentSettings', 'canManage', input],
            queryFn: () => Promise.resolve({ canManage: true }),
            initialData: { canManage: true },
          }),
        },
      },
      cloudEnvironments: {
        buildStatus: {
          queryKey: keyFor('buildStatus'),
          queryOptions: (input: unknown, options?: Record<string, unknown>) =>
            withOptions(options, queryOptions('buildStatus', keyFor('buildStatus'), input)),
        },
        buildStatuses: {
          queryKey: keyFor('buildStatuses'),
          queryOptions: (input: unknown, options?: Record<string, unknown>) =>
            withOptions(options, queryOptions('buildStatuses', keyFor('buildStatuses'), input)),
        },
        buildLogs: {
          queryKey: keyFor('buildLogs'),
          queryOptions: (input: unknown, options?: Record<string, unknown>) =>
            withOptions(options, queryOptions('buildLogs', keyFor('buildLogs'), input)),
        },
        build: { mutationOptions },
        cancelBuild: { mutationOptions },
      },
      computeBilling: {
        rates: {
          queryKey: keyFor('rates'),
          queryOptions: () => ({
            queryKey: ['computeBilling', 'rates'],
            queryFn: () => Promise.resolve([]),
          }),
        },
      },
    }),
  };
});

const ENVIRONMENT_ID = '00000000-0000-4000-8000-000000000001';
const OTHER_ENVIRONMENT_ID = '00000000-0000-4000-8000-000000000002';
const ORGANIZATION_ID = '00000000-0000-4000-8000-000000000003';
const BUILD_ID = '00000000-0000-4000-8000-000000000004';
const OTHER_BUILD_ID = '00000000-0000-4000-8000-000000000005';
const PUBLISHED_BUILD_ID = '00000000-0000-4000-8000-000000000006';

const ENVIRONMENT: EnvironmentSummaryRow = {
  id: ENVIRONMENT_ID,
  name: 'Original lab',
  createdAt: '2026-01-01 00:00:00+00',
  updatedAt: '2026-01-01 00:00:00+00',
  plainVarCount: 0,
  secretCount: 0,
  commandCount: 1,
  configurationRevision: 1,
  sandboxAllocation: null,
  repositories: [{ platform: 'github', repoFullName: 'picker-lab/private-repo' }],
};
const BUILD = { buildId: BUILD_ID, state: 'queued' } as unknown as EnvironmentBuildSummaryRow;

function buildStatus(
  environmentId: string,
  activeBuild: EnvironmentBuildSummaryRow | null
): EnvironmentBuildStatusRow {
  return {
    environmentId,
    supported: true,
    configurationRevision: 1,
    activeBuild,
    latestBuild: null,
    published: null,
  } as unknown as EnvironmentBuildStatusRow;
}

function publishedStatus(): EnvironmentBuildStatusRow {
  return {
    ...buildStatus(ENVIRONMENT_ID, null),
    sessionPreparationBudgetMs: 600_000,
    published: {
      buildId: PUBLISHED_BUILD_ID,
      revision: 1,
      sourceCommit: null,
      sourceBranch: null,
      repositories: [
        {
          repoFullName: 'picker-lab/private-repo',
          commit: 'abcdef1234567890abcdef1234567890abcdef12',
        },
      ],
      capturedAt: Date.UTC(2026, 0, 1, 10, 30),
      size: null,
      setupDurationMs: 900_000,
      stale: null,
      expiresAt: Date.UTC(2026, 0, 5, 10, 30),
    },
    automaticBackoff: {
      revision: 1,
      failures: 3,
      nextAttemptAt: Date.UTC(2026, 0, 2, 12, 0),
    },
  } as unknown as EnvironmentBuildStatusRow;
}

type QuerySpec = { id: string; input: Record<string, unknown> };

function querySpec(kind: string, input: Record<string, unknown>): QuerySpec {
  return { id: `${kind}:${Object.values(input).join(':')}`, input };
}

function batchStatusQuery(environmentIds: string[], organizationId?: string): QuerySpec {
  const input: Record<string, unknown> = organizationId
    ? { environmentIds, organizationId }
    : { environmentIds };
  return {
    id: `statuses:${organizationId ?? 'personal'}:${environmentIds.join(',')}`,
    input,
  };
}

function statusQuery(environmentId: string, organizationId?: string): QuerySpec {
  const input: Record<string, string> = organizationId
    ? { environmentId, organizationId }
    : { environmentId };
  return querySpec('status', input);
}

function logsQuery(environmentId: string, buildId: string, organizationId?: string): QuerySpec {
  const input: Record<string, string> = organizationId
    ? { environmentId, buildId, organizationId }
    : { environmentId, buildId };
  return querySpec('logs', input);
}

function configureQueries(specs: QuerySpec[]) {
  state.active = specs.map(spec => {
    const [collection] = spec.id.split(':');
    let query = 'buildStatus';
    if (collection === 'logs') {
      query = 'buildLogs';
    } else if (collection === 'statuses') {
      query = 'buildStatuses';
    }
    return { id: spec.id, key: ['cloudEnvironments', query, spec.input] };
  });
  state.count = Object.fromEntries(state.active.map(query => [query.id, 0]));
}

function CachedQueryProbe({ query }: { query: ActiveQuery }) {
  useQuery<null>({
    queryKey: query.key,
    queryFn: () => {
      state.count[query.id] = (state.count[query.id] ?? 0) + 1;
      return Promise.resolve(null);
    },
    initialData: null,
    staleTime: Infinity,
  });
  return null;
}

function CachedQueriesProbe() {
  return (
    <>
      {state.active.map(query => (
        <CachedQueryProbe key={query.id} query={query} />
      ))}
    </>
  );
}

type DetailProps = {
  environment: EnvironmentSummaryRow;
  status: EnvironmentBuildStatusRow;
  organizationId: string | undefined;
  observeQueries?: boolean;
};

let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;
let queryClient = createTestQueryClient();
const noop = vi.fn<() => void>();

function DetailTree({ environment, status, organizationId, observeQueries = true }: DetailProps) {
  return (
    <QueryClientProvider client={queryClient}>
      {observeQueries ? <CachedQueriesProbe /> : null}
      <EnvironmentBuildDetail
        environment={environment}
        status={status}
        buildStatusFailed={false}
        organizationId={organizationId}
        onRetryBuildStatus={noop}
        onBack={noop}
        onClose={noop}
      />
    </QueryClientProvider>
  );
}

function mountDetail(props: DetailProps) {
  queryClient = createTestQueryClient();
  TestRenderer.act(() => {
    renderer = TestRenderer.create(<DetailTree {...props} />);
  });
  if (!renderer) {
    throw new Error('Environment build detail did not mount');
  }
  return renderer;
}

afterEach(() => {
  renderer?.unmount();
  renderer = undefined;
  queryClient.clear();
  state.inputs = [];
  state.pending = null;
});

async function settleMutation(result: unknown) {
  await waitFor(() => state.pending !== null);
  TestRenderer.act(() => {
    state.pending?.resolve(result);
  });
}

async function flush() {
  await TestRenderer.act(async () => {
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
  });
}

function press(root: TestRenderer.ReactTestInstance, action: 'build' | 'cancel', buildId?: string) {
  const node = root.findAllByType('BuildControl')[0];
  if (!node) {
    throw new Error('Build control did not render');
  }
  TestRenderer.act(() => {
    if (action === 'build') {
      (node.props.onBuild as () => void)();
    } else {
      (node.props.onCancel as (id: string) => void)(buildId ?? BUILD_ID);
    }
  });
}

describe('EnvironmentBuildDetail invalidation scope', () => {
  it('invalidates only the exact build status of the started environment', async () => {
    const target = statusQuery(ENVIRONMENT_ID);
    const other = statusQuery(OTHER_ENVIRONMENT_ID);
    const org = statusQuery(ENVIRONMENT_ID, ORGANIZATION_ID);
    const logs = logsQuery(ENVIRONMENT_ID, BUILD_ID);
    configureQueries([target, other, org, logs]);
    const mounted = mountDetail({
      environment: ENVIRONMENT,
      status: buildStatus(ENVIRONMENT_ID, null),
      organizationId: undefined,
    });

    press(mounted.root, 'build');
    await settleMutation({ status: 'accepted', buildId: BUILD_ID, created: true });
    await waitFor(() => state.count[target.id] === 1);
    await flush();

    expect(state.count).toEqual({ [target.id]: 1, [other.id]: 0, [org.id]: 0, [logs.id]: 0 });
  });

  it('invalidates only the exact status and logs of the canceled build', async () => {
    const target = statusQuery(ENVIRONMENT_ID);
    const other = statusQuery(OTHER_ENVIRONMENT_ID);
    const org = statusQuery(ENVIRONMENT_ID, ORGANIZATION_ID);
    const targetLogs = logsQuery(ENVIRONMENT_ID, BUILD_ID);
    const otherBuildLogs = logsQuery(ENVIRONMENT_ID, OTHER_BUILD_ID);
    const otherEnvLogs = logsQuery(OTHER_ENVIRONMENT_ID, BUILD_ID);
    const orgLogs = logsQuery(ENVIRONMENT_ID, BUILD_ID, ORGANIZATION_ID);
    configureQueries([target, other, org, targetLogs, otherBuildLogs, otherEnvLogs, orgLogs]);
    const mounted = mountDetail({
      environment: ENVIRONMENT,
      status: buildStatus(ENVIRONMENT_ID, BUILD),
      organizationId: undefined,
    });

    press(mounted.root, 'cancel', BUILD_ID);
    await settleMutation({ status: 'canceled' });
    await waitFor(() => state.count[target.id] === 1 && state.count[targetLogs.id] === 1);
    await flush();

    expect(state.inputs[0]?.buildId).toBe(BUILD_ID);
    expect(state.count).toEqual({
      [target.id]: 1,
      [other.id]: 0,
      [org.id]: 0,
      [targetLogs.id]: 1,
      [otherBuildLogs.id]: 0,
      [otherEnvLogs.id]: 0,
      [orgLogs.id]: 0,
    });
  });

  it('keeps organization-scoped invalidations exact to the organization', async () => {
    const orgTarget = statusQuery(ENVIRONMENT_ID, ORGANIZATION_ID);
    const personalSameEnv = statusQuery(ENVIRONMENT_ID);
    const orgOtherEnv = statusQuery(OTHER_ENVIRONMENT_ID, ORGANIZATION_ID);
    configureQueries([orgTarget, personalSameEnv, orgOtherEnv]);
    const mounted = mountDetail({
      environment: ENVIRONMENT,
      status: buildStatus(ENVIRONMENT_ID, null),
      organizationId: ORGANIZATION_ID,
    });

    press(mounted.root, 'build');
    await settleMutation({ status: 'accepted', buildId: BUILD_ID, created: true });
    await waitFor(() => state.count[orgTarget.id] === 1);
    await flush();

    expect(state.inputs[0]?.organizationId).toBe(ORGANIZATION_ID);
    expect(state.count).toEqual({
      [orgTarget.id]: 1,
      [personalSameEnv.id]: 0,
      [orgOtherEnv.id]: 0,
    });
  });

  it('uses mutation variables when the environment prop changes in flight', async () => {
    const original = statusQuery(ENVIRONMENT_ID);
    const replacement = statusQuery(OTHER_ENVIRONMENT_ID);
    configureQueries([original, replacement]);
    const mounted = mountDetail({
      environment: ENVIRONMENT,
      status: buildStatus(ENVIRONMENT_ID, null),
      organizationId: undefined,
    });

    press(mounted.root, 'build');
    await waitFor(() => state.pending !== null);
    TestRenderer.act(() => {
      mounted.update(
        <DetailTree
          environment={{ ...ENVIRONMENT, id: OTHER_ENVIRONMENT_ID, name: 'Replacement lab' }}
          status={buildStatus(OTHER_ENVIRONMENT_ID, null)}
          organizationId={undefined}
        />
      );
    });
    await settleMutation({ status: 'accepted', buildId: BUILD_ID, created: true });
    await waitFor(() => state.count[original.id] === 1);
    await flush();

    expect(state.inputs[0]?.environmentId).toBe(ENVIRONMENT_ID);
    expect(state.count).toEqual({ [original.id]: 1, [replacement.id]: 0 });
  });

  it('invalidates only matching environment batch status queries on build', async () => {
    const matching = batchStatusQuery([ENVIRONMENT_ID, OTHER_ENVIRONMENT_ID]);
    const unrelatedEnvironment = batchStatusQuery([OTHER_ENVIRONMENT_ID]);
    const otherOrganization = batchStatusQuery([ENVIRONMENT_ID], ORGANIZATION_ID);
    const matchingOrganization = batchStatusQuery(
      [ENVIRONMENT_ID, OTHER_ENVIRONMENT_ID],
      ORGANIZATION_ID
    );
    configureQueries([matching, unrelatedEnvironment, otherOrganization, matchingOrganization]);
    const mounted = mountDetail({
      environment: ENVIRONMENT,
      status: buildStatus(ENVIRONMENT_ID, null),
      organizationId: undefined,
    });

    press(mounted.root, 'build');
    await settleMutation({ status: 'accepted', buildId: BUILD_ID, created: true });
    await waitFor(() => state.count[matching.id] === 1);
    await flush();

    expect(state.count).toEqual({
      [matching.id]: 1,
      [unrelatedEnvironment.id]: 0,
      [otherOrganization.id]: 0,
      [matchingOrganization.id]: 0,
    });
  });

  it('renders published snapshot details and warnings, and loads the snapshot log only when expanded', async () => {
    const publishedLogs = logsQuery(ENVIRONMENT_ID, PUBLISHED_BUILD_ID);
    configureQueries([publishedLogs]);
    const mounted = mountDetail({
      environment: ENVIRONMENT,
      status: publishedStatus(),
      organizationId: undefined,
      observeQueries: false,
    });
    await flush();

    const text = mounted.root.findAllByType('Text').map(node => {
      const { children } = node.props as { children?: unknown };
      return typeof children === 'string' ? children : '';
    });
    expect(text).toContain('picker-lab/private-repo · abcdef12');
    expect(text).toContain('agentChat.environment.snapshotCloneAndSetup');
    expect(text).toContain('agentChat.environment.snapshotDurationNote');
    expect(text).toContain('agentChat.environment.buildSetupBudget');
    expect(text).toContain('agentChat.environment.buildBackoff');

    const logSections = mounted.root.findAllByType('BuildLogSection');
    const publishedSection = logSections.find(
      section => section.props.label === 'agentChat.environment.snapshotBuildLogs'
    );
    if (!publishedSection) {
      throw new Error('The snapshot build log section did not render');
    }
    expect(state.count[publishedLogs.id]).toBe(0);
    TestRenderer.act(() => {
      (publishedSection.props.onToggle as () => void)();
    });
    await waitFor(() => state.count[publishedLogs.id] === 1);
  });

  it('scopes batch status invalidation to the canceled build organization', async () => {
    const personalSameEnvironment = batchStatusQuery([ENVIRONMENT_ID]);
    const orgMatching = batchStatusQuery([ENVIRONMENT_ID, OTHER_ENVIRONMENT_ID], ORGANIZATION_ID);
    const orgOtherEnvironment = batchStatusQuery([OTHER_ENVIRONMENT_ID], ORGANIZATION_ID);
    configureQueries([personalSameEnvironment, orgMatching, orgOtherEnvironment]);
    const mounted = mountDetail({
      environment: ENVIRONMENT,
      status: buildStatus(ENVIRONMENT_ID, BUILD),
      organizationId: ORGANIZATION_ID,
    });

    press(mounted.root, 'cancel', BUILD_ID);
    await settleMutation({ status: 'canceled' });
    await waitFor(() => state.count[orgMatching.id] === 1);
    await flush();

    expect(state.count).toEqual({
      [personalSameEnvironment.id]: 0,
      [orgMatching.id]: 1,
      [orgOtherEnvironment.id]: 0,
    });
  });
});
