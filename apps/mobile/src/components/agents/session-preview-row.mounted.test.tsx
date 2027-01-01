import { createElement, type ReactNode } from 'react';
import type * as ReactQuery from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { act, type TestRenderer } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import { SessionPreviewRow } from './session-preview-row';

type MutationOptions = {
  mutationFn?: (input: unknown) => Promise<unknown>;
  onError?: (error: unknown, input?: unknown) => Promise<void> | void;
};

const state = vi.hoisted(() => ({
  toastError: vi.fn(),
  announce: vi.fn(),
  mutationError: new Error('preview failed'),
}));

vi.mock('sonner-native', () => ({
  toast: { error: (title: unknown) => state.toastError(title) },
}));

vi.mock('react-native', () => ({
  AccessibilityInfo: {
    announceForAccessibility: (...args: unknown[]) => state.announce(...args),
  },
  ActivityIndicator: 'ActivityIndicator',
  I18nManager: { isRTL: false },
  Platform: { OS: 'ios' },
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  View: 'View',
}));

vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));

vi.mock('@/components/agents/session-page-sheet', () => ({
  SessionPageSheet: (props: { visible?: boolean; children?: ReactNode }) =>
    props.visible === false ? null : createElement('SessionPageSheet', null, props.children),
}));
vi.mock('@/components/sheet-header', () => ({
  SheetHeader: (props: Record<string, unknown>) => createElement('SheetHeader', props),
}));
vi.mock('@/components/ui/row-chevron', () => ({ RowChevron: 'RowChevron' }));
vi.mock('@/components/ui/section-header', () => ({
  SectionHeader: (props: Record<string, unknown>) => createElement('SectionHeader', props),
}));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/external-link', () => ({
  openExternalUrl: vi.fn(() => Promise.resolve()),
}));

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    cloudAgentNext: {
      listPreviewServices: { queryOptions: () => ({}) },
      createPreview: {
        mutationOptions: (options: MutationOptions) => ({
          ...options,
          mutationFn: () => Promise.reject(state.mutationError),
        }),
      },
    },
    organizations: {
      cloudAgentNext: {
        listPreviewServices: { queryOptions: () => ({}) },
        createPreview: {
          mutationOptions: (options: MutationOptions) => ({
            ...options,
            mutationFn: () => Promise.reject(state.mutationError),
          }),
        },
      },
    },
  }),
}));

vi.mock('@tanstack/react-query', async importOriginal => {
  const actual = await importOriginal<typeof ReactQuery>();
  return {
    ...actual,
    useQuery: () => ({
      data: {
        status: 'running',
        services: [{ port: 3000, name: 'Web', description: 'Dev server' }],
      },
      isPending: false,
      isError: false,
      refetch: vi.fn(),
    }),
    useMutation: (options: MutationOptions) => ({
      mutateAsync: async (input: unknown) => {
        try {
          return await options.mutationFn?.(input);
        } catch (error) {
          await options.onError?.(error, input);
          throw error;
        }
      },
    }),
  };
});

let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;

afterEach(() => {
  if (renderer) {
    act(() => renderer?.unmount());
    renderer = undefined;
  }
});

beforeEach(() => {
  state.toastError.mockClear();
  state.announce.mockClear();
});

async function mount(organizationId?: string) {
  const view = await renderWithProviders(
    createElement(SessionPreviewRow, {
      cloudAgentSessionId: 'workspace_00000000-0000-4000-8000-000000000001',
      ...(organizationId === undefined ? {} : { organizationId }),
    })
  );
  renderer = view.renderer;
  return view.renderer.root;
}

async function openPreviewAndFail(root: TestRenderer.ReactTestInstance) {
  const row = root.findByProps({ testID: 'session-context-sheet-preview' });
  act(() => {
    (row.props.onPress as () => void)();
  });
  const serviceLabel = i18n.t('cloudAgent.preview.openService', {
    name: 'Web',
    port: 3000,
  });
  const service = root.findAll(
    node => Object.is(node.type, 'Pressable') && node.props.accessibilityLabel === serviceLabel
  )[0];
  if (!service) {
    throw new Error('missing preview service row');
  }
  await act(async () => {
    (service.props.onPress as () => void)();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('SessionPreviewRow preview failure announcement', () => {
  it('announces a personal preview-open failure in addition to the toast', async () => {
    const root = await mount();
    await openPreviewAndFail(root);

    const message = i18n.t('common.somethingWentWrong');
    expect(state.toastError).toHaveBeenCalledWith(message);
    expect(state.announce).toHaveBeenCalledWith(message);
  });

  it('announces an organization preview-open failure in addition to the toast', async () => {
    const root = await mount('org_1');
    await openPreviewAndFail(root);

    const message = i18n.t('common.somethingWentWrong');
    expect(state.toastError).toHaveBeenCalledWith(message);
    expect(state.announce).toHaveBeenCalledWith(message);
  });
});
