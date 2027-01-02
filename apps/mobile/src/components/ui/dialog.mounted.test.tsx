import { createElement, type ReactElement, useState } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, expect, it, vi } from 'vitest';

import { DialogCard } from './dialog';
import { type AppLockStatus, AppUnlockStatusContext } from '@/lib/app-unlock-status-context';
import { isModalSurfacePresented } from '@/lib/modal-surface-veil';

// If the card ever stops holding the modal veil, an open rename dialog silently
// leaves the hub rows and the tab bar focusable again — the state this suite
// rejects.

vi.mock('@rn-primitives/dialog', () => ({
  Root: 'DialogRoot',
  Portal: 'DialogPortal',
  Content: 'DialogContent',
  Overlay: 'DialogOverlay',
  Title: 'DialogTitle',
  Description: 'DialogDescription',
  Close: 'DialogClose',
  Trigger: 'DialogTrigger',
}));
const keyboardDismiss = vi.hoisted(() => vi.fn<() => void>());

vi.mock('react-native', () => ({
  Keyboard: { dismiss: keyboardDismiss },
  Pressable: 'Pressable',
  View: 'View',
  Text: 'Text',
}));
// The confirm surface is a native sheet, which this suite does not measure; its
// module graph needs the sheet library.
vi.mock('@/components/destructive-confirm-dialog', () => ({
  DestructiveConfirmDialog: 'DestructiveConfirmDialog',
}));
vi.mock('@/lib/utils', () => ({
  cn: (...values: unknown[]) => values.filter(Boolean).join(' '),
}));

const Text = 'Text';

const mounted: TestRenderer.ReactTestRenderer[] = [];

beforeEach(() => {
  for (const renderer of mounted.splice(0)) {
    renderer.unmount();
  }
  keyboardDismiss.mockClear();
});

it('holds the modal veil while the card is mounted and releases it on unmount', () => {
  const body: ReactElement = createElement('Text');
  const element: ReactElement = <DialogCard onClose={() => undefined}>{body}</DialogCard>;
  // Mount inside `act`: the hold is a layout effect, and the commit is what runs
  // it in the DOM-free renderer.
  act(() => {
    mounted.push(TestRenderer.create(element));
  });
  const [renderer] = mounted;
  if (!renderer) {
    throw new Error('the dialog card did not mount');
  }

  expect(isModalSurfacePresented()).toBe(true);

  act(() => {
    renderer.unmount();
  });

  expect(isModalSurfacePresented()).toBe(false);
});

function providers(status: AppLockStatus, child: ReactElement): ReactElement {
  return <AppUnlockStatusContext.Provider value={status}>{child}</AppUnlockStatusContext.Provider>;
}

it.each(['locked', 'preference-loading'] as const)(
  'keeps the portal mounted but hidden and holds no modal veil while %s',
  status => {
    const onClose = vi.fn<() => void>();
    const body: ReactElement = createElement(Text, null, 'draft');
    const element = providers(status, <DialogCard onClose={onClose}>{body}</DialogCard>);
    act(() => {
      mounted.push(TestRenderer.create(element));
    });
    const [renderer] = mounted;
    if (!renderer) {
      throw new Error('the dialog card did not mount');
    }

    expect(renderer.root.findAllByType('DialogContent' as never)).toHaveLength(1);
    expect(renderer.root.findAllByType('Text' as never)).toHaveLength(1);
    expect(renderer.root.findByType('Text' as never).props.children).toBe('draft');
    const content = renderer.root.findByType('DialogContent' as never);
    expect(content.props.accessibilityViewIsModal).toBe(false);
    expect(content.props.accessibilityElementsHidden).toBe(true);
    expect(content.props.importantForAccessibility).toBe('no-hide-descendants');
    expect(content.props.pointerEvents).toBe('none');
    expect(content.props.style).toEqual({ opacity: 0 });
    expect(isModalSurfacePresented()).toBe(false);

    const root = renderer.root.findByType('DialogRoot' as never);
    act(() => {
      (root.props.onOpenChange as (open: boolean) => void)(false);
    });
    expect(onClose).not.toHaveBeenCalled();
  }
);

it('keeps an uncontrolled draft field mounted across a lock cycle', () => {
  function DraftField() {
    const [value, setValue] = useState('seed');
    return createElement(
      Text,
      {
        onPress: () => {
          setValue('typed');
        },
      },
      value
    );
  }

  function Caller({ status }: { status: AppLockStatus }) {
    return (
      <AppUnlockStatusContext.Provider value={status}>
        <DialogCard onClose={() => undefined}>
          <DraftField />
        </DialogCard>
      </AppUnlockStatusContext.Provider>
    );
  }

  act(() => {
    mounted.push(TestRenderer.create(<Caller status="unlocked" />));
  });
  const [renderer] = mounted;
  if (!renderer) {
    throw new Error('the dialog card did not mount');
  }
  const field = renderer.root.findByType('Text' as never);
  expect(field.props.children).toBe('seed');
  act(() => {
    (field.props.onPress as () => void)();
  });
  expect(renderer.root.findByType('Text' as never).props.children).toBe('typed');

  act(() => {
    renderer.update(<Caller status="locked" />);
  });
  expect(renderer.root.findAllByType('DialogContent' as never)).toHaveLength(1);
  expect(renderer.root.findByType('Text' as never).props.children).toBe('typed');
  expect(renderer.root.findByType('DialogContent' as never).props.pointerEvents).toBe('none');
  expect(isModalSurfacePresented()).toBe(false);

  act(() => {
    renderer.update(<Caller status="unlocked" />);
  });
  expect(renderer.root.findAllByType('DialogContent' as never)).toHaveLength(1);
  expect(renderer.root.findByType('Text' as never).props.children).toBe('typed');
  expect(renderer.root.findByType('DialogContent' as never).props.pointerEvents).toBe('auto');
  expect(isModalSurfacePresented()).toBe(true);
});

it('keeps the portal hidden while locked without closing, then re-presents on unlock', () => {
  const onClose = vi.fn<() => void>();
  // The caller owns the draft state above DialogCard.
  function Caller({ status }: { status: AppLockStatus }) {
    const [draft, setDraft] = useState('goal text');
    return (
      <AppUnlockStatusContext.Provider value={status}>
        {createElement(Text, null, draft)}
        <DialogCard onClose={onClose}>
          {createElement(
            Text,
            {
              onPress: () => {
                setDraft('edited');
              },
            },
            draft
          )}
        </DialogCard>
      </AppUnlockStatusContext.Provider>
    );
  }

  act(() => {
    mounted.push(TestRenderer.create(<Caller status="unlocked" />));
  });
  const [renderer] = mounted;
  if (!renderer) {
    throw new Error('the dialog card did not mount');
  }
  expect(renderer.root.findAllByType('DialogContent' as never)).toHaveLength(1);
  expect(isModalSurfacePresented()).toBe(true);

  const dialogText = renderer.root.findAllByType('Text' as never)[1];
  const onPress = dialogText?.props.onPress as (() => void) | undefined;
  if (!onPress) {
    throw new Error('the dialog draft text did not expose an edit handler');
  }
  act(() => {
    onPress();
  });
  expect(renderer.root.findAllByType('Text' as never)[0]?.props.children).toBe('edited');

  act(() => {
    renderer.update(<Caller status="locked" />);
  });
  expect(renderer.root.findAllByType('DialogContent' as never)).toHaveLength(1);
  expect(renderer.root.findAllByType('Text' as never)[1]?.props.children).toBe('edited');
  expect(renderer.root.findByType('DialogContent' as never).props.pointerEvents).toBe('none');
  expect(isModalSurfacePresented()).toBe(false);
  expect(onClose).not.toHaveBeenCalled();

  const root = renderer.root.findByType('DialogRoot' as never);
  act(() => {
    (root.props.onOpenChange as (open: boolean) => void)(false);
  });
  expect(onClose).not.toHaveBeenCalled();

  act(() => {
    renderer.update(<Caller status="unlocked" />);
  });
  expect(renderer.root.findAllByType('DialogContent' as never)).toHaveLength(1);
  expect(renderer.root.findAllByType('Text' as never)[1]?.props.children).toBe('edited');
  expect(renderer.root.findByType('DialogContent' as never).props.pointerEvents).toBe('auto');
  expect(isModalSurfacePresented()).toBe(true);
  expect(onClose).not.toHaveBeenCalled();

  act(() => {
    (renderer.root.findByType('DialogRoot' as never).props.onOpenChange as (open: boolean) => void)(
      false
    );
  });
  expect(onClose).toHaveBeenCalledTimes(1);
});

it('keeps the dialog backdrop out of focus order while preserving tap-to-dismiss', () => {
  const onClose = vi.fn<() => void>();
  const body: ReactElement = createElement('Text');
  const element: ReactElement = <DialogCard onClose={onClose}>{body}</DialogCard>;
  act(() => {
    mounted.push(TestRenderer.create(element));
  });
  const [renderer] = mounted;
  if (!renderer) {
    throw new Error('the dialog card did not mount');
  }

  const backdrop = renderer.root.findByType('Pressable' as never);
  expect(backdrop.props.accessible).toBe(false);
  expect(backdrop.props.focusable).toBe(false);

  const onPress = backdrop.props.onPress as () => void;
  act(() => {
    onPress();
  });

  expect(onClose).toHaveBeenCalledTimes(1);
});

it('dismisses the keyboard when the app locks while the dialog stays mounted', () => {
  function Caller({ status }: { status: AppLockStatus }) {
    return (
      <AppUnlockStatusContext.Provider value={status}>
        <DialogCard onClose={() => undefined}>{createElement(Text, null, 'draft')}</DialogCard>
      </AppUnlockStatusContext.Provider>
    );
  }

  act(() => {
    mounted.push(TestRenderer.create(<Caller status="unlocked" />));
  });
  const [renderer] = mounted;
  if (!renderer) {
    throw new Error('the dialog card did not mount');
  }
  expect(keyboardDismiss).not.toHaveBeenCalled();

  act(() => {
    renderer.update(<Caller status="locked" />);
  });
  expect(keyboardDismiss).toHaveBeenCalledTimes(1);
  expect(renderer.root.findAllByType('DialogContent' as never)).toHaveLength(1);
  expect(renderer.root.findByType('Text' as never).props.children).toBe('draft');

  act(() => {
    renderer.update(<Caller status="unlocked" />);
  });
  expect(keyboardDismiss).toHaveBeenCalledTimes(1);
});
