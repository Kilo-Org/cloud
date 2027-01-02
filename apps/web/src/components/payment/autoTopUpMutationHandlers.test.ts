import type { QueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  createAutoTopUpInvalidationMutationCallbacks,
  createAutoTopUpRedirectMutationCallbacks,
} from './autoTopUpMutationHandlers';

jest.mock('sonner', () => ({
  toast: { success: jest.fn(), error: jest.fn(), info: jest.fn() },
}));

const mockToastInfo = jest.mocked(toast.info);
const mockToastSuccess = jest.mocked(toast.success);
const mockToastError = jest.mocked(toast.error);

describe('createAutoTopUpRedirectMutationCallbacks', () => {
  const globalWithWindow = globalThis as unknown as {
    window?: { location: { href: string } };
  };
  const originalWindow = globalWithWindow.window;

  beforeEach(() => {
    jest.clearAllMocks();
    globalWithWindow.window = { location: { href: 'https://example.test/current' } };
  });

  afterEach(() => {
    globalWithWindow.window = originalWindow;
  });

  it('shows the redirect toast and navigates to the checkout URL on success', () => {
    const callbacks = createAutoTopUpRedirectMutationCallbacks();

    callbacks.onSuccess({ redirectUrl: 'https://example.test/checkout' });

    expect(mockToastInfo).toHaveBeenCalledWith('Redirecting to update payment method...');
    expect(globalWithWindow.window?.location.href).toBe('https://example.test/checkout');
  });

  it('shows the checkout error toast on error', () => {
    const callbacks = createAutoTopUpRedirectMutationCallbacks();

    callbacks.onError();

    expect(mockToastError).toHaveBeenCalledWith('Failed to create checkout session');
  });
});

describe('createAutoTopUpInvalidationMutationCallbacks', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('keeps the query key lazy and invalidates on success', () => {
    const invalidateQueries = jest.fn();
    const queryClient = { invalidateQueries } as unknown as QueryClient;
    const getQueryKey = jest.fn(() => ['autoTopUp', { organizationId: 'org-1' }]);
    const callbacks = createAutoTopUpInvalidationMutationCallbacks({
      queryClient,
      getQueryKey,
      successMessage: 'Updated',
      errorMessage: 'Failed',
    });

    expect(getQueryKey).not.toHaveBeenCalled();
    expect(invalidateQueries).not.toHaveBeenCalled();

    callbacks.onError();

    expect(mockToastError).toHaveBeenCalledWith('Failed');
    expect(getQueryKey).not.toHaveBeenCalled();
    expect(invalidateQueries).not.toHaveBeenCalled();

    callbacks.onSuccess();

    expect(mockToastSuccess).toHaveBeenCalledWith('Updated');
    expect(getQueryKey).toHaveBeenCalledTimes(1);
    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: ['autoTopUp', { organizationId: 'org-1' }],
    });
  });
});
