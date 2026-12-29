import { type ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type EnvironmentBuildStatusRow } from '@/lib/cloud-environments/environment-build-copy';
import { TestRenderer } from '@/test/renderer';
import { renderWithProviders, waitFor } from '@/test/render-with-providers';

import {
  EnvironmentBuildRecoveryAction,
  EnvironmentBuildRecoverySheet,
} from './environment-build-recovery-sheet';

vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ bottom: 0, left: 0, right: 0, top: 0 }),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/ui/sheet', () => ({ Sheet: 'Sheet' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/icons', () => ({ Wrench: 'Wrench' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ foreground: '#000', mutedForeground: '#666' }),
}));
vi.mock('./environment-build-detail', () => ({ EnvironmentBuildDetail: 'EnvironmentBuildDetail' }));

type RefetchInterval = (query: {
  state: { data?: { activeBuild?: unknown } | undefined };
}) => number | false;

type QueryOptions = {
  enabled?: boolean;
  refetchInterval?: RefetchInterval;
};

const state = vi.hoisted<{
  inputs: Record<string, unknown>[];
  options: QueryOptions | undefined;
  status: EnvironmentBuildStatusRow | undefined;
  error: Error | null;
  queryCalls: number;
}>(() => ({
  inputs: [],
  options: undefined,
  status: undefined,
  error: null,
  queryCalls: 0,
}));

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    cloudEnvironments: {
      buildStatus: {
        queryOptions: (input: Record<string, unknown>, options: QueryOptions) => {
          state.inputs.push(input);
          state.options = options;
          return {
            queryKey: ['cloudEnvironments', 'buildStatus', input],
            queryFn: () => {
              state.queryCalls += 1;
              if (state.error !== null) {
                return Promise.reject(state.error);
              }
              if (state.status === undefined) {
                return new Promise<never>(() => undefined);
              }
              return Promise.resolve(state.status);
            },
            ...(state.status === undefined ? {} : { initialData: state.status }),
            ...options,
          };
        },
      },
    },
  }),
}));

const ENVIRONMENT_ID = '00000000-0000-4000-8000-000000000001';
const ORGANIZATION_ID = '00000000-0000-4000-8000-000000000002';
const BUILD_ID = '00000000-0000-4000-8000-000000000003';

const ACTIVE_STATUS = {
  environmentId: ENVIRONMENT_ID,
  supported: true,
  unsupportedReason: null,
  configurationRevision: 1,
  activeBuild: {
    buildId: BUILD_ID,
    revision: 1,
    trigger: 'manual',
    state: 'queued',
    outcome: null,
    step: null,
    failureReason: null,
    failureDetail: null,
    sourceCommit: null,
    sourceBranch: null,
    setupDurationMs: null,
    createdAt: 1,
    finishedAt: null,
    cleanup: 'not_started',
    logTruncated: false,
  },
  latestBuild: null,
  published: null,
  automaticBackoff: null,
  sessionPreparationBudgetMs: 600_000,
} as unknown as EnvironmentBuildStatusRow;

const SETTLED_STATUS = {
  ...ACTIVE_STATUS,
  activeBuild: null,
  latestBuild: { ...ACTIVE_STATUS.activeBuild, state: 'succeeded', finishedAt: 2 },
} as unknown as EnvironmentBuildStatusRow;

const cleanups: (() => void)[] = [];

async function render(element: ReactElement) {
  const view = await renderWithProviders(element);
  cleanups.push(view.unmount);
  return view;
}

function detailProps(renderer: TestRenderer.ReactTestRenderer) {
  return renderer.root.findByType('EnvironmentBuildDetail').props as {
    environment: { id: string; name: string };
    status: EnvironmentBuildStatusRow | undefined;
    buildStatusFailed: boolean;
    organizationId: string | undefined;
    description: string | undefined;
    showHeader: boolean;
    onBack: () => void;
    onClose: () => void;
    onRetryBuildStatus: () => void;
  };
}

beforeEach(() => {
  state.inputs = [];
  state.options = undefined;
  state.status = undefined;
  state.error = null;
  state.queryCalls = 0;
});

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
});

describe('EnvironmentBuildRecoveryAction', () => {
  it('opens the recovery sheet with the failed session environment and organization', async () => {
    const view = await render(
      <EnvironmentBuildRecoveryAction
        environmentId={ENVIRONMENT_ID}
        organizationId={ORGANIZATION_ID}
      />
    );

    const button = view.renderer.root.findByType('Button');
    expect(button.props.accessibilityLabel).toBe('agentChat.environment.viewBuild');
    expect(button.props.accessibilityHint).toBe('agentChat.environment.recoveryHint');
    expect(view.renderer.root.findByType('Sheet').props.visible).toBe(false);
    expect(state.options?.enabled).toBe(false);

    TestRenderer.act(() => {
      (button.props.onPress as () => void)();
    });

    expect(view.renderer.root.findByType('Sheet').props.visible).toBe(true);
    expect(state.options?.enabled).toBe(true);
    expect(state.inputs.at(-1)).toEqual({
      environmentId: ENVIRONMENT_ID,
      organizationId: ORGANIZATION_ID,
    });
    const detail = detailProps(view.renderer);
    expect(detail.environment).toEqual({
      id: ENVIRONMENT_ID,
      name: 'agentChat.environment.buildTitle',
    });
    expect(detail.organizationId).toBe(ORGANIZATION_ID);
    expect(detail.description).toBe('agentChat.environment.recoveryHint');
    expect(detail.showHeader).toBe(false);
  });
});

describe('EnvironmentBuildRecoverySheet', () => {
  it('polls the build status while a build is active and stops when it settles', async () => {
    state.status = ACTIVE_STATUS;
    const view = await render(
      <EnvironmentBuildRecoverySheet
        visible
        onClose={vi.fn<() => void>()}
        environmentId={ENVIRONMENT_ID}
        organizationId={undefined}
      />
    );

    expect(state.inputs.at(-1)).toEqual({ environmentId: ENVIRONMENT_ID });
    expect(state.options?.enabled).toBe(true);
    const refetchInterval = state.options?.refetchInterval;
    expect(typeof refetchInterval).toBe('function');
    expect(refetchInterval?.({ state: { data: { activeBuild: ACTIVE_STATUS.activeBuild } } })).toBe(
      3_000
    );
    expect(refetchInterval?.({ state: { data: { activeBuild: null } } })).toBe(false);
    expect(refetchInterval?.({ state: { data: undefined } })).toBe(false);

    await waitFor(() => detailProps(view.renderer).status === ACTIVE_STATUS);
    expect(detailProps(view.renderer).buildStatusFailed).toBe(false);
  });

  it('passes loading and failed reads through to the build detail', async () => {
    const loading = await render(
      <EnvironmentBuildRecoverySheet
        visible
        onClose={vi.fn<() => void>()}
        environmentId={ENVIRONMENT_ID}
        organizationId={ORGANIZATION_ID}
      />
    );
    expect(detailProps(loading.renderer).status).toBeUndefined();
    expect(detailProps(loading.renderer).buildStatusFailed).toBe(false);
    loading.unmount();
    cleanups.splice(cleanups.indexOf(loading.unmount), 1);

    state.error = new Error('build status unavailable');
    const failed = await render(
      <EnvironmentBuildRecoverySheet
        visible
        onClose={vi.fn<() => void>()}
        environmentId={ENVIRONMENT_ID}
        organizationId={ORGANIZATION_ID}
      />
    );
    await waitFor(() => detailProps(failed.renderer).buildStatusFailed);
    expect(detailProps(failed.renderer).status).toBeUndefined();
  });

  it('retries the status read and closes through both sheet callbacks', async () => {
    state.status = SETTLED_STATUS;
    const onClose = vi.fn<() => void>();
    const view = await render(
      <EnvironmentBuildRecoverySheet
        visible
        onClose={onClose}
        environmentId={ENVIRONMENT_ID}
        organizationId={ORGANIZATION_ID}
      />
    );
    await waitFor(() => detailProps(view.renderer).status === SETTLED_STATUS);
    const callsBeforeRetry = state.queryCalls;

    TestRenderer.act(() => {
      detailProps(view.renderer).onRetryBuildStatus();
    });
    await waitFor(() => state.queryCalls > callsBeforeRetry);

    TestRenderer.act(() => {
      detailProps(view.renderer).onBack();
      detailProps(view.renderer).onClose();
    });
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});
