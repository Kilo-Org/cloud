import { afterEach, expect, it, vi } from 'vitest';

import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import { setSignOutActive } from '@/lib/auth/sign-out-state';
import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

import { SshBackupExportScreen } from './backup-export-screen';

const mocks = vi.hoisted(() => ({
  requireKeyAccess: vi.fn(),
  shareSshBackup: vi.fn(),
  trackSshExport: vi.fn(),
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
vi.mock('expo-router', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({ useThemeColors: () => ({}) }));
vi.mock('@/lib/ssh/use-backup', () => ({ useSshBackup: () => ({ data: backup }) }));
vi.mock('@/lib/ssh/session/biometric', () => ({
  requireKeyAccess: mocks.requireKeyAccess,
}));
vi.mock('@/lib/ssh/backup-file', () => ({
  shareSshBackup: mocks.shareSshBackup,
  sshBackupFailure: () => 'unavailable',
}));
vi.mock('@/lib/ssh/analytics', () => ({ trackSshExport: mocks.trackSshExport }));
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
  mocks.requireKeyAccess.mockReset();
  mocks.shareSshBackup.mockReset();
  mocks.trackSshExport.mockReset();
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

it('does not share the backup when device authentication is denied', async () => {
  mocks.requireKeyAccess.mockResolvedValue(false);
  const renderer = renderScreen();
  fillPassphrase(renderer);
  pressShare(renderer);
  await settle();

  expect(mocks.requireKeyAccess).toHaveBeenCalledWith(
    'ssh.session.keyPrompt',
    expect.any(AbortSignal)
  );
  expect(mocks.shareSshBackup).not.toHaveBeenCalled();
  expect(mocks.trackSshExport).toHaveBeenCalledWith('cancelled', null);
  expect(statusMessage(renderer)).toBe('ssh.storage.lockedMessage');
  expect(shareButton(renderer)?.disabled).toBe(false);
});

it('shares the backup when device authentication succeeds', async () => {
  mocks.requireKeyAccess.mockResolvedValue(true);
  mocks.shareSshBackup.mockResolvedValue(undefined);
  const renderer = renderScreen();
  fillPassphrase(renderer);
  pressShare(renderer);
  await settle();

  expect(mocks.shareSshBackup).toHaveBeenCalledWith(backup, 'long-backup-passphrase', {
    signal: expect.any(AbortSignal),
  });
  expect(mocks.trackSshExport).toHaveBeenCalledWith('completed', null);
  expect(statusMessage(renderer)).toBeNull();
});

it('aborts a pending share when sign-out becomes active and reports no outcome', async () => {
  mocks.requireKeyAccess.mockResolvedValue(true);
  const pending = Promise.withResolvers<undefined>();
  mocks.shareSshBackup.mockReturnValue(pending.promise);
  const renderer = renderScreen();
  fillPassphrase(renderer);
  pressShare(renderer);
  await settle();
  const options = mocks.shareSshBackup.mock.calls[0]?.[2] as { signal: AbortSignal };
  expect(options.signal.aborted).toBe(false);

  act(() => {
    setSignOutActive(true);
  });
  expect(options.signal.aborted).toBe(true);

  await act(async () => {
    pending.resolve(undefined);
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(mocks.trackSshExport).not.toHaveBeenCalled();
  expect(statusMessage(renderer)).toBeNull();
  expect(shareButton(renderer)?.disabled).toBe(false);
});

it('aborts a pending share when the auth epoch changes and reports no outcome', async () => {
  mocks.requireKeyAccess.mockResolvedValue(true);
  const pending = Promise.withResolvers<undefined>();
  mocks.shareSshBackup.mockReturnValue(pending.promise);
  const renderer = renderScreen();
  fillPassphrase(renderer);
  pressShare(renderer);
  await settle();
  const options = mocks.shareSshBackup.mock.calls[0]?.[2] as { signal: AbortSignal };
  expect(options.signal.aborted).toBe(false);

  act(() => {
    bumpAuthEpoch();
  });
  expect(options.signal.aborted).toBe(true);

  await act(async () => {
    pending.resolve(undefined);
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(mocks.trackSshExport).not.toHaveBeenCalled();
  expect(statusMessage(renderer)).toBeNull();
  expect(shareButton(renderer)?.disabled).toBe(false);
});

it('aborts a pending share when the screen unmounts', async () => {
  mocks.requireKeyAccess.mockResolvedValue(true);
  const pending = Promise.withResolvers<undefined>();
  mocks.shareSshBackup.mockReturnValue(pending.promise);
  const renderer = renderScreen();
  fillPassphrase(renderer);
  pressShare(renderer);
  await settle();
  const options = mocks.shareSshBackup.mock.calls[0]?.[2] as { signal: AbortSignal };
  expect(options.signal.aborted).toBe(false);

  act(() => {
    mounted?.unmount();
  });
  mounted = null;
  expect(options.signal.aborted).toBe(true);

  await act(async () => {
    pending.resolve(undefined);
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(mocks.trackSshExport).not.toHaveBeenCalled();
});

it('does not report a share failure after sign-out becomes active', async () => {
  mocks.requireKeyAccess.mockResolvedValue(true);
  const pending = Promise.withResolvers<undefined>();
  mocks.shareSshBackup.mockReturnValue(pending.promise);
  const renderer = renderScreen();
  fillPassphrase(renderer);
  pressShare(renderer);
  await settle();
  const options = mocks.shareSshBackup.mock.calls[0]?.[2] as { signal: AbortSignal };

  act(() => {
    setSignOutActive(true);
  });
  await act(async () => {
    pending.reject(new Error('share unavailable'));
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(options.signal.aborted).toBe(true);
  expect(mocks.trackSshExport).not.toHaveBeenCalled();
  expect(statusMessage(renderer)).toBeNull();
  expect(shareButton(renderer)?.disabled).toBe(false);
});

it('aborts a pending authentication and never shares when unmounted', async () => {
  const pending = Promise.withResolvers<boolean>();
  mocks.requireKeyAccess.mockReturnValue(pending.promise);
  const renderer = renderScreen();
  fillPassphrase(renderer);
  pressShare(renderer);
  const signal = mocks.requireKeyAccess.mock.calls[0]?.[1] as AbortSignal;
  expect(signal.aborted).toBe(false);

  act(() => {
    mounted?.unmount();
  });
  mounted = null;
  expect(signal.aborted).toBe(true);

  await act(async () => {
    pending.resolve(true);
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(mocks.shareSshBackup).not.toHaveBeenCalled();
  expect(mocks.trackSshExport).not.toHaveBeenCalled();
});

it('aborts a pending authentication when sign-out becomes active', async () => {
  const pending = Promise.withResolvers<boolean>();
  mocks.requireKeyAccess.mockReturnValue(pending.promise);
  const renderer = renderScreen();
  fillPassphrase(renderer);
  pressShare(renderer);
  const signal = mocks.requireKeyAccess.mock.calls[0]?.[1] as AbortSignal;

  act(() => {
    setSignOutActive(true);
  });
  expect(signal.aborted).toBe(true);

  await act(async () => {
    pending.resolve(false);
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(mocks.shareSshBackup).not.toHaveBeenCalled();
  expect(mocks.trackSshExport).not.toHaveBeenCalled();
  expect(shareButton(renderer)?.disabled).toBe(false);
});

it('suppresses sharing and analytics when the auth epoch changes mid-authentication', async () => {
  const pending = Promise.withResolvers<boolean>();
  mocks.requireKeyAccess.mockReturnValue(pending.promise);
  const renderer = renderScreen();
  fillPassphrase(renderer);
  pressShare(renderer);
  const signal = mocks.requireKeyAccess.mock.calls[0]?.[1] as AbortSignal;
  expect(signal.aborted).toBe(false);

  act(() => {
    bumpAuthEpoch();
  });
  expect(signal.aborted).toBe(true);

  await act(async () => {
    pending.resolve(true);
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(mocks.shareSshBackup).not.toHaveBeenCalled();
  expect(mocks.trackSshExport).not.toHaveBeenCalled();
  expect(shareButton(renderer)?.disabled).toBe(false);
});

it('reports a share failure without leaving the screen pending', async () => {
  mocks.requireKeyAccess.mockResolvedValue(true);
  mocks.shareSshBackup.mockRejectedValue(new Error('share unavailable'));
  const renderer = renderScreen();
  fillPassphrase(renderer);
  pressShare(renderer);
  await settle();

  expect(mocks.trackSshExport).toHaveBeenCalledWith('failed', 'unavailable');
  expect(statusMessage(renderer)).toBe('ssh.backup.unavailable');
  expect(shareButton(renderer)?.disabled).toBe(false);
});
