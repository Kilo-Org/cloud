import { createElement, type ReactNode, type Ref } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { InstructionFormSheet } from '@/components/profiles/instruction-form-sheet';
import { i18n } from '@/i18n';
import { act, type ReactTestInstance, TestRenderer } from '@/test/renderer';
import { resetFormDraftsForTests } from '@/lib/form-draft';

const h = vi.hoisted(() => ({
  onClose: vi.fn(),
  onSave: vi.fn(),
  confirm: vi.fn(),
  scrollTo: vi.fn(),
}));

vi.mock('react-native', async () => {
  const {
    createElement: createMockElement,
    forwardRef,
    useImperativeHandle,
  } = await import('react');
  return {
    Platform: { OS: 'ios' },
    useColorScheme: () => 'light',
    View: 'View',
    ScrollView: forwardRef(function ScrollViewStub(
      props: { children?: ReactNode },
      ref: Ref<{ scrollTo: typeof h.scrollTo }>
    ) {
      useImperativeHandle(ref, () => ({ scrollTo: h.scrollTo }));
      return createMockElement('ScrollView', props, props.children);
    }),
  };
});
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock('@/components/agents/session-page-sheet', () => ({ SessionPageSheet: 'SessionPageSheet' }));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/ui/form-field', () => ({ FormField: 'FormField' }));
vi.mock('@/components/ui/text', async () => {
  const React = await import('react');
  return { Text: 'Text', TextClassContext: React.createContext<string | undefined>(undefined) };
});
vi.mock('@/components/ui/dialog', () => ({
  useConfirmDialog: () => ({
    confirm: (request: unknown) => {
      h.confirm(request);
    },
    dialog: null,
  }),
}));

function findAll(root: ReactTestInstance, type: string): ReactTestInstance[] {
  return root.findAll(node => typeof node.type === 'string' && node.type === type);
}

function findOne(root: ReactTestInstance, type: string): ReactTestInstance {
  const node = findAll(root, type)[0];
  if (!node) {
    throw new Error(`${type} was not rendered`);
  }
  return node;
}

function findField(root: ReactTestInstance, label: string): ReactTestInstance {
  const field = findAll(root, 'FormField').find(node => node.props.label === label);
  if (!field) {
    throw new Error(`field ${label} was not rendered`);
  }
  return field;
}

type InstructionSource = { name: string; content: string };

describe('InstructionFormSheet refetched instruction', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetFormDraftsForTests();
  });

  it('keeps the mount snapshot when the profile refetches while open', () => {
    const instruction: InstructionSource = { name: 'notes', content: 'Original content' };
    /* One host whose `instruction` prop the case replaces, so the sheet stays
       mounted the way a refetch leaves it. */
    function SheetHost({ refetched }: Readonly<{ refetched: InstructionSource | null }>) {
      return createElement(InstructionFormSheet, {
        instruction: refetched,
        isSaving: false,
        onClose: () => {
          h.onClose();
        },
        onSave: (submission: unknown) => {
          h.onSave(submission);
          return Promise.resolve();
        },
      });
    }
    const mounted: { renderer?: TestRenderer.ReactTestRenderer } = {};
    act(() => {
      mounted.renderer = TestRenderer.create(createElement(SheetHost, { refetched: instruction }));
    });
    const renderer = mounted.renderer;
    if (!renderer) {
      throw new Error('the sheet did not mount');
    }

    act(() => {
      renderer.update(
        createElement(SheetHost, {
          refetched: { name: 'renamed', content: 'Refetched content' },
        })
      );
    });

    expect(findOne(renderer.root, 'SheetHeader').props.title).toBe(
      i18n.t('profiles.instructionEditTitle')
    );
    expect(findField(renderer.root, 'File name').props.defaultValue).toBe('notes');
    expect(findField(renderer.root, 'Instruction content').props.defaultValue).toBe(
      'Original content'
    );

    // A refetch that removes the row from the list must not flip the open sheet
    // into add mode.
    act(() => {
      renderer.update(createElement(SheetHost, { refetched: null }));
    });
    expect(findOne(renderer.root, 'SheetHeader').props.title).toBe(
      i18n.t('profiles.instructionEditTitle')
    );

    // An untouched sheet is not dirty against the mount snapshot.
    const onCancel = findOne(renderer.root, 'SheetHeader').props.onCancel;
    if (typeof onCancel !== 'function') {
      throw new TypeError('expected a cancel handler');
    }
    act(() => {
      (onCancel as () => void)();
    });
    expect(h.confirm).not.toHaveBeenCalled();
    expect(h.onClose).toHaveBeenCalledTimes(1);

    const onDone = findOne(renderer.root, 'SheetHeader').props.onDone;
    if (typeof onDone !== 'function') {
      throw new TypeError('expected a done handler');
    }
    act(() => {
      (onDone as () => void)();
    });
    expect(h.onSave).toHaveBeenCalledWith({
      name: 'notes',
      content: 'Original content',
    });

    act(() => {
      renderer.unmount();
    });
  });
});
