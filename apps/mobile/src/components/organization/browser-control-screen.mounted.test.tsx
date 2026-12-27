import { createElement, type ReactNode } from 'react';
import { act } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { OrganizationBrowserControlScreen } from '@/components/organization/browser-control-screen';
import { i18n } from '@/i18n';
import { renderWithProviders, waitFor } from '@/test/render-with-providers';

const boundary = vi.hoisted(() => {
  const org: { organizationId: string; organizationName: string } | null = {
    organizationId: 'org-1',
    organizationName: 'Aarav Labs',
  };
  return {
    organizationId: 'org-1' as string | null,
    role: 'owner' as string | undefined,
    org,
    isResolving: false,
  };
});

const membership = vi.hoisted(() => ({
  data: null as { settings?: unknown } | null,
  isFetching: false,
  isError: false,
  refetch: vi.fn<() => void>(),
}));

const save = vi.hoisted(() => ({
  isPending: false,
  mutateAsync: vi.fn<(input: Record<string, unknown>) => Promise<unknown>>(),
}));

vi.mock('@/lib/hooks/use-organization-queries', () => ({
  isMoneyRole: () => true,
  useOrgBoundary: () => boundary,
  useOrgWithMembers: () => membership,
}));
vi.mock('@/lib/hooks/use-org-settings-queries', () => ({
  useSaveOrgBrowserControl: () => save,
}));
vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  useColorScheme: () => 'light',
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  TextInput: 'TextInput',
  View: 'View',
}));
vi.mock('@/components/organization/organization-boundary', () => ({
  OrganizationBoundary: (props: { title?: string }) =>
    createElement('OrganizationBoundaryMock', props, props.title),
}));
vi.mock('@/components/organization/permission-denied', () => ({
  PermissionDenied: (props: { description?: string }) =>
    createElement('PermissionDeniedMock', props, props.description),
}));
vi.mock('@/components/query-error', () => ({
  QueryError: (props: { message?: string }) =>
    createElement('QueryErrorMock', props, props.message),
}));
vi.mock('@/components/screen-header', () => ({
  ScreenHeader: (props: { title?: string; subtitle?: string }) =>
    createElement('ScreenHeaderMock', null, props.title, props.subtitle),
}));
vi.mock('@/components/tab-screen', () => ({
  TabScreenScrollView: (props: { children?: ReactNode }) =>
    createElement('TabScreenScrollViewMock', null, props.children),
}));
vi.mock('@/components/ui/button', () => ({
  Button: (props: { children?: ReactNode; disabled?: boolean; onPress?: () => void }) =>
    createElement('ButtonMock', props, props.children),
}));
vi.mock('@/components/ui/card', () => ({
  Card: (props: { children?: ReactNode }) => createElement('CardMock', props, props.children),
}));
vi.mock('@/components/ui/choice-row', () => ({
  ChoiceRow: (props: { label?: string; selected?: boolean; onPress?: () => unknown }) =>
    createElement('ChoiceRowMock', props, props.label),
}));
vi.mock('@/components/ui/form-field', () => ({
  FormField: (props: {
    defaultValue?: string;
    onChangeText?: (value: string) => void;
    error?: string;
  }) =>
    createElement(
      'FormFieldMock',
      { defaultValue: props.defaultValue, onChangeText: props.onChangeText, error: props.error },
      props.defaultValue
    ),
}));
vi.mock('@/components/ui/row-group', () => ({
  RowGroup: (props: { children?: ReactNode }) =>
    createElement('RowGroupMock', null, props.children),
}));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({
  Text: (props: { children?: ReactNode }) => createElement('TextMock', null, props.children),
}));
vi.mock('@/lib/layout', () => ({ SCREEN_BODY_CLASS: '' }));

function collectText(node: unknown): string[] {
  if (node == null) {
    return [];
  }
  if (typeof node === 'string') {
    return [node];
  }
  if (Array.isArray(node)) {
    return node.flatMap(item => collectText(item));
  }
  if (typeof node === 'object' && 'children' in node) {
    return collectText((node as { children?: unknown }).children);
  }
  return [];
}

beforeEach(() => {
  boundary.organizationId = 'org-1';
  boundary.role = 'owner';
  boundary.org = { organizationId: 'org-1', organizationName: 'Aarav Labs' };
  boundary.isResolving = false;
  membership.data = {
    settings: { browserControl: 'allow', browserAllowedOrigins: ['https://example.com'] },
  };
  membership.isFetching = false;
  membership.isError = false;
  membership.refetch.mockReset();
  save.isPending = false;
  save.mutateAsync.mockReset();
  save.mutateAsync.mockResolvedValue(undefined);
});

describe('OrganizationBrowserControlScreen', () => {
  it('shows a skeleton while the organization membership loads', async () => {
    membership.data = null;

    const { renderer, unmount } = await renderWithProviders(
      createElement(OrganizationBrowserControlScreen)
    );
    await waitFor(() => renderer.root.findAll(node => String(node.type) === 'Skeleton').length > 0);

    expect(renderer.root.findAll(node => String(node.type) === 'Skeleton').length).toBeGreaterThan(
      0
    );
    unmount();
  });

  it('offers a retry when the membership payload fails to load', async () => {
    membership.data = null;
    membership.isError = true;

    const { renderer, unmount } = await renderWithProviders(
      createElement(OrganizationBrowserControlScreen)
    );
    await waitFor(
      () => renderer.root.findAll(node => String(node.type) === 'QueryErrorMock').length === 1
    );
    const error = renderer.root.find(node => String(node.type) === 'QueryErrorMock');
    expect(error.props.message).toBe(i18n.t('organizationBrowserControl.loadError'));

    act(() => {
      (error.props.onRetry as (() => void) | undefined)?.();
    });
    expect(membership.refetch).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('denies members and non-management roles', async () => {
    boundary.role = 'member';
    boundary.org = { organizationId: 'org-1', organizationName: 'Aarav Labs' };

    const { renderer, unmount } = await renderWithProviders(
      createElement(OrganizationBrowserControlScreen)
    );
    await waitFor(
      () => renderer.root.findAll(node => String(node.type) === 'PermissionDeniedMock').length === 1
    );
    const denied = renderer.root.find(node => String(node.type) === 'PermissionDeniedMock');
    expect(denied.props.description).toBe(i18n.t('organizationBrowserControl.permissionDenied'));
    unmount();
  });

  it('renders the saved policy and lets allowed roles save changes', async () => {
    const { renderer, unmount } = await renderWithProviders(
      createElement(OrganizationBrowserControlScreen)
    );
    await waitFor(() =>
      collectText(renderer.toJSON()).includes(i18n.t('organizationBrowserControl.title'))
    );

    const headers = renderer.root.findAll(node => String(node.type) === 'ScreenHeaderMock');
    expect(headers).toHaveLength(1);
    expect(collectText(renderer.toJSON())).toContain(i18n.t('organizationBrowserControl.title'));
    expect(collectText(renderer.toJSON())).toContain('Aarav Labs');

    const allowRow = renderer.root.find(
      node =>
        String(node.type) === 'ChoiceRowMock' &&
        node.props.label === i18n.t('organizationBrowserControl.optionAllowLabel')
    );
    expect(allowRow.props.selected).toBe(true);

    const playwrightRow = renderer.root.find(
      node =>
        String(node.type) === 'ChoiceRowMock' &&
        node.props.label === i18n.t('organizationBrowserControl.optionPlaywrightLabel')
    );
    act(() => {
      (playwrightRow.props.onPress as () => void)();
    });

    const originsField = renderer.root.find(node => String(node.type) === 'FormFieldMock');
    expect(originsField.props.defaultValue).toBe('https://example.com');
    act(() => {
      (originsField.props.onChangeText as (value: string) => void)(
        'https://Example.com/\nhttps://app.example.test\nhttps://example.com'
      );
    });

    const button = renderer.root.find(node => String(node.type) === 'ButtonMock');
    await act(async () => {
      (button.props.onPress as () => void)();
      await Promise.resolve();
    });

    expect(save.mutateAsync).toHaveBeenCalledWith({
      organizationId: 'org-1',
      browserControl: 'playwright_only',
      browserAllowedOrigins: ['https://example.com', 'https://app.example.test'],
    });
    unmount();
  });

  it('warns when the stored control mode is unreadable and saves the enforced off repair', async () => {
    membership.data = {
      settings: { browserControl: 'not-a-mode', browserAllowedOrigins: ['https://example.com'] },
    };

    const { renderer, unmount } = await renderWithProviders(
      createElement(OrganizationBrowserControlScreen)
    );
    await waitFor(() =>
      collectText(renderer.toJSON()).includes(i18n.t('organizationBrowserControl.unreadableTitle'))
    );
    expect(collectText(renderer.toJSON())).toContain(
      i18n.t('organizationBrowserControl.unreadableBody')
    );
    const offRow = renderer.root.find(
      node => String(node.type) === 'ChoiceRowMock' && node.props.label === i18n.t('common.off')
    );
    expect(offRow.props.selected).toBe(true);

    const button = renderer.root.find(node => String(node.type) === 'ButtonMock');
    expect(button.props.disabled).toBe(false);
    await act(async () => {
      (button.props.onPress as () => void)();
      await Promise.resolve();
    });

    expect(save.mutateAsync).toHaveBeenCalledWith({
      organizationId: 'org-1',
      browserControl: 'off',
      browserAllowedOrigins: ['https://example.com'],
    });
    unmount();
  });

  it('rejects an origin line with a path without saving', async () => {
    const { renderer, unmount } = await renderWithProviders(
      createElement(OrganizationBrowserControlScreen)
    );
    await waitFor(
      () => renderer.root.findAll(node => String(node.type) === 'FormFieldMock').length === 1
    );

    const originsField = renderer.root.find(node => String(node.type) === 'FormFieldMock');
    act(() => {
      (originsField.props.onChangeText as (value: string) => void)('https://example.com/checkout');
    });

    const button = renderer.root.find(node => String(node.type) === 'ButtonMock');
    await act(async () => {
      (button.props.onPress as () => void)();
      await Promise.resolve();
    });

    expect(save.mutateAsync).not.toHaveBeenCalled();
    const updatedField = renderer.root.find(node => String(node.type) === 'FormFieldMock');
    expect(updatedField.props.error).toContain('https://example.com/checkout');
    unmount();
  });
});
