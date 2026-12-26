import { afterEach, expect, it, vi } from 'vitest';

import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

import { SshBackupExportScreen } from './backup-export-screen';

const backup = {
  format: 'kilo-ssh',
  version: 1,
  hosts: [{ id: 'host-1' }],
  keys: [],
  knownHosts: [],
  snippets: [],
  forwards: [],
};
const state = vi.hoisted(() => {
  const copy: Record<string, string> = {
    'ssh.backup.strengthShort': 'ssh.backup.strengthShort (8)',
    'ssh.backup.strengthGood': 'ssh.backup.strengthGood (12)',
    'ssh.backup.strengthLong': 'ssh.backup.strengthLong',
  };
  return {
    requireKeyAccess: vi.fn(),
    shareSshBackup: vi.fn(),
    trackSshExport: vi.fn(),
    minPassphraseChars: 8 as number | undefined,
    minPassphrasePending: false,
    minPassphraseError: false,
    minPassphraseFetching: false,
    refetchMinPassphrase: vi.fn(),
    language: 'en',
    copy,
  };
});
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => state.copy[key] ?? key,
    i18n: { language: state.language },
  }),
}));
vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('expo-router', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({ useThemeColors: () => ({}) }));
vi.mock('@/lib/ssh/use-backup', () => ({
  useSshBackup: () => ({ data: backup, isPending: false, isError: false }),
  useSshExportMinPassphraseChars: () => ({
    data: state.minPassphraseChars,
    isPending: state.minPassphrasePending,
    isError: state.minPassphraseError,
    isFetching: state.minPassphraseFetching,
    refetch: state.refetchMinPassphrase,
  }),
}));
vi.mock('@/lib/ssh/backup-payload', () => ({
  BACKUP_COLLECTIONS: ['hosts', 'keys', 'knownHosts', 'snippets', 'forwards'],
}));
vi.mock('@/lib/ssh/routes', () => ({
  SSH_HOST_NEW_ROUTE: '/ssh/new',
  SSH_HOSTS_ROUTE: '/ssh',
}));
vi.mock('@/lib/ssh/analytics', () => ({ trackSshExport: state.trackSshExport }));
vi.mock('@/lib/ssh/backup-file', () => ({
  shareSshBackup: state.shareSshBackup,
  sshBackupFailure: () => 'unavailable',
}));
vi.mock('@/lib/ssh/session/biometric', () => ({
  requireKeyAccess: (...args: unknown[]) => state.requireKeyAccess(...args),
}));
vi.mock('@/lib/a11y/tap-target', () => ({ STATE_ACTION_CLASS: '' }));
vi.mock('@/components/detail-screen', () => ({ DetailScreenScrollView: 'ScrollView' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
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
  state.requireKeyAccess.mockReset();
  state.shareSshBackup.mockReset();
  state.trackSshExport.mockReset();
  state.minPassphraseChars = 8;
  state.minPassphrasePending = false;
  state.minPassphraseError = false;
  state.minPassphraseFetching = false;
  state.refetchMinPassphrase.mockReset();
  state.language = 'en';
  state.copy = {
    'ssh.backup.strengthShort': 'ssh.backup.strengthShort (8)',
    'ssh.backup.strengthGood': 'ssh.backup.strengthGood (12)',
    'ssh.backup.strengthLong': 'ssh.backup.strengthLong',
  };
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

function fillPassphrase(
  renderer: ReactTestRenderer,
  passphrase: string,
  confirmation = passphrase
) {
  const fields = renderer.root.findAll(node => (node.type as string) === 'FormField');
  const first = fields[0];
  const second = fields[1];
  if (first === undefined || second === undefined) {
    throw new Error('Expected passphrase fields');
  }
  act(() => {
    (first.props.onChangeText as (value: string) => void)(passphrase);
    (second.props.onChangeText as (value: string) => void)(confirmation);
  });
}

function exportButton(renderer: ReactTestRenderer) {
  const buttons = renderer.root.findAll(node => (node.type as string) === 'Button');
  const button = buttons[0];
  if (button === undefined) {
    throw new Error('Expected export button');
  }
  return button;
}

function strengthText(renderer: ReactTestRenderer): string {
  const text = renderer.root
    .findAll(
      node =>
        (node.type as string) === 'Text' &&
        typeof node.props.children === 'string' &&
        node.props.children.startsWith('ssh.backup.strength')
    )
    .at(0);
  if (text === undefined) {
    throw new Error('Expected strength text');
  }
  return text.props.children as string;
}

async function pressExport(renderer: ReactTestRenderer) {
  const button = exportButton(renderer);
  await act(async () => {
    (button.props.onPress as () => void)();
    await new Promise<void>(resolve => {
      setTimeout(resolve, 0);
    });
  });
}

it('requires device authentication before sharing the backup and records a completed export', async () => {
  state.requireKeyAccess.mockResolvedValue(true);
  state.shareSshBackup.mockResolvedValue(undefined);
  const renderer = renderScreen();
  fillPassphrase(renderer, 'correct horse battery');
  await pressExport(renderer);
  expect(state.requireKeyAccess).toHaveBeenCalledWith('ssh.storage.lockedTitle');
  expect(state.shareSshBackup).toHaveBeenCalledWith(backup, 'correct horse battery');
  expect(state.trackSshExport).toHaveBeenCalledWith('completed', null);
});

it('returns early without sharing or recording when device authentication is denied', async () => {
  state.requireKeyAccess.mockResolvedValue(false);
  const renderer = renderScreen();
  fillPassphrase(renderer, 'correct horse battery');
  await pressExport(renderer);
  expect(state.requireKeyAccess).toHaveBeenCalledWith('ssh.storage.lockedTitle');
  expect(state.shareSshBackup).not.toHaveBeenCalled();
  expect(state.trackSshExport).not.toHaveBeenCalled();
  const status = renderer.root.find(node => (node.type as string) === 'AccessibleStatus');
  expect(status.props.message).toBeNull();
});

it('validates the passphrase before prompting for device authentication', async () => {
  state.requireKeyAccess.mockResolvedValue(true);
  const renderer = renderScreen();
  fillPassphrase(renderer, 'short');
  await pressExport(renderer);
  expect(state.requireKeyAccess).not.toHaveBeenCalled();
  expect(state.shareSshBackup).not.toHaveBeenCalled();
});

it('uses the exposed passphrase minimum for validation, sharing, and strength guidance', async () => {
  state.minPassphraseChars = 10;
  state.requireKeyAccess.mockResolvedValue(true);
  state.shareSshBackup.mockResolvedValue(undefined);
  const renderer = renderScreen();
  fillPassphrase(renderer, 'a'.repeat(9));
  expect(exportButton(renderer).props.disabled).toBe(true);
  expect(strengthText(renderer)).toBe('ssh.backup.strengthShort (10)');
  await pressExport(renderer);
  expect(state.requireKeyAccess).not.toHaveBeenCalled();
  expect(state.shareSshBackup).not.toHaveBeenCalled();
  fillPassphrase(renderer, 'a'.repeat(10));
  expect(exportButton(renderer).props.disabled).toBe(false);
  expect(strengthText(renderer)).toBe('ssh.backup.strengthGood (14)');
  await pressExport(renderer);
  expect(state.shareSshBackup).toHaveBeenCalledWith(backup, 'a'.repeat(10));
  fillPassphrase(renderer, 'a'.repeat(13));
  expect(strengthText(renderer)).toBe('ssh.backup.strengthGood (14)');
  fillPassphrase(renderer, 'a'.repeat(14));
  expect(strengthText(renderer)).toBe('ssh.backup.strengthLong');
});

it('formats the guidance threshold with the active locale digits', () => {
  state.language = 'bn';
  state.copy['ssh.backup.strengthShort'] = 'কমপক্ষে ৮ অক্ষর ব্যবহার করুন।';
  state.minPassphraseChars = 10;
  const renderer = renderScreen();
  fillPassphrase(renderer, 'a'.repeat(9));
  expect(
    renderer.root.find(
      node =>
        (node.type as string) === 'Text' && node.props.children === 'কমপক্ষে ১০ অক্ষর ব্যবহার করুন।'
    )
  ).toBeDefined();
});

it('disables export while the passphrase minimum is undefined', async () => {
  state.minPassphraseChars = undefined;
  const renderer = renderScreen();
  fillPassphrase(renderer, 'a'.repeat(8));
  expect(exportButton(renderer).props.disabled).toBe(true);
  await pressExport(renderer);
  expect(state.requireKeyAccess).not.toHaveBeenCalled();
  expect(state.shareSshBackup).not.toHaveBeenCalled();
});

it('shows a loading state while the passphrase minimum loads', () => {
  state.minPassphraseChars = undefined;
  state.minPassphrasePending = true;
  const renderer = renderScreen();
  expect(renderer.root.findAll(node => (node.type as string) === 'SshBackupLoading')).toHaveLength(
    1
  );
  expect(renderer.root.findAll(node => (node.type as string) === 'FormField')).toHaveLength(0);
});

it('surfaces a passphrase-minimum failure with a retry', () => {
  state.minPassphraseChars = undefined;
  state.minPassphraseError = true;
  state.minPassphraseFetching = true;
  const renderer = renderScreen();
  const error = renderer.root.find(node => (node.type as string) === 'QueryError');
  expect(error.props.title).toBe('common.somethingWentWrong');
  expect(error.props.message).toBe('ssh.backup.unavailable');
  expect(error.props.isRetrying).toBe(true);
  (error.props.onRetry as () => void)();
  expect(state.refetchMinPassphrase).toHaveBeenCalledTimes(1);
});

it('counts passphrase characters as Unicode code points', async () => {
  state.requireKeyAccess.mockResolvedValue(true);
  state.shareSshBackup.mockResolvedValue(undefined);
  const renderer = renderScreen();
  fillPassphrase(renderer, '😀'.repeat(7));
  expect(exportButton(renderer).props.disabled).toBe(true);
  await pressExport(renderer);
  expect(state.requireKeyAccess).not.toHaveBeenCalled();
  fillPassphrase(renderer, '😀'.repeat(8));
  expect(exportButton(renderer).props.disabled).toBe(false);
  await pressExport(renderer);
  expect(state.shareSshBackup).toHaveBeenCalledWith(backup, '😀'.repeat(8));
});
