import { createElement } from 'react';
import { afterEach, expect, it, vi } from 'vitest';

import { type SshHost, type SshHostInput } from '@/lib/ssh/hosts';
import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

import { HostEditorForm } from './host-editor-form';

vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('expo-crypto', () => ({
  randomUUID: () => '00000000-0000-4000-8000-000000000001',
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('expo-router', () => ({
  useFocusEffect: () => undefined,
}));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock('@/components/detail-screen', () => ({ DetailScreenScrollView: 'DetailScreenScrollView' }));
vi.mock('@/components/ssh/forwards/host-forwards-section', () => ({
  HostForwardsSection: 'HostForwardsSection',
}));
vi.mock('@/components/ssh/host-credential-fields', () => ({
  HostKeyFields: 'HostKeyFields',
  HostPasswordFields: 'HostPasswordFields',
}));
vi.mock('@/components/ssh/picker-field', () => ({ PickerField: 'PickerField' }));
vi.mock('@/components/ssh/switch-field', () => ({ SwitchField: 'SwitchField' }));
vi.mock('@/components/ui/accessible-status', () => ({ AccessibleStatus: 'AccessibleStatus' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/form-field', () => ({ FormField: 'FormField' }));
vi.mock('@/components/ui/form-field-label', () => ({ FormFieldLabel: 'FormFieldLabel' }));
vi.mock('@/components/ui/menu-sheet', () => ({ MenuSheet: 'MenuSheet' }));
vi.mock('@/components/ui/segmented-control', () => ({ SegmentedControl: 'SegmentedControl' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/ssh/created-key', () => ({ takeCreatedKeyId: () => null }));

const host: SshHost = {
  id: '00000000-0000-4000-8000-000000000001',
  label: 'Dev box',
  hostname: 'devbox',
  port: 22,
  username: 'dev',
  authMethod: 'password',
  password: 'original-secret',
  keyId: null,
  jumpHostId: null,
  tmuxAttach: true,
  tmuxSessionName: 'original-session',
  sortOrder: 0,
  createdAt: 1,
  updatedAt: 1,
  lastConnectedAt: null,
};

let mounted: ReactTestRenderer | null = null;

afterEach(() => {
  act(() => mounted?.unmount());
  mounted = null;
});

function mount(onSubmit: (input: SshHostInput) => void) {
  const created: { mounted?: ReactTestRenderer } = {};
  act(() => {
    created.mounted = TestRenderer.create(
      createElement(HostEditorForm, {
        host,
        hosts: [host],
        keys: [],
        saving: false,
        onSubmit,
      })
    );
  });
  const renderer = created.mounted;
  if (!renderer) {
    throw new Error('not mounted');
  }
  mounted = renderer;
  return renderer;
}

function field(renderer: ReactTestRenderer, label: string) {
  const hit = renderer.root
    .findAll(node => Object.is(node.type, 'FormField'))
    .find(node => node.props.label === label);
  if (!hit) {
    throw new Error(`missing field ${label}`);
  }
  return hit;
}

function switchField(renderer: ReactTestRenderer, label: string) {
  const hit = renderer.root
    .findAll(node => Object.is(node.type, 'SwitchField'))
    .find(node => node.props.label === label);
  if (!hit) {
    throw new Error(`missing switch ${label}`);
  }
  return hit;
}

it('keeps password and tmux session drafts across conditional remounts', () => {
  const onSubmit = vi.fn((_input: SshHostInput) => undefined);
  const renderer = mount(onSubmit);

  const passwordFields = renderer.root.findByType('HostPasswordFields');
  act(() => {
    (passwordFields.props.onPasswordChange as (value: string) => void)('typed-secret');
  });

  const authMethod = renderer.root.findByType('SegmentedControl');
  act(() => {
    (authMethod.props.onChange as (value: string) => void)('key');
  });
  const keyAuthMethod = renderer.root.findByType('SegmentedControl');
  act(() => {
    (keyAuthMethod.props.onChange as (value: string) => void)('password');
  });

  expect(renderer.root.findByType('HostPasswordFields').props.password).toBe('typed-secret');

  const tmuxSession = field(renderer, 'ssh.editor.tmuxSession');
  act(() => {
    (tmuxSession.props.onChangeText as (value: string) => void)('typed-session');
  });

  const tmuxSwitch = switchField(renderer, 'ssh.editor.tmuxAttach');
  act(() => {
    (tmuxSwitch.props.onValueChange as (value: boolean) => void)(false);
  });
  const tmuxSwitchAgain = switchField(renderer, 'ssh.editor.tmuxAttach');
  act(() => {
    (tmuxSwitchAgain.props.onValueChange as (value: boolean) => void)(true);
  });

  expect(field(renderer, 'ssh.editor.tmuxSession').props.defaultValue).toBe('typed-session');

  const save = renderer.root
    .findAll(node => Object.is(node.type, 'Button'))
    .find(node => node.props.onPress !== undefined);
  if (!save) {
    throw new Error('missing save button');
  }
  act(() => {
    (save.props.onPress as () => void)();
  });

  expect(onSubmit).toHaveBeenCalledWith(
    expect.objectContaining({
      password: 'typed-secret',
      tmuxSessionName: 'typed-session',
    })
  );
});
