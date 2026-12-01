import { afterEach, expect, it, vi } from 'vitest';
import { withDORetry } from '../src/do-retry';
import { getRegistryDOStub } from '../src/dos/RegistryDO';
import { getSignerDOStub } from '../src/dos/SignerDO';
import { getStreamDOStub } from '../src/dos/StreamDO';
import { getVerifierCoordinatorStub, getVerifierDOStub } from '../src/dos/VerifierDO';
import { captureLogs, env, uniqueStream } from './helpers';

afterEach(() => {
  vi.restoreAllMocks();
});

it('stub helpers name the same objects as the idFromName routing they replaced', () => {
  const stream = uniqueStream('stub-identity');
  expect(getRegistryDOStub(env).id.equals(env.AUDIT_REGISTRY.idFromName('registry'))).toBe(true);
  expect(getSignerDOStub(env).id.equals(env.AUDIT_SIGNER.idFromName('checkpoint-signer'))).toBe(
    true
  );
  expect(getStreamDOStub(env, stream).id.equals(env.AUDIT_STREAM.idFromName(stream))).toBe(true);
  expect(
    getVerifierDOStub(env, stream).id.equals(env.AUDIT_VERIFIER.idFromName(`holes:${stream}`))
  ).toBe(true);
  expect(getVerifierCoordinatorStub(env).id.equals(env.AUDIT_VERIFIER.idFromName('verifier'))).toBe(
    true
  );
});

it('coordinator helper reaches the stored sweep cursor of the existing coordinator object', async () => {
  const legacy = env.AUDIT_VERIFIER.get(env.AUDIT_VERIFIER.idFromName('verifier'));
  try {
    await getVerifierCoordinatorStub(env).writeSweepCursor('cursor-1');
    expect(await legacy.readSweepCursor()).toBe('cursor-1');
  } finally {
    await getVerifierCoordinatorStub(env).writeSweepCursor(undefined);
  }
});

it('retry adapter retries a retryable failure on a fresh stub and logs one structured line', async () => {
  const logs = captureLogs();
  let stubs = 0;
  const result = await withDORetry(
    () => ({ attempt: (stubs += 1) }),
    async stub => {
      if (stub.attempt === 1) {
        throw Object.assign(new Error('object reset'), { retryable: true });
      }
      return stub.attempt;
    },
    'testOperation'
  );
  expect(result).toBe(2);
  expect(stubs).toBe(2);
  expect(logs.events()).toContain('audit_relay.do_retry');
});

it('retry adapter does not retry an overloaded failure', async () => {
  captureLogs();
  let calls = 0;
  await expect(
    withDORetry(
      () => ({}),
      async () => {
        calls += 1;
        throw Object.assign(new Error('overloaded'), { retryable: true, overloaded: true });
      },
      'testOperation'
    )
  ).rejects.toThrow('overloaded');
  expect(calls).toBe(1);
});
