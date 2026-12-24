import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  assertDoCapability,
  doCapabilityArgs,
  signQueueMessage,
  verifyQueueMessage,
} from './do-capability.js';

const env = { CLOUD_AGENT_DO_CAPABILITY_KEY: 'a'.repeat(32) };
const rotated = {
  CLOUD_AGENT_DO_CAPABILITY_KEY: 'b'.repeat(32),
  CLOUD_AGENT_DO_CAPABILITY_KEY_PREVIOUS: 'a'.repeat(32),
};
const REFUSED = 'Durable Object capability refused';

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-10-13T19:00:00Z'));
});

afterEach(() => {
  vi.useRealTimers();
});

describe('Durable Object capabilities', () => {
  it('verifies only for the class, method and object it was signed for', async () => {
    const [capability] = await doCapabilityArgs(env, 'SandboxControl', 'answer', 'sandbox-1');
    expect(capability).toBeDefined();

    await expect(
      assertDoCapability(env, 'SandboxControl', 'answer', 'sandbox-1', capability)
    ).resolves.toBeUndefined();
    await expect(
      assertDoCapability(env, 'SandboxControl', 'answer', 'sandbox-2', capability)
    ).rejects.toThrow(REFUSED);
    await expect(
      assertDoCapability(env, 'SandboxControl', 'release', 'sandbox-1', capability)
    ).rejects.toThrow(REFUSED);
    await expect(
      assertDoCapability(env, 'AwsStackProxy', 'answer', 'sandbox-1', capability)
    ).rejects.toThrow(REFUSED);
  });

  it('refuses an old, foreign or malformed capability', async () => {
    const [capability] = await doCapabilityArgs(env, 'AwsStackProxy', 'grant', 'stack');
    const [foreign] = await doCapabilityArgs(
      { CLOUD_AGENT_DO_CAPABILITY_KEY: 'c'.repeat(32) },
      'AwsStackProxy',
      'grant',
      'stack'
    );
    for (const presented of [foreign, '', 'v1.short', 7, null]) {
      await expect(
        assertDoCapability(env, 'AwsStackProxy', 'grant', 'stack', presented)
      ).rejects.toThrow(REFUSED);
    }

    vi.advanceTimersByTime(60_000);
    await expect(
      assertDoCapability(env, 'AwsStackProxy', 'grant', 'stack', capability)
    ).rejects.toThrow(REFUSED);
  });

  it('keeps a call signed under the previous key working during a rotation', async () => {
    const args = ['AwsStackProxy', 'revoke', 'stack'] as const;
    const [before] = await doCapabilityArgs(env, ...args);
    const [after] = await doCapabilityArgs(rotated, ...args);

    await expect(assertDoCapability(rotated, ...args, before)).resolves.toBeUndefined();
    await expect(assertDoCapability(rotated, ...args, after)).resolves.toBeUndefined();
    await expect(assertDoCapability(env, ...args, after)).rejects.toThrow(REFUSED);
  });

  it('accepts callers without a capability, and signs nothing without a usable key', async () => {
    await expect(
      assertDoCapability(env, 'SandboxControl', 'answer', 'sandbox-1', undefined)
    ).resolves.toBeUndefined();
    for (const unkeyed of [{}, { CLOUD_AGENT_DO_CAPABILITY_KEY: 'too-short' }]) {
      await expect(
        doCapabilityArgs(unkeyed, 'SandboxControl', 'answer', 'sandbox-1')
      ).resolves.toEqual([]);
    }
  });
});

describe('queue message provenance', () => {
  it('survives queue serialization and refuses changed content or another queue', async () => {
    const message = {
      target: { url: 'https://callback.test/' },
      note: undefined,
      attempts: [1, 2],
    };
    const provenance = await signQueueMessage(env, 'callback', message);
    const received: unknown = JSON.parse(JSON.stringify(message));

    await expect(verifyQueueMessage(env, 'callback', received, provenance)).resolves.toBe(
      'verified'
    );
    await expect(
      verifyQueueMessage(env, 'callback', { ...message, attempts: [1] }, provenance)
    ).resolves.toBe('refused');
    await expect(verifyQueueMessage(env, 'report', received, provenance)).resolves.toBe('refused');
    await expect(verifyQueueMessage(env, 'callback', received, undefined)).resolves.toBe(
      'unproven'
    );
  });
});
