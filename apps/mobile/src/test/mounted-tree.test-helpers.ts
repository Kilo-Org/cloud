import { createElement, type ElementType, type ReactElement } from 'react';
import { act, type ReactTestInstance, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

export function mountElement(element: ReactElement): ReactTestRenderer {
  const ref: { current: ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(element);
  });
  if (!ref.current) {
    throw new Error('element did not render');
  }
  return ref.current;
}

export function mountComponent(component: ElementType): ReactTestRenderer {
  return mountElement(createElement(component));
}

export function collectText(node: ReactTestInstance): string {
  const texts: string[] = [];
  const walk = (instance: ReactTestInstance): void => {
    for (const child of instance.children) {
      if (typeof child === 'string') {
        texts.push(child);
      } else if (typeof child === 'number') {
        texts.push(String(child));
      } else {
        walk(child);
      }
    }
  };
  walk(node);
  return texts.join(' ');
}

export function findAll(root: ReactTestInstance, type: string): ReactTestInstance[] {
  return root.findAll(node => typeof node.type === 'string' && node.type === type);
}

export function findOne(root: ReactTestInstance, type: string): ReactTestInstance {
  const node = findAll(root, type)[0];
  if (!node) {
    throw new Error(`${type} was not rendered`);
  }
  return node;
}

export function findField(root: ReactTestInstance, label: string): ReactTestInstance {
  const field = findAll(root, 'FormField').find(node => node.props.label === label);
  if (!field) {
    throw new Error(`field ${label} was not rendered`);
  }
  return field;
}

export function findPressable(
  root: ReactTestInstance,
  label: string,
  index?: number
): ReactTestInstance {
  const matches = findAll(root, 'Pressable').filter(
    node => node.props.accessibilityLabel === label
  );
  const pressable = index === undefined ? matches[0] : matches[index];
  if (!pressable) {
    throw new Error(
      index === undefined
        ? `pressable ${label} was not rendered`
        : `pressable ${label} at ${index} was not rendered`
    );
  }
  return pressable;
}

export function pressPressable(root: ReactTestInstance, label: string, index?: number): void {
  const pressable = findPressable(root, label, index);
  act(() => {
    (pressable.props as { onPress: () => void }).onPress();
  });
}

/** Press the empty state's action, the `StateAction` the manage slot renders for a manager. */
export function pressEmptyAction(renderer: ReactTestRenderer): void {
  const button = findAll(findOne(renderer.root, 'EmptyState'), 'StateAction')[0];
  if (!button) {
    throw new Error('the empty state has no action button');
  }
  act(() => {
    (button.props as { onPress: () => void }).onPress();
  });
}

export function changeText(root: ReactTestInstance, label: string, value: string): void {
  const onChangeText = textHandler(findField(root, label).props.onChangeText);
  act(() => {
    onChangeText(value);
  });
}

/** A host stub keeps the component's own props untyped; these suites call one handler each. */
export function voidHandler(value: unknown): () => void {
  if (typeof value !== 'function') {
    throw new TypeError('expected a handler prop');
  }
  return value as () => void;
}

/** The sheet's dismissal request answers whether it may close. */
export function booleanHandler(value: unknown): () => boolean {
  if (typeof value !== 'function') {
    throw new TypeError('expected a handler prop');
  }
  return value as () => boolean;
}

/** A field stub's onChangeText arrives untyped from the host element. */
export function textHandler(value: unknown): (text: string) => void {
  if (typeof value !== 'function') {
    throw new TypeError('expected a text handler');
  }
  return value as (text: string) => void;
}

/** A host stub's layout prop, read from the renderer's untyped props. */
export type ContainerLayout = (event: { nativeEvent: { layout: { y: number } } }) => void;

/** Register a field block's offset the way the scroll view reports it after layout. */
export function layoutField(root: ReactTestInstance, label: string, y: number): void {
  const field = findField(root, label);
  // The block's layout is on the field itself, or on the view that wraps the
  // field when it has no `containerOnLayout` of its own.
  const handler: unknown = field.props.containerOnLayout ?? ancestorLayout(field);
  if (typeof handler !== 'function') {
    throw new TypeError(`field ${label} has no layout handler`);
  }
  act(() => {
    (handler as ContainerLayout)({ nativeEvent: { layout: { y } } });
  });
}

function ancestorLayout(field: ReactTestInstance): unknown {
  for (let node = field.parent; node !== null; node = node.parent) {
    if (typeof node.props.onLayout === 'function') {
      return node.props.onLayout;
    }
  }
  return undefined;
}

/** Press the sheet's Save, which the mocked `SheetHeader` exposes as `onDone`. */
export function pressSheetDone(root: ReactTestInstance): void {
  const onDone = voidHandler(findOne(root, 'SheetHeader').props.onDone);
  act(() => {
    onDone();
  });
}

/** Press the sheet's Cancel control. */
export function pressSheetCancel(root: ReactTestInstance): void {
  const onCancel = voidHandler(findOne(root, 'SheetHeader').props.onCancel);
  act(() => {
    onCancel();
  });
}

type TestConfirmRequest = { onConfirm?: () => void };

/** The mock surface `useConfirmDialog().confirm` exposes to the harness. */
export type TestConfirmMock = { mock: { calls: unknown[][] } };

/** Fire the last confirm request the screen raised through the in-app dialog. */
export function confirmRequest(confirm: TestConfirmMock): void {
  const request = confirm.mock.calls.at(-1)?.[0] as TestConfirmRequest | undefined;
  if (!request?.onConfirm) {
    throw new Error('the destructive confirm request was not registered');
  }
  request.onConfirm();
}
