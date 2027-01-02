import { createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { act, TestRenderer } from '@/test/renderer';

import { SessionPreviewRow } from './session-preview-row';

type MutationOptions = {
  onError?: (error: unknown) => void;
};

type QueryState = {
  data: {
    status: 'running';
    services: { port: number; name: string; description?: string }[];
  };
  isError: boolean;
  isPending: boolean;
  refetch: () => Promise<void>;
};

const holder = vi.hoisted(
  (): {
    announcements: string[];
    visualToasts: { type: 'error'; title: string }[];
    queryState: QueryState;
  } => ({
    announcements: [],
    visualToasts: [],
    queryState: {
      data: { status: 'running', services: [{ port: 3000, name: 'web' }] },
      isError: false,
      isPending: false,
      refetch: () => Promise.resolve(),
    },
  })
);

vi.mock('react-native', () => ({
  AccessibilityInfo: {
    announceForAccessibility: (message: string) => {
      holder.announcements.push(message);
    },
  },
  ActivityIndicator: 'ActivityIndicator',
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  View: 'View',
}));

vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => i18n.t(key, options as never),
  }),
}));

vi.mock('sonner-native', () => ({
  toast: {
    success: vi.fn(),
    error: (title: string) => {
      holder.visualToasts.push({ type: 'error', title });
    },
  },
}));

vi.mock('@tanstack/react-query', () => ({
  useQuery: () => holder.queryState,
  useMutation: (options: MutationOptions) => ({
    mutateAsync: () => {
      const error = new Error('preview open failed');
      options.onError?.(error);
      return Promise.reject(error);
    },
  }),
}));

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    cloudAgentNext: {
      listPreviewServices: { queryOptions: () => ({ queryKey: ['personal-services'] }) },
      createPreview: { mutationOptions: (options: object) => options },
    },
    organizations: {
      cloudAgentNext: {
        listPreviewServices: { queryOptions: () => ({ queryKey: ['organization-services'] }) },
        createPreview: { mutationOptions: (options: object) => options },
      },
    },
  }),
}));

vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/row-chevron', () => ({ RowChevron: 'RowChevron' }));
vi.mock('@/components/ui/section-header', () => ({ SectionHeader: 'SectionHeader' }));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('./session-page-sheet', async () => {
  const React = await import('react');
  return {
    SessionPageSheet: ({ visible, children }: { visible: boolean; children: ReactNode }) =>
      visible ? React.createElement('View', null, children) : null,
  };
});

const mounted: TestRenderer.ReactTestRenderer[] = [];

afterEach(() => {
  for (const renderer of mounted.splice(0)) {
    act(() => {
      renderer.unmount();
    });
  }
});

beforeEach(() => {
  holder.announcements.length = 0;
  holder.visualToasts.length = 0;
});

function mountRow(organizationId?: string): TestRenderer.ReactTestRenderer {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(
      createElement(SessionPreviewRow, {
        cloudAgentSessionId: 'workspace_00000000-0000-4000-8000-000000000001',
        organizationId,
      })
    );
  });
  const renderer = ref.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  mounted.push(renderer);
  return renderer;
}

function pressByLabel(renderer: TestRenderer.ReactTestRenderer, label: string): void {
  const [node] = renderer.root.findAll(
    candidate =>
      candidate.props.accessibilityLabel === label && typeof candidate.props.onPress === 'function'
  );
  if (!node) {
    throw new Error(`missing pressable ${label}`);
  }
  act(() => {
    (node.props.onPress as () => void)();
  });
}

describe('SessionPreviewRow preview-open failure announcement', () => {
  it.each([
    { name: 'personal', organizationId: undefined },
    { name: 'organization', organizationId: 'org_1' },
  ])('announces the failure for the $name preview mutation', async ({ organizationId }) => {
    const renderer = mountRow(organizationId);

    pressByLabel(renderer, i18n.t('cloudAgent.preview.title'));
    const serviceLabel = i18n.t('cloudAgent.preview.openService', { name: 'web', port: 3000 });
    await act(async () => {
      const [node] = renderer.root.findAll(
        candidate =>
          candidate.props.accessibilityLabel === serviceLabel &&
          typeof candidate.props.onPress === 'function'
      );
      if (!node) {
        throw new Error('missing service pressable');
      }
      await (node.props.onPress as () => Promise<void>)();
    });

    const message = i18n.t('common.somethingWentWrong');
    expect(holder.visualToasts).toEqual([{ type: 'error', title: message }]);
    expect(holder.announcements).toEqual([message]);
  });
});
