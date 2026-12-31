import { createElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { act, type ReactTestInstance, type ReactTestRenderer } from '@/test/renderer';
import { renderWithProviders, waitFor } from '@/test/render-with-providers';

import { SessionPreviewRow } from './session-preview-row';

const mocks = vi.hoisted(() => ({
  announceForAccessibility: vi.fn(),
  toastError: vi.fn(),
  previewError: new Error('Network request failed'),
}));

vi.mock('sonner-native', () => ({ toast: { error: mocks.toastError } }));
vi.mock('react-native', () => ({
  ActivityIndicator: 'ActivityIndicator',
  AccessibilityInfo: { announceForAccessibility: mocks.announceForAccessibility },
  I18nManager: { isRTL: false },
  Platform: { OS: 'ios' },
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  View: 'View',
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => i18n.t(key, options as never),
  }),
  initReactI18next: { type: '3rdParty', init: () => undefined },
}));
vi.mock('@/lib/trpc', () => {
  const listPreviewServices = {
    queryOptions: () => ({
      queryKey: ['listPreviewServices'],
      queryFn: () =>
        Promise.resolve({
          status: 'running',
          services: [{ port: 3000, name: 'web' }],
        }),
    }),
  };
  const createPreview = {
    mutationOptions: (options: { onError?: (error: unknown) => void }) => ({
      ...options,
      mutationFn: () => Promise.reject(mocks.previewError),
    }),
  };
  const namespace = { listPreviewServices, createPreview };
  return {
    useTRPC: () => ({
      cloudAgentNext: namespace,
      organizations: { cloudAgentNext: namespace },
    }),
  };
});
vi.mock('@/lib/external-link', () => ({ openExternalUrl: vi.fn() }));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/ui/row-chevron', () => ({ RowChevron: 'RowChevron' }));
vi.mock('@/components/ui/section-header', () => ({ SectionHeader: 'SectionHeader' }));
vi.mock('@/components/ui/text', async () => {
  const React = await import('react');
  return { Text: 'Text', TextClassContext: React.createContext<string | undefined>(undefined) };
});
vi.mock('./session-page-sheet', () => ({ SessionPageSheet: 'SessionPageSheet' }));

function findPressable(renderer: ReactTestRenderer, match: (node: ReactTestInstance) => boolean) {
  const [node] = renderer.root.findAll(
    candidate => (candidate.type as unknown) === 'Pressable' && match(candidate)
  );
  if (!node) {
    throw new Error('missing pressable');
  }
  return node;
}

async function openPreviewAndFail(organizationId: string | undefined): Promise<void> {
  const { renderer, unmount } = await renderWithProviders(
    createElement(SessionPreviewRow, {
      cloudAgentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
      organizationId,
    })
  );
  try {
    const previewRow = findPressable(
      renderer,
      node => node.props.testID === 'session-context-sheet-preview'
    );
    act(() => {
      (previewRow.props.onPress as () => void)();
    });

    const openServiceLabel = i18n.t('cloudAgent.preview.openService', { name: 'web', port: 3000 });
    await waitFor(
      () =>
        renderer.root.findAll(
          node =>
            (node.type as unknown) === 'Pressable' &&
            node.props.accessibilityLabel === openServiceLabel
        ).length === 1
    );
    const serviceRow = findPressable(
      renderer,
      node => node.props.accessibilityLabel === openServiceLabel
    );
    await act(async () => {
      (serviceRow.props.onPress as () => void)();
      await Promise.resolve();
    });

    const message = i18n.t('common.somethingWentWrong');
    await waitFor(
      () =>
        mocks.toastError.mock.calls.length === 1 &&
        mocks.announceForAccessibility.mock.calls.length === 1
    );
    expect(mocks.toastError.mock.calls[0]?.[0]).toBe(message);
    expect(mocks.announceForAccessibility).toHaveBeenCalledWith(message);
  } finally {
    unmount();
  }
}

describe('SessionPreviewRow preview-open failure', () => {
  beforeEach(() => {
    mocks.announceForAccessibility.mockClear();
    mocks.toastError.mockClear();
  });

  it('announces a personal preview-open failure to screen readers', async () => {
    await openPreviewAndFail(undefined);
  });

  it('announces an organization preview-open failure to screen readers', async () => {
    await openPreviewAndFail('00000000-0000-4000-8000-000000000001');
  });
});
