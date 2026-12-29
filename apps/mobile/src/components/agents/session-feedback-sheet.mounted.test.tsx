/* eslint-disable max-lines -- one mounted suite covers the pure helpers, all four history states, and submission context. */

import { type ComponentProps, createElement } from 'react';
import type * as ReactI18next from 'react-i18next';
import { type StoredMessage } from '@kilocode/cloud-agent-sdk';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';

import {
  buildRecentMessages,
  feedbackModelForSession,
  formatFeedbackError,
  SessionFeedbackSheet,
  SessionFeedbackSheetBody,
} from './session-feedback-sheet';

const historyItem = (
  id: string,
  feedbackText: string,
  createdAt: string | null
): { id: string; feedback_text: string; created_at: string | null } => ({
  id,
  feedback_text: feedbackText,
  created_at: createdAt,
});

const holder = vi.hoisted(() => ({
  utsUserId: 'user-1' as string | undefined,
  historyData: [] as { id: string; feedback_text: string; created_at: string | null }[],
  historyPending: false,
  historyError: null as unknown,
  refetch: vi.fn<() => void>(),
  mutationPending: false,
  mutationError: null as unknown,
  reset: vi.fn<() => void>(),
  mutate: vi.fn<(input: unknown) => void>(),
  mutationOnSuccess: undefined as (() => void) | undefined,
  invalidateQueries: vi.fn<(options: unknown) => void>(),
  capturedQuery: undefined as { queryKey: unknown; enabled?: boolean } | undefined,
  capturedListInput: undefined as unknown,
}));

const LIST_OPTIONS = {
  queryKey: [['cloudAgentNextFeedback', 'list'], { input: { limit: 5 }, type: 'query' }],
  queryFn: () => undefined,
};

vi.mock('@/lib/auth/auth-context', () => ({ useAuth: () => ({ utsUserId: holder.utsUserId }) }));
vi.mock('@tanstack/react-query', () => ({
  useQuery: (options: { queryKey: unknown; enabled?: boolean }) => {
    holder.capturedQuery = options;
    return {
      data: holder.historyData,
      isPending: holder.historyPending,
      isError: holder.historyError !== null,
      error: holder.historyError,
      refetch: holder.refetch,
    };
  },
  useQueryClient: () => ({ invalidateQueries: holder.invalidateQueries }),
  useMutation: (options?: { onSuccess?: () => void }) => {
    holder.mutationOnSuccess = options?.onSuccess;
    return {
      mutate: (input: unknown) => {
        holder.mutate(input);
      },
      isPending: holder.mutationPending,
      error: holder.mutationError,
      reset: holder.reset,
    };
  },
}));
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    cloudAgentNextFeedback: {
      list: {
        queryOptions: (input: unknown) => {
          holder.capturedListInput = input;
          return LIST_OPTIONS;
        },
      },
      create: {
        mutationOptions: (options: { onSuccess?: () => void }) => options,
      },
    },
  }),
}));
vi.mock('react-i18next', async importOriginal => {
  const actual = await importOriginal<typeof ReactI18next>();
  return {
    ...actual,
    useTranslation: () => ({ t: (key: string) => i18n.t(key) }),
  };
});
vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  useColorScheme: () => 'light',
  View: 'View',
  ScrollView: 'ScrollView',
  TextInput: 'TextInput',
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0 }),
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ good: '#24784A' }),
}));
vi.mock('@/components/ui/icons', () => ({
  AlertCircle: 'AlertCircle',
  Check: 'Check',
  MessageSquare: 'MessageSquare',
  RefreshCw: 'RefreshCw',
}));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('./session-page-sheet', () => ({ SessionPageSheet: 'SessionPageSheet' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/form-field', () => ({ FormField: 'FormField' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/section', () => ({ Section: 'Section' }));
vi.mock('@/components/empty-state', () => ({
  EmptyState: 'EmptyState',
  StateAction: 'StateAction',
}));
vi.mock('@/components/ui/accessible-status', () => ({ AccessibleStatus: 'AccessibleStatus' }));

const VALID_UUID = '00000000-0000-4000-8000-000000000010';
const VALID_ORGANIZATION_ID = '00000000-0000-4000-8000-000000000001';
const VALID_CLOUD_AGENT_SESSION_ID = 'workspace_00000000-0000-4000-8000-000000000020';

function textMessage(index: number, text: string): StoredMessage {
  return {
    info: {
      id: `msg-${index}`,
      sessionID: 'ses-fixture',
      role: index % 2 === 0 ? 'user' : 'assistant',
      time: { created: index },
    },
    parts: [{ type: 'text', text }],
  } as unknown as StoredMessage;
}

function findByType(
  root: TestRenderer.ReactTestInstance,
  type: string
): TestRenderer.ReactTestInstance[] {
  return root.findAll(node => node.type === type);
}

function firstByType(
  root: TestRenderer.ReactTestInstance,
  type: string
): TestRenderer.ReactTestInstance {
  const node = findByType(root, type)[0];
  if (!node) {
    throw new Error(`Missing ${type}`);
  }
  return node;
}

function textValues(root: TestRenderer.ReactTestInstance): string[] {
  return findByType(root, 'Text').flatMap(node =>
    (Array.isArray(node.props.children) ? node.props.children : [node.props.children]).filter(
      (value: unknown): value is string => typeof value === 'string'
    )
  );
}

function renderSheet(overrides: Partial<ComponentProps<typeof SessionFeedbackSheet>> = {}) {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(
      createElement(SessionFeedbackSheet, {
        visible: true,
        onClose: vi.fn<() => void>(),
        sessionId: VALID_UUID,
        cloudAgentSessionId: VALID_CLOUD_AGENT_SESSION_ID,
        organizationId: undefined,
        activeSessionType: 'cloud-agent',
        model: 'claude-sonnet',
        repository: 'kilo/repo',
        isStreaming: false,
        messages: [],
        ...overrides,
      })
    );
  });
  const renderer = ref.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  return renderer;
}

beforeEach(() => {
  holder.utsUserId = 'user-1';
  holder.historyData = [];
  holder.historyPending = false;
  holder.historyError = null;
  holder.refetch.mockClear();
  holder.mutationPending = false;
  holder.mutationError = null;
  holder.reset.mockClear();
  holder.mutate.mockClear();
  holder.mutationOnSuccess = undefined;
  holder.invalidateQueries.mockClear();
  holder.capturedQuery = undefined;
  holder.capturedListInput = undefined;
});

describe('feedback helpers', () => {
  it('carries the model only for Cloud Agent sessions', () => {
    expect(feedbackModelForSession('cloud-agent', 'claude-sonnet')).toBe('claude-sonnet');
    expect(feedbackModelForSession('cloud-agent', '')).toBeUndefined();
    expect(feedbackModelForSession('remote', 'claude-sonnet')).toBeUndefined();
    expect(feedbackModelForSession('read-only', 'claude-sonnet')).toBeUndefined();
    expect(feedbackModelForSession(null, 'claude-sonnet')).toBeUndefined();
  });

  it('builds the last five recent messages from text parts capped at 10,000 characters', () => {
    const messages = Array.from({ length: 6 }, (_, index) => {
      if (index === 5) {
        return textMessage(index, 'x'.repeat(10_500));
      }
      if (index === 4) {
        return textMessage(index, 'tail');
      }
      return textMessage(index, `message-${index}`);
    });
    const withNonText = {
      ...messages[4],
      parts: [
        { type: 'text', text: 'kept' },
        { type: 'tool', text: 'ignored' },
      ],
    } as unknown as StoredMessage;
    messages[4] = withNonText;

    const recent = buildRecentMessages(messages);

    expect(recent).toHaveLength(5);
    expect(recent[0]).toEqual({ role: 'assistant', text: 'message-1', ts: 1 });
    expect(recent[3]).toEqual({ role: 'user', text: 'kept', ts: 4 });
    expect(recent[4]).toEqual({ role: 'assistant', text: 'x'.repeat(10_000), ts: 5 });
  });

  it('shows the server message for throttled submissions and a localized fallback otherwise', () => {
    const t = (key: string) => `translated:${key}`;
    expect(
      formatFeedbackError(
        { data: { code: 'TOO_MANY_REQUESTS', message: 'Slow down and try later.' } },
        t
      )
    ).toBe('Slow down and try later.');
    expect(
      formatFeedbackError({ data: { code: 'INTERNAL_SERVER_ERROR', message: 'boom' } }, t)
    ).toBe('translated:agentChat.feedback.sendFailed');
  });
});

describe('SessionFeedbackSheet history states', () => {
  it('renders loading skeletons inside a row group', () => {
    holder.historyPending = true;
    const renderer = renderSheet();
    const groups = findByType(renderer.root, 'RowGroup');
    expect(groups.some(group => findByType(group, 'RowSkeleton').length > 0)).toBe(true);
    renderer.unmount();
  });

  it('renders the empty state when there is no history', () => {
    const renderer = renderSheet();
    const empty = findByType(renderer.root, 'EmptyState');
    expect(empty).toHaveLength(1);
    expect(empty[0]?.props.title).toBe(i18n.t('agentChat.feedback.historyEmptyTitle'));
    renderer.unmount();
  });

  it('renders the error state and retries from its action', () => {
    holder.historyError = { data: { code: 'INTERNAL_SERVER_ERROR' } };
    const renderer = renderSheet();
    const empty = findByType(renderer.root, 'EmptyState');
    expect(empty).toHaveLength(1);
    expect(empty[0]?.props.title).toBe(i18n.t('agentChat.feedback.historyErrorTitle'));
    const action = empty[0]?.props.action as
      | { props?: { label?: string; onPress?: () => void } }
      | undefined;
    expect(action?.props?.label).toBe(i18n.t('common.retry'));
    act(() => {
      action?.props?.onPress?.();
    });
    expect(holder.refetch).toHaveBeenCalledTimes(1);
    renderer.unmount();
  });

  it('renders happy history rows with clamped feedback text and timestamps', () => {
    holder.historyData = [
      historyItem('item-1', 'First feedback', '2026-12-28T10:00:00.000Z'),
      historyItem('item-2', 'Second feedback', null),
    ];
    const renderer = renderSheet();
    const texts = findByType(renderer.root, 'Text');
    const clamped = texts.find(node => node.props.children === 'First feedback');
    expect(clamped?.props.numberOfLines).toBe(2);
    expect(textValues(renderer.root)).toContain('Second feedback');
    const captions = texts.filter(node => node.props.variant === 'caption');
    expect(captions).toHaveLength(1);
    expect(typeof captions[0]?.props.children).toBe('string');
    renderer.unmount();
  });
});

describe('SessionFeedbackSheet query and submission', () => {
  it('fetches only while visible and signed in, scoping the cache key by account and organization', () => {
    const signedOut = renderSheet({ visible: false, organizationId: VALID_ORGANIZATION_ID });
    expect(holder.capturedQuery?.enabled).toBe(false);
    expect(JSON.stringify(holder.capturedQuery?.queryKey)).toContain('user-1');
    expect(JSON.stringify(holder.capturedQuery?.queryKey)).toContain(VALID_ORGANIZATION_ID);
    signedOut.unmount();

    holder.utsUserId = undefined;
    const anonymous = renderSheet({ visible: true });
    expect(holder.capturedQuery?.enabled).toBe(false);
    anonymous.unmount();

    holder.utsUserId = 'user-1';
    const signedIn = renderSheet({ visible: true });
    expect(holder.capturedQuery?.enabled).toBe(true);
    signedIn.unmount();
  });

  it('submits the exact session context payload, invalidates the exact key, and resets the draft', () => {
    const messages = Array.from({ length: 6 }, (_, index) =>
      textMessage(index, `message-${index}`)
    );
    const renderer = renderSheet({
      organizationId: VALID_ORGANIZATION_ID,
      isStreaming: true,
      messages,
    });

    const field = firstByType(renderer.root, 'FormField');
    act(() => {
      (field.props.onChangeText as (value: string) => void)('  Feedback text  ');
    });
    const submit = firstByType(renderer.root, 'Button');
    expect(submit.props.disabled).toBe(false);
    act(() => {
      (submit.props.onPress as () => void)();
    });

    expect(holder.mutate).toHaveBeenCalledWith({
      cloud_agent_session_id: VALID_CLOUD_AGENT_SESSION_ID,
      kilo_session_id: VALID_UUID,
      organization_id: VALID_ORGANIZATION_ID,
      feedback_text: 'Feedback text',
      session_type: 'cloud-agent',
      model: 'claude-sonnet',
      repository: 'kilo/repo',
      is_streaming: true,
      message_count: 6,
      recent_messages: buildRecentMessages(messages),
    });

    act(() => {
      holder.mutationOnSuccess?.();
    });
    expect(holder.invalidateQueries).toHaveBeenCalledWith({
      queryKey: holder.capturedQuery?.queryKey,
      exact: true,
    });
    expect(findByType(renderer.root, 'Button')[0]?.props.disabled).toBe(true);
    expect(textValues(renderer.root)).toContain(i18n.t('agentChat.feedback.thankYou'));
    renderer.unmount();
  });

  it('omits the model for non-Cloud-Agent sessions and drops invalid optional ids', () => {
    const renderer = renderSheet({
      activeSessionType: 'remote',
      model: 'claude-sonnet',
      repository: '',
      sessionId: 'ses-123',
      cloudAgentSessionId: 'workspace-fixture',
      organizationId: 'not-a-uuid',
    });
    const field = firstByType(renderer.root, 'FormField');
    act(() => {
      (field.props.onChangeText as (value: string) => void)('Feedback');
    });
    act(() => {
      (firstByType(renderer.root, 'Button').props.onPress as () => void)();
    });

    expect(holder.mutate).toHaveBeenCalledWith(
      expect.objectContaining({
        cloud_agent_session_id: undefined,
        kilo_session_id: undefined,
        organization_id: undefined,
        model: undefined,
        repository: undefined,
        session_type: 'remote',
      })
    );
    renderer.unmount();
  });

  it('shows the server message for rate limits and the localized fallback for other errors', () => {
    holder.mutationError = {
      data: { code: 'TOO_MANY_REQUESTS', message: 'Too many submissions.' },
    };
    const rateLimited = renderSheet();
    expect(findByType(rateLimited.root, 'AccessibleStatus')[0]?.props.message).toBe(
      'Too many submissions.'
    );
    rateLimited.unmount();

    holder.mutationError = { data: { code: 'INTERNAL_SERVER_ERROR', message: 'boom' } };
    const failed = renderSheet();
    expect(findByType(failed.root, 'AccessibleStatus')[0]?.props.message).toBe(
      i18n.t('agentChat.feedback.sendFailed')
    );
    failed.unmount();
  });
});

describe('SessionFeedbackSheetBody field reset', () => {
  it('remounts the uncontrolled field when resetToken changes', () => {
    const onSubmit = vi.fn<(text: string) => void>();
    const element = (resetToken: number) =>
      createElement(SessionFeedbackSheetBody, {
        resetToken,
        isPending: false,
        errorMessage: null,
        showSuccess: false,
        history: { status: 'empty' as const },
        onSubmit,
      });
    const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
    act(() => {
      ref.current = TestRenderer.create(element(0));
    });
    const renderer = ref.current;
    if (!renderer) {
      throw new Error('renderer was not created');
    }

    const field = firstByType(renderer.root, 'FormField');
    act(() => {
      (field.props.onChangeText as (value: string) => void)('draft text');
    });
    expect(firstByType(renderer.root, 'Button').props.disabled).toBe(false);
    act(() => {
      (firstByType(renderer.root, 'Button').props.onPress as () => void)();
    });
    expect(onSubmit).toHaveBeenCalledWith('draft text');

    act(() => {
      renderer.update(element(1));
    });
    expect(findByType(renderer.root, 'Button')[0]?.props.disabled).toBe(true);
    renderer.unmount();
  });
});
