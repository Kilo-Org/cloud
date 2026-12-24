import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

import { SshKeyImportScreen } from './key-import-screen';

const KEY_URI = 'file:///cache/imported-key.pem';

type TestState = {
  documentResult: { canceled: boolean; assets: { uri: string }[] | null };
  keyText: string;
  failRead: boolean;
  failDelete: boolean;
  readUris: string[];
  deletedUris: string[];
  registerTempFile: ReturnType<typeof vi.fn>;
  getDocumentAsync: ReturnType<typeof vi.fn>;
};

const state = vi.hoisted((): TestState => ({
  documentResult: {
    canceled: false,
    assets: [{ uri: 'file:///cache/imported-key.pem' }],
  },
  keyText: 'synthetic imported key contents',
  failRead: false,
  failDelete: false,
  readUris: [],
  deletedUris: [],
  registerTempFile: vi.fn(),
  getDocumentAsync: vi.fn(),
}));

vi.mock('expo-document-picker', () => ({
  getDocumentAsync: state.getDocumentAsync,
}));
vi.mock('expo-file-system', () => ({
  File: class FakeFile {
    readonly uri: string;

    constructor(uri: string) {
      this.uri = uri;
    }

    text() {
      state.readUris.push(this.uri);
      if (state.failRead) {
        return Promise.reject(new Error('unreadable'));
      }
      return Promise.resolve(state.keyText);
    }

    delete() {
      if (state.failDelete) {
        throw new Error('undeletable');
      }
      state.deletedUris.push(this.uri);
    }
  },
  Paths: { cache: { uri: 'file:///cache' } },
}));
vi.mock('expo-router', () => ({ useRouter: () => ({}) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('@/components/detail-screen', () => ({ DetailScreenScrollView: 'ScrollView' }));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/ssh/public-key-block', () => ({ SshPublicKeyBlock: 'SshPublicKeyBlock' }));
vi.mock('@/components/ui/accessible-status', () => ({ AccessibleStatus: 'AccessibleStatus' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/form-field', () => ({ FormField: 'FormField' }));
vi.mock('@/components/ui/form-field-label', () => ({ FormFieldLabel: 'FormFieldLabel' }));
vi.mock('@/components/ui/icons', () => ({ FileText: 'FileText' }));
vi.mock('@/components/ui/input', () => ({ Input: 'Input' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/a11y/tap-target', () => ({ STATE_ACTION_CLASS: '' }));
vi.mock('@/lib/ssh/created-key', () => ({ setCreatedKeyId: vi.fn() }));
vi.mock('@/lib/ssh/key-input', () => ({ importedKeyInput: vi.fn() }));
vi.mock('@/lib/ssh/native', () => ({ nativeErrorCode: () => undefined, sshPackage: vi.fn() }));
vi.mock('@/lib/navigation/stack-safe-replace', () => ({
  useStackSafeReplace: () => ({ replace: vi.fn() }),
}));
vi.mock('@/lib/ssh/routes', () => ({ SSH_HOSTS_ROUTE: '/' }));
vi.mock('@/lib/ssh/use-ssh', () => ({
  useSshKeyMutations: () => ({
    create: { isPending: false, mutateAsync: vi.fn() },
  }),
}));
vi.mock('@/lib/temp-file-registry', () => ({
  registerTempFile: state.registerTempFile,
}));

let mounted: ReactTestRenderer | null = null;

beforeEach(() => {
  state.documentResult = { canceled: false, assets: [{ uri: KEY_URI }] };
  state.keyText = 'synthetic imported key contents';
  state.failRead = false;
  state.failDelete = false;
  state.readUris = [];
  state.deletedUris = [];
  state.registerTempFile.mockReset();
  state.getDocumentAsync.mockReset();
  state.getDocumentAsync.mockResolvedValue(state.documentResult);
});

afterEach(() => {
  act(() => {
    mounted?.unmount();
  });
  mounted = null;
});

async function pickFile() {
  act(() => {
    mounted = TestRenderer.create(<SshKeyImportScreen />);
  });
  if (mounted === null) {
    throw new Error('Screen did not mount');
  }
  const renderer = mounted;
  await act(async () => {
    const buttons = renderer.root.findAll(node => (node.type as string) === 'Button');
    (buttons[0]?.props.onPress as (() => void) | undefined)?.();
    await new Promise<void>(resolve => {
      setTimeout(resolve, 0);
    });
  });
  return renderer;
}

it('removes the cached key file after a successful read', async () => {
  const renderer = await pickFile();
  expect(state.readUris).toEqual([KEY_URI]);
  expect(state.deletedUris).toEqual([KEY_URI]);
  expect(state.registerTempFile).not.toHaveBeenCalled();
  const status = renderer.root.find(node => (node.type as string) === 'AccessibleStatus');
  expect(status.props.message).toBeNull();
});

it('removes the cached key file after a failed read', async () => {
  state.failRead = true;
  const renderer = await pickFile();
  expect(state.deletedUris).toEqual([KEY_URI]);
  expect(state.registerTempFile).not.toHaveBeenCalled();
  const status = renderer.root.find(node => (node.type as string) === 'AccessibleStatus');
  expect(status.props.message).toBe('ssh.import.unreadableFile');
});

it('registers the file for later cleanup when immediate removal fails', async () => {
  state.failDelete = true;
  const renderer = await pickFile();
  expect(state.deletedUris).toEqual([]);
  expect(state.registerTempFile).toHaveBeenCalledWith(KEY_URI);
  const status = renderer.root.find(node => (node.type as string) === 'AccessibleStatus');
  expect(status.props.message).toBeNull();
});

it('does nothing when the picker is canceled', async () => {
  state.documentResult = { canceled: true, assets: null };
  state.getDocumentAsync.mockResolvedValue(state.documentResult);
  await pickFile();
  expect(state.readUris).toEqual([]);
  expect(state.deletedUris).toEqual([]);
  expect(state.registerTempFile).not.toHaveBeenCalled();
});
