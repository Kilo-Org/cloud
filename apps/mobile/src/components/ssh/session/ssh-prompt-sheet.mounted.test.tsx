import { createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { act, type ReactTestInstance, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

import { SshPromptSheet } from './ssh-prompt-sheet';

const state = vi.hoisted(() => ({
  session: null as {
    id: string;
    label: string;
    target: string;
    phase: {
      kind: 'awaiting-prompts';
      prompts: {
        requestId: string;
        hostTarget?: string | null;
        name: string;
        instructions: string;
        prompts: { text: string; echo: boolean }[];
      };
    };
  } | null,
}));

vi.mock('expo-router', () => ({
  useRouter: () => ({ canGoBack: () => false, back: vi.fn(), replace: vi.fn() }),
}));
vi.mock('@/lib/navigation/stack-safe-replace', () => ({
  useStackSafeReplace: () => ({ replace: vi.fn() }),
}));
vi.mock('react-i18next', () => ({
  // The app's real i18n module installs this plugin at import time; shared
  // utilities reach it through their module imports, so the mock accepts it.
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('@/components/picker-sheet', () => ({
  PickerSheet: (props: { title: string; eyebrow?: string; children?: ReactNode }) =>
    createElement('PickerSheet', props, props.children),
}));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/form-field', () => ({ FormField: 'FormField' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/ssh/session/manager', () => ({
  closeSession: vi.fn(),
  decideHostKey: vi.fn(),
  submitPassphrase: vi.fn(),
  submitPassword: vi.fn(),
  submitPrompts: vi.fn(),
}));
vi.mock('@/lib/ssh/session/use-sessions', () => ({
  useSshSession: () => state.session,
}));

let mounted: ReactTestRenderer | undefined = undefined;

function promptsSession(
  overrides: {
    target?: string;
    label?: string;
    hostTarget?: string | null;
    name?: string;
    instructions?: string;
  } = {}
) {
  return {
    id: 'session-1',
    label: overrides.label ?? 'Prod',
    target: overrides.target ?? 'deploy@prod.test:22',
    phase: {
      kind: 'awaiting-prompts' as const,
      prompts: {
        requestId: 'prompt-1',
        hostTarget: overrides.hostTarget,
        name: overrides.name ?? 'Enter SSH key passphrase',
        instructions: overrides.instructions ?? 'Unlock the key to continue',
        prompts: [{ text: 'Passphrase:', echo: false }],
      },
    },
  };
}

function mount() {
  act(() => {
    mounted = TestRenderer.create(createElement(SshPromptSheet, { sessionId: 'session-1' }));
  });
  if (mounted === undefined) {
    throw new Error('the prompt sheet did not mount');
  }
  return mounted;
}

function textContent(node: ReactTestInstance): string[] {
  const values: string[] = [];
  for (const child of node.children) {
    if (typeof child === 'string') {
      values.push(child);
    } else {
      values.push(...textContent(child));
    }
  }
  return values;
}

beforeEach(() => {
  state.session = promptsSession();
});

afterEach(() => {
  act(() => {
    mounted?.unmount();
  });
  mounted = undefined;
});

describe('SshPromptSheet keyboard-interactive prompts', () => {
  it('keeps the modal title client-owned and attributes the remote host', () => {
    const renderer = mount();
    const sheet = renderer.root.findByType('PickerSheet');

    expect(sheet.props.title).toBe('ssh.session.promptTitle');
    expect(sheet.props.title).not.toContain('Enter SSH key passphrase');
    expect(sheet.props.eyebrow).toBe('deploy@prod.test:22');

    const cards = renderer.root.findAllByType('Card');
    expect(cards).toHaveLength(1);
    const cardText = textContent(cards[0] as ReactTestInstance);
    expect(cardText).toContain('Enter SSH key passphrase');
    expect(cardText).toContain('Unlock the key to continue');

    const contentTexts = renderer.root.findAllByType('Text');
    expect(contentTexts).toHaveLength(2);
    expect(contentTexts.every(node => node.props.direction === 'auto')).toBe(true);
  });

  it('attributes a jump-host round to the prompting hop', () => {
    state.session = promptsSession({
      target: 'deploy@prod.test:22',
      hostTarget: 'ops@bastion.test:2222',
    });

    const sheet = mount().root.findByType('PickerSheet');

    expect(sheet.props.title).toBe('ssh.session.promptTitle');
    expect(sheet.props.eyebrow).toBe('ops@bastion.test:2222');
  });

  it('falls back to the session label when no target is available', () => {
    const session = promptsSession();
    session.target = '';
    session.label = 'Prod';
    state.session = session;

    const sheet = mount().root.findByType('PickerSheet');

    expect(sheet.props.eyebrow).toBe('Prod');
  });

  it('omits the framed card when server name and instructions are blank', () => {
    state.session = promptsSession({ name: '   ', instructions: '' });

    const renderer = mount();
    const sheet = renderer.root.findByType('PickerSheet');

    expect(sheet.props.title).toBe('ssh.session.promptTitle');
    expect(sheet.props.eyebrow).toBe('deploy@prod.test:22');
    expect(renderer.root.findAllByType('Card')).toHaveLength(0);
    expect(renderer.root.findAllByType('FormField')).toHaveLength(1);
  });
});
