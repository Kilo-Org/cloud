import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseHTML } from 'linkedom';
import { sessionResumeShouldRetry } from '@/lib/cloud-agent/session-resume-target';
import { SessionResumeGate } from '@/app/(app)/cloud/(agent)/sessions/[sessionId]/SessionResumeGate';

const mockUseQuery = jest.fn();
const mockRouterReplace = jest.fn();
const mockQueryOptions = jest.fn((input: unknown) => ({
  queryKey: ['cliSessionsV2.get', input],
  queryFn: jest.fn(),
}));

jest.mock('@tanstack/react-query', () => ({
  useQuery: (...args: unknown[]) => mockUseQuery(...args),
}));

jest.mock('next/navigation', () => ({
  useRouter: () => ({ replace: mockRouterReplace }),
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    cliSessionsV2: {
      get: {
        queryOptions: (input: unknown) => mockQueryOptions(input),
      },
    },
  }),
}));

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ href, children }: { href: string; children: React.ReactNode }) =>
    React.createElement('a', { href }, children),
}));

jest.mock('@/components/ui/button', () => ({
  Button: ({
    children,
    onClick,
    disabled,
  }: {
    children?: React.ReactNode;
    onClick?: () => void;
    disabled?: boolean;
  }) => React.createElement('button', { onClick, disabled }, children),
}));

type QueryOptions = {
  enabled?: boolean;
  retry?: (failureCount: number, error: unknown) => boolean;
};

type QueryState = {
  data: unknown;
  error: { data?: { code?: string; authRequired?: boolean } } | null;
  isLoading?: boolean;
  isFetching?: boolean;
  refetch?: () => Promise<unknown>;
};

function renderGate(state: QueryState, initialFailed?: boolean) {
  mockUseQuery.mockReturnValue({
    data: state.data,
    error: state.error,
    isLoading: state.isLoading ?? false,
    isFetching: state.isFetching ?? false,
    refetch: state.refetch ?? jest.fn(),
  });
  const html = renderToStaticMarkup(
    React.createElement(SessionResumeGate, {
      sessionId: 'ses_123',
      anchorMessageId: 'msg_9',
      initialFailed,
    })
  );
  const { document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
  const options = mockUseQuery.mock.calls[0]?.[0] as QueryOptions;
  return { html, document, options };
}

describe('SessionResumeGate', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockQueryOptions.mockImplementation((input: unknown) => ({
      queryKey: ['cliSessionsV2.get', input],
      queryFn: jest.fn(),
    }));
  });

  it('renders the retry panel immediately without a mount-time query when initialFailed', () => {
    const { document, options } = renderGate(
      { data: undefined, error: null, isLoading: false, isFetching: false },
      true
    );

    expect(options.enabled).toBe(false);
    expect(options.retry).toBe(sessionResumeShouldRetry);
    expect(document.querySelector('h1')?.textContent).toBe("Couldn't load session");
    expect(document.querySelector('button')?.textContent).toBe('Retry');
  });

  it('renders terminal denials as a refusal and performs zero retries', () => {
    for (const [code, heading] of [
      ['NOT_FOUND', 'Not found'],
      ['UNAUTHORIZED', 'Access denied'],
      ['FORBIDDEN', 'Access denied'],
    ] as const) {
      jest.clearAllMocks();
      const error = { data: { code } };
      const { document, options } = renderGate({ data: undefined, error });

      expect(document.querySelector('h1')?.textContent).toBe(heading);
      expect(document.querySelector('a')?.getAttribute('href')).toBe('/cloud/sessions');
      expect(options.retry?.(0, error)).toBe(false);
      expect(options.retry?.(1, error)).toBe(false);
    }
  });

  it('performs zero retries when sign-in has expired', () => {
    const error = { data: { code: 'UNAUTHORIZED', authRequired: true } };
    const { options } = renderGate({ data: undefined, error });

    expect(options.retry?.(0, error)).toBe(false);
  });

  it('retries a transient failure at most once', () => {
    const error = { data: { code: 'INTERNAL_SERVER_ERROR' } };
    const { document, options } = renderGate({ data: undefined, error });

    expect(options.retry?.(0, error)).toBe(true);
    expect(options.retry?.(1, error)).toBe(false);
    expect(document.querySelector('h1')?.textContent).toBe("Couldn't load session");
  });
});
