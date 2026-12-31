import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

import { SshKeyCreateScreen } from './key-create-screen';

type GeneratedKey = {
  privateKeyOpenssh: string;
  publicKeyOpenssh: string;
  fingerprintSha256: string;
};

type StoredKey = {
  id: string;
  label: string;
  publicKeyOpenssh: string;
  fingerprintSha256: string;
};

type TestState = {
  generateEd25519Key: ReturnType<typeof vi.fn<(name: string) => Promise<GeneratedKey>>>;
  createMutateAsync: ReturnType<typeof vi.fn<(input: unknown) => Promise<StoredKey>>>;
  generatedKeyInput: ReturnType<typeof vi.fn<(name: string, generated: GeneratedKey) => unknown>>;
  setCreatedKeyId: ReturnType<typeof vi.fn<(id: string) => void>>;
};

const generatedKey: GeneratedKey = {
  privateKeyOpenssh: 'synthetic private key',
  publicKeyOpenssh: 'ssh-ed25519 AAAA generated-public',
  fingerprintSha256: 'SHA256:generated-fingerprint',
};

const storedKey: StoredKey = {
  id: 'key-1',
  label: 'stored key label',
  publicKeyOpenssh: 'ssh-ed25519 AAAA stored-public',
  fingerprintSha256: 'SHA256:stored-fingerprint',
};

const state = vi.hoisted((): TestState => ({
  generateEd25519Key: vi.fn(),
  createMutateAsync: vi.fn(),
  generatedKeyInput: vi.fn(),
  setCreatedKeyId: vi.fn(),
}));

vi.mock('expo-router', () => ({ useRouter: () => ({ canGoBack: () => false }) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('@/components/detail-screen', () => ({ DetailScreenScrollView: 'ScrollView' }));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/ssh/public-key-block', () => ({ SshPublicKeyBlock: 'SshPublicKeyBlock' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/form-field', () => ({ FormField: 'FormField' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/a11y/tap-target', () => ({ STATE_ACTION_CLASS: '' }));
vi.mock('@/lib/ssh/created-key', () => ({
  setCreatedKeyId: (id: string) => {
    state.setCreatedKeyId(id);
  },
}));
vi.mock('@/lib/ssh/key-input', () => ({
  generatedKeyInput: (name: string, generated: GeneratedKey) =>
    state.generatedKeyInput(name, generated),
}));
vi.mock('@/lib/ssh/native', () => ({
  sshPackage: () => Promise.resolve({ default: { generateEd25519Key: state.generateEd25519Key } }),
}));
vi.mock('@/lib/navigation/stack-safe-replace', () => ({
  useStackSafeReplace: () => ({ replace: vi.fn() }),
}));
vi.mock('@/lib/ssh/routes', () => ({ SSH_HOSTS_ROUTE: '/' }));
vi.mock('@/lib/ssh/use-ssh', () => ({
  useSshKeyMutations: () => ({
    create: { isPending: false, mutateAsync: state.createMutateAsync },
  }),
}));

let mounted: ReactTestRenderer | null = null;

beforeEach(() => {
  state.generateEd25519Key.mockReset();
  state.generateEd25519Key.mockResolvedValue(generatedKey);
  state.createMutateAsync.mockReset();
  state.createMutateAsync.mockResolvedValue(storedKey);
  state.generatedKeyInput.mockReset();
  state.generatedKeyInput.mockImplementation((name: string, generated: GeneratedKey) => ({
    label: name,
    generated,
  }));
  state.setCreatedKeyId.mockReset();
});

afterEach(() => {
  act(() => {
    mounted?.unmount();
  });
  mounted = null;
});

function mountScreen() {
  act(() => {
    mounted = TestRenderer.create(<SshKeyCreateScreen />);
  });
  if (mounted === null) {
    throw new Error('Screen did not mount');
  }
  return mounted;
}

it('renders the stored key metadata on the success card', async () => {
  const renderer = mountScreen();
  act(() => {
    const field = renderer.root.find(node => (node.type as string) === 'FormField');
    (field.props.onChangeText as (value: string) => void)('draft label');
  });
  await act(async () => {
    const button = renderer.root.find(node => (node.type as string) === 'Button');
    (button.props.onPress as (() => void) | undefined)?.();
    await new Promise<void>(resolve => {
      setTimeout(resolve, 0);
    });
  });

  expect(state.generateEd25519Key).toHaveBeenCalledWith('draft label');
  expect(state.setCreatedKeyId).toHaveBeenCalledWith(storedKey.id);
  const block = renderer.root.find(node => (node.type as string) === 'SshPublicKeyBlock');
  expect(block.props.name).toBe(storedKey.label);
  expect(block.props.publicKey).toBe(storedKey.publicKeyOpenssh);
  expect(block.props.fingerprint).toBe(storedKey.fingerprintSha256);
});
