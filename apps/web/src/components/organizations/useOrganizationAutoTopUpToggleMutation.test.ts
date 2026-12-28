import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type * as ReactQuery from '@tanstack/react-query';
import type * as Sonner from 'sonner';
import type * as AutoTopUpHookModule from './useOrganizationAutoTopUpToggleMutation';

type ToggleMutationOptions = {
  onSuccess?: (result: { redirectUrl: string } | { enabled: boolean }) => void;
  onError?: () => void;
};

jest.mock('@tanstack/react-query', () => ({
  useMutation: jest.fn(),
  useQueryClient: jest.fn(),
}));

jest.mock('sonner', () => ({
  toast: {
    info: jest.fn(),
    success: jest.fn(),
    error: jest.fn(),
  },
}));

jest.mock('@/lib/trpc/utils', () => {
  const trpc = {
    organizations: {
      autoTopUp: {
        toggle: {
          mutationOptions: (options: ToggleMutationOptions) => options,
        },
        getConfig: {
          queryKey: (input: { organizationId: string }) => ['autoTopUp', 'getConfig', input],
        },
      },
    },
  };
  return { useTRPC: () => trpc };
});

const { useMutation, useQueryClient } =
  jest.requireMock<typeof ReactQuery>('@tanstack/react-query');
const { toast } = jest.requireMock<typeof Sonner>('sonner');
const { useOrganizationAutoTopUpToggleMutation } = jest.requireActual<typeof AutoTopUpHookModule>(
  './useOrganizationAutoTopUpToggleMutation'
);

Object.assign(globalThis, { React });

const mockUseMutation = jest.mocked(useMutation);
const mockUseQueryClient = jest.mocked(useQueryClient);
const mockToastInfo = jest.mocked(toast.info);
const mockToastSuccess = jest.mocked(toast.success);
const mockToastError = jest.mocked(toast.error);

let capturedOptions: ToggleMutationOptions | undefined;
let mockInvalidateQueries: jest.Mock;
let mockWindowLocation: { href: string };

function renderHook(organizationId: string): ToggleMutationOptions {
  capturedOptions = undefined;
  function Probe() {
    useOrganizationAutoTopUpToggleMutation(organizationId);
    return null;
  }
  renderToStaticMarkup(createElement(Probe));
  return capturedOptions!;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockInvalidateQueries = jest.fn(() => Promise.resolve());
  mockUseQueryClient.mockReturnValue({
    invalidateQueries: mockInvalidateQueries,
  } as unknown as ReturnType<typeof useQueryClient>);
  mockUseMutation.mockImplementation(((options: ToggleMutationOptions) => {
    capturedOptions = options;
    return { mutate: jest.fn(), isPending: false };
  }) as unknown as typeof useMutation);
  mockWindowLocation = { href: 'https://example.test/' };
  Object.defineProperty(globalThis, 'window', {
    value: { location: mockWindowLocation },
    writable: true,
    configurable: true,
  });
});

describe('useOrganizationAutoTopUpToggleMutation', () => {
  it('redirects to set up payment method without showing a success toast or invalidating queries', () => {
    const options = renderHook('org-1');

    options.onSuccess?.({ redirectUrl: 'https://billing.example.test/setup' });

    expect(mockToastInfo).toHaveBeenCalledWith('Redirecting to set up payment method...');
    expect(mockWindowLocation.href).toBe('https://billing.example.test/setup');
    expect(mockToastSuccess).not.toHaveBeenCalled();
    expect(mockInvalidateQueries).not.toHaveBeenCalled();
  });

  it('shows the enabled toast and invalidates organization config on enable', () => {
    const options = renderHook('org-1');

    options.onSuccess?.({ enabled: true });

    expect(mockToastSuccess).toHaveBeenCalledWith('Automatic top up enabled');
    expect(mockInvalidateQueries).toHaveBeenCalledWith({
      queryKey: ['autoTopUp', 'getConfig', { organizationId: 'org-1' }],
    });
  });

  it('shows the disabled toast and invalidates organization config on disable', () => {
    const options = renderHook('org-2');

    options.onSuccess?.({ enabled: false });

    expect(mockToastSuccess).toHaveBeenCalledWith('Automatic top up disabled');
    expect(mockInvalidateQueries).toHaveBeenCalledWith({
      queryKey: ['autoTopUp', 'getConfig', { organizationId: 'org-2' }],
    });
  });

  it('shows an error toast when the mutation fails', () => {
    const options = renderHook('org-1');

    options.onError?.();

    expect(mockToastError).toHaveBeenCalledWith('Failed to update settings');
  });
});
