import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type {
  FeedbackDialog as FeedbackDialogComponent,
  feedbackModelForSession as FeedbackModelForSession,
} from './FeedbackDialog';

type QueryOptions = {
  queryKey: unknown[];
  enabled?: boolean;
};

type MutationOptions = {
  onSuccess?: () => void;
};

let mockLastQueryOptions: QueryOptions | undefined;
let mockLastMutationOptions: MutationOptions | undefined;
const mockInvalidateQueries = jest.fn<(...args: unknown[]) => Promise<void>>(async () => undefined);

const mockTrpc = {
  cloudAgentNextFeedback: {
    list: {
      queryOptions: (input: unknown) => ({
        queryKey: [['cloudAgentNextFeedback', 'list'], { input, type: 'query' }],
        queryFn: async () => [],
      }),
    },
    create: {
      mutationOptions: (options: MutationOptions) => options,
    },
  },
};

jest.mock('@tanstack/react-query', () => ({
  useQuery: (options: QueryOptions) => {
    mockLastQueryOptions = options;
    return { data: [], isError: false, isPending: false };
  },
  useMutation: (options: MutationOptions) => {
    mockLastMutationOptions = options;
    return { mutate: jest.fn(), isPending: false, error: undefined, reset: jest.fn() };
  },
  useQueryClient: () => ({ invalidateQueries: mockInvalidateQueries }),
}));

const mockJotaiAtomSubscriptions = { count: 0 };

jest.mock('jotai', () => ({
  useAtomValue: () => {
    mockJotaiAtomSubscriptions.count += 1;
    return [];
  },
  useStore: () => ({
    get: (atom: unknown) => atom,
  }),
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => mockTrpc,
}));

jest.mock('./CloudAgentProvider', () => ({
  useManager: () => ({ atoms: {} }),
}));

jest.mock('lucide-react', () => ({
  Loader2: () => null,
  Check: () => null,
  History: () => null,
}));

jest.mock('@/components/ui/dialog', () => {
  const react = jest.requireActual<typeof React>('react');
  const passthrough = ({ children }: { children?: React.ReactNode }) =>
    react.createElement(react.Fragment, null, children);
  return {
    Dialog: passthrough,
    DialogContent: passthrough,
    DialogDescription: passthrough,
    DialogHeader: passthrough,
    DialogTitle: passthrough,
  };
});

jest.mock('@/components/ui/button', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    Button: ({ children, ...props }: { children?: React.ReactNode }) =>
      react.createElement('button', { type: 'button', ...props }, children),
  };
});

jest.mock('@/components/ui/textarea', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    Textarea: (props: Record<string, unknown>) => react.createElement('textarea', props),
  };
});

let FeedbackDialog: typeof FeedbackDialogComponent;
let feedbackModelForSession: typeof FeedbackModelForSession;

beforeAll(async () => {
  const feedbackModule = await import('./FeedbackDialog');
  FeedbackDialog = feedbackModule.FeedbackDialog;
  feedbackModelForSession = feedbackModule.feedbackModelForSession;
});

Object.assign(globalThis, { React });

function scopeOf(key: QueryOptions['queryKey']) {
  const queryOptions = key[1] as { feedbackScope?: unknown } | undefined;
  return queryOptions?.feedbackScope;
}

function renderDialog(currentUserId: string, organizationId?: string): QueryOptions['queryKey'] {
  mockLastQueryOptions = undefined;
  mockLastMutationOptions = undefined;
  renderToStaticMarkup(
    React.createElement(FeedbackDialog, {
      open: true,
      onOpenChange: () => undefined,
      currentUserId,
      organizationId,
      kiloSessionId: '00000000-0000-4000-8000-000000000001',
    })
  );
  if (!mockLastQueryOptions) throw new Error('FeedbackDialog did not query feedback history');
  return (mockLastQueryOptions as QueryOptions).queryKey;
}

describe('feedbackModelForSession', () => {
  it('retains the Gateway model only for Cloud Agent feedback', () => {
    expect(feedbackModelForSession('cloud-agent', 'anthropic/claude-sonnet-4')).toBe(
      'anthropic/claude-sonnet-4'
    );
    expect(feedbackModelForSession('remote', 'private-provider/private-model')).toBeUndefined();
    expect(feedbackModelForSession('read-only', 'private-provider/private-model')).toBeUndefined();
    expect(feedbackModelForSession(null, 'private-provider/private-model')).toBeUndefined();
  });
});

describe('FeedbackDialog history cache scoping', () => {
  beforeEach(() => {
    mockInvalidateQueries.mockReset();
    mockInvalidateQueries.mockResolvedValue(undefined);
    mockJotaiAtomSubscriptions.count = 0;
  });

  it('creates no jotai atom subscriptions while closed or open', () => {
    renderToStaticMarkup(
      React.createElement(FeedbackDialog, {
        open: false,
        onOpenChange: () => undefined,
        currentUserId: 'user_a',
      })
    );
    renderToStaticMarkup(
      React.createElement(FeedbackDialog, {
        open: true,
        onOpenChange: () => undefined,
        currentUserId: 'user_a',
      })
    );

    expect(mockJotaiAtomSubscriptions.count).toBe(0);
  });

  it('partitions history cache keys by signed-in user and organization', () => {
    const personalA = renderDialog('user_a');
    const personalB = renderDialog('user_b');
    const orgA = renderDialog('user_a', 'org_1');
    const orgB = renderDialog('user_b', 'org_1');
    const orgA2 = renderDialog('user_a', 'org_2');

    const keys = [personalA, personalB, orgA, orgB, orgA2].map(key => JSON.stringify(key));
    expect(new Set(keys).size).toBe(keys.length);
    expect(scopeOf(personalA)).toEqual({ userId: 'user_a', organizationId: null });
    expect(scopeOf(orgA)).toEqual({ userId: 'user_a', organizationId: 'org_1' });
  });

  it('invalidates only the current user and organization history key', () => {
    const currentScopeKey = renderDialog('user_a', 'org_1');
    const otherUserKey = renderDialog('user_b', 'org_1');
    const personalKey = renderDialog('user_a');

    renderDialog('user_a', 'org_1');
    mockLastMutationOptions?.onSuccess?.();

    expect(mockInvalidateQueries).toHaveBeenCalledTimes(1);
    expect(mockInvalidateQueries).toHaveBeenCalledWith({
      queryKey: currentScopeKey,
      exact: true,
    });
    expect(currentScopeKey).not.toEqual(otherUserKey);
    expect(currentScopeKey).not.toEqual(personalKey);
  });
});
