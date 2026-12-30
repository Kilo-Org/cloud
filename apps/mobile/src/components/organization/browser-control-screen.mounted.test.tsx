import { createElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { OrganizationBrowserControlScreen } from '@/components/organization/browser-control-screen';
import { i18n } from '@/i18n';
import { act, type ReactTestRenderer } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

const boundary = vi.hoisted(() => ({
  organizationId: 'org-1' as string | null,
  role: 'owner' as string | undefined,
  org: { organizationId: 'org-1', organizationName: 'Acme' } as unknown,
  isResolving: false,
}));

const membership = vi.hoisted(() => ({
  data: undefined as { settings?: unknown } | undefined,
  isPending: false,
  isError: false,
  isFetching: false,
  refetch: vi.fn(),
}));

const save = vi.hoisted(() => ({
  isPending: false,
  mutateAsync: vi.fn(),
}));

vi.mock('expo-router', () => ({ useRouter: () => ({ back: vi.fn(), push: vi.fn() }) }));
vi.mock('@/lib/hooks/use-organization-queries', () => ({
  isMoneyRole: (role: string | undefined) => role === 'owner' || role === 'billing_manager',
  useOrgBoundary: () => boundary,
  useOrgWithMembers: () => membership,
}));

vi.mock('@/lib/hooks/use-org-settings-queries', () => ({
  useSaveOrgBrowserControl: () => save,
}));

vi.mock('react-native', () => ({
  I18nManager: { isRTL: false },
  View: 'View',
  TextInput: 'TextInput',
}));

vi.mock('@/components/organization/organization-boundary', () => ({
  OrganizationBoundary: 'OrganizationBoundary',
}));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/tab-screen', () => ({ TabScreenScrollView: 'ScrollView' }));
vi.mock('@/components/ui/accessible-status', () => ({ AccessibleStatus: 'AccessibleStatus' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/choice-row', () => ({ ChoiceRow: 'ChoiceRow' }));
vi.mock('@/components/ui/form-field', () => ({ FormField: 'FormField' }));
vi.mock('@/components/ui/form-field-label', () => ({ FormFieldLabel: 'FormFieldLabel' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));

function mountScreen() {
  return renderWithProviders(createElement(OrganizationBrowserControlScreen));
}

function nodeOfType(renderer: ReactTestRenderer, type: string) {
  return renderer.root.findAll(node => String(node.type) === type);
}

function requireNode<T>(node: T | undefined): T {
  if (node === undefined) {
    throw new Error('Expected node to be rendered');
  }
  return node;
}

function choiceRow(renderer: ReactTestRenderer, label: string) {
  return nodeOfType(renderer, 'ChoiceRow').find(node => node.props.label === label);
}

function originsField(renderer: ReactTestRenderer) {
  return nodeOfType(renderer, 'FormField').find(
    node => node.props.label === i18n.t('organization.browserControl.originsLabel')
  );
}

function button(renderer: ReactTestRenderer, label: string) {
  return nodeOfType(renderer, 'Button').find(node => node.props.accessibilityLabel === label);
}

function texts(renderer: ReactTestRenderer): string[] {
  return nodeOfType(renderer, 'Text')
    .map(node => node.props.children)
    .filter((value): value is string => typeof value === 'string');
}

function statusMessages(renderer: ReactTestRenderer): string[] {
  return nodeOfType(renderer, 'AccessibleStatus')
    .map(node => node.props.message)
    .filter((message): message is string => typeof message === 'string');
}

beforeEach(() => {
  boundary.organizationId = 'org-1';
  boundary.role = 'owner';
  boundary.org = { organizationId: 'org-1', organizationName: 'Acme' };
  boundary.isResolving = false;
  membership.data = { settings: {} };
  membership.isPending = false;
  membership.isError = false;
  membership.isFetching = false;
  membership.refetch.mockClear();
  save.isPending = false;
  save.mutateAsync.mockReset();
  save.mutateAsync.mockResolvedValue({ browserControl: 'allow', browserAllowedOrigins: [] });
});

describe('OrganizationBrowserControlScreen states', () => {
  it('keeps a missing organization on the boundary under the screen title', async () => {
    boundary.organizationId = null;
    boundary.org = null;
    const { renderer, unmount } = await mountScreen();
    const [boundaryNode] = nodeOfType(renderer, 'OrganizationBoundary');
    expect(boundaryNode?.props.title).toBe(i18n.t('organization.browserControl.title'));
    unmount();
  });

  it('renders the loading skeleton while the membership payload is pending', async () => {
    membership.data = undefined;
    const { renderer, unmount } = await mountScreen();
    expect(nodeOfType(renderer, 'ScreenHeader')).toHaveLength(1);
    expect(nodeOfType(renderer, 'Skeleton').length).toBeGreaterThan(0);
    expect(nodeOfType(renderer, 'FormField')).toHaveLength(0);
    unmount();
  });

  it('offers a retry when the membership read fails without data', async () => {
    membership.data = undefined;
    membership.isError = true;
    const { renderer, unmount } = await mountScreen();
    const [error] = nodeOfType(renderer, 'QueryError');
    expect(error?.props.message).toBe(i18n.t('organization.browserControl.loadError'));
    (requireNode(error).props.onRetry as () => void)();
    expect(membership.refetch).toHaveBeenCalledOnce();
    unmount();
  });

  it('shows the empty allowed origins list when no policy is stored', async () => {
    membership.data = { settings: {} };
    const { renderer, unmount } = await mountScreen();
    expect(originsField(renderer)?.props.defaultValue).toBe('');
    expect(originsField(renderer)?.props.placeholder).toBe(
      'https://example.com\nhttps://app.example.com:8443'
    );
    expect(originsField(renderer)?.props.style).toMatchObject({
      textAlign: 'left',
      writingDirection: 'ltr',
    });
    const allow = choiceRow(renderer, i18n.t('voiceInput.allow'));
    expect(allow?.props.selected).toBe(true);
    expect(allow?.props.disabled).toBe(false);
    expect(nodeOfType(renderer, 'Card')).toHaveLength(0);
    unmount();
  });

  it('shows the stored origins and selected mode in the happy state', async () => {
    membership.data = {
      settings: {
        browserControl: 'playwright_only',
        browserAllowedOrigins: ['https://example.com', 'https://app.example.com:8443'],
      },
    };
    const { renderer, unmount } = await mountScreen();
    expect(
      choiceRow(renderer, i18n.t('organization.browserControl.playwrightLabel'))?.props.selected
    ).toBe(true);
    expect(originsField(renderer)?.props.defaultValue).toBe(
      'https://example.com\nhttps://app.example.com:8443'
    );
    unmount();
  });

  it('fails closed to off with a banner when the stored control is unreadable', async () => {
    membership.data = {
      settings: {
        browserControl: 'ask',
        browserAllowedOrigins: ['https://example.com'],
      },
    };
    const { renderer, unmount } = await mountScreen();
    expect(nodeOfType(renderer, 'Card')).toHaveLength(1);
    expect(texts(renderer)).toContain(i18n.t('organization.browserControl.unreadableTitle'));
    expect(choiceRow(renderer, i18n.t('common.off'))?.props.selected).toBe(true);
    expect(originsField(renderer)?.props.defaultValue).toBe('https://example.com');

    const saveButton = button(renderer, i18n.t('common.save'));
    expect(saveButton?.props.disabled).toBe(false);
    await act(async () => {
      (requireNode(saveButton).props.onPress as () => void)();
      await Promise.resolve();
    });
    expect(save.mutateAsync).toHaveBeenCalledWith({
      organizationId: 'org-1',
      browserControl: 'off',
      browserAllowedOrigins: ['https://example.com'],
    });
    unmount();
  });

  it('shows the loading state on the Save button while a save is in flight', async () => {
    membership.data = { settings: { browserControl: 'off', browserAllowedOrigins: [] } };
    save.isPending = true;
    const { renderer, unmount } = await mountScreen();
    expect(button(renderer, i18n.t('common.save'))?.props.loading).toBe(true);
    unmount();
  });
});

describe('OrganizationBrowserControlScreen role gating', () => {
  it('renders disabled choices, read-only origins, the role note and no Save for a member', async () => {
    boundary.role = 'member';
    membership.data = {
      settings: { browserControl: 'allow', browserAllowedOrigins: ['https://example.com'] },
    };
    const { renderer, unmount } = await mountScreen();
    const choices = nodeOfType(renderer, 'ChoiceRow');
    expect(choices).toHaveLength(3);
    expect(choices.every(choice => choice.props.disabled === true)).toBe(true);
    expect(originsField(renderer)?.props.disabled).toBe(true);
    expect(originsField(renderer)?.props.defaultValue).toBe('https://example.com');
    expect(texts(renderer)).toContain(i18n.t('organization.browserControl.readOnly'));
    expect(nodeOfType(renderer, 'Button')).toHaveLength(0);
    unmount();
  });

  it('shows an empty-list message instead of a field when a member has no configured origins', async () => {
    boundary.role = 'member';
    membership.data = { settings: { browserControl: 'off', browserAllowedOrigins: [] } };
    const { renderer, unmount } = await mountScreen();
    expect(nodeOfType(renderer, 'FormField')).toHaveLength(0);
    expect(texts(renderer)).toContain(i18n.t('organization.browserControl.noOrigins'));
    expect(nodeOfType(renderer, 'Button')).toHaveLength(0);
    unmount();
  });

  it('allows an admin to select a mode and save normalized origins', async () => {
    boundary.role = 'admin';
    membership.data = {
      settings: { browserControl: 'allow', browserAllowedOrigins: [] },
    };
    const { renderer, unmount } = await mountScreen();
    await act(() => {
      (requireNode(choiceRow(renderer, i18n.t('common.off'))).props.onPress as () => void)();
    });
    await act(() => {
      (requireNode(originsField(renderer)).props.onChangeText as (value: string) => void)(
        'https://Example.com/\nhttps://example.com\nhttp://app.example.com:3000'
      );
    });
    await act(async () => {
      (requireNode(button(renderer, i18n.t('common.save'))).props.onPress as () => void)();
      await Promise.resolve();
    });
    expect(save.mutateAsync).toHaveBeenCalledWith({
      organizationId: 'org-1',
      browserControl: 'off',
      browserAllowedOrigins: ['https://example.com', 'http://app.example.com:3000'],
    });
    unmount();
  });

  it('names invalid origins inline and posts nothing', async () => {
    membership.data = {
      settings: { browserControl: 'allow', browserAllowedOrigins: [] },
    };
    const { renderer, unmount } = await mountScreen();
    await act(() => {
      (requireNode(originsField(renderer)).props.onChangeText as (value: string) => void)(
        'https://example.com\nnot-an-origin'
      );
    });
    await act(async () => {
      (requireNode(button(renderer, i18n.t('common.save'))).props.onPress as () => void)();
      await Promise.resolve();
    });
    expect(save.mutateAsync).not.toHaveBeenCalled();
    expect(statusMessages(renderer)).toContain(
      i18n.t('organization.browserControl.invalidOrigins', { entries: 'not-an-origin' })
    );
    unmount();
  });

  it('resets the draft to the saved policy on Cancel', async () => {
    membership.data = {
      settings: { browserControl: 'off', browserAllowedOrigins: ['https://example.com'] },
    };
    const { renderer, unmount } = await mountScreen();
    await act(() => {
      (requireNode(choiceRow(renderer, i18n.t('voiceInput.allow'))).props.onPress as () => void)();
    });
    expect(choiceRow(renderer, i18n.t('voiceInput.allow'))?.props.selected).toBe(true);
    await act(() => {
      (requireNode(button(renderer, i18n.t('common.cancel'))).props.onPress as () => void)();
    });
    expect(choiceRow(renderer, i18n.t('common.off'))?.props.selected).toBe(true);
    expect(save.mutateAsync).not.toHaveBeenCalled();
    unmount();
  });
});
