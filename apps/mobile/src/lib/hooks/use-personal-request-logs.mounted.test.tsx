import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  renderWithProviders,
  type RenderWithProvidersResult,
  waitFor,
} from '@/test/render-with-providers';

import { usePersonalRequestLogs } from './use-personal-request-logs';

const START_TIME = '2026-01-01T00:00:00.000Z';

const state = vi.hoisted(() => ({
  request: vi.fn<() => Promise<unknown>>(),
  inputs: [] as unknown[],
  options: [] as Record<string, unknown>[],
}));

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    requestLogs: {
      list: {
        queryOptions: (input: unknown, options: Record<string, unknown>) => {
          state.inputs.push(input);
          state.options.push(options);
          return {
            queryKey: ['requestLogs.list', input],
            queryFn: state.request,
            ...options,
          };
        },
      },
    },
  }),
}));

function Probe({ startTime }: Readonly<{ startTime: string | undefined }>): null {
  usePersonalRequestLogs(startTime);
  return null;
}

let tree: RenderWithProvidersResult | undefined = undefined;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  state.request.mockReset();
  state.request.mockResolvedValue([]);
  state.inputs = [];
  state.options = [];
});

afterEach(() => {
  tree?.unmount();
  tree = undefined;
});

describe('usePersonalRequestLogs', () => {
  it('omits startTime for the newest window so refetches ask the server for NOW()', async () => {
    tree = await renderWithProviders(createElement(Probe, { startTime: undefined }));
    await waitFor(() => state.request.mock.calls.length === 1);

    expect(state.inputs.at(-1)).toEqual({});
    expect(state.options.at(-1)).toMatchObject({
      networkMode: 'always',
      refetchOnReconnect: true,
    });
  });

  it('names an older window by its own startTime', async () => {
    tree = await renderWithProviders(createElement(Probe, { startTime: START_TIME }));
    await waitFor(() => state.request.mock.calls.length === 1);

    expect(state.inputs.at(-1)).toEqual({ startTime: START_TIME });
  });
});
