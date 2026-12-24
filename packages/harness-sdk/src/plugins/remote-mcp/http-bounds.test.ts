import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { bounded, makeDeadline, type Deadline } from './http.js';

const held: { deadline: Deadline; cancelled: boolean } = {
  deadline: makeDeadline(1_000, { aborted: false }),
  cancelled: false,
};

beforeEach(() => {
  held.deadline.stop();
  held.deadline = makeDeadline(1_000, { aborted: false });
  held.cancelled = false;
});

afterEach(() => {
  held.deadline.stop();
});

/** A body that never ends, and records that it was cancelled. */
const endless = (): ReadableStream<Uint8Array> =>
  new ReadableStream<Uint8Array>({
    pull: controller => {
      controller.enqueue(new Uint8Array(4 * 1024 * 1024));
    },
    cancel: () => {
      held.cancelled = true;
    },
  });

const answering = (reply: () => Response): Promise<Response> =>
  bounded({ fetch: async () => reply() }, held.deadline)('https://example.test/mcp');

describe('the size of a reply', () => {
  it('refuses a reply that declares too large a body', async () => {
    const headers = { 'content-length': String(16 * 1024 * 1024 + 1) };
    await expect(answering(() => new Response(endless(), { headers }))).rejects.toThrow(
      /exceeded/iu
    );
    expect(held.cancelled).toBe(true);
  });

  it('stops a body that streams past the bound', async () => {
    const answered = await answering(() => new Response(endless()));
    await expect(answered.arrayBuffer()).rejects.toThrow(/exceeded/iu);
    expect(held.cancelled).toBe(true);
  });
});
