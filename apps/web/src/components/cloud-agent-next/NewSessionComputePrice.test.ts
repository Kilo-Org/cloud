/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- @swc/jest does not hoist jest.mock above imports, so the component loads after mocks register. */
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { NewSessionComputePrice as NewSessionComputePriceComponent } from './NewSessionComputePrice';

Object.assign(globalThis, { React });

let mockStatus:
  | {
      policy?: 'charged' | 'shadow' | 'exempt';
      admitted?: boolean;
      billingMode?: 'paid' | 'shadow';
    }
  | undefined;
let mockRates: { instance: string; hourlyUsd: number | null; available: boolean }[] | undefined;
const mockSelection = {
  enabled: true,
  defaultDestination: {
    provider: { id: 'cloudflare-containers', account: 'kilo' },
    instanceType: 'standard-3',
  },
  options: [],
};
const mockQueryOptions: Array<Record<string, unknown>> = [];

jest.mock('@tanstack/react-query', () => ({
  useQuery: (options: { __kind?: string } & Record<string, unknown>) => {
    mockQueryOptions.push(options);
    return options.__kind === 'rates' ? { data: mockRates } : { data: mockSelection };
  },
}));
jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    organizations: {
      cloudAgentNext: {
        getSandboxSelectionOptions: {
          queryOptions: (input: unknown) => ({ __kind: 'selection', input }),
        },
      },
    },
    cloudAgentNext: {
      getSandboxSelectionOptions: {
        queryOptions: (input: unknown) => ({ __kind: 'selection', input }),
      },
    },
    computeBilling: { rates: { queryOptions: () => ({ __kind: 'rates' }) } },
  }),
}));
jest.mock('@/hooks/useComputePolicy', () => ({
  useComputePolicy: () => mockStatus,
}));

const { NewSessionComputePrice } = require('./NewSessionComputePrice') as {
  NewSessionComputePrice: typeof NewSessionComputePriceComponent;
};

function render(
  props: Partial<React.ComponentProps<typeof NewSessionComputePriceComponent>> = {}
): string {
  mockQueryOptions.length = 0;
  return renderToStaticMarkup(
    createElement(NewSessionComputePrice, {
      repository: undefined,
      environment: null,
      ...props,
    })
  );
}

describe('NewSessionComputePrice', () => {
  beforeEach(() => {
    mockStatus = { policy: 'charged', admitted: true, billingMode: 'paid' };
    mockRates = [{ instance: 'standard-3', hourlyUsd: 0.18, available: true }];
  });

  it('stays hidden while rates or policy are pending', () => {
    mockRates = undefined;
    expect(render()).toBe('');
    mockRates = [{ instance: 'standard-3', hourlyUsd: 0.18, available: true }];
    mockStatus = undefined;
    expect(render()).toBe('');
  });

  it('shows the current compute price in paid mode', () => {
    expect(render()).toContain('Compute price: ~$0.18/hr');
  });

  it('shows an upcoming compute price in omitted-policy shadow mode', () => {
    mockStatus = { billingMode: 'shadow' };
    expect(render()).toContain('Upcoming compute price: ~$0.18/hr');
  });

  it('labels a shadow rollout policy without a price', () => {
    mockStatus = { policy: 'shadow', admitted: true, billingMode: 'shadow' };
    expect(render()).toContain('Compute: No charge (rollout)');
    expect(render()).not.toContain('~$0.18/hr');
  });

  it('stays hidden when the matching SKU is unavailable or missing', () => {
    mockRates = [{ instance: 'standard-3', hourlyUsd: 0.18, available: false }];
    expect(render()).toBe('');
    mockRates = [{ instance: 'standard-4', hourlyUsd: 0.36, available: true }];
    expect(render()).toBe('');
  });

  it('keeps policy labels ahead of rate availability', () => {
    mockStatus = { policy: 'exempt', admitted: true, billingMode: 'paid' };
    mockRates = [{ instance: 'standard-3', hourlyUsd: 0.18, available: false }];
    expect(render()).toContain('Compute: Included');
    expect(render()).not.toContain('Price unavailable');
  });

  it('defers the sandbox options query and hides the price until enabled', () => {
    const markup = render({ enabled: false });
    expect(markup).toBe('');
    const selection = mockQueryOptions.find(options => options.__kind === 'selection');
    expect(selection).toMatchObject({ enabled: false, input: {} });
  });

  it('scopes the enabled query to the selected repository and uses the empty default without one', () => {
    const withRepository = render({
      repository: { platform: 'github', fullName: 'acme/repo' },
      enabled: true,
    });
    expect(withRepository).toContain('Compute price: ~$0.18/hr');
    expect(mockQueryOptions.find(options => options.__kind === 'selection')).toMatchObject({
      enabled: true,
      input: { repositoryType: 'github', repositoryFullName: 'acme/repo' },
    });

    render({ repository: undefined, enabled: true });
    expect(mockQueryOptions.find(options => options.__kind === 'selection')).toMatchObject({
      enabled: true,
      input: {},
    });
  });
});
