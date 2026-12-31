import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

import { SshKeyImportScreen } from './key-import-screen';

const KEY_URI = 'file:///cache/imported-key.pem';

type ParsedKey = {
  algorithm: string;
  publicKeyOpenssh: string;
  fingerprintSha256: string;
  encrypted: boolean;
};

type StoredKey = {
  id: string;
  publicKeyOpenssh: string;
  fingerprintSha256: string;
};

type PickerResult = { canceled: boolean; assets: { uri: string }[] | null };

type TestState = {
  documentResult: PickerResult;
  keyText: string;
  failRead: boolean;
  failDelete: boolean;
  readUris: string[];
  deletedUris: string[];
  registerTempFile: ReturnType<typeof vi.fn<(path: string) => void>>;
  getDocumentAsync: ReturnType<typeof vi.fn<() => Promise<PickerResult>>>;
  parsePrivateKey: ReturnType<
    typeof vi.fn<(pem: string, passphrase: string | null) => Promise<ParsedKey>>
  >;
  createMutateAsync: ReturnType<typeof vi.fn<(input: unknown) => Promise<StoredKey>>>;
  importedKeyInput: ReturnType<typeof vi.fn<(input: unknown) => unknown>>;
  setCreatedKeyId: ReturnType<typeof vi.fn<(id: string) => void>>;
  nativeErrorCode: ReturnType<typeof vi.fn<(cause: unknown) => string | undefined>>;
  createPending: boolean;
};

const parsedKey: ParsedKey = {
  algorithm: 'ssh-ed25519',
  publicKeyOpenssh: 'ssh-ed25519 AAAA synthetic-public',
  fingerprintSha256: 'SHA256:synthetic-fingerprint',
  encrypted: false,
};

const storedKey: StoredKey = {
  id: 'key-1',
  publicKeyOpenssh: 'ssh-ed25519 AAAA stored-public',
  fingerprintSha256: 'SHA256:stored-fingerprint',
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
  parsePrivateKey: vi.fn(),
  createMutateAsync: vi.fn(),
  importedKeyInput: vi.fn(),
  setCreatedKeyId: vi.fn(),
  nativeErrorCode: vi.fn(),
  createPending: false,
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
vi.mock('@/lib/ssh/created-key', () => ({
  setCreatedKeyId: (id: string) => {
    state.setCreatedKeyId(id);
  },
}));
vi.mock('@/lib/ssh/key-input', () => ({
  importedKeyInput: (input: unknown) => state.importedKeyInput(input),
}));
vi.mock('@/lib/ssh/native', () => ({
  nativeErrorCode: (cause: unknown) => state.nativeErrorCode(cause),
  sshPackage: () => Promise.resolve({ parsePrivateKey: state.parsePrivateKey }),
}));
vi.mock('@/lib/navigation/stack-safe-replace', () => ({
  useStackSafeReplace: () => ({ replace: vi.fn() }),
}));
vi.mock('@/lib/ssh/routes', () => ({ SSH_HOSTS_ROUTE: '/' }));
vi.mock('@/lib/ssh/use-ssh', () => ({
  useSshKeyMutations: () => ({
    create: { isPending: state.createPending, mutateAsync: state.createMutateAsync },
  }),
}));
vi.mock('@/lib/temp-file-registry', () => ({
  registerTempFile: state.registerTempFile,
}));

let mounted: ReactTestRenderer | null = null;

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
} {
  let settle: ((value: T) => void) | undefined = undefined;
  let fail: ((reason: unknown) => void) | undefined = undefined;
  const promise = new Promise<T>((resolve, reject) => {
    settle = resolve;
    fail = reject;
  });
  return {
    promise,
    resolve: (value: T) => {
      settle?.(value);
    },
    reject: (reason: unknown) => {
      fail?.(reason);
    },
  };
}

beforeEach(() => {
  state.documentResult = { canceled: false, assets: [{ uri: KEY_URI }] };
  state.keyText = 'synthetic imported key contents';
  state.failRead = false;
  state.failDelete = false;
  state.readUris = [];
  state.deletedUris = [];
  state.createPending = false;
  state.registerTempFile.mockReset();
  state.getDocumentAsync.mockReset();
  state.getDocumentAsync.mockResolvedValue(state.documentResult);
  state.parsePrivateKey.mockReset();
  state.parsePrivateKey.mockResolvedValue(parsedKey);
  state.createMutateAsync.mockReset();
  state.createMutateAsync.mockResolvedValue(storedKey);
  state.importedKeyInput.mockReset();
  state.importedKeyInput.mockImplementation((input: unknown) => input);
  state.setCreatedKeyId.mockReset();
  state.nativeErrorCode.mockReset();
  state.nativeErrorCode.mockImplementation((cause: unknown) => {
    if (typeof cause !== 'object' || cause === null || !('code' in cause)) {
      return undefined;
    }
    return typeof cause.code === 'string' ? cause.code : undefined;
  });
});

afterEach(() => {
  act(() => {
    mounted?.unmount();
  });
  mounted = null;
});

async function flush() {
  await new Promise<void>(resolve => {
    setTimeout(resolve, 0);
  });
}

function mountScreen() {
  act(() => {
    mounted = TestRenderer.create(<SshKeyImportScreen />);
  });
  if (mounted === null) {
    throw new Error('Screen did not mount');
  }
  return mounted;
}

function buttons(renderer: ReactTestRenderer) {
  return renderer.root.findAll(node => (node.type as string) === 'Button');
}

async function typeKey(renderer: ReactTestRenderer, text: string) {
  await act(async () => {
    const input = renderer.root.find(node => (node.type as string) === 'Input');
    (input.props.onChangeText as (value: string) => void)(text);
    await flush();
  });
}

async function pressButton(renderer: ReactTestRenderer, index: number) {
  await act(async () => {
    const button = buttons(renderer)[index];
    (button?.props.onPress as (() => void) | undefined)?.();
    await flush();
  });
}

async function pickFile() {
  const renderer = mountScreen();
  await pressButton(renderer, 0);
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

it('awaits parsing before saving and admits one import at a time', async () => {
  const parse = deferred<ParsedKey>();
  state.parsePrivateKey.mockReturnValue(parse.promise);
  const renderer = mountScreen();
  await typeKey(renderer, 'synthetic imported key');
  await pressButton(renderer, 1);

  expect(state.parsePrivateKey).toHaveBeenCalledTimes(1);
  expect(state.parsePrivateKey).toHaveBeenCalledWith('synthetic imported key', null);
  expect(state.importedKeyInput).not.toHaveBeenCalled();
  expect(state.createMutateAsync).not.toHaveBeenCalled();

  const input = renderer.root.find(node => (node.type as string) === 'Input');
  expect(input.props.editable).toBe(false);
  act(() => {
    (input.props.onChangeText as (value: string) => void)('changed while busy');
  });
  await pressButton(renderer, 1);
  expect(state.parsePrivateKey).toHaveBeenCalledTimes(1);

  await act(async () => {
    parse.resolve(parsedKey);
    await flush();
  });

  expect(state.importedKeyInput).toHaveBeenCalledTimes(1);
  expect(state.importedKeyInput).toHaveBeenCalledWith({
    label: 'ssh.editor.key',
    pem: 'synthetic imported key',
    parsed: parsedKey,
    passphrase: null,
  });
  expect(state.createMutateAsync).toHaveBeenCalledTimes(1);
  expect(state.createMutateAsync).toHaveBeenCalledWith(
    expect.objectContaining({ parsed: parsedKey })
  );
  expect(state.setCreatedKeyId).toHaveBeenCalledWith('key-1');
  const block = renderer.root.find(node => (node.type as string) === 'SshPublicKeyBlock');
  expect(block.props.publicKey).toBe(storedKey.publicKeyOpenssh);
  expect(block.props.fingerprint).toBe(storedKey.fingerprintSha256);
});

it.each([
  ['WrongPassphrase', 'ssh.session.passphrase', null],
  ['UnsupportedAlgorithm', null, 'ssh.keys.unsupported'],
  ['KeyParse', null, 'ssh.keys.unreadable'],
] as const)(
  'reports %s parse failures without saving',
  async (code, passphraseLabel, expectedStatus) => {
    state.parsePrivateKey.mockRejectedValue(Object.assign(new Error('parse failed'), { code }));
    const renderer = mountScreen();
    await typeKey(renderer, 'synthetic imported key');
    await pressButton(renderer, 1);

    expect(state.createMutateAsync).not.toHaveBeenCalled();
    expect(state.setCreatedKeyId).not.toHaveBeenCalled();
    const status = renderer.root.find(node => (node.type as string) === 'AccessibleStatus');
    expect(status.props.message).toBe(expectedStatus);
    if (passphraseLabel !== null) {
      const fields = renderer.root.findAll(node => (node.type as string) === 'FormField');
      expect(fields.some(node => node.props.label === passphraseLabel)).toBe(true);
    }
  }
);

it('does not start a second file picker while one is pending', async () => {
  const pick = deferred<PickerResult>();
  state.getDocumentAsync.mockReturnValueOnce(pick.promise);
  const renderer = mountScreen();

  act(() => {
    (buttons(renderer)[0]?.props.onPress as (() => void) | undefined)?.();
  });
  expect(state.getDocumentAsync).toHaveBeenCalledTimes(1);
  const button = buttons(renderer)[0];
  expect(button?.props.disabled).toBe(true);

  act(() => {
    (button?.props.onPress as (() => void) | undefined)?.();
  });
  expect(state.getDocumentAsync).toHaveBeenCalledTimes(1);

  await act(async () => {
    pick.resolve(state.documentResult);
    await flush();
  });

  expect(state.deletedUris).toEqual([KEY_URI]);
  expect(buttons(renderer)[0]?.props.disabled).toBe(false);
});

it('keeps typed input when an earlier file picker resolves', async () => {
  const pick = deferred<PickerResult>();
  state.getDocumentAsync.mockReturnValueOnce(pick.promise);
  const renderer = mountScreen();

  act(() => {
    (buttons(renderer)[0]?.props.onPress as (() => void) | undefined)?.();
  });
  await typeKey(renderer, 'typed replacement');
  state.keyText = 'picker replacement';
  await act(async () => {
    pick.resolve(state.documentResult);
    await flush();
  });

  await pressButton(renderer, 1);
  expect(state.parsePrivateKey).toHaveBeenCalledWith('typed replacement', null);
});

it('does not save when the auth epoch changes while parsing', async () => {
  const parse = deferred<ParsedKey>();
  state.parsePrivateKey.mockReturnValue(parse.promise);
  const renderer = mountScreen();
  await typeKey(renderer, 'synthetic imported key');
  await pressButton(renderer, 1);
  bumpAuthEpoch();

  await act(async () => {
    parse.resolve(parsedKey);
    await flush();
  });

  expect(state.importedKeyInput).not.toHaveBeenCalled();
  expect(state.createMutateAsync).not.toHaveBeenCalled();
  expect(state.setCreatedKeyId).not.toHaveBeenCalled();
  expect(renderer.root.findAll(node => (node.type as string) === 'SshPublicKeyBlock')).toEqual([]);
});

it('does not publish when the auth epoch changes while saving', async () => {
  const save = deferred<StoredKey>();
  state.createMutateAsync.mockReturnValue(save.promise);
  const renderer = mountScreen();
  await typeKey(renderer, 'synthetic imported key');
  await pressButton(renderer, 1);
  expect(state.createMutateAsync).toHaveBeenCalledTimes(1);
  bumpAuthEpoch();

  await act(async () => {
    save.resolve(storedKey);
    await flush();
  });

  expect(state.setCreatedKeyId).not.toHaveBeenCalled();
  expect(renderer.root.findAll(node => (node.type as string) === 'SshPublicKeyBlock')).toEqual([]);
});

it('does not save after the screen departs while parsing', async () => {
  const parse = deferred<ParsedKey>();
  state.parsePrivateKey.mockReturnValue(parse.promise);
  const renderer = mountScreen();
  await typeKey(renderer, 'synthetic imported key');
  await pressButton(renderer, 1);

  await act(async () => {
    renderer.unmount();
    mounted = null;
    await flush();
  });
  await act(async () => {
    parse.resolve(parsedKey);
    await flush();
  });

  expect(state.importedKeyInput).not.toHaveBeenCalled();
  expect(state.createMutateAsync).not.toHaveBeenCalled();
  expect(state.setCreatedKeyId).not.toHaveBeenCalled();
});

it('does not publish a rejected parse after the auth epoch changes', async () => {
  const parse = deferred<ParsedKey>();
  state.parsePrivateKey.mockReturnValue(parse.promise);
  const renderer = mountScreen();
  await typeKey(renderer, 'synthetic imported key');
  await pressButton(renderer, 1);
  bumpAuthEpoch();

  await act(async () => {
    parse.reject(Object.assign(new Error('parse failed'), { code: 'KeyParse' }));
    await flush();
  });

  expect(state.createMutateAsync).not.toHaveBeenCalled();
  const status = renderer.root.find(node => (node.type as string) === 'AccessibleStatus');
  expect(status.props.message).toBeNull();
  const importButton = buttons(renderer)[1];
  expect(importButton?.props.disabled).toBe(false);
});

it('does not publish a rejected save after the auth epoch changes', async () => {
  const save = deferred<StoredKey>();
  state.createMutateAsync.mockReturnValue(save.promise);
  const renderer = mountScreen();
  await typeKey(renderer, 'synthetic imported key');
  await pressButton(renderer, 1);
  bumpAuthEpoch();

  await act(async () => {
    save.reject(Object.assign(new Error('save failed'), { code: 'KeyParse' }));
    await flush();
  });

  expect(state.setCreatedKeyId).not.toHaveBeenCalled();
  const status = renderer.root.find(node => (node.type as string) === 'AccessibleStatus');
  expect(status.props.message).toBeNull();
  expect(buttons(renderer)[1]?.props.disabled).toBe(false);
});

it('keeps the passphrase field mounted and its value across retry', async () => {
  const retry = deferred<ParsedKey>();
  state.parsePrivateKey.mockRejectedValueOnce(
    Object.assign(new Error('parse failed'), { code: 'WrongPassphrase' })
  );
  const renderer = mountScreen();
  await typeKey(renderer, 'synthetic imported key');
  await pressButton(renderer, 1);
  expect(state.parsePrivateKey).toHaveBeenLastCalledWith('synthetic imported key', null);

  const passphraseField = () =>
    renderer.root.find(
      node => (node.type as string) === 'FormField' && node.props.label === 'ssh.session.passphrase'
    );
  expect(passphraseField().props.error).toBe('ssh.session.reason.wrongPassphrase');
  act(() => {
    (passphraseField().props.onChangeText as (value: string) => void)('synthetic passphrase');
  });

  state.parsePrivateKey.mockReturnValueOnce(retry.promise);
  await pressButton(renderer, 1);
  expect(state.parsePrivateKey).toHaveBeenLastCalledWith(
    'synthetic imported key',
    'synthetic passphrase'
  );
  expect(passphraseField().props.error).toBeUndefined();
  expect(passphraseField().props.disabled).toBe(true);
  act(() => {
    (passphraseField().props.onChangeText as (value: string) => void)('ignored while busy');
  });

  await act(async () => {
    retry.reject(Object.assign(new Error('parse failed'), { code: 'WrongPassphrase' }));
    await flush();
  });
  expect(passphraseField().props.error).toBe('ssh.session.reason.wrongPassphrase');

  state.parsePrivateKey.mockResolvedValueOnce(parsedKey);
  await pressButton(renderer, 1);
  expect(state.parsePrivateKey).toHaveBeenLastCalledWith(
    'synthetic imported key',
    'synthetic passphrase'
  );
});

it('clears the passphrase and hides the field when the private key is replaced', async () => {
  state.parsePrivateKey.mockRejectedValue(
    Object.assign(new Error('parse failed'), { code: 'WrongPassphrase' })
  );
  const renderer = mountScreen();
  await typeKey(renderer, 'first key');
  await pressButton(renderer, 1);

  const passphraseFields = () =>
    renderer.root.findAll(
      node => (node.type as string) === 'FormField' && node.props.label === 'ssh.session.passphrase'
    );
  expect(passphraseFields()).toHaveLength(1);
  const passphraseField = passphraseFields()[0];
  if (passphraseField === undefined) {
    throw new Error('passphrase field missing');
  }
  act(() => {
    (passphraseField.props.onChangeText as (value: string) => void)('stale passphrase');
  });

  await typeKey(renderer, 'second key');
  expect(passphraseFields()).toHaveLength(0);

  state.parsePrivateKey.mockResolvedValueOnce(parsedKey);
  await pressButton(renderer, 1);
  expect(state.parsePrivateKey).toHaveBeenLastCalledWith('second key', null);
});

it('clears the passphrase when a picked file replaces the key', async () => {
  state.parsePrivateKey.mockRejectedValueOnce(
    Object.assign(new Error('parse failed'), { code: 'WrongPassphrase' })
  );
  const renderer = mountScreen();
  await typeKey(renderer, 'first key');
  await pressButton(renderer, 1);

  const passphraseFields = () =>
    renderer.root.findAll(
      node => (node.type as string) === 'FormField' && node.props.label === 'ssh.session.passphrase'
    );
  expect(passphraseFields()).toHaveLength(1);
  const passphraseField = passphraseFields()[0];
  if (passphraseField === undefined) {
    throw new Error('passphrase field missing');
  }
  act(() => {
    (passphraseField.props.onChangeText as (value: string) => void)('stale passphrase');
  });

  state.keyText = 'picked key';
  await pressButton(renderer, 0);
  expect(passphraseFields()).toHaveLength(0);

  state.parsePrivateKey.mockResolvedValueOnce(parsedKey);
  await pressButton(renderer, 1);
  expect(state.parsePrivateKey).toHaveBeenLastCalledWith('picked key', null);
});

it('does not publish a rejected parse after the screen departs', async () => {
  const parse = deferred<ParsedKey>();
  state.parsePrivateKey.mockReturnValue(parse.promise);
  const renderer = mountScreen();
  await typeKey(renderer, 'synthetic imported key');
  await pressButton(renderer, 1);

  await act(async () => {
    renderer.unmount();
    mounted = null;
    await flush();
  });
  await act(async () => {
    parse.reject(Object.assign(new Error('parse failed'), { code: 'KeyParse' }));
    await flush();
  });

  expect(state.importedKeyInput).not.toHaveBeenCalled();
  expect(state.createMutateAsync).not.toHaveBeenCalled();
  expect(state.setCreatedKeyId).not.toHaveBeenCalled();
});
