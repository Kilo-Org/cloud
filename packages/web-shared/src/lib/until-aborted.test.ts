import { setImmediate } from 'node:timers/promises';
import { untilAborted } from './until-aborted';

test('returns the existing abort reason and observes a later rejection from supplied work', async () => {
  const reason = new Error('caller already aborted');
  const work = Promise.withResolvers<string>();

  await expect(untilAborted(work.promise, AbortSignal.abort(reason))).rejects.toBe(reason);

  work.reject(new Error('the background read failed later'));
  await setImmediate();
});

test('uses the custom reason callback when the signal is already aborted', async () => {
  const work = Promise.withResolvers<string>();

  await expect(
    untilAborted(work.promise, AbortSignal.abort(new Error('signal reason')), () => 'custom reason')
  ).rejects.toBe('custom reason');

  work.reject(new Error('the background read failed later'));
  await setImmediate();
});

test('uses the custom reason callback when the signal aborts mid-flight', async () => {
  const controller = new AbortController();
  const work = Promise.withResolvers<string>();
  const pending = untilAborted(work.promise, controller.signal, () => 'custom reason');

  controller.abort(new Error('signal reason'));

  await expect(pending).rejects.toBe('custom reason');
  work.reject(new Error('the background read failed later'));
  await setImmediate();
});

test('returns a rejected promise when the custom reason callback throws on an aborted signal', async () => {
  const work = Promise.withResolvers<string>();
  const reason = new Error('reason callback failed');

  const result = untilAborted(work.promise, AbortSignal.abort(new Error('signal reason')), () => {
    throw reason;
  });

  await expect(result).rejects.toBe(reason);
  work.reject(new Error('the background read failed later'));
  await setImmediate();
});

test('does not call the custom reason callback when work settles first', async () => {
  const controller = new AbortController();
  const reason = jest.fn(() => 'custom reason');

  await expect(untilAborted(Promise.resolve('done'), controller.signal, reason)).resolves.toBe(
    'done'
  );
  controller.abort();
  expect(reason).not.toHaveBeenCalled();
});

test('does not call the custom reason callback when work was already settled before a synchronous abort', async () => {
  const controller = new AbortController();
  const reason = jest.fn(() => 'custom reason');
  const pending = untilAborted(Promise.resolve('done'), controller.signal, reason);

  controller.abort();

  await expect(pending).resolves.toBe('done');
  expect(reason).not.toHaveBeenCalled();
});
