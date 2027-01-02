// Shared renderer lifecycle and element-query helpers for the mounted PR-review
// discussion sheets.

import { type ReactElement } from 'react';

import { act, type ReactTestInstance, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

const mounted: ReactTestRenderer[] = [];

export async function mount(element: ReactElement): Promise<ReactTestRenderer> {
  const holder: { current: ReactTestRenderer | undefined } = { current: undefined };
  await act(async () => {
    holder.current = TestRenderer.create(element);
    await Promise.resolve();
  });
  const renderer = holder.current;
  if (!renderer) {
    throw new Error('renderer did not mount');
  }
  mounted.push(renderer);
  return renderer;
}

export function unmountAll(): void {
  for (const renderer of mounted.splice(0)) {
    renderer.unmount();
  }
}

export function typeInto(renderer: ReactTestRenderer, fieldType: string, text: string): void {
  act(() => {
    (renderer.root.findByType(fieldType).props.onChangeText as (value: string) => void)(text);
  });
}

/** The stubbed Button whose label child reads `label`. */
export function buttonByText(renderer: ReactTestRenderer, label: string): ReactTestInstance {
  const [found] = renderer.root.findAll(
    node =>
      Object.is(node.type, 'Button') &&
      node.findAll(child => child.props.children === label).length > 0
  );
  if (!found) {
    throw new Error(`missing ${label} button`);
  }
  return found;
}

export function failureCopy(renderer: ReactTestRenderer): string | undefined {
  const status = renderer.root.findAllByType('AccessibleStatus')[0];
  const text = renderer.root.findAllByType('Text')[0];
  return (status?.props.message ?? text?.props.children) as string | undefined;
}
