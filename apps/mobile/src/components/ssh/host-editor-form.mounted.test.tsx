import { afterEach, expect, it, vi } from 'vitest';

import * as PersistSchema from '@/lib/persist/schema';
import { type SshHost, type SshHostInput } from '@/lib/ssh/hosts';
import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

import { HostEditorForm } from './host-editor-form';

vi.mock('@/lib/persist/schema', async importOriginal => {
  const actual = await importOriginal<typeof PersistSchema>();
  return { ...actual, SSH_AUTH_METHODS: actual.SSH_AUTH_METHODS.toReversed() };
});
vi.mock('expo-crypto', () => ({ randomUUID: () => '00000000-0000-4000-8000-000000000001' }));
vi.mock('expo-router', () => ({ useFocusEffect: () => undefined }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
vi.mock('@/lib/a11y/tap-target', () => ({ STATE_ACTION_CLASS: '' }));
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

const host: SshHost = {
  id: '00000000-0000-4000-8000-000000000001',
  label: 'build',
  hostname: 'build.example.test',
  port: 22,
  username: 'dev',
  authMethod: 'password',
  password: null,
  keyId: null,
  jumpHostId: null,
  tmuxAttach: false,
  tmuxSessionName: null,
  sortOrder: 0,
  createdAt: 1,
  updatedAt: 1,
  lastConnectedAt: null,
};

let renderer: ReactTestRenderer | null = null;

afterEach(() => {
  act(() => {
    renderer?.unmount();
  });
  renderer = null;
});

function mount(onSubmit: (input: SshHostInput) => void): ReactTestRenderer {
  const created: { mounted?: ReactTestRenderer } = {};
  act(() => {
    created.mounted = TestRenderer.create(
      <HostEditorForm host={host} hosts={[host]} keys={[]} saving={false} onSubmit={onSubmit} />
    );
  });
  const mounted = created.mounted;
  if (!mounted) {
    throw new Error('HostEditorForm did not mount');
  }
  renderer = mounted;
  return mounted;
}

it('derives auth options from the persisted enum and submits keyboard interactivity', () => {
  const onSubmit = vi.fn<(input: SshHostInput) => void>();
  const mounted = mount(onSubmit);
  const control = mounted.root.find(node => String(node.type) === 'SegmentedControl');

  expect(control.props.options).toEqual(
    PersistSchema.SSH_AUTH_METHODS.map(value => ({
      value,
      label: `ssh.editor.${value === 'keyboard_interactive' ? 'interactive' : value}`,
    }))
  );

  act(() => {
    (control.props.onChange as (value: string) => void)('keyboard_interactive');
  });

  const save = mounted.root.find(node => String(node.type) === 'Button');
  act(() => {
    (save.props.onPress as () => void)();
  });

  expect(onSubmit).toHaveBeenCalledWith(
    expect.objectContaining({
      authMethod: 'keyboard_interactive',
      password: null,
      keyId: null,
    })
  );
});
