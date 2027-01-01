import { createElement } from 'react';
import { afterEach, expect, it, vi } from 'vitest';

import { type SshAuthMethod } from '@/lib/ssh/host-form';
import { act, type ReactTestInstance, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

import { SshConfigImportScreen } from './ssh-config-import-screen';

type Host = {
  id: string;
  label: string;
  hostname: string;
  port: number;
  username: string;
  authMethod: SshAuthMethod;
  password: string | null;
  keyId: string | null;
  jumpHostId: string | null;
  tmuxAttach: boolean;
  tmuxSessionName: string | null;
  sortOrder: number;
  createdAt: number;
  updatedAt: number;
  lastConnectedAt: number | null;
};

type HostsQuery = {
  data: Host[] | undefined;
  isPending: boolean;
  isError: boolean;
  error: unknown;
  isFetching: boolean;
  refetch: ReturnType<typeof vi.fn>;
};

const state = vi.hoisted(() => {
  const hosts: HostsQuery = {
    data: undefined,
    isPending: true,
    isError: false,
    error: null,
    isFetching: false,
    refetch: vi.fn(),
  };
  return {
    hosts,
    mutate: vi.fn(),
    toastError: vi.fn(),
    router: { canGoBack: vi.fn(() => false), back: vi.fn() },
    replace: vi.fn(),
  };
});

function host(id: string, label: string, extra: Partial<Host> = {}): Host {
  return {
    id,
    label,
    hostname: `${label}.example.test`,
    port: 22,
    username: 'dev',
    authMethod: 'key',
    password: null,
    keyId: null,
    jumpHostId: null,
    tmuxAttach: false,
    tmuxSessionName: null,
    sortOrder: 0,
    createdAt: 1,
    updatedAt: 1,
    lastConnectedAt: null,
    ...extra,
  };
}

vi.mock('expo-document-picker', () => ({ getDocumentAsync: vi.fn() }));
vi.mock('expo-file-system', () => ({ File: vi.fn() }));
vi.mock('expo-crypto', () => ({ randomUUID: () => '00000000-0000-4000-8000-000000000001' }));
vi.mock('expo-router', () => ({ useRouter: () => state.router }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('sonner-native', () => ({
  toast: { error: (...args: unknown[]) => state.toastError(...args) },
}));
vi.mock('@/lib/a11y/announcing-toast', () => ({
  announcingToast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));
vi.mock('@/lib/a11y/tap-target', () => ({ STATE_ACTION_CLASS: '' }));
vi.mock('@/lib/navigation/stack-safe-replace', () => ({
  useStackSafeReplace: () => ({ replace: state.replace }),
}));
vi.mock('@/lib/ssh/routes', () => ({ SSH_HOSTS_ROUTE: '/(app)/ssh' }));
vi.mock('@/lib/ssh/use-ssh', () => ({
  useSshHosts: () => state.hosts,
  useSshConfigImport: () => ({ isPending: false, mutate: state.mutate }),
}));
vi.mock('@/lib/utils', () => ({
  cn: (...values: unknown[]) => values.filter(Boolean).join(' '),
}));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/ssh/import-preview', () => ({
  SshConfigImportPreview: (props: { header?: React.ReactNode }) =>
    createElement('SshConfigImportPreview', props, props.header),
}));
vi.mock('@/components/ssh/ssh-storage-error', () => ({ SshStorageError: 'SshStorageError' }));
vi.mock('@/components/ui/accessible-status', () => ({ AccessibleStatus: 'AccessibleStatus' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/form-field-label', () => ({ FormFieldLabel: 'FormFieldLabel' }));
vi.mock('@/components/ui/icons', () => ({ FileText: 'FileText' }));
vi.mock('@/components/ui/input', () => ({ Input: 'Input' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));

let mounted: ReactTestRenderer | null = null;

afterEach(() => {
  act(() => {
    mounted?.unmount();
  });
  mounted = null;
  state.hosts = {
    data: undefined,
    isPending: true,
    isError: false,
    error: null,
    isFetching: false,
    refetch: vi.fn(),
  };
  state.mutate.mockReset();
  state.toastError.mockReset();
  state.router.canGoBack.mockReset();
  state.router.back.mockReset();
  state.replace.mockReset();
});

function renderScreen(): ReactTestRenderer {
  act(() => {
    mounted = TestRenderer.create(<SshConfigImportScreen />);
  });
  if (mounted === null) {
    throw new Error('Screen did not mount');
  }
  return mounted;
}

function findByType(renderer: ReactTestRenderer, type: string): ReactTestInstance {
  return renderer.root.find(node => String(node.type) === type);
}

function findAllByType(renderer: ReactTestRenderer, type: string): ReactTestInstance[] {
  return renderer.root.findAll(node => String(node.type) === type);
}

function typeText(renderer: ReactTestRenderer, value: string) {
  const input = findByType(renderer, 'Input');
  const onChangeText = input.props.onChangeText as (text: string) => void;
  act(() => {
    onChangeText(value);
  });
}

function previewButtons(renderer: ReactTestRenderer) {
  const buttons = findAllByType(renderer, 'Button');
  return buttons.length > 1 ? [buttons[1]] : [];
}

function previews(renderer: ReactTestRenderer) {
  return findAllByType(renderer, 'SshConfigImportPreview');
}

function press(button: ReactTestInstance | undefined) {
  if (button === undefined) {
    throw new Error('Missing button');
  }
  const onPress = button.props.onPress as () => void;
  act(() => {
    onPress();
  });
}

type PreviewProps = {
  plan: {
    startSortOrder: number;
    hosts: { alias: string; jumpHostId: string | null; jumpTarget?: string }[];
  } | null;
  onImport: () => void;
};

function previewProps(preview: ReactTestInstance | undefined): PreviewProps | undefined {
  if (preview === undefined) {
    return undefined;
  }
  return preview.props as PreviewProps;
}

it('refuses to preview before hosts load, then accepts a loaded empty host list', () => {
  const renderer = renderScreen();
  typeText(renderer, 'Host app\n  User dev\n');

  const pendingButton = previewButtons(renderer)[0];
  expect(pendingButton?.props.disabled).toBe(true);
  press(pendingButton);
  expect(previewProps(previews(renderer)[0])?.plan).toBeNull();
  expect(state.toastError).not.toHaveBeenCalled();

  act(() => {
    state.hosts = { ...state.hosts, data: [], isPending: false };
    renderer.update(<SshConfigImportScreen />);
  });
  const loadedButton = previewButtons(renderer)[0];
  expect(loadedButton?.props.disabled).toBe(false);
  press(loadedButton);
  const preview = previewProps(previews(renderer)[0]);
  expect(preview?.plan?.startSortOrder).toBe(0);
  expect(preview?.plan?.hosts[0]).toMatchObject({ alias: 'app', jumpHostId: null });
});

it('plans against loaded hosts and invalidates a cached plan when the host list changes', () => {
  state.hosts = {
    ...state.hosts,
    data: [
      host('bastion-id', 'bastion', { sortOrder: 4 }),
      host('other-id', 'other', { sortOrder: 9 }),
    ],
    isPending: false,
  };
  const renderer = renderScreen();
  typeText(renderer, 'Host app\n  User dev\n  ProxyJump bastion\n');
  press(previewButtons(renderer)[0]);

  const preview = previewProps(previews(renderer)[0]);
  expect(preview?.plan?.startSortOrder).toBe(10);
  expect(preview?.plan?.hosts[0]).toMatchObject({
    alias: 'app',
    jumpTarget: 'bastion',
    jumpHostId: 'bastion-id',
  });
  const staleImport = preview?.onImport;

  act(() => {
    state.hosts = { ...state.hosts, data: [host('other-id', 'other', { sortOrder: 20 })] };
    renderer.update(<SshConfigImportScreen />);
  });
  expect(previewProps(previews(renderer)[0])?.plan).toBeNull();
  if (staleImport !== undefined) {
    act(() => {
      staleImport();
    });
  }
  expect(state.mutate).not.toHaveBeenCalled();

  press(previewButtons(renderer)[0]);
  const freshPreview = previewProps(previews(renderer)[0]);
  expect(freshPreview?.plan?.startSortOrder).toBe(21);
  expect(freshPreview?.plan?.hosts[0]).toMatchObject({
    alias: 'app',
    jumpHostId: null,
  });
});

it('surfaces the storage error and retry path when hosts fail without data', () => {
  const error = new Error('locked');
  state.hosts = { ...state.hosts, isPending: false, isError: true, error };
  const renderer = renderScreen();

  const storageError = findByType(renderer, 'SshStorageError');
  const storageErrorProps = storageError.props as { error: unknown; onRetry: () => void };
  expect(storageErrorProps.error).toBe(error);
  act(() => {
    storageErrorProps.onRetry();
  });
  expect(state.hosts.refetch).toHaveBeenCalledTimes(1);
});

it('gives the source input an accessible name matching its visible label', () => {
  state.hosts = { ...state.hosts, data: [], isPending: false };
  const renderer = renderScreen();
  const label = findByType(renderer, 'FormFieldLabel');
  const input = findByType(renderer, 'Input');
  expect(input.props.accessibilityLabel).toBe(label.props.label);
  expect(input.props.accessibilityLabel).toBe('ssh.import.sourceLabel');
});

it('keeps typed config visible and previewable after an error and retry', () => {
  const renderer = renderScreen();
  const config = 'Host app\n  User dev\n';
  typeText(renderer, config);

  act(() => {
    state.hosts = {
      ...state.hosts,
      isPending: false,
      isError: true,
      error: new Error('locked'),
    };
    renderer.update(<SshConfigImportScreen />);
  });
  expect(findAllByType(renderer, 'Input')).toHaveLength(0);

  act(() => {
    state.hosts = {
      ...state.hosts,
      data: [],
      isPending: false,
      isError: false,
      error: null,
    };
    renderer.update(<SshConfigImportScreen />);
  });
  const input = findByType(renderer, 'Input');
  expect(input.props.defaultValue).toBe(config);
  const button = previewButtons(renderer)[0];
  expect(button?.props.disabled).toBe(false);
  press(button);
  expect(previews(renderer)).toHaveLength(1);
});
