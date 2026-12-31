import assert from 'node:assert/strict';
import test from 'node:test';

import { isRuntimeLocalBundleService, processIdentity, runtimeLocalBundleEnv } from './cli';

function withIdentityPlatformAndPath<T>(platform: string, pathValue: string, run: () => T): T {
  const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  if (platformDescriptor === undefined) {
    throw new Error('process.platform descriptor is unavailable');
  }
  const originalPath = process.env.PATH;
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  process.env.PATH = pathValue;
  try {
    return run();
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    Object.defineProperty(process, 'platform', platformDescriptor);
  }
}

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

test('processIdentity rejects non-integer and non-positive pids', () => {
  for (const pid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(processIdentity(pid), undefined);
  }
});

test('processIdentity uses /proc starttime on Linux and never falls back to ps', () => {
  assert.equal(
    withIdentityPlatformAndPath('darwin', '', () => processIdentity(process.pid)),
    undefined
  );
  if (process.platform !== 'linux') return;
  assert.match(processIdentity(process.pid) ?? '', /^proc:\d+$/);
  assert.match(
    withIdentityPlatformAndPath('linux', '', () => processIdentity(process.pid)) ?? '',
    /^proc:\d+$/
  );
  assert.equal(processIdentity(9_999_999), undefined);
});

test('isRuntimeLocalBundleService covers both Cloud Agent Worker variants', () => {
  assert.equal(isRuntimeLocalBundleService('cloud-agent-next'), true);
  assert.equal(isRuntimeLocalBundleService('cloud-agent-next-http'), true);
  assert.equal(isRuntimeLocalBundleService('nextjs'), false);
});
