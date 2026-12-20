// The client hooks and the dialog primitives are stubbed before the component
// module is loaded: @swc/jest emits the static imports first, so every render
// goes through the fresh-module helper below.
jest.mock('next/navigation', () => ({
  useRouter: () => ({ replace: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

jest.mock('@/components/ui/dialog', () => ({
  Dialog: ({ children }: { children: ReactNode }) => children,
  DialogContent: ({ children }: { children: ReactNode }) => children,
  DialogHeader: ({ children }: { children: ReactNode }) => children,
  DialogTitle: ({ children }: { children: ReactNode }) => children,
  DialogDescription: ({ children }: { children: ReactNode }) => children,
  DialogFooter: ({ children }: { children: ReactNode }) => children,
}));

import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { ReactNode } from 'react';
import type { OpenAiChatGptStatus } from '@/lib/openai-chatgpt/status';
import { CHATGPT_USAGE_SETTINGS_URL } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/usage-limit';
import {
  canManageSharedServices,
  type ChatGptSharedServicesCardViewProps,
} from './ChatGptSharedServicesCard';

const ORG_ID = '00000000-0000-4000-8000-000000000001';

type StatusMutationOptions = {
  onMutate?: () => Promise<unknown> | unknown;
  onSuccess?: (status: OpenAiChatGptStatus) => unknown;
  onError?: (error: unknown) => unknown;
  onSettled?: (status: OpenAiChatGptStatus | undefined) => unknown;
};
const mockStatusQueryOptions = jest.fn((input: unknown, options: Record<string, unknown> = {}) => ({
  queryKey: ['openAiChatGpt', 'status', input],
  queryFn: async () => undefined,
  ...options,
}));
const mockMutationOptions = jest.fn((options: Record<string, unknown> = {}) => ({
  ...options,
  mutationFn: jest.fn(),
}));
const mockDisconnectMutationOptions = jest.fn((options: StatusMutationOptions = {}) => ({
  ...options,
  mutationFn: jest.fn(),
}));
const mockSetEnabledMutationOptions = jest.fn((options: StatusMutationOptions = {}) => ({
  ...options,
  mutationFn: jest.fn(),
}));
const mockTrpc = {
  openAiChatGpt: {
    status: {
      queryOptions: mockStatusQueryOptions,
      queryKey: (input: unknown) => ['openAiChatGpt', 'status', input],
    },
    disconnect: { mutationOptions: mockDisconnectMutationOptions },
    setEnabled: { mutationOptions: mockSetEnabledMutationOptions },
  },
  user: { linkAuthProvider: { mutationOptions: mockMutationOptions } },
};
const mockStatusQueryResult: {
  data: OpenAiChatGptStatus | undefined;
  isError: boolean;
  refetch: () => Promise<void>;
} = { data: undefined, isError: false, refetch: async () => undefined };
const mockUseMutationResult = {
  mutate: jest.fn(),
  mutateAsync: jest.fn(async () => undefined),
  isPending: false,
  isError: false,
  error: undefined,
  reset: jest.fn(),
};
const mockSetQueryData = jest.fn();
const mockInvalidateQueries = jest.fn();
const mockCancelQueries = jest.fn();
const mockQueryClient = {
  setQueryData: mockSetQueryData,
  invalidateQueries: mockInvalidateQueries,
  cancelQueries: mockCancelQueries,
};
jest.mock('@/lib/trpc/utils', () => ({ useTRPC: () => mockTrpc }));
jest.mock('@tanstack/react-query', () => ({
  useQuery: () => mockStatusQueryResult,
  useMutation: () => mockUseMutationResult,
  useQueryClient: () => mockQueryClient,
}));
jest.mock('@/components/profile/SignInMethodCodeDialog', () => ({
  SignInMethodCodeDialog: () => null,
}));

const CARD_TITLE = 'OpenAI (ChatGPT) for shared services';
const CONNECT_LABEL = 'Connect an OpenAI account';
const USAGE_LINK_SUMMARY = 'View and manage your ChatGPT usage';
const CONNECTED_AT = '2026-09-16T00:00:00.000Z';

async function render(props: ChatGptSharedServicesCardViewProps): Promise<string> {
  jest.resetModules();
  const [card, react, server] = await Promise.all([
    import('./ChatGptSharedServicesCard'),
    import('react'),
    import('react-dom/server'),
  ]);
  return server.renderToStaticMarkup(
    react.createElement(card.ChatGptSharedServicesCardView, props)
  );
}

function connectedStatus(overrides: Partial<OpenAiChatGptStatus> = {}): OpenAiChatGptStatus {
  return {
    state: 'connected',
    email: 'shared@example.com',
    subject: 'subject-1',
    connectedAt: CONNECTED_AT,
    ...overrides,
  } as OpenAiChatGptStatus;
}

describe('ChatGptSharedServicesCardView', () => {
  it('offers the connect action while no account is connected', async () => {
    const html = await render({ status: { state: 'disconnected' } });

    expect(html).toContain(CARD_TITLE);
    expect(html).toContain(CONNECT_LABEL);
    expect(html).toContain('Kilo shared services use it');
    expect(html).not.toContain(USAGE_LINK_SUMMARY);
  });

  it('names the connected account, its scope, the usage link and a disconnect action', async () => {
    const html = await render({ status: connectedStatus() });

    expect(html).toContain('Connected as shared@example.com');
    expect(html).toContain('It is not your own connection.');
    expect(html).toContain(USAGE_LINK_SUMMARY);
    expect(html).toContain(CHATGPT_USAGE_SETTINGS_URL);
    expect(html).toContain('Disconnect');
    expect(html).not.toContain(CONNECT_LABEL);
  });

  it('shows the Use for requests switch beside the Connected badge while enabled', async () => {
    const html = await render({ status: connectedStatus({ enabled: true }) });

    expect(html).toContain('Use for requests');
    expect(html).toContain('role="switch"');
    expect(html).toContain('aria-checked="true"');
    expect(html).toContain('>Connected<');
    expect(html).not.toContain('Turned off');
  });

  it('shows the Turned off badge and note, with the switch off, when disabled', async () => {
    const html = await render({ status: connectedStatus({ enabled: false }) });

    expect(html).toContain('>Turned off<');
    expect(html).toContain('Shared services do not use this account until it is turned back on.');
    expect(html).toContain('Use for requests');
    expect(html).toContain('aria-checked="false"');
    expect(html).not.toContain('>Connected<');
    expect(html).toContain('Disconnect');
  });

  it('does not show the switch for a failed connection', async () => {
    const html = await render({
      status: { state: 'error', errorMessage: 'Reconnect to continue.' },
    });

    expect(html).not.toContain('Use for requests');
  });

  it('offers reconnect and disconnect for a failed connection', async () => {
    const html = await render({
      status: {
        state: 'error',
        errorMessage: 'Your ChatGPT connection has expired. Reconnect to continue.',
      },
    });

    expect(html).toContain('Your ChatGPT connection has expired. Reconnect to continue.');
    expect(html).toContain('Reconnect');
    expect(html).toContain('Disconnect');
  });

  it('shows the reconnect requirement when the connector account is gone', async () => {
    const html = await render({
      status: {
        state: 'reconnect_required',
        email: 'shared@example.com',
        subject: 'subject-1',
        connectedAt: CONNECTED_AT,
        errorMessage:
          'The account that connected the shared-services ChatGPT connection for this organization is no longer available. An organization owner or admin can reconnect it.',
      },
    });

    expect(html).toContain('Needs reconnect');
    expect(html).toContain(
      'The account that connected the shared-services ChatGPT connection for this organization is no longer available. An organization owner or admin can reconnect it.'
    );
    expect(html).toContain('Reconnect');
    expect(html).toContain('Disconnect');
    expect(html).not.toContain(USAGE_LINK_SUMMARY);
  });

  it('falls back to its own reconnect copy when the status carries no message', async () => {
    const html = await render({
      status: { state: 'reconnect_required', email: 'shared@example.com' },
    });

    expect(html).toContain('An organization owner or admin can reconnect it.');
    expect(html).not.toContain(
      'The shared services ChatGPT connection is not available. Reconnect to continue.'
    );
  });

  it('shows the usage-limit message for a current plan limit', async () => {
    const html = await render({
      status: connectedStatus({
        usageLimit: { reachedAt: '2026-09-16T13:00:00.000Z', resetsAt: null, code: null },
      }),
    });

    expect(html).toContain('ChatGPT usage limit reached');
    expect(html).toContain('Review your usage settings in ChatGPT.');
    expect(html).toContain('Buy Kilo credits instead');
  });

  it('hides the usage-limit message once it is dismissed', async () => {
    const html = await render({
      status: connectedStatus({
        usageLimit: { reachedAt: '2026-09-16T13:00:00.000Z', resetsAt: null, code: null },
      }),
      isUsageLimitDismissed: true,
    });

    expect(html).not.toContain('ChatGPT usage limit reached');
  });

  it('reports a load failure with a retry', async () => {
    const html = await render({ status: undefined, hasLoadError: true });

    // The apostrophe is HTML-escaped in the markup, so the stable part is asserted.
    expect(html).toContain('load the shared services connection. Try again.');
    expect(html).toContain('Try again');
  });
});

describe('ChatGptSharedServicesCard status query', () => {
  beforeEach(() => {
    mockStatusQueryOptions.mockClear();
    mockDisconnectMutationOptions.mockClear();
    mockSetEnabledMutationOptions.mockClear();
    mockSetQueryData.mockClear();
    mockInvalidateQueries.mockClear();
    mockCancelQueries.mockClear();
    mockStatusQueryResult.data = undefined;
    mockStatusQueryResult.isError = false;
  });

  afterEach(() => {
    mockStatusQueryResult.data = undefined;
    mockStatusQueryResult.isError = false;
  });

  it('isolates the shared-services status read and retries only transient failures', async () => {
    jest.resetModules();
    const [card, react, server, retry] = await Promise.all([
      import('./ChatGptSharedServicesCard'),
      import('react'),
      import('react-dom/server'),
      import('@/components/profile/account-query-retry'),
    ]);
    mockStatusQueryOptions.mockClear();

    server.renderToStaticMarkup(
      react.createElement(card.ChatGptSharedServicesCard, {
        organizationId: ORG_ID,
        codeChallenge: null,
        onCodeChallengeChange: () => undefined,
      })
    );

    expect(mockStatusQueryOptions).toHaveBeenCalledWith(
      { organizationId: ORG_ID, scope: 'shared_services' },
      {
        trpc: { context: { skipBatch: true } },
        retry: retry.retryTransientAccountQuery,
        retryDelay: retry.accountQueryRetryDelay,
      }
    );
  });

  it('keeps showing hydrated status when a background refetch fails', async () => {
    jest.resetModules();
    mockStatusQueryResult.data = connectedStatus();
    mockStatusQueryResult.isError = true;
    const [card, react, server] = await Promise.all([
      import('./ChatGptSharedServicesCard'),
      import('react'),
      import('react-dom/server'),
    ]);

    const html = server.renderToStaticMarkup(
      react.createElement(card.ChatGptSharedServicesCard, {
        organizationId: ORG_ID,
        codeChallenge: null,
        onCodeChallengeChange: () => undefined,
      })
    );

    expect(html).toContain('Connected as shared@example.com');
    expect(html).not.toContain("We couldn't load the shared services connection. Try again.");
  });

  it('writes the disconnect response to the status cache before invalidating', async () => {
    jest.resetModules();
    const [card, react, server] = await Promise.all([
      import('./ChatGptSharedServicesCard'),
      import('react'),
      import('react-dom/server'),
    ]);
    server.renderToStaticMarkup(
      react.createElement(card.ChatGptSharedServicesCard, {
        organizationId: ORG_ID,
        codeChallenge: null,
        onCodeChallengeChange: () => undefined,
      })
    );
    const options = mockDisconnectMutationOptions.mock.calls[0]?.[0];
    const disconnected: OpenAiChatGptStatus = { state: 'disconnected' };
    const statusKey = [
      'openAiChatGpt',
      'status',
      { organizationId: ORG_ID, scope: 'shared_services' },
    ];

    await options?.onMutate?.();
    options?.onSuccess?.(disconnected);

    expect(mockCancelQueries).toHaveBeenCalledWith({ queryKey: statusKey });
    expect(mockSetQueryData).toHaveBeenCalledWith(statusKey, disconnected);
    expect(mockInvalidateQueries).toHaveBeenCalledWith({ queryKey: statusKey });
    expect(mockSetQueryData.mock.invocationCallOrder[0]).toBeLessThan(
      mockInvalidateQueries.mock.invocationCallOrder[0]
    );
  });

  it('writes the setEnabled response to the status cache before invalidating', async () => {
    jest.resetModules();
    const [card, react, server] = await Promise.all([
      import('./ChatGptSharedServicesCard'),
      import('react'),
      import('react-dom/server'),
    ]);
    server.renderToStaticMarkup(
      react.createElement(card.ChatGptSharedServicesCard, {
        organizationId: ORG_ID,
        codeChallenge: null,
        onCodeChallengeChange: () => undefined,
      })
    );
    const options = mockSetEnabledMutationOptions.mock.calls[0]?.[0];
    const disabled: OpenAiChatGptStatus = {
      state: 'connected',
      email: 'shared@example.com',
      subject: 'subject-1',
      connectedAt: CONNECTED_AT,
      enabled: false,
    };
    const statusKey = [
      'openAiChatGpt',
      'status',
      { organizationId: ORG_ID, scope: 'shared_services' },
    ];

    await options?.onMutate?.();
    options?.onSuccess?.(disabled);
    options?.onSettled?.(disabled);

    expect(mockCancelQueries).toHaveBeenCalledWith({ queryKey: statusKey });
    expect(mockSetQueryData).toHaveBeenCalledWith(statusKey, disabled);
    expect(mockInvalidateQueries).toHaveBeenCalledWith({ queryKey: statusKey });
    expect(mockSetQueryData.mock.invocationCallOrder[0]).toBeLessThan(
      mockInvalidateQueries.mock.invocationCallOrder[0]
    );
  });
});

describe('canManageSharedServices', () => {
  it('is true only for an owner or an admin', () => {
    expect(canManageSharedServices('owner')).toBe(true);
    expect(canManageSharedServices('admin')).toBe(true);
    expect(canManageSharedServices('member')).toBe(false);
    expect(canManageSharedServices('billing_manager')).toBe(false);
    expect(canManageSharedServices(undefined)).toBe(false);
  });
});
