import { createElement, type ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ProfileNetworkSecretSheet } from '@/components/profiles/profile-network-secrets-sheet';
import { NETWORK_SECRET_MAX_SECRETS } from '@/components/profiles/profile-variables-model';
import { i18n } from '@/i18n';
import { changeText, findAll, findField } from '@/test/mounted-tree.test-helpers';
import { act } from '@/test/renderer';
import { renderWithProviders, waitFor } from '@/test/render-with-providers';

const h = vi.hoisted(() => ({
  confirm: vi.fn(),
  onClose: vi.fn(),
}));

vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  View: 'View',
  ScrollView: 'ScrollView',
  Pressable: 'Pressable',
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock('@/components/ui/sheet', async () => {
  const React = await import('react');
  return {
    Sheet: (props: { visible?: boolean; children?: ReactNode }) =>
      props.visible === false ? null : React.createElement('Sheet', null, props.children),
  };
});
vi.mock('@/components/sheet-header', async () => {
  const React = await import('react');
  return {
    SheetHeader: (props: Record<string, unknown>) => React.createElement('SheetHeader', props),
  };
});
vi.mock('@/components/ui/dialog', () => ({
  useConfirmDialog: () => ({ confirm: h.confirm, dialog: null }),
}));
vi.mock('@/components/ui/form-field', () => ({ FormField: 'FormField' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/icons', () => ({
  Eye: 'Eye',
  EyeOff: 'EyeOff',
  Globe: 'Globe',
  Trash2: 'Trash2',
}));
vi.mock('@/components/empty-state', () => ({
  EmptyState: 'EmptyState',
  StateAction: 'StateAction',
}));
vi.mock('@/components/ui/section', () => ({ Section: 'Section' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/row-frame', () => ({ RowFrame: 'RowFrame' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({
    mutedForeground: '#000000',
    secondaryForeground: '#000000',
    destructive: '#FF0000',
  }),
}));

const KEY_LABEL = i18n.t('profiles.networkSecrets.variableNameLabel');
const VALUE_LABEL = i18n.t('profiles.valueLabel');
const HOSTS_LABEL = i18n.t('profiles.networkSecrets.allowedHostsLabel');

async function mountSheet(
  options: {
    secret?: { key: string; allowedHosts: readonly string[] } | null;
    existingKeys?: readonly string[];
    networkSecretCount?: number;
  } = {}
) {
  const onSave = vi.fn().mockResolvedValue(true);
  const mounted = await renderWithProviders(
    createElement(ProfileNetworkSecretSheet, {
      visible: true,
      onClose: () => {
        h.onClose();
      },
      secret: options.secret ?? null,
      existingKeys: options.existingKeys ?? [],
      networkSecretCount: options.networkSecretCount ?? 0,
      isSaving: false,
      onSave,
    })
  );
  return { ...mounted, onSave };
}

function pressSave(root: Parameters<typeof findAll>[0]): void {
  const button = findAll(root, 'Button')[0];
  if (!button) {
    throw new Error('the sheet rendered no Save button');
  }
  act(() => {
    (button.props as { onPress: () => void }).onPress();
  });
}

describe('ProfileNetworkSecretSheet', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('adds a network secret with normalized sorted hosts', async () => {
    const { renderer, onSave, unmount } = await mountSheet();

    changeText(renderer.root, KEY_LABEL, 'SENTRY_AUTH_TOKEN');
    changeText(renderer.root, VALUE_LABEL, 's3cret');
    changeText(renderer.root, HOSTS_LABEL, 'sentry.io, API.Example.com, sentry.io');
    pressSave(renderer.root);

    await waitFor(() => onSave.mock.calls.length > 0);
    expect(onSave).toHaveBeenCalledWith(
      {
        key: 'SENTRY_AUTH_TOKEN',
        value: 's3cret',
        allowedHosts: ['api.example.com', 'sentry.io'],
      },
      false
    );
    unmount();
  });

  it('replaces an existing secret with its key fixed and hosts seeded', async () => {
    const { renderer, onSave, unmount } = await mountSheet({
      secret: { key: 'NPM_TOKEN', allowedHosts: ['registry.npmjs.org'] },
      existingKeys: ['NPM_TOKEN'],
      networkSecretCount: 1,
    });

    expect(findField(renderer.root, KEY_LABEL).props).toMatchObject({
      defaultValue: 'NPM_TOKEN',
      disabled: true,
    });
    expect(findField(renderer.root, HOSTS_LABEL).props).toMatchObject({
      defaultValue: 'registry.npmjs.org',
    });
    changeText(renderer.root, VALUE_LABEL, 'rotated-secret');
    pressSave(renderer.root);

    await waitFor(() => onSave.mock.calls.length > 0);
    expect(onSave).toHaveBeenCalledWith(
      {
        key: 'NPM_TOKEN',
        value: 'rotated-secret',
        allowedHosts: ['registry.npmjs.org'],
      },
      true
    );
    unmount();
  });

  it('refuses a forbidden host inline without calling onSave', async () => {
    const { renderer, onSave, unmount } = await mountSheet();

    changeText(renderer.root, KEY_LABEL, 'SENTRY_AUTH_TOKEN');
    changeText(renderer.root, VALUE_LABEL, 's3cret');
    changeText(renderer.root, HOSTS_LABEL, 'github.com');
    pressSave(renderer.root);

    expect(onSave).not.toHaveBeenCalled();
    expect(findField(renderer.root, HOSTS_LABEL).props.error).toBe(
      i18n.t('profiles.networkSecrets.errors.hostForbidden')
    );
    unmount();
  });

  it('refuses a managed SCM key inline', async () => {
    const { renderer, onSave, unmount } = await mountSheet();

    changeText(renderer.root, KEY_LABEL, 'GH_TOKEN');
    changeText(renderer.root, VALUE_LABEL, 's3cret');
    changeText(renderer.root, HOSTS_LABEL, 'sentry.io');
    pressSave(renderer.root);

    expect(onSave).not.toHaveBeenCalled();
    expect(findField(renderer.root, KEY_LABEL).props.error).toBe(
      i18n.t('profiles.networkSecrets.errors.keyScm')
    );
    unmount();
  });

  it('refuses a new secret at the network secret cap', async () => {
    const { renderer, onSave, unmount } = await mountSheet({
      networkSecretCount: NETWORK_SECRET_MAX_SECRETS,
    });

    changeText(renderer.root, KEY_LABEL, 'SENTRY_AUTH_TOKEN');
    changeText(renderer.root, VALUE_LABEL, 's3cret');
    changeText(renderer.root, HOSTS_LABEL, 'sentry.io');
    pressSave(renderer.root);

    expect(onSave).not.toHaveBeenCalled();
    expect(findField(renderer.root, HOSTS_LABEL).props.error).toBe(
      i18n.t('profiles.networkSecrets.limitReached', { max: NETWORK_SECRET_MAX_SECRETS })
    );
    unmount();
  });
});
