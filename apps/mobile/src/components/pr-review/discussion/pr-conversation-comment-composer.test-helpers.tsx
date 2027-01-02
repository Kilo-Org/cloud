// Shared harness for pr-conversation-comment-composer.mounted.test.tsx: the
// renderer registry and the element probes the cases read.

import { type ReactTestRenderer } from '@/test/renderer';

import { typeInto } from './pr-review-discussion.test-helpers';

export { buttonByText, failureCopy, mount, unmountAll } from './pr-review-discussion.test-helpers';

export function typeBody(renderer: ReactTestRenderer, text: string): void {
  typeInto(renderer, 'CommentBodyField', text);
}
