/* eslint-disable max-lines -- the mounted sheet suite covers every state, scope, and access path */
import * as Clipboard from 'expo-clipboard';
import { createElement, type ElementType } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { act, type ReactTestRenderer } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import {
  type CloudTriggerDelivery,
  type CloudTriggerRequestLogs,
} from '@/lib/cloud-triggers/trigger-draft';

import { TriggerDeliverySheet } from './trigger-delivery-sheet';

const router = vi.hoisted(() => ({ push: vi.fn() }));

const state = vi.hoisted(() => ({
  calls: [] as unknown[][],
  result: {
    isPending: false,
    isError: false,
    error: null as unknown,
    isFetching: false,
    data: undefined as unknown,
    refetch: vi.fn(),
  },
  reset() {
    this.calls = [];
    this.result = {
      isPending: false,
      isError: false,
      error: null,
      isFetching: false,
      data: undefined,
      refetch: vi.fn(),
    };
  },
}));

vi.mock('react-native', () => ({
  View: 'View',
  ScrollView: 'ScrollView',
  Platform: { OS: 'android', select: (options: Record<string, unknown>) => options.android },
}));
vi.mock('expo-router', () => ({ useRouter: () => router }));
vi.mock('expo-clipboard', () => ({ setStringAsync: vi.fn() }));
vi.mock('sonner-native', () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));
vi.mock('@/lib/a11y/announcing-toast', () => ({
  announcingToast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));
vi.mock('@/lib/screen-insets', () => ({ useDetailScreenBottomPadding: () => 0 }));
vi.mock('@/lib/cloud-triggers/use-cloud-triggers', () => ({
  useTriggerRequestLogs: (...args: unknown[]) => {
    state.calls.push(args);
    return state.result;
  },
}));
vi.mock('@/components/agents/session-page-sheet', () => ({ SessionPageSheet: 'SessionPageSheet' }));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/empty-state', () => ({
  EmptyState: 'EmptyState',
  StateAction: 'StateAction',
}));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/icons', () => ({ Workflow: 'Workflow' }));
vi.mock('@/components/ui/kv-row', () => ({ KvRow: 'KvRow' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/section', () => ({ Section: 'Section' }));
vi.mock('@/components/ui/segmented-control', () => ({ SegmentedControl: 'SegmentedControl' }));
vi.mock('@/components/ui/selectable-text', () => ({ SelectableText: 'SelectableText' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));

const BUTTON = 'Button' as ElementType;
const QUERY_ERROR = 'QueryError' as ElementType;
const SECTION = 'Section' as ElementType;
const SEGMENTED = 'SegmentedControl' as ElementType;
const SELECTABLE_TEXT = 'SelectableText' as ElementType;
const SKELETON = 'Skeleton' as ElementType;
const TEXT = 'Text' as ElementType;

const trpcError = (code: string): Error =>
  Object.assign(new Error('failed'), { name: 'TRPCClientError', data: { code } });

const BASE_DELIVERY: CloudTriggerDelivery = {
  id: 'delivery-1',
  timestamp: '2026-01-01T00:00:00.000Z',
  method: 'POST',
  path: '/api/webhooks/trigger-a',
  queryString: null,
  headers: { 'content-type': 'application/json', 'x-event': 'push' },
  body: '{"action":"opened"}',
  contentType: 'application/json',
  sourceIp: '203.0.113.10',
  startedAt: '2026-01-01T00:00:00.100Z',
  completedAt: '2026-01-01T00:00:02.000Z',
  processStatus: 'success',
  cloudAgentSessionId: 'cloud-agent-session-1',
  errorMessage: null,
  triggerSource: 'webhook',
  kiloSessionId: 'session-1',
};

const SUCCESS_LOGS: CloudTriggerRequestLogs = {
  logs: [
    {
      timestamp: '2026-01-01T00:00:01.000Z',
      eventType: 'error',
      message: 'Tool failed',
      content: 'tests did not pass',
    },
  ],
  transcript: {
    version: 'v2',
    messages: [
      {
        info: { id: 'user-1', role: 'user' },
        parts: [{ type: 'text', text: 'Review the latest push.' }],
      },
    ],
    incompleteMessageCount: 1,
  } as unknown as CloudTriggerRequestLogs['transcript'],
  processStatus: 'success',
  logsReady: true,
};

let renderer: ReactTestRenderer | undefined = undefined;

async function mount(
  options: {
    delivery?: CloudTriggerDelivery;
    organizationId?: string;
    visible?: boolean;
  } = {}
): Promise<ReactTestRenderer['root']> {
  const view = await renderWithProviders(
    createElement(TriggerDeliverySheet, {
      triggerId: 'trigger-a',
      delivery: options.delivery ?? BASE_DELIVERY,
      organizationId: options.organizationId,
      visible: options.visible ?? true,
      onClose: () => undefined,
    })
  );
  renderer = view.renderer;
  return view.renderer.root;
}

function textValues(root: ReactTestRenderer['root']): string[] {
  return root
    .findAll(node => Object.is(node.type, TEXT) || Object.is(node.type, SELECTABLE_TEXT))
    .map(node => String(node.props.children));
}

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
  state.reset();
  router.push.mockClear();
  vi.mocked(Clipboard.setStringAsync).mockReset();
});

describe('TriggerDeliverySheet', () => {
  it('fetches execution logs with the trigger organization scope only while visible', async () => {
    state.result.data = SUCCESS_LOGS;
    await mount({ organizationId: 'organization-1' });
    expect(state.calls).toEqual([
      [
        {
          triggerId: 'trigger-a',
          requestId: 'delivery-1',
          organizationId: 'organization-1',
          enabled: true,
        },
      ],
    ]);

    act(() => renderer?.unmount());
    renderer = undefined;
    state.reset();
    state.result.data = SUCCESS_LOGS;
    await mount({ visible: false });
    expect(state.calls).toEqual([
      [
        {
          triggerId: 'trigger-a',
          requestId: 'delivery-1',
          organizationId: undefined,
          enabled: false,
        },
      ],
    ]);
  });

  it('opens an organization trigger run in that organization', async () => {
    state.result.data = SUCCESS_LOGS;
    const root = await mount({ organizationId: 'organization-1' });
    const [button] = root.findAll(
      node =>
        Object.is(node.type, BUTTON) && node.props.testID === 'trigger-delivery-sheet-open-session'
    );
    if (!button) {
      throw new Error('missing session button');
    }
    act(() => {
      (button.props.onPress as () => void)();
    });

    expect(router.push).toHaveBeenCalledWith(
      '/(app)/agent-chat/session-1?organizationId=organization-1'
    );
  });

  it('opens a personal trigger run without a scope', async () => {
    state.result.data = SUCCESS_LOGS;
    const root = await mount();
    const [button] = root.findAll(
      node =>
        Object.is(node.type, BUTTON) && node.props.testID === 'trigger-delivery-sheet-open-session'
    );
    if (!button) {
      throw new Error('missing session button');
    }
    act(() => {
      (button.props.onPress as () => void)();
    });

    expect(router.push).toHaveBeenCalledWith('/(app)/agent-chat/session-1');
  });

  it('shows the loading skeleton while execution logs are pending', async () => {
    state.result.isPending = true;
    const root = await mount();

    expect(root.findAll(node => Object.is(node.type, SKELETON))).toHaveLength(3);
  });

  it('shows transcript entries, incomplete notice, and error logs', async () => {
    state.result.data = SUCCESS_LOGS;
    const root = await mount();
    const texts = textValues(root);

    expect(texts).toContain('Review the latest push.');
    expect(texts).toContain('Tool failed: tests did not pass');
    expect(texts).toContain(
      i18n.t('cloudAgent.triggers.deliveryDetail.incompleteTranscript', { count: 1 })
    );
  });

  it('shows an access error without offering a retry', async () => {
    state.result.isError = true;
    state.result.error = trpcError('FORBIDDEN');
    const root = await mount();
    const [error] = root.findAll(node => Object.is(node.type, QUERY_ERROR));

    expect(error?.props.variant).toBe('permission');
    expect(error?.props.onRetry).toBeUndefined();
  });

  it('shows a retryable server error', async () => {
    state.result.isError = true;
    state.result.error = trpcError('INTERNAL_SERVER_ERROR');
    const root = await mount();
    const [error] = root.findAll(node => Object.is(node.type, QUERY_ERROR));

    expect(error?.props.variant).toBe('server');
    expect(error?.props.onRetry).toEqual(expect.any(Function));
  });

  it('shows webhook request headers and body and copies them', async () => {
    state.result.data = SUCCESS_LOGS;
    vi.mocked(Clipboard.setStringAsync).mockResolvedValue(true);
    const root = await mount();
    const [tabs] = root.findAll(node => Object.is(node.type, SEGMENTED));
    if (!tabs) {
      throw new Error('missing tabs');
    }
    act(() => {
      (tabs.props.onChange as (value: string) => void)('request');
    });

    const texts = textValues(root);
    expect(texts).toContain('{\n  "content-type": "application/json",\n  "x-event": "push"\n}');
    expect(texts).toContain('{\n  "action": "opened"\n}');

    const headersSection = root
      .findAll(node => Object.is(node.type, SECTION))
      .find(node => node.props.label === i18n.t('cloudAgent.triggers.deliveryDetail.headers'));
    if (!headersSection) {
      throw new Error('missing headers section');
    }
    act(() => {
      (headersSection.props.onActionPress as () => void)();
    });
    await Promise.resolve();

    expect(Clipboard.setStringAsync).toHaveBeenCalledWith(
      '{\n  "content-type": "application/json",\n  "x-event": "push"\n}'
    );
  });

  it('shows a scheduled explanation instead of webhook request details', async () => {
    state.result.data = SUCCESS_LOGS;
    const root = await mount({
      delivery: {
        ...BASE_DELIVERY,
        triggerSource: 'scheduled',
        method: 'SCHEDULED',
        path: '',
        headers: {},
        body: '',
        contentType: null,
        sourceIp: null,
      },
    });
    const [tabs] = root.findAll(node => Object.is(node.type, SEGMENTED));
    if (!tabs) {
      throw new Error('missing tabs');
    }
    act(() => {
      (tabs.props.onChange as (value: string) => void)('request');
    });

    const scheduledTexts = textValues(root).filter(value =>
      value.startsWith('This scheduled trigger fired at')
    );
    expect(scheduledTexts).toHaveLength(1);
    expect(scheduledTexts[0]).toContain('It has no webhook headers or request body.');
    const sectionLabels = root
      .findAll(node => Object.is(node.type, SECTION))
      .map(node => node.props.label);
    expect(sectionLabels).not.toContain(i18n.t('cloudAgent.triggers.deliveryDetail.headers'));
    expect(sectionLabels).not.toContain(i18n.t('cloudAgent.triggers.deliveryDetail.body'));
  });
});
