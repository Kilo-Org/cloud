/* eslint-disable max-lines -- one mounted suite covers the sheet's states, switch contract and close/reopen/organization lifecycle. */
import { createElement, useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { act, type TestRenderer } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';
import { LocalSessionSyncSheet } from './local-session-sync-sheet';

const query = vi.hoisted(() => ({
  data: undefined as { settings: { localSessionSync?: unknown } } | undefined,
  isPending: false,
  isError: false,
  isFetching: false,
  refetch: vi.fn(),
}));
const update = vi.hoisted(() => ({
  mutate: vi.fn(),
}));

vi.mock('react-native', () => ({
  useColorScheme: () => 'light',
  useWindowDimensions: () => ({ width: 390, height: 844 }),
  View: 'View',
}));
vi.mock('@/components/ui/sheet', () => ({ Sheet: 'Sheet' }));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/tab-screen', () => ({ SheetScrollView: 'SheetScrollView' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/preference-row', () => ({ PreferenceRow: 'PreferenceRow' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/accessible-status', () => ({ AccessibleStatus: 'AccessibleStatus' }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/lib/hooks/use-organization-queries', () => ({
  useOrgWithMembers: () => query,
}));
vi.mock('@/lib/hooks/use-org-settings-queries', () => ({
  useUpdateOrgLocalSessionSync: () => update,
}));

type PreferenceRowProps = {
  title: string;
  subtitle?: string;
  value: boolean;
  disabled: boolean;
  mirrorSwitchInRtl?: boolean;
  onValueChange: (next: boolean) => void;
};

function nodesOf(renderer: TestRenderer.ReactTestRenderer, type: string) {
  return renderer.root.findAll(node => String(node.type) === type);
}

function propsOf(node: TestRenderer.ReactTestInstance): Record<string, unknown> {
  /* eslint-disable typescript-eslint/no-unsafe-member-access -- renderer props are an index signature */
  return node.props as Record<string, unknown>;
  /* eslint-enable typescript-eslint/no-unsafe-member-access */
}

function preferenceRow(renderer: TestRenderer.ReactTestRenderer): PreferenceRowProps {
  const row = nodesOf(renderer, 'PreferenceRow')[0];
  if (row === undefined) {
    throw new Error('the sheet rendered no preference row');
  }
  return propsOf(row) as unknown as PreferenceRowProps;
}

function statusMessage(renderer: TestRenderer.ReactTestRenderer): unknown {
  const status = nodesOf(renderer, 'AccessibleStatus')[0];
  return status === undefined ? undefined : propsOf(status).message;
}

function buttonLabels(renderer: TestRenderer.ReactTestRenderer): string[] {
  return nodesOf(renderer, 'Button').map(button => {
    const text = button.findByType('Text');
    return String(propsOf(text).children);
  });
}

async function renderSheet(
  overrides: { isTrialReadOnly?: boolean; canManageBilling?: boolean } = {}
) {
  const onClose = vi.fn<() => void>();
  const mounted = await renderWithProviders(
    createElement(LocalSessionSyncSheet, {
      visible: true,
      onClose,
      organizationId: 'org-1',
      canManageBilling: overrides.canManageBilling ?? true,
      isTrialReadOnly: overrides.isTrialReadOnly ?? false,
    })
  );
  return { ...mounted, onClose };
}

beforeEach(() => {
  query.data = undefined;
  query.isPending = false;
  query.isError = false;
  query.isFetching = false;
  query.refetch.mockReset();
  update.mutate.mockReset();
});

describe('LocalSessionSyncSheet states', () => {
  it('shows the loading skeleton while the membership read is pending', async () => {
    query.isPending = true;
    const { renderer, unmount } = await renderSheet();

    const sheet = nodesOf(renderer, 'Sheet')[0];
    expect(sheet === undefined ? undefined : propsOf(sheet).visible).toBe(true);
    const skeletonRow = nodesOf(renderer, 'RowSkeleton')[0];
    expect(skeletonRow === undefined ? undefined : propsOf(skeletonRow).lines).toBe(3);
    expect(nodesOf(renderer, 'Skeleton').length).toBeGreaterThanOrEqual(4);
    expect(nodesOf(renderer, 'PreferenceRow')).toHaveLength(0);
    expect(nodesOf(renderer, 'QueryError')).toHaveLength(0);
    unmount();
  });

  it('offers a retry when the membership read fails', async () => {
    query.isError = true;
    const { renderer, unmount } = await renderSheet();

    const error = nodesOf(renderer, 'QueryError')[0];
    if (error === undefined) {
      throw new Error('the sheet rendered no error state');
    }
    expect(propsOf(error).isRetrying).toBe(false);
    act(() => {
      (propsOf(error).onRetry as () => void)();
    });
    expect(query.refetch).toHaveBeenCalledOnce();
    unmount();
  });

  it('closes from the sheet header', async () => {
    query.data = { settings: {} };
    const { renderer, onClose, unmount } = await renderSheet();

    const header = nodesOf(renderer, 'SheetHeader')[0];
    if (header === undefined) {
      throw new Error('the sheet rendered no header');
    }
    expect(propsOf(header).variant).toBe('close');
    expect(propsOf(header).title).toBe(i18n.t('organization.localSessionSync.title'));
    act(() => {
      (propsOf(header).onDone as () => void)();
    });
    expect(onClose).toHaveBeenCalledOnce();
    unmount();
  });

  it.each([
    [undefined, true],
    ['allow', true],
    ['deny', false],
  ] as const)('resolves stored value %s as switch value %s', async (value, expected) => {
    query.data = { settings: { localSessionSync: value } };
    const { renderer, unmount } = await renderSheet();

    const row = preferenceRow(renderer);
    expect(row.value).toBe(expected);
    expect(row.disabled).toBe(false);
    expect(row.mirrorSwitchInRtl).toBe(true);
    expect(nodesOf(renderer, 'Button')).toHaveLength(0);
    expect(statusMessage(renderer)).toBeNull();
    unmount();
  });

  it('treats an unreadable value as an explicit repair state', async () => {
    query.data = { settings: { localSessionSync: null } };
    const { renderer, unmount } = await renderSheet();

    const row = preferenceRow(renderer);
    expect(row.value).toBe(false);
    expect(row.disabled).toBe(true);
    expect(buttonLabels(renderer)).toEqual([
      i18n.t('organization.localSessionSync.keepOff'),
      i18n.t('organization.localSessionSync.allow'),
    ]);
    expect(nodesOf(renderer, 'Button').map(button => propsOf(button).variant)).toEqual([
      'outline',
      'default',
    ]);
    unmount();
  });

  it('repairs an unreadable value with either explicit policy', async () => {
    query.data = { settings: { localSessionSync: null } };
    const denySheet = await renderSheet();
    const [denyButton] = nodesOf(denySheet.renderer, 'Button');
    if (denyButton === undefined) {
      throw new Error('the repair state rendered no deny button');
    }
    act(() => {
      (propsOf(denyButton).onPress as () => void)();
    });
    expect(update.mutate).toHaveBeenLastCalledWith(
      { organizationId: 'org-1', localSessionSync: 'deny' },
      expect.any(Object)
    );
    denySheet.unmount();

    update.mutate.mockReset();
    const allowSheet = await renderSheet();
    const allowButton = nodesOf(allowSheet.renderer, 'Button')[1];
    if (allowButton === undefined) {
      throw new Error('the repair state rendered no allow button');
    }
    act(() => {
      (propsOf(allowButton).onPress as () => void)();
    });
    expect(update.mutate).toHaveBeenLastCalledWith(
      { organizationId: 'org-1', localSessionSync: 'allow' },
      expect.any(Object)
    );
    allowSheet.unmount();
  });

  it('disables the toggle and explains the plan requirement while trial-locked', async () => {
    query.data = { settings: { localSessionSync: 'allow' } };
    const { renderer, unmount } = await renderSheet({ isTrialReadOnly: true });

    const row = preferenceRow(renderer);
    expect(row.value).toBe(true);
    expect(row.disabled).toBe(true);
    expect(nodesOf(renderer, 'Button')).toHaveLength(0);
    const texts = nodesOf(renderer, 'Text').map(node => String(propsOf(node).children));
    expect(texts).toContain(i18n.t('organization.localSessionSync.trialReadonly'));
    unmount();
  });

  it('disables both repair buttons and explains the plan requirement while trial-locked', async () => {
    query.data = { settings: { localSessionSync: null } };
    const { renderer, unmount } = await renderSheet({ isTrialReadOnly: true });

    const row = preferenceRow(renderer);
    expect(row.disabled).toBe(true);
    const buttons = nodesOf(renderer, 'Button');
    expect(buttons).toHaveLength(2);
    for (const button of buttons) {
      expect(propsOf(button).disabled).toBe(true);
    }
    const texts = nodesOf(renderer, 'Text').map(node => String(propsOf(node).children));
    expect(texts).toContain(i18n.t('organization.localSessionSync.invalidMessageTrialReadonly'));
    unmount();
  });
});

const lifecycle = vi.hoisted(() => ({
  setVisible: undefined as ((visible: boolean) => void) | undefined,
  setOrganizationId: undefined as ((organizationId: string) => void) | undefined,
}));

function LifecycleHarness() {
  const [visible, setVisible] = useState(true);
  const [organizationId, setOrganizationId] = useState('org-1');
  lifecycle.setVisible = setVisible;
  lifecycle.setOrganizationId = setOrganizationId;
  return createElement(LocalSessionSyncSheet, {
    visible,
    onClose: () => undefined,
    organizationId,
    canManageBilling: true,
    isTrialReadOnly: false,
  });
}

describe('LocalSessionSyncSheet lifecycle', () => {
  it('clears save feedback across close, reopen, and organization changes', async () => {
    query.data = { settings: { localSessionSync: 'allow' } };
    const { renderer, unmount } = await renderWithProviders(createElement(LifecycleHarness));

    act(() => {
      preferenceRow(renderer).onValueChange(false);
    });
    const savedCallbacks = update.mutate.mock.calls[0]?.[1] as
      | { onSuccess?: () => void }
      | undefined;
    act(() => {
      savedCallbacks?.onSuccess?.();
    });
    expect(statusMessage(renderer)).toBe(i18n.t('organization.localSessionSync.saved'));

    act(() => {
      lifecycle.setVisible?.(false);
    });
    expect(statusMessage(renderer)).toBeNull();
    act(() => {
      lifecycle.setVisible?.(true);
    });
    expect(statusMessage(renderer)).toBeNull();

    act(() => {
      preferenceRow(renderer).onValueChange(false);
    });
    const lateCallbacks = update.mutate.mock.calls[1]?.[1] as
      | { onSuccess?: () => void }
      | undefined;
    act(() => {
      lifecycle.setVisible?.(false);
    });
    act(() => {
      lateCallbacks?.onSuccess?.();
    });
    act(() => {
      lifecycle.setVisible?.(true);
    });
    expect(statusMessage(renderer)).toBeNull();

    act(() => {
      preferenceRow(renderer).onValueChange(false);
    });
    const switchCallbacks = update.mutate.mock.calls[2]?.[1] as
      | { onSuccess?: () => void }
      | undefined;
    act(() => {
      switchCallbacks?.onSuccess?.();
    });
    expect(statusMessage(renderer)).toBe(i18n.t('organization.localSessionSync.saved'));
    act(() => {
      lifecycle.setOrganizationId?.('org-2');
    });
    expect(statusMessage(renderer)).toBeNull();
    unmount();
  });
});

describe('LocalSessionSyncSheet switch contract', () => {
  it('writes allow when enabling and deny when disabling', async () => {
    query.data = { settings: { localSessionSync: 'deny' } };
    const first = await renderSheet();
    act(() => {
      preferenceRow(first.renderer).onValueChange(true);
    });
    expect(update.mutate).toHaveBeenLastCalledWith(
      { organizationId: 'org-1', localSessionSync: 'allow' },
      expect.any(Object)
    );
    first.unmount();

    update.mutate.mockReset();
    query.data = { settings: { localSessionSync: 'allow' } };
    const second = await renderSheet();
    act(() => {
      preferenceRow(second.renderer).onValueChange(false);
    });
    expect(update.mutate).toHaveBeenLastCalledWith(
      { organizationId: 'org-1', localSessionSync: 'deny' },
      expect.any(Object)
    );
    second.unmount();
  });

  it('shows saving, saved, and error feedback inline', async () => {
    query.data = { settings: { localSessionSync: 'allow' } };
    const { renderer, unmount } = await renderSheet();

    act(() => {
      preferenceRow(renderer).onValueChange(false);
    });
    expect(statusMessage(renderer)).toBe(i18n.t('organization.localSessionSync.saving'));
    expect(preferenceRow(renderer).disabled).toBe(true);

    const firstOptions = update.mutate.mock.calls[0]?.[1] as
      | { onSuccess?: () => void; onError?: (error: unknown) => void }
      | undefined;
    if (firstOptions?.onSuccess === undefined || firstOptions.onError === undefined) {
      throw new Error('the save handed no mutation callbacks');
    }
    act(() => {
      firstOptions.onSuccess?.();
    });
    expect(statusMessage(renderer)).toBe(i18n.t('organization.localSessionSync.saved'));
    expect(preferenceRow(renderer).disabled).toBe(false);

    act(() => {
      preferenceRow(renderer).onValueChange(true);
    });
    const secondOptions = update.mutate.mock.calls[1]?.[1] as
      | { onError?: (error: unknown) => void }
      | undefined;
    if (secondOptions?.onError === undefined) {
      throw new Error('the second save handed no error callback');
    }
    act(() => {
      secondOptions.onError?.(new Error('boom'));
    });
    expect(statusMessage(renderer)).toBe(
      i18n.t('organization.localSessionSync.saveError', {
        message: i18n.t('common.somethingWentWrong'),
      })
    );
    const status = nodesOf(renderer, 'AccessibleStatus')[0];
    if (status === undefined) {
      throw new Error('the sheet rendered no status line');
    }
    expect(propsOf(status).tone).toBe('error');
    unmount();
  });
});
