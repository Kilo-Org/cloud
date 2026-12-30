import assert from 'node:assert/strict';
import test from 'node:test';

import { isRuntimeLocalBundleService, runtimeLocalBundleEnv } from './cli';

test('runtimeLocalBundleEnv selects a bundle and clears it when unset', () => {
  assert.deepEqual(runtimeLocalBundleEnv('/tmp/runtime-bundle'), {
    selected: '/tmp/runtime-bundle',
    sessionEnv: { RUNTIME_LOCAL_BUNDLE: '/tmp/runtime-bundle' },
    restartEnv: { RUNTIME_LOCAL_BUNDLE: '/tmp/runtime-bundle' },
  });
  for (const value of [undefined, '']) {
    assert.deepEqual(runtimeLocalBundleEnv(value), {
      selected: undefined,
      sessionEnv: { RUNTIME_LOCAL_BUNDLE: undefined },
      restartEnv: { RUNTIME_LOCAL_BUNDLE: '' },
    });
  }
});

test('isRuntimeLocalBundleService covers both Cloud Agent Worker variants', () => {
  assert.equal(isRuntimeLocalBundleService('cloud-agent-next'), true);
  assert.equal(isRuntimeLocalBundleService('cloud-agent-next-http'), true);
  assert.equal(isRuntimeLocalBundleService('nextjs'), false);
});
