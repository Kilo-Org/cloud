import { afterEach, describe, expect, it, vi } from 'vitest';

import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

import { COPY_TOAST_DURATION_MS } from '@/components/agents/copy-toast-duration';
import { SshPublicKeyBlock } from '@/components/ssh/public-key-block';

const mocks = vi.hoisted(() => ({
  setStringAsync: vi.fn(),
  toastSuccess: vi.fn(),
}));

vi.mock('expo-clipboard', () => ({ setStringAsync: mocks.setStringAsync }));
vi.mock('sonner-native', () => ({
  toast: { success: mocks.toastSuccess },
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('react-native', () => ({ Share: { share: vi.fn() }, View: 'View' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/icons', () => ({ Copy: 'Copy', Share2: 'Share2' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({ useThemeColors: () => ({ foreground: '#fff' }) }));

let mounted: ReactTestRenderer | null = null;

afterEach(() => {
  act(() => {
    mounted?.unmount();
  });
  mounted = null;
  mocks.setStringAsync.mockReset();
  mocks.toastSuccess.mockReset();
});

describe('SshPublicKeyBlock', () => {
  it('copies the public key and confirms through the extended-duration toast', async () => {
    mocks.setStringAsync.mockResolvedValue(true);
    act(() => {
      mounted = TestRenderer.create(
        <SshPublicKeyBlock
          name="laptop"
          publicKey="ssh-ed25519 AAAA"
          fingerprint="SHA256:fixture"
        />
      );
    });
    const renderer = mounted;
    if (!renderer) {
      throw new Error('Expected SshPublicKeyBlock to mount');
    }
    const copyButton = renderer.root
      .findAll(node => typeof node.props.onPress === 'function')
      .at(0);
    if (!copyButton) {
      throw new Error('Expected a copy button');
    }

    await act(async () => {
      await (copyButton.props.onPress as () => Promise<void>)();
    });

    expect(mocks.setStringAsync).toHaveBeenCalledWith('ssh-ed25519 AAAA');
    expect(mocks.toastSuccess).toHaveBeenCalledWith('ssh.keys.copied', {
      duration: COPY_TOAST_DURATION_MS,
    });
  });
});
