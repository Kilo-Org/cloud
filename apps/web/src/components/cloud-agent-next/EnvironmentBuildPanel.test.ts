/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- @swc/jest does not hoist `jest.mock` above imports, so mocked modules are required after the mocks register. */
import { beforeEach, describe, expect, jest, test } from '@jest/globals';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type * as EnvironmentBuildPanelModule from './EnvironmentBuildPanel';
import { SessionDollarVisibilityProvider } from './session-dollar-visibility';

Object.assign(globalThis, { React: require('react') });

const mockStatus = {
  supported: true,
  published: null,
  activeBuild: null,
  latestBuild: null,
  automaticBackoff: null,
  sessionPreparationBudgetMs: 120_000,
  configurationRevision: 1,
};

jest.mock('@/hooks/useCloudAgentEnvironments', () => ({
  useEnvironmentBuildStatus: () => ({
    data: mockStatus,
    isLoading: false,
    isError: false,
    refetch: jest.fn(),
  }),
  useEnvironmentBuildLogs: () => ({ data: undefined }),
  useEnvironmentBuildMutations: () => ({
    requestBuild: jest.fn(),
    isRequesting: false,
    cancelBuild: jest.fn(),
  }),
}));

jest.mock('@/hooks/useComputeRatePresentation', () => ({
  useComputeRatePresentation: jest.fn(() => () => ({})),
}));

jest.mock('@/lib/cloud-agent/compute-price', () => ({
  formatBuildComputePrice: () => '$0.36/hr',
}));

jest.mock('sonner', () => ({
  toast: { success: jest.fn(), error: jest.fn() },
}));

const { EnvironmentBuildPanel } =
  require('./EnvironmentBuildPanel') as typeof EnvironmentBuildPanelModule;
const { useComputeRatePresentation } = require('@/hooks/useComputeRatePresentation') as {
  useComputeRatePresentation: jest.Mock;
};

function renderPanel(hideDollarValues?: boolean): string {
  const panel = createElement(EnvironmentBuildPanel, {
    environmentId: 'env-1',
    canManage: true,
    hasUnsavedChanges: false,
  });
  return renderToStaticMarkup(
    hideDollarValues === undefined
      ? panel
      : createElement(SessionDollarVisibilityProvider, { hideDollarValues, children: panel })
  );
}

describe('EnvironmentBuildPanel build compute price', () => {
  beforeEach(() => {
    useComputeRatePresentation.mockClear();
  });

  test('shows the hosted build price by default', () => {
    expect(renderPanel()).toContain('Kilo-hosted builds · $0.36/hr.');
    expect(useComputeRatePresentation).toHaveBeenCalledTimes(1);
  });

  test('hides the hosted build price and skips compute pricing hooks when hidden', () => {
    const html = renderPanel(true);
    expect(html).not.toContain('Kilo-hosted builds');
    expect(html).not.toContain('$');
    expect(useComputeRatePresentation).not.toHaveBeenCalled();
  });
});
