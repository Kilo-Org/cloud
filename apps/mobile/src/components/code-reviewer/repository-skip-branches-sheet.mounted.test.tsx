import { createElement, type ReactNode, type Ref } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { act, TestRenderer } from '@/test/renderer';

import { RepositorySkipBranchesSheet } from './repository-skip-branches-sheet';

vi.mock('react-native', () => ({
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  View: 'View',
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ bottom: 0, top: 0, left: 0, right: 0 }),
}));
vi.mock('@/components/agents/session-page-sheet', () => ({ SessionPageSheet: 'SessionPageSheet' }));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/form-field-label', () => ({ FormFieldLabel: 'FormFieldLabel' }));
vi.mock('@/components/ui/accessible-status', async () => {
  const { createElement: create } = await import('react');
  return {
    AccessibleStatus: (props: { message: string | null }): ReactNode =>
      props.message === null ? null : create('AccessibleStatus', props, props.message),
  };
});
vi.mock('@/components/ui/input', async () => {
  const { createElement: create, forwardRef, useImperativeHandle } = await import('react');
  return {
    Input: forwardRef(function InputStub(
      props: Record<string, unknown>,
      ref: Ref<{ clear: () => void; focus: () => void }>
    ) {
      useImperativeHandle(ref, () => ({ clear: () => undefined, focus: () => undefined }), []);
      return create('TextInput', props);
    }),
  };
});
vi.mock('@/components/ui/icons', () => ({ X: 'X' }));
vi.mock('@/lib/a11y/tap-target', () => ({
  LINE_ACTION_BOX_CLASS: 'line-action',
  LINE_ACTION_HIT_SLOP: {},
}));
vi.mock('@/lib/utils', () => ({
  cn: (...parts: unknown[]) => parts.filter(Boolean).join(' '),
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedForeground: '#666666' }),
}));

type SheetProps = {
  visible: boolean;
  repository: { id: number | string; fullName: string };
  branches: readonly string[];
  repositoryEntryCount: number;
  disabled: boolean;
  onAddBranch: (branch: string) => void;
  onRemoveBranch: (branch: string) => void;
  onClose: () => void;
};

const defaultProps: SheetProps = {
  visible: true,
  repository: { id: 1, fullName: 'acme/api' },
  branches: ['develop'],
  repositoryEntryCount: 2,
  disabled: false,
  onAddBranch: vi.fn<() => void>(),
  onRemoveBranch: vi.fn<() => void>(),
  onClose: vi.fn<() => void>(),
};

function renderSheet(overrides: Partial<SheetProps> = {}) {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  const props = { ...defaultProps, ...overrides };
  act(() => {
    ref.current = TestRenderer.create(createElement(RepositorySkipBranchesSheet, props));
  });
  if (!ref.current) {
    throw new Error('RepositorySkipBranchesSheet did not mount');
  }
  return { renderer: ref.current, props };
}

function host(renderer: TestRenderer.ReactTestRenderer, type: string) {
  return renderer.root.findAll(node => String(node.type) === type);
}

function input(renderer: TestRenderer.ReactTestRenderer) {
  const [field] = host(renderer, 'TextInput');
  if (!field) {
    throw new Error('branch input not found');
  }
  return field;
}

function addButton(renderer: TestRenderer.ReactTestRenderer) {
  const [button] = host(renderer, 'Button');
  if (!button) {
    throw new Error('Add button not found');
  }
  return button;
}

function removeChip(renderer: TestRenderer.ReactTestRenderer, branch: string) {
  return host(renderer, 'Pressable').find(
    node =>
      (node.props as { accessibilityLabel?: string }).accessibilityLabel ===
      i18n.t('codeReviewer.skipBranches.removeLabel', { branch })
  );
}

function hostOne(renderer: TestRenderer.ReactTestRenderer, type: string) {
  const [node] = host(renderer, type);
  if (!node) {
    throw new Error(`${type} not found`);
  }
  return node;
}

beforeEach(() => {
  defaultProps.onAddBranch = vi.fn<() => void>();
  defaultProps.onRemoveBranch = vi.fn<() => void>();
  defaultProps.onClose = vi.fn<() => void>();
});

afterEach(async () => {
  if (i18n.language !== 'en') {
    await i18n.changeLanguage('en');
  }
});

describe('RepositorySkipBranchesSheet', () => {
  it('presents the shared sheet with the repository name and closes from the header', () => {
    const { renderer, props } = renderSheet();

    const sheet = hostOne(renderer, 'SessionPageSheet');
    expect((sheet.props as { visible?: boolean }).visible).toBe(true);
    const header = hostOne(renderer, 'SheetHeader');
    expect(header.props.title).toBe(i18n.t('codeReviewer.skipBranches.title'));
    expect(header.props.eyebrow).toBe('acme/api');
    (header.props as { onDone?: () => void }).onDone?.();
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it('adds a typed branch for this repository', () => {
    const { renderer, props } = renderSheet();

    act(() => {
      (input(renderer).props as { onChangeText?: (value: string) => void }).onChangeText?.(
        'release'
      );
    });
    act(() => {
      (addButton(renderer).props as { onPress?: () => void }).onPress?.();
    });

    expect(props.onAddBranch).toHaveBeenCalledWith('release');
  });

  it('removes an existing repository branch', () => {
    const { renderer, props } = renderSheet();

    const chip = removeChip(renderer, 'develop');
    if (!chip) {
      throw new Error('branch chip not found');
    }
    act(() => {
      (chip.props as { onPress?: () => void }).onPress?.();
    });

    expect(props.onRemoveBranch).toHaveBeenCalledWith('develop');
  });

  it('shows the empty copy and enforces the repository entry cap when adding a first branch', () => {
    const { renderer, props } = renderSheet({
      branches: [],
      repositoryEntryCount: 1_000,
    });

    const text = renderer.root
      .findAll(node => String(node.type) === 'Text')
      .flatMap(node => (typeof node.props.children === 'string' ? [node.props.children] : []));
    expect(text).toContain(i18n.t('codeReviewer.skipBranches.empty'));

    act(() => {
      (input(renderer).props as { onChangeText?: (value: string) => void }).onChangeText?.(
        'release'
      );
    });
    act(() => {
      (addButton(renderer).props as { onPress?: () => void }).onPress?.();
    });

    expect(props.onAddBranch).not.toHaveBeenCalled();
    const [status] = host(renderer, 'AccessibleStatus');
    expect(status?.props.message).toBe(
      i18n.t('codeReviewer.skipBranches.repositoryLimit', { maximum: 1_000 })
    );
  });

  it('disables the field and add action while saving', () => {
    const { renderer } = renderSheet({ disabled: true });

    expect(input(renderer).props.editable).toBe(false);
    expect(addButton(renderer).props.disabled).toBe(true);
    expect(removeChip(renderer, 'develop')?.props.disabled).toBe(true);
  });
});
