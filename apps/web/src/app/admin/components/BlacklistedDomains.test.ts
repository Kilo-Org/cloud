import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { toast } from 'sonner';
import { BlacklistedDomains } from './BlacklistedDomains';

Object.assign(globalThis, { React });

type SaveResult = {
  backfill: {
    blocked: number;
    remaining: boolean;
    failed: boolean;
    unconfirmedClosures: { 'session-ingest': number; 'event-service': number };
  };
};

const mockData = {
  domains: ['example.com'],
  version: 'a'.repeat(64),
  blocked_signup_tlds: [],
  updated_at: null,
  updated_by_email: null,
};

const mockNotCaptured = () => {
  throw new Error('Save callback was not captured');
};
let mockSaveOnSuccess: (result: SaveResult) => void = mockNotCaptured;

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    admin: {
      blacklistDomains: {
        get: { queryOptions: () => ({}), queryKey: () => ['blacklist-domains'] },
        stats: { queryKey: () => ['blacklist-stats'] },
        set: {
          mutationOptions: (options: { onSuccess?: (result: SaveResult) => void }) => options,
        },
      },
    },
  }),
}));

jest.mock('sonner', () => ({
  toast: { success: jest.fn(), warning: jest.fn(), error: jest.fn() },
}));

jest.mock('next/navigation', () => ({
  usePathname: () => '/admin/blacklisted-domains',
  useRouter: () => ({ replace: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

jest.mock('@tanstack/react-query', () => ({
  useQuery: () => ({ data: mockData, isLoading: false }),
  useMutation: (options: { onSuccess?: (result: SaveResult) => void }) => {
    mockSaveOnSuccess = options.onSuccess ?? mockNotCaptured;
    return { isPending: false, mutate: jest.fn() };
  },
  useQueryClient: () => ({ invalidateQueries: jest.fn() }),
}));

beforeEach(() => {
  jest.clearAllMocks();
});

function save(result: SaveResult) {
  mockSaveOnSuccess = mockNotCaptured;
  renderToStaticMarkup(React.createElement(BlacklistedDomains));
  mockSaveOnSuccess(result);
}

it('shows a separate warning when the save leaves unconfirmed closures', () => {
  save({
    backfill: {
      blocked: 2,
      remaining: false,
      failed: false,
      unconfirmedClosures: { 'session-ingest': 1, 'event-service': 2 },
    },
  });

  expect(toast.success).toHaveBeenCalledWith('Saved. Blocked 2 existing accounts.');
  expect(toast.warning).toHaveBeenCalledTimes(1);
  expect(toast.warning).toHaveBeenCalledWith('Socket closures unconfirmed', {
    description:
      'Accounts with unconfirmed closures, by service: session-ingest (1), event-service (2). A timeout can also mean a service closed the sockets without confirming it, so some sessions may still be open.',
  });
});

it('shows only the existing save toast when every closure is confirmed', () => {
  save({
    backfill: {
      blocked: 1,
      remaining: false,
      failed: false,
      unconfirmedClosures: { 'session-ingest': 0, 'event-service': 0 },
    },
  });

  expect(toast.success).toHaveBeenCalledWith('Saved. Blocked 1 existing account.');
  expect(toast.warning).not.toHaveBeenCalled();
});
