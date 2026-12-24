import { afterEach, expect, it, vi } from 'vitest';

import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import { setSignOutActive } from '@/lib/auth/sign-out-state';
import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

import { SshBackupExportScreen } from './backup-export-screen';

const state = vi.hoisted(() => ({
  isAvailableAsync: vi.fn(),
  shareAsync: vi.fn(),
  write: vi.fn(),
  delete: vi.fn(),
  registerTempFile: vi.fn(),
  trackSshExport: vi.fn(),
  requireKeyAccess: vi.fn(),
}));

const backup = {
  format: 'kilo-ssh',
  version: 1,
  hosts: [],
  keys: [{ id: 'key-1' }],
  knownHosts: [],
  snippets: [],
  forwards: [],
};

vi.mock('expo-crypto', () => ({ randomUUID: () => '00000000-0000-4000-8000-000000000001' }));
vi.mock('expo-file-system', () => ({
  Paths: { cache: 'file:///cache' },
  File: class {
    uri: string;
    exists = true;
    constructor(directory: string, filename: string) {
      this.uri = `${directory}/${filename}`;
    }
    write = state.write;
    delete = state.delete;
  },
}));
vi.mock('expo-router', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('expo-sharing', () => ({
  isAvailableAsync: state.isAvailableAsync,
  shareAsync: state.shareAsync,
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({ useThemeColors: () => ({}) }));
vi.mock('@/lib/ssh/use-backup', () => ({ useSshBackup: () => ({ data: backup }) }));
vi.mock('@/lib/ssh/session/biometric', () => ({
  requireKeyAccess: state.requireKeyAccess,
}));
vi.mock('@/lib/ssh/native', () => ({
  sshPackage: () =>
    Promise.resolve({ encryptExport: () => Promise.resolve('age-armored-ciphertext') }),
  nativeErrorCode: () => null,
}));
vi.mock('@/lib/ssh/analytics', () => ({ trackSshExport: state.trackSshExport }));
vi.mock('@/lib/temp-file-registry', () => ({ registerTempFile: state.registerTempFile }));
vi.mock('@/components/detail-screen', () => ({ DetailScreenScrollView: 'ScrollView' }));
vi.mock('@/components/empty-state', () => ({
  EmptyState: 'EmptyState',
  StateAction: 'StateAction',
}));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/ssh/backup-loading', () => ({ SshBackupLoading: 'SshBackupLoading' }));
vi.mock('@/components/ssh/backup-summary', () => ({ SshBackupSummary: 'SshBackupSummary' }));
vi.mock('@/components/ssh/ssh-storage-error', () => ({ SshStorageError: 'SshStorageError' }));
vi.mock('@/components/ui/accessible-status', () => ({ AccessibleStatus: 'AccessibleStatus' }));
vi.mock('@/components/ui/activity-indicator', () => ({ ActivityIndicator: 'ActivityIndicator' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/form-field', () => ({ FormField: 'FormField' }));
vi.mock('@/components/ui/icons', () => ({ Lock: 'Lock', Plus: 'Plus', Server: 'Server' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));

let mounted: ReactTestRenderer | null = null;

afterEach(() => {
  act(() => {
    mounted?.unmount();
  });
  mounted = null;
  setSignOutActive(false);
  state.isAvailableAsync.mockReset();
  state.shareAsync.mockReset();
  state.write.mockReset();
  state.delete.mockReset();
  state.registerTempFile.mockReset();
  state.trackSshExport.mockReset();
  state.requireKeyAccess.mockReset();
});

function renderScreen() {
  act(() => {
    mounted = TestRenderer.create(<SshBackupExportScreen />);
  });
  if (mounted === null) {
    throw new Error('Screen did not mount');
  }
  return mounted;
}

type FormFieldProps = { onChangeText: (value: string) => void };
type ButtonProps = { disabled?: boolean; onPress: () => void };
type StatusProps = { message?: string | null };

function shareButton(renderer: ReactTestRenderer) {
  const button = renderer.root.findAll(node => (node.type as string) === 'Button')[0];
  return button?.props as ButtonProps | undefined;
}

function fillPassphrase(renderer: ReactTestRenderer) {
  const fields = renderer.root
    .findAll(node => (node.type as string) === 'FormField')
    .map(field => field.props as FormFieldProps);
  act(() => {
    fields[0]?.onChangeText('long-backup-passphrase');
    fields[1]?.onChangeText('long-backup-passphrase');
  });
}

function pressShare(renderer: ReactTestRenderer) {
  const button = shareButton(renderer);
  expect(button?.disabled).toBe(false);
  act(() => {
    button?.onPress();
  });
}

async function settle() {
  await act(async () => {
    for (let step = 0; step < 8; step += 1) {
      // eslint-disable-next-line no-await-in-loop -- each turn flushes one link of the auth and share chain
      await Promise.resolve();
    }
  });
}

function statusMessage(renderer: ReactTestRenderer) {
  const status = renderer.root.findAll(node => (node.type as string) === 'AccessibleStatus')[0];
  return (status?.props as StatusProps | undefined)?.message;
}

async function startPendingShare() {
  const available = Promise.withResolvers<boolean>();
  state.isAvailableAsync.mockReturnValue(available.promise);
  state.requireKeyAccess.mockResolvedValue(true);
  const renderer = renderScreen();
  fillPassphrase(renderer);
  pressShare(renderer);
  await settle();
  expect(state.isAvailableAsync).toHaveBeenCalledOnce();
  expect(state.shareAsync).not.toHaveBeenCalled();
  return { available, renderer };
}

it('does not present the share sheet when sign-out becomes active before sharing is available', async () => {
  const { available, renderer } = await startPendingShare();

  act(() => {
    setSignOutActive(true);
  });
  await act(async () => {
    available.resolve(true);
    for (let step = 0; step < 8; step += 1) {
      // eslint-disable-next-line no-await-in-loop -- each turn flushes one link of the share cleanup
      await Promise.resolve();
    }
  });

  expect(state.shareAsync).not.toHaveBeenCalled();
  expect(state.delete).toHaveBeenCalledOnce();
  expect(state.registerTempFile).not.toHaveBeenCalled();
  expect(state.trackSshExport).not.toHaveBeenCalled();
  expect(statusMessage(renderer)).toBeNull();
  expect(shareButton(renderer)?.disabled).toBe(false);
});

it('does not present the share sheet when the auth epoch changes before sharing is available', async () => {
  const { available } = await startPendingShare();

  act(() => {
    bumpAuthEpoch();
  });
  await act(async () => {
    available.resolve(true);
    for (let step = 0; step < 8; step += 1) {
      // eslint-disable-next-line no-await-in-loop -- each turn flushes one link of the share cleanup
      await Promise.resolve();
    }
  });

  expect(state.shareAsync).not.toHaveBeenCalled();
  expect(state.delete).toHaveBeenCalledOnce();
  expect(state.registerTempFile).not.toHaveBeenCalled();
  expect(state.trackSshExport).not.toHaveBeenCalled();
});

it('does not present the share sheet when the screen unmounts before sharing is available', async () => {
  const { available } = await startPendingShare();

  act(() => {
    mounted?.unmount();
  });
  mounted = null;
  await act(async () => {
    available.resolve(true);
    for (let step = 0; step < 8; step += 1) {
      // eslint-disable-next-line no-await-in-loop -- each turn flushes one link of the share cleanup
      await Promise.resolve();
    }
  });

  expect(state.shareAsync).not.toHaveBeenCalled();
  expect(state.delete).toHaveBeenCalledOnce();
  expect(state.registerTempFile).not.toHaveBeenCalled();
  expect(state.trackSshExport).not.toHaveBeenCalled();
});
