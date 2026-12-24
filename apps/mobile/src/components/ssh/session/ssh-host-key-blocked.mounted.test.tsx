import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { type SshHostKeyAwaiting } from '@/lib/ssh/session/types';
import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

import { SshHostKeyBlocked } from './ssh-host-key-blocked';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { algorithm?: string }) =>
      options?.algorithm === undefined ? key : `${key}:${options.algorithm}`,
  }),
}));
vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/icons', () => ({ ShieldAlert: 'ShieldAlert' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/a11y/tap-target', () => ({ STATE_ACTION_CLASS: '' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ destructive: '#000' }),
}));

const HOST_KEY: SshHostKeyAwaiting & { readonly knownFingerprintSha256: string } = {
  requestId: 'key-1',
  connectAttemptId: 'attempt-1',
  hostPattern: 'host.test',
  algorithm: 'ssh-ed25519',
  publicKeyBase64: 'offered-key',
  fingerprintSha256: 'SHA256:offered',
  knownAlgorithm: 'ssh-rsa',
  knownFingerprintSha256: 'SHA256:stored',
};

let mounted: ReactTestRenderer | undefined = undefined;

afterEach(() => {
  act(() => {
    mounted?.unmount();
  });
  mounted = undefined;
});

function renderedText(screen: ReactTestRenderer): string {
  return screen.root
    .findAllByType('Text')
    .flatMap(node => node.children.filter(child => typeof child === 'string'))
    .join(' ');
}

describe('SshHostKeyBlocked', () => {
  it('labels each fingerprint with the algorithm it belongs to', () => {
    act(() => {
      mounted = TestRenderer.create(
        createElement(SshHostKeyBlocked, {
          hostKey: HOST_KEY,
          label: 'production',
          onOpenKnownHosts: vi.fn<() => void>(),
          onClose: vi.fn<() => void>(),
        })
      );
    });
    if (mounted === undefined) {
      throw new Error('SshHostKeyBlocked did not mount');
    }

    const text = renderedText(mounted);
    expect(text).toContain('ssh.session.hostKeyTrusted (ssh-rsa)');
    expect(text).toContain('SHA256:stored');
    expect(text).toContain('ssh.session.hostKeyOffered (ssh-ed25519)');
    expect(text).toContain('SHA256:offered');
  });
});
