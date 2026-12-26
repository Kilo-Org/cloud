import { act, type ReactTestInstance, type ReactTestRenderer } from '@/test/renderer';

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
  act(() => {
    (findField(root, label).props as { onChangeText: (v: string) => void }).onChangeText(value);
  });
}

/** Press the sheet's Save, which the mocked `SheetHeader` exposes as `onDone`. */
export function pressSheetDone(root: ReactTestInstance): void {
  act(() => {
    (findOne(root, 'SheetHeader').props as { onDone: () => void }).onDone();
  });
}

/** Press the sheet's Cancel control. */
export function pressSheetCancel(root: ReactTestInstance): void {
  act(() => {
    (findOne(root, 'SheetHeader').props as { onCancel: () => void }).onCancel();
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
