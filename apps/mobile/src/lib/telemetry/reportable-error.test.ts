import { expect, it } from 'vitest';

import { reportableError } from './reportable-error';

const FRAME = '    at save (drafts.ts:10:5)';

function failure(message: string, stack: string): Error {
  const error = new Error(message);
  error.stack = stack;
  return error;
}

it('keeps the frames and drops message lines that look like frames', () => {
  const message = 'Failed query\nparams: hello\n    at home (private note:1:2)';

  const { stack } = reportableError(failure(message, `Error: ${message}\n${FRAME}`));

  expect(stack).toContain(FRAME);
  expect(stack).not.toContain('private note');
  expect(stack).not.toContain('hello');
});

it('keeps no line of a stack that quotes another message', () => {
  const { stack } = reportableError(
    failure('replaced later', 'Error: first\n    at home (private note:1:2)')
  );

  expect(stack).not.toContain('private note');
});
