import { describe, expect, it } from '@jest/globals';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

Object.assign(globalThis, { React });

let mockRates: { instance: string; hourlyUsd: number | null; available: boolean }[] | undefined;
let mockStatus: { policy?: 'charged' | 'shadow' | 'exempt'; admitted?: boolean } | undefined;

jest.mock('@tanstack/react-query', () => ({
  useQuery: () => ({ data: mockRates }),
}));
jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({ computeBilling: { rates: { queryOptions: () => ({}) } } }),
}));
jest.mock('@/hooks/useComputePolicy', () => ({
  useComputePolicy: () => mockStatus,
}));
jest.mock('./sandbox-status', () => ({
  sandboxComputeInstance: () => 'standard-3',
}));
jest.mock('./compute-runs', () => ({
  computeInstanceLabel: () => 'Standard 3',
}));

import { SandboxComputeRate } from './SandboxComputeRate';

function render(snapshot: unknown = {}) {
  return renderToStaticMarkup(createElement(SandboxComputeRate, { snapshot }));
}

describe('SandboxComputeRate', () => {
  beforeEach(() => {
    mockStatus = { policy: 'charged', admitted: true };
    mockRates = [{ instance: 'standard-3', hourlyUsd: 0.18, available: true }];
  });

  it('hides an unavailable SKU price even when a numeric hourly rate is stored', () => {
    mockRates = [{ instance: 'standard-3', hourlyUsd: 0.18, available: false }];
    const html = render();
    expect(html).toContain('Price unavailable');
    expect(html).not.toContain('$0.18');
  });

  it('formats an available hourly rate', () => {
    expect(render()).toContain('~$0.18/hr');
  });

  it('prefers policy labels over rates', () => {
    mockStatus = { policy: 'shadow', admitted: true };
    const html = render();
    expect(html).toContain('No charge (rollout)');
    expect(html).not.toContain('$0.18');
  });

  it('renders a dash while policy is unknown', () => {
    mockStatus = undefined;
    expect(render()).toContain('—');
  });
});
