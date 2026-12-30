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
const mockSelectionQueries: { enabled?: boolean; __kind?: string }[] = [];
const mockSelection = {
  enabled: true,
  defaultDestination: {
    provider: { id: 'cloudflare-containers', account: 'kilo' },
    instanceType: 'standard-3',
  },
  options: [],
};

jest.mock('@tanstack/react-query', () => ({
  useQuery: (options: { __kind?: string; enabled?: boolean }) => {
    if (options.__kind === 'rates') return { data: mockRates };
    mockSelectionQueries.push(options);
    return { data: mockSelection };
  },
}));
jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    organizations: {
      cloudAgentNext: {
        getSandboxSelectionOptions: { queryOptions: () => ({ __kind: 'selection' }) },
      },
    },
    cloudAgentNext: {
      getSandboxSelectionOptions: { queryOptions: () => ({ __kind: 'selection' }) },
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

function render(enabled?: boolean): string {
  return renderToStaticMarkup(
    createElement(NewSessionComputePrice, {
      repository: undefined,
      environment: null,
      ...(enabled === undefined ? {} : { enabled }),
    })
  );
}

describe('NewSessionComputePrice', () => {
  beforeEach(() => {
    mockStatus = { policy: 'charged', admitted: true, billingMode: 'paid' };
    mockRates = [{ instance: 'standard-3', hourlyUsd: 0.18, available: true }];
    mockSelectionQueries.length = 0;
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

  it('disables the selection query and stays hidden when requested', () => {
    expect(render(false)).toBe('');
    expect(mockSelectionQueries.at(-1)?.enabled).toBe(false);
    expect(render()).toContain('Compute price');
    expect(mockSelectionQueries.at(-1)?.enabled).toBe(true);
  });
});
