import { describe, expect, it, vi } from 'vitest';
import { createToolCall } from './agent-conversation';
import { runToolCalls } from './agent-tool-results';
import type { EvalTabResult } from './tab-debugger';

const deferred = <Value>() => {
  const state: {
    reject: (reason?: unknown) => void;
    resolve: (value: Value) => void;
  } = {
    reject: () => {
      /* Replaced by the promise executor. */
    },
    resolve: () => {
      /* Replaced by the promise executor. */
    },
  };
  // eslint-disable-next-line promise/avoid-new -- the test controls when each tool call settles.
  const promise = new Promise<Value>((resolve, reject) => {
    state.reject = reject;
    state.resolve = resolve;
  });
  return { promise, reject: state.reject, resolve: state.resolve };
};

const flushMicrotasks = async (): Promise<void> => {
  for (let index = 0; index < 8; index += 1) {
    // eslint-disable-next-line no-await-in-loop -- flush chained microtasks before asserting worker starts.
    await Promise.resolve();
  }
};

describe('agent tool results', () => {
  it('runs browser tool calls sequentially', async () => {
    const events: string[] = [];
    const firstToolCall = createToolCall({
      arguments: { function: 'first' },
      name: 'kilo_browser_evaluate',
      tabId: 1,
    });
    const secondToolCall = createToolCall({
      arguments: { function: 'second' },
      name: 'kilo_browser_evaluate',
      tabId: 1,
    });

    const results = await runToolCalls([firstToolCall, secondToolCall], async toolCall => {
      const code = toolCall.arguments['function'];
      events.push(`start:${String(code)}`);
      await Promise.resolve();
      events.push(`end:${String(code)}`);
      return { ok: true, value: code };
    });

    expect(events).toStrictEqual(['start:first', 'end:first', 'start:second', 'end:second']);
    expect(results.map(result => result.toolCallId)).toStrictEqual([
      firstToolCall.id,
      secondToolCall.id,
    ]);
  });

  it('stops before later tool calls once the signal is aborted', async () => {
    const events: string[] = [];
    const controller = new AbortController();
    const firstToolCall = createToolCall({
      arguments: { function: 'first' },
      name: 'kilo_browser_evaluate',
      tabId: 1,
    });
    const secondToolCall = createToolCall({
      arguments: { function: 'second' },
      name: 'kilo_browser_evaluate',
      tabId: 1,
    });

    const results = await runToolCalls(
      [firstToolCall, secondToolCall],
      toolCall => {
        events.push(String(toolCall.arguments['function']));
        controller.abort();
        return Promise.resolve({ ok: true, value: toolCall.arguments['function'] });
      },
      controller.signal
    );

    expect(events).toStrictEqual(['first']);
    expect(results.map(result => result.toolCallId)).toStrictEqual([firstToolCall.id]);
  });

  it('runs at most four read-only calls at once while mutating calls stay sequential barriers', async () => {
    const events: string[] = [];
    const fixtures: {
      label: string;
      name: 'kilo_browser_click' | 'kilo_browser_snapshot';
    }[] = [
      { label: 'read-0', name: 'kilo_browser_snapshot' },
      { label: 'read-1', name: 'kilo_browser_snapshot' },
      { label: 'read-2', name: 'kilo_browser_snapshot' },
      { label: 'read-3', name: 'kilo_browser_snapshot' },
      { label: 'read-4', name: 'kilo_browser_snapshot' },
      { label: 'read-5', name: 'kilo_browser_snapshot' },
      { label: 'mutate', name: 'kilo_browser_click' },
      { label: 'read-after', name: 'kilo_browser_snapshot' },
    ];
    const labels = fixtures.map(({ label }) => label);
    const calls = fixtures.map(({ label, name }) =>
      createToolCall({ arguments: { label }, name, tabId: 1 })
    );
    const pending = new Map<string, ReturnType<typeof deferred<EvalTabResult>>>();
    const readOnlyNames = new Set(['kilo_browser_snapshot']);

    const runPromise = runToolCalls(
      calls,
      toolCall => {
        const label = String(toolCall.arguments['label']);
        events.push(`start:${label}`);
        const result = deferred<EvalTabResult>();
        pending.set(label, result);
        return result.promise;
      },
      undefined,
      toolCall => readOnlyNames.has(toolCall.name)
    );

    expect(events).toStrictEqual(['start:read-0', 'start:read-1', 'start:read-2', 'start:read-3']);

    pending.get('read-2')!.resolve({ ok: true, value: 'read-2' });
    pending.get('read-0')!.resolve({ ok: true, value: 'read-0' });
    await flushMicrotasks();

    expect({
      hasMutate: events.includes('start:mutate'),
      startedAfterFour: events.slice(4).toSorted(),
    }).toStrictEqual({
      hasMutate: false,
      startedAfterFour: ['start:read-4', 'start:read-5'],
    });

    pending.get('read-1')!.resolve({ ok: true, value: 'read-1' });
    pending.get('read-3')!.resolve({ ok: true, value: 'read-3' });
    pending.get('read-4')!.resolve({ ok: true, value: 'read-4' });
    pending.get('read-5')!.resolve({ ok: true, value: 'read-5' });
    await flushMicrotasks();

    expect({
      hasMutate: events.includes('start:mutate'),
      hasReadAfter: events.includes('start:read-after'),
    }).toStrictEqual({ hasMutate: true, hasReadAfter: false });

    pending.get('mutate')!.resolve({ ok: true, value: 'mutate' });
    await flushMicrotasks();

    expect(events).toContain('start:read-after');
    pending.get('read-after')!.resolve({ ok: true, value: 'read-after' });

    const results = await runPromise;
    expect(results.map(result => [result.toolCallId, result.value])).toStrictEqual(
      calls.map((call, index) => [call.id, labels[index]])
    );
  });

  it('aborts in-flight read-only calls without starting queued ones and keeps completed results in model order', async () => {
    const controller = new AbortController();
    const calls = Array.from({ length: 6 }, (_unused, index) =>
      createToolCall({
        arguments: { index },
        name: 'kilo_browser_snapshot',
        tabId: 1,
      })
    );
    const started: number[] = [];
    const pending = new Map<number, ReturnType<typeof deferred<EvalTabResult>>>();

    const runPromise = runToolCalls(
      calls,
      toolCall => {
        const index = Number(toolCall.arguments['index']);
        started.push(index);
        const result = deferred<EvalTabResult>();
        pending.set(index, result);
        return result.promise;
      },
      controller.signal,
      () => true
    );

    expect(started).toStrictEqual([0, 1, 2, 3]);

    // Call 2 finishes and its worker picks up call 4; call 0 is still pending when the user stops the turn.
    pending.get(2)!.resolve({ ok: true, value: 'done-2' });
    await flushMicrotasks();
    expect(started).toStrictEqual([0, 1, 2, 3, 4]);

    controller.abort();
    const abortError = new Error('The user aborted a request.');
    abortError.name = 'AbortError';
    for (const index of [0, 1, 3, 4]) {
      pending.get(index)!.reject(abortError);
    }

    const results = await runPromise;

    expect(started).toStrictEqual([0, 1, 2, 3, 4]);
    expect(results.map(result => result.toolCallId)).toStrictEqual([calls[2]!.id]);
    expect(results[0]).toMatchObject({ ok: true, value: 'done-2' });
  });

  it('stops the batch for a DOMException abort that is not an Error', async () => {
    class NonErrorDOMException {
      readonly message: string;
      readonly name: string;
      constructor(message: string, name: string) {
        this.message = message;
        this.name = name;
      }
    }
    const originalDOMException = globalThis.DOMException;
    Object.assign(globalThis, { DOMException: NonErrorDOMException });
    try {
      const toolCall = createToolCall({
        arguments: { function: 'first' },
        name: 'kilo_browser_evaluate',
        tabId: 1,
      });
      const results = await runToolCalls(
        [toolCall],
        () =>
          // eslint-disable-next-line promise/avoid-new -- exercise a DOMException shape that is not an Error.
          new Promise((_resolve, reject) => {
            // eslint-disable-next-line promise/prefer-promise-reject-errors -- the test throws a non-Error DOMException shape.
            reject(new NonErrorDOMException('The operation was aborted.', 'AbortError'));
          })
      );
      expect(results).toStrictEqual([]);
    } finally {
      Object.assign(globalThis, { DOMException: originalDOMException });
    }
  });

  it('keeps the result of a call that finished when a later call is aborted', async () => {
    const firstToolCall = createToolCall({
      arguments: { function: 'first' },
      name: 'kilo_browser_evaluate',
      tabId: 1,
    });
    const secondToolCall = createToolCall({
      arguments: { function: 'second' },
      name: 'kilo_browser_evaluate',
      tabId: 1,
    });

    const abortError = new Error('The user aborted a request.');
    abortError.name = 'AbortError';
    const executeToolCall = vi
      .fn<() => Promise<EvalTabResult>>()
      .mockResolvedValueOnce({ ok: true, value: 'clicked' })
      .mockRejectedValueOnce(abortError);

    const results = await runToolCalls([firstToolCall, secondToolCall], executeToolCall);

    expect(results.map(result => result.toolCallId)).toStrictEqual([firstToolCall.id]);
    expect(results[0]).toMatchObject({ ok: true, value: 'clicked' });
  });
});
