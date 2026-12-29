/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- @swc/jest does not hoist jest.mock above imports, so the component loads after mocks register. */
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { SandboxComputeRate as SandboxComputeRateComponent } from './SandboxComputeRate';
import type { SessionDollarVisibilityProvider as SessionDollarVisibilityProviderComponent } from './session-dollar-visibility';

Object.assign(globalThis, { React });

let mockStatus:
  | {
      policy?: 'charged' | 'shadow' | 'exempt';
      admitted?: boolean;
      billingMode?: 'paid' | 'shadow';
    }
  | undefined;
let mockRates: { instance: string; hourlyUsd: number | null; available: boolean }[] | undefined;
let mockRatesQueryOptions: { enabled?: boolean } | undefined;
let mockComputePolicyArgs: unknown[] | undefined;

jest.mock('@tanstack/react-query', () => ({
  useQuery: (options: { enabled?: boolean }) => {
    mockRatesQueryOptions = options;
    return { data: mockRates };
  },
}));
jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    computeBilling: {
      rates: {
        queryOptions: (_input: unknown, options: { enabled?: boolean }) => ({
          queryKey: ['rates'],
          ...options,
        }),
      },
    },
  }),
}));
jest.mock('@/hooks/useComputePolicy', () => ({
  useComputePolicy: (...args: unknown[]) => {
    mockComputePolicyArgs = args;
    return mockStatus;
  },
}));
jest.mock('./sandbox-status', () => ({
  sandboxComputeInstance: () => 'standard-3',
}));
jest.mock('./compute-runs', () => ({
  computeInstanceLabel: () => 'Medium',
}));

const { SandboxComputeRate } = require('./SandboxComputeRate') as {
  SandboxComputeRate: typeof SandboxComputeRateComponent;
};
const { SessionDollarVisibilityProvider } = require('./session-dollar-visibility') as {
  SessionDollarVisibilityProvider: typeof SessionDollarVisibilityProviderComponent;
};

function render(): string {
  return renderToStaticMarkup(createElement(SandboxComputeRate, { snapshot: {} }));
}

describe('SandboxComputeRate', () => {
  beforeEach(() => {
    mockStatus = { policy: 'charged', admitted: true, billingMode: 'paid' };
    mockRates = [{ instance: 'standard-3', hourlyUsd: 0.18, available: true }];
    mockRatesQueryOptions = undefined;
    mockComputePolicyArgs = undefined;
  });

  it('shows the placeholder while rates or policy are pending', () => {
    mockRates = undefined;
    expect(render()).toContain('>—<');
    expect(render()).not.toContain('Price unavailable');
    mockRates = [{ instance: 'standard-3', hourlyUsd: 0.18, available: true }];
    mockStatus = undefined;
    expect(render()).toContain('>—<');
  });

  it('shows a paid rate without the upcoming label', () => {
    const html = render();
    expect(html).toContain('~$0.18/hr');
    expect(html).not.toContain('Upcoming compute price');
  });

  it('labels an omitted-policy shadow-mode rate as an upcoming price', () => {
    mockStatus = { billingMode: 'shadow' };
    expect(render()).toContain('Upcoming compute price: ~$0.18/hr');
  });

  it('shows policy labels while rates are loading or failed', () => {
    mockStatus = { policy: 'shadow', admitted: true, billingMode: 'shadow' };
    mockRates = undefined;
    const html = render();
    expect(html).toContain('No charge (rollout)');
    expect(html).not.toContain('>—<');
  });

  it('does not render an available=false rate as a numeric charge', () => {
    mockRates = [{ instance: 'standard-3', hourlyUsd: 0.18, available: false }];
    const html = render();
    expect(html).toContain('Price unavailable');
    expect(html).not.toContain('$0.18');
  });

  it('keeps policy labels ahead of rate availability', () => {
    mockStatus = { policy: 'shadow', admitted: true, billingMode: 'shadow' };
    mockRates = [{ instance: 'standard-3', hourlyUsd: 0.18, available: false }];
    expect(render()).toContain('No charge (rollout)');
    expect(render()).not.toContain('Price unavailable');
  });
});

describe('SandboxComputeRate hidden session dollars', () => {
  it('renders nothing and disables pricing queries when session dollar values are hidden', () => {
    mockStatus = { policy: 'charged', admitted: true, billingMode: 'paid' };
    mockRates = [{ instance: 'standard-3', hourlyUsd: 0.18, available: true }];
    const html = renderToStaticMarkup(
      createElement(SessionDollarVisibilityProvider, {
        hideDollarValues: true,
        children: createElement(SandboxComputeRate, { snapshot: {} }),
      })
    );
    expect(html).toBe('');
    expect(mockRatesQueryOptions?.enabled).toBe(false);
    expect(mockComputePolicyArgs?.[0]).toBeNull();
  });

  it('enables pricing queries while session dollar values are visible', () => {
    render();
    expect(mockRatesQueryOptions?.enabled).toBe(true);
    expect(mockComputePolicyArgs?.[0]).toBe('standard-3');
  });
});
