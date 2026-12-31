import * as Clipboard from 'expo-clipboard';
import { toast } from 'sonner-native';
import { afterEach, expect, it, vi } from 'vitest';

import { COPY_TOAST_DURATION_MS } from '@/components/agents/copy-toast-duration';
import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

import { SshPublicKeyBlock } from './public-key-block';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('react-native', () => ({ View: 'View', Share: { share: vi.fn() } }));
vi.mock('expo-clipboard', () => ({ setStringAsync: vi.fn() }));
vi.mock('sonner-native', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/icons', () => ({ Copy: 'Copy', Share2: 'Share2' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({ useThemeColors: () => ({ foreground: '#000' }) }));

let mounted: ReactTestRenderer | null = null;

afterEach(() => {
  act(() => {
    mounted?.unmount();
  });
  mounted = null;
});

it('keeps the copy confirmation visible past the clipboard preview', async () => {
  vi.mocked(Clipboard.setStringAsync).mockResolvedValue(true);

  act(() => {
    mounted = TestRenderer.create(
      <SshPublicKeyBlock name="work" publicKey="ssh-ed25519 fixture" fingerprint="SHA256:fixture" />
    );
  });
  if (mounted === null) {
    throw new Error('Component did not mount');
  }

  const copyButton = mounted.root.findAll(node => Object.is(node.type, 'Button'))[0];
  expect(copyButton).toBeDefined();
  if (!copyButton) {
    throw new Error('Copy button not found');
  }
  await act(async () => {
    (copyButton.props.onPress as () => void)();
    await new Promise<void>(resolve => {
      setTimeout(resolve, 0);
    });
  });

  expect(Clipboard.setStringAsync).toHaveBeenCalledWith('ssh-ed25519 fixture');
  expect(toast.success).toHaveBeenCalledWith('ssh.keys.copied', {
    duration: COPY_TOAST_DURATION_MS,
  });
});
