import { createElement } from 'react';
import { afterEach, expect, it, vi } from 'vitest';

import { type SshHost } from '@/lib/ssh/hosts';
import { act, type ReactTestInstance, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

import { HostEditorForm } from './host-editor-form';

const state = vi.hoisted(() => ({
  submitted: [] as unknown[],
}));

function host(extra: Partial<SshHost> = {}): SshHost {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    label: 'prod',
    hostname: 'prod.example.test',
    port: 22,
    username: 'dev',
    authMethod: 'password',
    password: 'old-secret',
    keyId: null,
    jumpHostId: null,
    tmuxAttach: false,
    tmuxSessionName: null,
    sortOrder: 0,
    createdAt: 1,
    updatedAt: 1,
    lastConnectedAt: null,
    ...extra,
  };
}

vi.mock('expo-router', () => ({
  useFocusEffect: () => undefined,
  useRouter: () => ({ push: vi.fn() }),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  // The shared `cn` helper reaches `@/i18n`, which installs this plugin at
  // module load. Partially mocked callers keep the real export instead.
  initReactI18next: { type: '3rdParty', init: () => undefined },
}));
vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('expo-crypto', () => ({ randomUUID: () => '00000000-0000-4000-8000-000000000001' }));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock('@/lib/a11y/tap-target', () => ({ STATE_ACTION_CLASS: '' }));
vi.mock('@/components/detail-screen', () => ({ DetailScreenScrollView: 'DetailScreenScrollView' }));
vi.mock('@/components/ssh/picker-field', () => ({ PickerField: 'PickerField' }));
vi.mock('@/components/ssh/switch-field', () => ({ SwitchField: 'SwitchField' }));
vi.mock('@/components/ssh/forwards/host-forwards-section', () => ({
  HostForwardsSection: 'HostForwardsSection',
}));
vi.mock('@/components/ui/accessible-status', () => ({ AccessibleStatus: 'AccessibleStatus' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/form-field', () => ({ FormField: 'FormField' }));
vi.mock('@/components/ui/form-field-label', () => ({ FormFieldLabel: 'FormFieldLabel' }));
vi.mock('@/components/ui/menu-sheet', () => ({ MenuSheet: 'MenuSheet' }));
vi.mock('@/components/ui/segmented-control', () => ({ SegmentedControl: 'SegmentedControl' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));

let mounted: ReactTestRenderer | null = null;

afterEach(() => {
  act(() => {
    mounted?.unmount();
  });
  mounted = null;
  state.submitted = [];
});

function renderForm(): ReactTestRenderer {
  act(() => {
    mounted = TestRenderer.create(
      createElement(HostEditorForm, {
        host: host(),
        hosts: [host()],
        keys: [],
        saving: false,
        onSubmit: (input: unknown) => {
          state.submitted.push(input);
        },
      })
    );
  });
  if (mounted === null) {
    throw new Error('Form did not mount');
  }
  return mounted;
}

function isField(node: ReactTestInstance, type: string, label: string): boolean {
  return (node.type as string) === type && node.props.label === label;
}

function fieldByLabel(renderer: ReactTestRenderer, label: string): ReactTestInstance {
  return renderer.root.find(node => isField(node, 'FormField', label));
}

function fieldOrDefault(renderer: ReactTestRenderer, label: string): ReactTestInstance | undefined {
  return renderer.root.findAll(node => isField(node, 'FormField', label))[0];
}

function switchByLabel(renderer: ReactTestRenderer, label: string): ReactTestInstance {
  return renderer.root.find(node => isField(node, 'SwitchField', label));
}

type TextInputProps = { onChangeText: (value: string) => void };
type SegmentedControlProps = { onChange: (value: string) => void };
type SwitchFieldProps = { onValueChange: (value: boolean) => void };
type ButtonProps = { onPress: () => void };

function changeText(node: ReactTestInstance, value: string): void {
  (node.props as TextInputProps).onChangeText(value);
}

function changeSegment(node: ReactTestInstance, value: string): void {
  (node.props as SegmentedControlProps).onChange(value);
}

function changeSwitch(node: ReactTestInstance, value: boolean): void {
  (node.props as SwitchFieldProps).onValueChange(value);
}

function press(node: ReactTestInstance): void {
  (node.props as ButtonProps).onPress();
}

it('remounts conditional password and tmux session fields with the edited ref values', () => {
  const renderer = renderForm();

  const passwordField = fieldByLabel(renderer, 'ssh.editor.password');
  act(() => {
    changeText(passwordField, 'new-secret');
  });

  const segmented = renderer.root.find(node => (node.type as string) === 'SegmentedControl');
  act(() => {
    changeSegment(segmented, 'key');
  });
  expect(fieldOrDefault(renderer, 'ssh.editor.password')).toBeUndefined();
  act(() => {
    changeSegment(segmented, 'password');
  });
  expect(fieldByLabel(renderer, 'ssh.editor.password').props.defaultValue).toBe('new-secret');

  const tmuxSwitch = switchByLabel(renderer, 'ssh.editor.tmuxAttach');
  act(() => {
    changeSwitch(tmuxSwitch, true);
  });
  const sessionField = fieldByLabel(renderer, 'ssh.editor.tmuxSession');
  act(() => {
    changeText(sessionField, 'new-session');
  });
  act(() => {
    changeSwitch(switchByLabel(renderer, 'ssh.editor.tmuxAttach'), false);
  });
  expect(fieldOrDefault(renderer, 'ssh.editor.tmuxSession')).toBeUndefined();
  act(() => {
    changeSwitch(switchByLabel(renderer, 'ssh.editor.tmuxAttach'), true);
  });
  expect(fieldByLabel(renderer, 'ssh.editor.tmuxSession').props.defaultValue).toBe('new-session');

  const saveButton = renderer.root.find(
    node => (node.type as string) === 'Button' && node.props.onPress !== undefined
  );
  act(() => {
    press(saveButton);
  });

  expect(state.submitted).toEqual([
    {
      label: 'prod',
      hostname: 'prod.example.test',
      port: 22,
      username: 'dev',
      authMethod: 'password',
      password: 'new-secret',
      keyId: null,
      jumpHostId: null,
      tmuxAttach: true,
      tmuxSessionName: 'new-session',
    },
  ]);
});
