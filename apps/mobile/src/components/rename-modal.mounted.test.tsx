// RenameModal backs both the rename dialogs (short single-line names) and the
// Edit goal dialog (prose that can hold a long unbroken line). A single-line
// field scrolls horizontally and clips the start of a long value, so the goal
// dialog opts into the wrapping field. These tests pin both field contracts:
// multi-line wraps with a bounded height, single-line keeps its old styling,
// and only the single-line field submits from the keyboard's Done key with the
// same guards as the Save button. The field also owns what the user typed: a
// caller's cache write and its rollback never re-seed it, so a refused save
// leaves the typed name in place beside the inline error.

import { hasVisibleText } from '@kilocode/app-shared/text';
import { createElement, type ReactElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { RenameModal } from './rename-modal';

// The dialog's text ownership differs by platform: Android needs the typed text
// as the field's `value` (its native input re-applies the committed props text),
// iOS keeps the uncontrolled `defaultValue` seed because this app never
// controls text with `value` plus state there. The mock exposes a mutable OS so
// a test can mount either.
const platform = vi.hoisted((): { os: 'android' | 'ios' } => ({ os: 'ios' }));

const accessibilityMock = vi.hoisted(() => ({
  announceForAccessibility: vi.fn(),
}));

vi.mock('react-native', () => ({
  AccessibilityInfo: accessibilityMock,
  Platform: {
    get OS() {
      return platform.os;
    },
  },
  Pressable: 'Pressable',
  StatusBar: { currentHeight: 0 },
  TextInput: 'TextInput',
  useWindowDimensions: () => ({ fontScale: 1, height: 844, scale: 3, width: 390 }),
  View: 'View',
  // `@/components/ui/input` reads `I18nManager.isRTL` through
  // `withRtlInputAlignment` on every render.
  I18nManager: { isRTL: false },
}));
// The card hosts the app's confirm sheet, whose header draws its own close
// control and reads the window insets.
vi.mock('@/components/ui/icons', () => ({ Share: 'Share', X: 'X' }));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ bottom: 0, left: 0, right: 0, top: 0 }),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
// `withUiDeadline` reads its timeout copy from here; the field contract under
// test never reaches it.
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedForeground: '#8b8b8b' }),
}));
vi.mock('@/lib/utils', () => ({
  cn: (...values: unknown[]) => values.filter(Boolean).join(' '),
}));

/** The reported shape: one very long word plus a long sentence. */
const LONG_GOAL =
  'the_number_of_consecutive_days_the_workflow_has_not_failed_for_the_fir' +
  'st_time_due_to_workflow_issues_is_0_for_3_consecutive_days and the ' +
  'scheduled_cleanup_job_must_keep_reporting_its_status_without_a_failure';

const mounted: TestRenderer.ReactTestRenderer[] = [];

beforeEach(() => {
  platform.os = 'ios';
  accessibilityMock.announceForAccessibility.mockClear();
  for (const renderer of mounted.splice(0)) {
    renderer.unmount();
  }
});

/** Resolves the save promise the modal awaits; tests that never submit use this. */
async function resolveSave(): Promise<void> {
  await Promise.resolve();
}

type MountOverrides = {
  onSave?: (name: string) => Promise<void>;
  onClose?: () => void;
  initialValue?: string;
  isAcceptableValue?: (trimmed: string) => boolean;
  announceError?: boolean;
};

function modalElement(
  initialValue: string,
  multiline: boolean,
  overrides: MountOverrides
): ReactElement {
  return createElement(RenameModal, {
    title: 'Edit goal',
    placeholder: 'Describe the goal',
    initialValue,
    multiline,
    maxLength: 500,
    isAcceptableValue: overrides.isAcceptableValue,
    announceError: overrides.announceError,
    onSave: overrides.onSave ?? resolveSave,
    onClose: overrides.onClose ?? (() => undefined),
  });
}

function mount(multiline: boolean, overrides: MountOverrides = {}): TestRenderer.ReactTestRenderer {
  const holder: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    holder.current = TestRenderer.create(
      modalElement(overrides.initialValue ?? LONG_GOAL, multiline, overrides)
    );
  });
  const renderer = holder.current;
  if (!renderer) {
    throw new Error('RenameModal did not mount');
  }
  mounted.push(renderer);
  return renderer;
}

function fieldProps(renderer: TestRenderer.ReactTestRenderer) {
  return renderer.root.findByType('TextInput').props as {
    multiline?: boolean;
    textAlignVertical?: string;
    defaultValue?: string;
    value?: string;
    returnKeyType?: string;
    onChangeText?: (value: string) => void;
    onSubmitEditing?: () => void;
  };
}

/** The Save button's `disabled` prop: the button whose label is the save copy. */
function saveDisabled(renderer: TestRenderer.ReactTestRenderer): boolean | undefined {
  const button = renderer.root
    .findAllByType('Button')
    .find(node => node.findAllByType('Text').some(text => text.props.children === 'common.save'));
  return button?.props.disabled as boolean | undefined;
}

describe('RenameModal field wrapping', () => {
  it('wraps a long goal value in a multi-line field', () => {
    const props = fieldProps(mount(true));
    // `multiline` is what makes the native field soft-wrap instead of
    // scrolling horizontally and hiding the start of the value.
    expect(props.multiline).toBe(true);
    expect(props.textAlignVertical).toBe('top');
    expect(props.value ?? props.defaultValue).toBe(LONG_GOAL);
  });

  it('keeps the rename field single-line', () => {
    const props = fieldProps(mount(false));
    expect(props.multiline).toBeFalsy();
  });
});

describe('RenameModal typed value', () => {
  // Android's text input applies the committed props text on every commit of
  // this dialog, so there the typed text has to be the field's `value`.
  beforeEach(() => {
    platform.os = 'android';
  });

  it('keeps the typed name when the caller writes and rolls back its data', () => {
    const overrides: MountOverrides = { initialValue: 'Old name' };
    const renderer = mount(false, overrides);
    expect(fieldProps(renderer).value).toBe('Old name');

    act(() => {
      fieldProps(renderer).onChangeText?.('Neue Organisation');
    });
    expect(fieldProps(renderer).value).toBe('Neue Organisation');

    // A refused save first writes the typed name into the caller's cache, which
    // re-renders the dialog with that name as the initial value.
    act(() => {
      renderer.update(modalElement('Neue Organisation', false, overrides));
    });
    expect(fieldProps(renderer).value).toBe('Neue Organisation');

    // Then the failed write rolls the cache back to the old name.
    act(() => {
      renderer.update(modalElement('Old name', false, overrides));
    });
    expect(fieldProps(renderer).value).toBe('Neue Organisation');
  });

  it('keeps the typed name beside the inline error after a refused save', async () => {
    const onSave = vi
      .fn<(name: string) => Promise<void>>()
      .mockRejectedValueOnce(new Error('Rename refused'))
      .mockResolvedValueOnce(undefined);
    const onClose = vi.fn<() => void>();
    const renderer = mount(false, { onSave, onClose, initialValue: 'Old name' });
    act(() => {
      fieldProps(renderer).onChangeText?.('Neue Organisation');
    });

    await act(async () => {
      fieldProps(renderer).onSubmitEditing?.();
      await Promise.resolve();
    });
    expect(onSave).toHaveBeenCalledWith('Neue Organisation');
    expect(onClose).not.toHaveBeenCalled();
    const copies = renderer.root.findAllByType('Text').map(node => node.props.children);
    expect(copies).toContain('Rename refused');
    expect(fieldProps(renderer).value).toBe('Neue Organisation');

    // The same typed name is still what a retry submits.
    await act(async () => {
      fieldProps(renderer).onSubmitEditing?.();
      await Promise.resolve();
    });
    expect(onSave).toHaveBeenNthCalledWith(2, 'Neue Organisation');
    expect(onClose).toHaveBeenCalledOnce();
  });
});

describe('RenameModal typed value on iOS', () => {
  it('keeps the seed as the only props text and retries the typed name', async () => {
    const overrides: MountOverrides = {
      initialValue: 'Old name',
      onSave: vi
        .fn<(name: string) => Promise<void>>()
        .mockRejectedValueOnce(new Error('Rename refused'))
        .mockResolvedValueOnce(undefined),
    };
    const renderer = mount(false, overrides);
    // This app never controls text with `value` plus state on iOS
    // (apps/mobile/CLAUDE.md): the field stays uncontrolled and its props text
    // is the value the dialog opened with, whatever the caller's data does.
    expect(fieldProps(renderer).value).toBeUndefined();
    expect(fieldProps(renderer).defaultValue).toBe('Old name');

    act(() => {
      fieldProps(renderer).onChangeText?.('Neue Organisation');
    });
    act(() => {
      renderer.update(modalElement('Neue Organisation', false, overrides));
    });
    act(() => {
      renderer.update(modalElement('Old name', false, overrides));
    });
    expect(fieldProps(renderer).defaultValue).toBe('Old name');

    await act(async () => {
      fieldProps(renderer).onSubmitEditing?.();
      await Promise.resolve();
    });
    await act(async () => {
      fieldProps(renderer).onSubmitEditing?.();
      await Promise.resolve();
    });
    expect(overrides.onSave).toHaveBeenNthCalledWith(2, 'Neue Organisation');
  });
});

describe('RenameModal keyboard submit', () => {
  it('marks the single-line field with a Done return key', () => {
    expect(fieldProps(mount(false)).returnKeyType).toBe('done');
  });

  it('saves the typed value when the single-line field is submitted', async () => {
    const onSave = vi.fn<(name: string) => Promise<void>>().mockResolvedValue(undefined);
    const onClose = vi.fn<() => void>();
    const renderer = mount(false, { onSave, onClose, initialValue: 'Old name' });
    act(() => {
      fieldProps(renderer).onChangeText?.('  New name  ');
    });
    await act(async () => {
      fieldProps(renderer).onSubmitEditing?.();
      await Promise.resolve();
    });
    expect(onSave).toHaveBeenCalledWith('New name');
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('ignores the return key while the value still matches the opening one', async () => {
    const onSave = vi.fn<(name: string) => Promise<void>>().mockResolvedValue(undefined);
    const renderer = mount(false, { onSave, initialValue: 'Old name' });
    await act(async () => {
      fieldProps(renderer).onSubmitEditing?.();
      await Promise.resolve();
    });
    expect(onSave).not.toHaveBeenCalled();
  });

  it('keeps Return as a new line in the multi-line field', () => {
    const props = fieldProps(mount(true));
    expect(props.onSubmitEditing).toBeUndefined();
    expect(props.returnKeyType).toBeUndefined();
  });
});

describe('RenameModal save gate', () => {
  // The organization rename dialog passes the server's visible-character rule,
  // so a name of zero-width spaces is not saveable while a real name is.
  it('refuses a value of only invisible characters when the caller requires visible text', () => {
    const renderer = mount(false, {
      initialValue: 'Old name',
      isAcceptableValue: hasVisibleText,
    });

    act(() => {
      fieldProps(renderer).onChangeText?.('\u200B\u200B\u200B');
    });
    expect(saveDisabled(renderer)).toBe(true);

    act(() => {
      fieldProps(renderer).onChangeText?.('  Acme  ');
    });
    expect(saveDisabled(renderer)).toBe(false);
  });
});

describe('RenameModal save failure announcement', () => {
  async function submitFailingSave(
    overrides: MountOverrides = {}
  ): Promise<TestRenderer.ReactTestRenderer> {
    const onSave = vi
      .fn<(name: string) => Promise<void>>()
      .mockRejectedValueOnce(new Error('Rename refused'));
    const renderer = mount(false, { ...overrides, onSave, initialValue: 'Old name' });
    act(() => {
      fieldProps(renderer).onChangeText?.('Neue Organisation');
    });
    await act(async () => {
      fieldProps(renderer).onSubmitEditing?.();
      await Promise.resolve();
    });
    return renderer;
  }

  function errorNode(renderer: TestRenderer.ReactTestRenderer) {
    return renderer.root.find(
      node => (node.type as string) === 'Text' && node.props.children === 'Rename refused'
    );
  }

  it('exposes the inline save error as a polite live region on Android without announcing imperatively', async () => {
    platform.os = 'android';
    const renderer = await submitFailingSave();

    expect(errorNode(renderer).props.accessibilityLiveRegion).toBe('polite');
    expect(accessibilityMock.announceForAccessibility).not.toHaveBeenCalled();
  });

  it('announces the inline save error once on iOS without a live region', async () => {
    const renderer = await submitFailingSave();

    expect(errorNode(renderer).props.accessibilityLiveRegion).toBeUndefined();
    expect(accessibilityMock.announceForAccessibility).toHaveBeenCalledTimes(1);
    expect(accessibilityMock.announceForAccessibility).toHaveBeenCalledWith('Rename refused');
  });

  it('keeps the inline save error visible but silent when the caller already announced it', async () => {
    const renderer = await submitFailingSave({ announceError: false });

    expect(errorNode(renderer).props.children).toBe('Rename refused');
    expect(errorNode(renderer).props.accessibilityLiveRegion).toBeUndefined();
    expect(accessibilityMock.announceForAccessibility).not.toHaveBeenCalled();
  });

  it('keeps the suppressed inline save error silent on Android', async () => {
    platform.os = 'android';
    const renderer = await submitFailingSave({ announceError: false });

    expect(errorNode(renderer).props.children).toBe('Rename refused');
    expect(errorNode(renderer).props.accessibilityLiveRegion).toBeUndefined();
    expect(accessibilityMock.announceForAccessibility).not.toHaveBeenCalled();
  });
});
