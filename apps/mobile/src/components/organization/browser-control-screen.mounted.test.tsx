import { createElement, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BrowserControlEditor } from './browser-control-screen';
import { i18n } from '@/i18n';
import { act, type ReactTestInstance } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

type Settings = {
  browserControl?: unknown;
  browserAllowedOrigins?: unknown;
};

const h = vi.hoisted(() => ({
  mutateAsync: vi.fn(),
  setSettings: null as ((settings: Settings) => void) | null,
  guardOptions: null as Readonly<{
    enabled: boolean;
    isDirty?: () => boolean;
    saving: boolean;
  }> | null,
}));

vi.mock('react-native', () => ({
  View: 'View',
  Platform: { OS: 'android' },
}));
vi.mock('@/components/organization/organization-boundary', () => ({
  OrganizationBoundary: 'OrganizationBoundary',
}));
vi.mock('@/components/organization/permission-denied', () => ({
  PermissionDenied: 'PermissionDenied',
}));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/tab-screen', () => ({ TabScreenScrollView: 'TabScreenScrollView' }));
vi.mock('@/lib/hooks/use-organization-queries', () => ({
  isMoneyRole: () => false,
  useOrgBoundary: () => ({}),
  useOrgWithMembers: () => ({}),
}));
vi.mock('@/components/profiles/use-metadata-leave-guard', () => ({
  useMetadataLeaveGuard: (options: {
    enabled: boolean;
    isDirty?: () => boolean;
    saving: boolean;
  }) => {
    h.guardOptions = options;
    return { dialog: null };
  },
}));
vi.mock('@/lib/hooks/use-org-settings-queries', () => ({
  useSaveOrgBrowserControl: () => ({ mutateAsync: h.mutateAsync, isPending: false }),
}));
vi.mock('@/components/ui/accessible-status', () => ({ AccessibleStatus: 'AccessibleStatus' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/form-field', () => ({ FormField: 'FormField' }));
vi.mock('@/components/ui/segmented-control', () => ({ SegmentedControl: 'SegmentedControl' }));
vi.mock('@/components/ui/section', () => ({ Section: 'Section' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));

type WidgetProps = Record<string, unknown>;

function nodesByType(root: ReactTestInstance, type: string): ReactTestInstance[] {
  return root.findAllByType(type);
}

function widgetProps(node: ReactTestInstance | undefined): WidgetProps {
  if (!node) {
    throw new Error('expected widget to render');
  }
  return node.props as WidgetProps;
}

function buttons(root: ReactTestInstance): ReactTestInstance[] {
  return nodesByType(root, 'Button');
}

function fieldChangeText(root: ReactTestInstance): (value: string) => void {
  const field = nodesByType(root, 'FormField')[0];
  return widgetProps(field).onChangeText as (value: string) => void;
}

function statusMessage(root: ReactTestInstance): unknown {
  const status = nodesByType(root, 'AccessibleStatus')[0];
  return widgetProps(status).message;
}

const UNREADABLE_SETTINGS: Settings = {
  browserControl: 'invalid-mode',
  browserAllowedOrigins: ['https://example.com'],
};

const INITIAL_SETTINGS: Settings = {
  browserControl: 'allow',
  browserAllowedOrigins: [],
};

const NEWER_SERVER_SETTINGS: Settings = {
  browserControl: 'off',
  browserAllowedOrigins: ['https://concurrent.example'],
};

const SAVED_MUTATION_RESULT = {
  browserControl: 'playwright_only',
  browserAllowedOrigins: ['https://saved.example'],
};

const openUnmounts: (() => void)[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  h.setSettings = null;
  h.guardOptions = null;
});

afterEach(() => {
  for (const unmount of openUnmounts.splice(0)) {
    unmount();
  }
});

describe('BrowserControlEditor', () => {
  it('keeps an unreadable stored policy repair-only: Save enabled, Cancel inert', async () => {
    const { renderer, unmount } = await renderWithProviders(
      createElement(BrowserControlEditor, {
        organizationId: 'org-1',
        settings: UNREADABLE_SETTINGS,
        guardUnsavedChanges: true,
      })
    );
    openUnmounts.push(unmount);

    expect(h.guardOptions?.enabled).toBe(true);
    expect(h.guardOptions?.isDirty?.()).toBe(false);

    const [cancel, save] = buttons(renderer.root);
    expect(widgetProps(cancel).disabled).toBe(true);
    expect(widgetProps(save).disabled).toBe(false);
    expect(statusMessage(renderer.root)).toBeNull();

    act(() => {
      fieldChangeText(renderer.root)('https://example.com\nhttps://changed.example');
    });

    expect(h.guardOptions?.isDirty?.()).toBe(true);
    const [cancelAfter, saveAfter] = buttons(renderer.root);
    expect(widgetProps(cancelAfter).disabled).toBe(false);
    expect(widgetProps(saveAfter).disabled).toBe(false);
    expect(statusMessage(renderer.root)).toBe(i18n.t('securityAgent.settingsSave.unsavedTitle'));
  });

  it('applies a newer server policy that refetched while the save settled', async () => {
    let resolveSave: ((value: typeof SAVED_MUTATION_RESULT) => void) | undefined = undefined;
    h.mutateAsync.mockReturnValue(
      new Promise<typeof SAVED_MUTATION_RESULT>(resolve => {
        resolveSave = resolve;
      })
    );

    function Harness() {
      const [settings, setSettings] = useState<Settings>(INITIAL_SETTINGS);
      h.setSettings = setSettings;
      return createElement(BrowserControlEditor, {
        organizationId: 'org-1',
        settings,
        guardUnsavedChanges: false,
      });
    }

    const { renderer, unmount } = await renderWithProviders(createElement(Harness));
    openUnmounts.push(unmount);

    act(() => {
      fieldChangeText(renderer.root)('https://saved.example');
    });

    const save = buttons(renderer.root)[1];
    act(() => {
      (widgetProps(save).onPress as () => void)();
    });

    // The mutation's invalidation refetch commits the newer server policy first.
    act(() => {
      h.setSettings?.(NEWER_SERVER_SETTINGS);
    });
    await act(async () => {
      if (resolveSave) {
        resolveSave(SAVED_MUTATION_RESULT);
      }
      await Promise.resolve();
      await Promise.resolve();
    });

    const segmented = nodesByType(renderer.root, 'SegmentedControl')[0];
    expect(widgetProps(segmented).value).toBe('off');
    const field = nodesByType(renderer.root, 'FormField')[0];
    expect(widgetProps(field).defaultValue).toBe('https://concurrent.example');
  });
});
