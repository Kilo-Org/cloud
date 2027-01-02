// Shared harness for reply-input.mounted.test.tsx: the renderer registry, the
// field/button probes, and the settle wrapper the submit cases await.

import { act, type ReactTestRenderer } from '@/test/renderer';

import { typeInto } from './pr-review-discussion.test-helpers';

export { mount, unmountAll } from './pr-review-discussion.test-helpers';

export function field(renderer: ReactTestRenderer) {
  return renderer.root.findByType('TextInput');
}

function submitButton(renderer: ReactTestRenderer) {
  return renderer.root.findByType('Button');
}

export function typeBody(renderer: ReactTestRenderer, text: string): void {
  typeInto(renderer, 'TextInput', text);
}

export function pressReply(renderer: ReactTestRenderer): void {
  act(() => {
    (submitButton(renderer).props.onPress as () => void)();
  });
}

/** Presses Reply and lets the submit promise settle before act returns. */
export async function pressReplyAndSettle(renderer: ReactTestRenderer): Promise<void> {
  await act(async () => {
    pressReply(renderer);
    await Promise.resolve();
  });
}

export function failureCopy(renderer: ReactTestRenderer): string | undefined {
  const text = renderer.root.findAllByType('Text')[0];
  return text?.props.children as string | undefined;
}

export function hasReconnectNotice(renderer: ReactTestRenderer): boolean {
  return renderer.root.findAllByType('PrReviewReconnectNotice').length > 0;
}

export function replyEnabled(renderer: ReactTestRenderer): boolean {
  return submitButton(renderer).props.disabled === false;
}
