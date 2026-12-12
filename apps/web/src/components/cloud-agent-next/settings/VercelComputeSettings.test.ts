import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import React, { createElement } from 'react';
Object.assign(globalThis, { React });
import { renderToStaticMarkup } from 'react-dom/server';
import type { VercelComputeSettings as VercelComputeSettingsComponent } from './VercelComputeSettings';

const mockData = jest.fn();
jest.mock('@/hooks/useVercelComputeData', () => ({ useVercelComputeData: () => mockData() }));

const { VercelComputeSettings } = jest.requireActual<{
  VercelComputeSettings: typeof VercelComputeSettingsComponent;
}>('./VercelComputeSettings');

function mutation() {
  return {
    isPending: false,
    isError: false,
    isSuccess: false,
    error: null,
    data: undefined,
    reset: jest.fn(),
  };
}

function data() {
  return {
    enrollmentState: 'enrolled',
    isEnrolled: true,
    status: null,
    isSetupFormVisible: true,
    discoverTeamsMutation: mutation(),
    discoverProjectsMutation: mutation(),
    addMutation: mutation(),
    retryMutation: mutation(),
    upgradeMutation: mutation(),
    removeMutation: mutation(),
    teams: undefined,
    projects: undefined,
    dispatchDiscoverTeams: jest.fn(),
    dispatchDiscoverProjects: jest.fn(),
    dispatchAdd: jest.fn(),
    dispatchRetrySetup: jest.fn(),
    dispatchUpgradeRuntime: jest.fn(),
    dispatchRemove: jest.fn(),
  };
}

const queries = {
  enrollmentQuery: { isFetching: false, refetch: jest.fn() },
  statusQuery: { isError: false, isFetching: false, refetch: jest.fn() },
} as unknown as React.ComponentProps<typeof VercelComputeSettings>;

function render(): string {
  return renderToStaticMarkup(createElement(VercelComputeSettings, queries));
}

beforeEach(() => {
  mockData.mockReset();
  mockData.mockReturnValue(data());
});

describe('Vercel compute settings', () => {
  it('keeps the setup card title below the Vercel compute section heading', () => {
    const markup = render();

    expect(markup).toContain('Vercel compute');
    expect(markup).toContain('Connect your account');
    expect(markup).toContain('role="heading"');
    expect(markup).toContain('aria-level="5"');
    expect(markup).not.toContain('aria-level="2"');
  });
});
