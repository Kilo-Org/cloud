// Shared harness for pr-comment-edit-sheet.mounted.test.tsx: the renderer
// registry and the element probes the cases read.

import { act, type ReactTestInstance, type ReactTestRenderer } from '@/test/renderer';

import { i18n } from '@/i18n';
import { buttonByText, typeInto } from './pr-review-discussion.test-helpers';

export { failureCopy, mount, unmountAll } from './pr-review-discussion.test-helpers';

export function typeBody(renderer: ReactTestRenderer, text: string): void {
  typeInto(renderer, 'CommentBodyField', text);
}

export function saveButton(renderer: ReactTestRenderer): ReactTestInstance {
  return buttonByText(renderer, i18n.t('common.save'));
}

/** The sheet's one way out: the header close. */
export function pressClose(renderer: ReactTestRenderer): void {
  act(() => {
    (renderer.root.findByType('PrFormSheetHeader').props.onBack as () => void)();
  });
}

export async function pressSave(renderer: ReactTestRenderer): Promise<void> {
  await act(async () => {
    (saveButton(renderer).props.onPress as () => void)();
    await Promise.resolve();
  });
}

export function saveDisabled(renderer: ReactTestRenderer): boolean {
  return saveButton(renderer).props.disabled as boolean;
}
