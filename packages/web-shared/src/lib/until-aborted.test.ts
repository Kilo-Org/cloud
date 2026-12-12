import { setImmediate } from 'node:timers/promises';
import { untilAborted } from './until-aborted';

test('returns the existing abort reason and observes a later rejection from supplied work', async () => {
  const reason = new Error('caller already aborted');
  const work = Promise.withResolvers<string>();

  await expect(untilAborted(work.promise, AbortSignal.abort(reason))).rejects.toBe(reason);

  work.reject(new Error('the background read failed later'));
  await setImmediate();
});
