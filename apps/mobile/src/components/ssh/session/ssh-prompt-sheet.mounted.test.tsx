import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type SshSession } from '@/lib/ssh/session/types';
import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

import { SshPromptSheet } from './ssh-prompt-sheet';

const state = vi.hoisted(() => ({
  session: null as SshSession | null,
  submitPrompts: vi.fn(),
  isStackRoot: false,
}));

vi.mock('expo-router', () => ({
  useRouter: () => ({ back: vi.fn(), canGoBack: () => false }),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('react-native', () => ({
  View: 'View',
  ScrollView: 'ScrollView',
  BackHandler: {
    addEventListener: () => ({ remove: vi.fn() }),
  },
}));
vi.mock('@/lib/navigation/navigation-context', async () => {
  const { createContext } = await import('react');
  return { NavigationContext: createContext(undefined) };
});
vi.mock('@/lib/navigation/route-focus', () => ({
  useRouteFocused: () => true,
  useRouteIsStackRoot: () => state.isStackRoot,
}));
vi.mock('@/lib/navigation/stack-safe-replace', () => ({
  useStackSafeReplace: () => ({ replace: vi.fn() }),
}));
vi.mock('@/lib/screen-insets', () => ({
  useDetailScreenBottomPadding: () => 16,
  useSideInsetMarginStyle: () => undefined,
  useSideInsetStyle: () => undefined,
}));
vi.mock('@/lib/a11y/tap-target', () => ({ STATE_ACTION_CLASS: '' }));
vi.mock('@/lib/ssh/routes', () => ({ SSH_HOSTS_ROUTE: '/(app)/ssh' }));
vi.mock('@/lib/ssh/session/manager', () => ({
  closeSession: vi.fn(),
  decideHostKey: vi.fn(),
  submitPassphrase: vi.fn(),
  submitPassword: vi.fn(),
  submitPrompts: state.submitPrompts,
}));
vi.mock('@/lib/ssh/session/use-sessions', () => ({
  useSshSession: () => state.session,
}));
vi.mock('@/components/empty-state', () => ({ EmptyState: 'EmptyState' }));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/ui/icons', () => ({ Info: 'Info' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/form-field', () => ({ FormField: 'FormField' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));

let mounted: ReactTestRenderer | undefined = undefined;

function promptSession(overrides: {
  name?: string;
  instructions?: string;
  hostTarget?: string | null;
}): SshSession {
  return {
    id: 'session',
    hostId: 'host',
    label: 'production',
    target: 'alice@target.example:2222',
    startedAt: 1,
    phase: {
      kind: 'awaiting-prompts',
      prompts: {
        requestId: 'prompt-1',
        name: overrides.name ?? 'SSH key passphrase',
        instructions: overrides.instructions ?? 'Enter your key passphrase to continue',
        prompts: [{ text: 'Passphrase:', echo: false }],
        hostTarget: overrides.hostTarget ?? null,
      },
    },
    shellId: null,
    nativeSessionId: null,
    pendingCommand: null,
  };
}

function secretSession(
  phase: Extract<SshSession['phase'], { kind: 'awaiting-password' | 'awaiting-passphrase' }>
): SshSession {
  return {
    id: 'session',
    hostId: 'host',
    label: 'production',
    target: 'alice@target.example:2222',
    startedAt: 1,
    phase,
    shellId: null,
    nativeSessionId: null,
    pendingCommand: null,
  };
}

function mount(): ReactTestRenderer {
  act(() => {
    mounted = TestRenderer.create(createElement(SshPromptSheet, { sessionId: 'session' }));
  });
  if (mounted === undefined) {
    throw new Error('SshPromptSheet did not mount');
  }
  return mounted;
}

function textOf(node: ReactTestRenderer['root']): string {
  return node
    .findAllByType('Text' as never)
    .flatMap(text => text.children)
    .filter((child): child is string => typeof child === 'string')
    .join(' ');
}

beforeEach(() => {
  vi.clearAllMocks();
  state.session = promptSession({});
  state.isStackRoot = false;
  mounted = undefined;
});

afterEach(() => {
  act(() => {
    mounted?.unmount();
  });
  mounted = undefined;
});

describe('SshPromptSheet keyboard-interactive rounds', () => {
  it('locks the modal title and attributes direct prompts to the target', () => {
    const screen = mount();

    const header = screen.root.findByType('SheetHeader' as never);
    expect(header.props.title).toBe('ssh.session.promptTitle');
    expect(header.props.eyebrow).toBe('alice@target.example:2222');

    const card = screen.root.findByType('Card' as never);
    const serverContent = textOf(card);
    expect(serverContent).toContain('alice@target.example:2222');
    expect(serverContent).toContain('SSH key passphrase');
    expect(serverContent).toContain('Enter your key passphrase to continue');
  });

  it('attributes jump-host prompts to the connecting hop instead of the destination', () => {
    state.session = promptSession({ hostTarget: 'jump@bastion.example:2222' });
    const screen = mount();

    const header = screen.root.findByType('SheetHeader' as never);
    expect(header.props.title).toBe('ssh.session.promptTitle');
    expect(header.props.eyebrow).toBe('jump@bastion.example:2222');

    const serverContent = textOf(screen.root.findByType('Card' as never));
    expect(serverContent).toContain('jump@bastion.example:2222');
    expect(serverContent).not.toContain('alice@target.example:2222');
  });

  it('still submits the answers typed into a legitimate server prompt', () => {
    const screen = mount();
    const field = screen.root.findByType('FormField' as never);

    act(() => {
      (field.props.onChangeText as (text: string) => void)('correct-answer');
    });
    act(() => {
      const header = screen.root.findByType('SheetHeader' as never);
      (header.props.onDone as () => void)();
    });

    expect(state.submitPrompts).toHaveBeenCalledWith('session', ['correct-answer']);
  });

  it('settles a pushed prompt sheet at the bottom form-sheet inset', () => {
    const screen = mount();

    const header = screen.root.findByType('SheetHeader' as never);
    expect(header.props.topInset).toBe('bottom-form-sheet');
  });

  it('reserves the Android window-top inset when the prompt sheet is the stack root', () => {
    state.isStackRoot = true;
    const screen = mount();

    const header = screen.root.findByType('SheetHeader' as never);
    expect(header.props.topInset).toBe('android-window-top');
  });
});

describe('SshPromptSheet secret authentication failures', () => {
  it('associates a failed password with the field instead of rendering a loose message', () => {
    state.session = secretSession({ kind: 'awaiting-password', failed: true, label: null });
    const screen = mount();

    const field = screen.root.findByType('FormField' as never);
    expect(field.props.error).toBe('ssh.session.reason.authFailed');
    expect(textOf(screen.root)).not.toContain('ssh.session.reason.authFailed');
  });

  it('associates a failed passphrase with the field instead of rendering a loose message', () => {
    state.session = secretSession({ kind: 'awaiting-passphrase', failed: true });
    const screen = mount();

    const field = screen.root.findByType('FormField' as never);
    expect(field.props.error).toBe('ssh.session.reason.wrongPassphrase');
    expect(textOf(screen.root)).not.toContain('ssh.session.reason.wrongPassphrase');
  });

  it('leaves the field without an error before a failure', () => {
    state.session = secretSession({ kind: 'awaiting-password', failed: false, label: null });
    const screen = mount();

    const field = screen.root.findByType('FormField' as never);
    expect(field.props.error).toBeUndefined();
  });
});
