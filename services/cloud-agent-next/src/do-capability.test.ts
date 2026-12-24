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
  it('verifies only for the class, method and object it was signed for', () => {
    const [capability] = doCapabilityArgs(env, 'SandboxControl', 'answer', 'sandbox-1');
    expect(capability).toBeDefined();

    expect(() =>
      assertDoCapability(env, 'SandboxControl', 'answer', 'sandbox-1', capability)
    ).not.toThrow();
    expect(() =>
      assertDoCapability(env, 'SandboxControl', 'answer', 'sandbox-2', capability)
    ).toThrow(REFUSED);
    expect(() =>
      assertDoCapability(env, 'SandboxControl', 'release', 'sandbox-1', capability)
    ).toThrow(REFUSED);
    expect(() =>
      assertDoCapability(env, 'AwsStackProxy', 'answer', 'sandbox-1', capability)
    ).toThrow(REFUSED);
  });

  it('refuses an old, foreign or malformed capability', () => {
    const [capability] = doCapabilityArgs(env, 'AwsStackProxy', 'grant', 'stack');
    const [foreign] = doCapabilityArgs(
      { CLOUD_AGENT_DO_CAPABILITY_KEY: 'c'.repeat(32) },
      'AwsStackProxy',
      'grant',
      'stack'
    );
    for (const presented of [foreign, '', 'v1.short', 7, null]) {
      expect(() => assertDoCapability(env, 'AwsStackProxy', 'grant', 'stack', presented)).toThrow(
        REFUSED
      );
    }

    vi.advanceTimersByTime(60_000);
    expect(() => assertDoCapability(env, 'AwsStackProxy', 'grant', 'stack', capability)).toThrow(
      REFUSED
    );
  });

  it('keeps a call signed under the previous key working during a rotation', () => {
    const args = ['AwsStackProxy', 'revoke', 'stack'] as const;
    const [before] = doCapabilityArgs(env, ...args);
    const [after] = doCapabilityArgs(rotated, ...args);

    expect(() => assertDoCapability(rotated, ...args, before)).not.toThrow();
    expect(() => assertDoCapability(rotated, ...args, after)).not.toThrow();
    expect(() => assertDoCapability(env, ...args, after)).toThrow(REFUSED);
  });

  it('accepts callers without a capability, and signs nothing without a usable key', () => {
    expect(() =>
      assertDoCapability(env, 'SandboxControl', 'answer', 'sandbox-1', undefined)
    ).not.toThrow();
    for (const unkeyed of [{}, { CLOUD_AGENT_DO_CAPABILITY_KEY: 'too-short' }]) {
      expect(doCapabilityArgs(unkeyed, 'SandboxControl', 'answer', 'sandbox-1')).toEqual([]);
    }
  });
});

describe('queue message provenance', () => {
  it('survives queue serialization and refuses changed content or another queue', () => {
    const message = {
      target: { url: 'https://callback.test/' },
      note: undefined,
      attempts: [1, 2],
    };
    const provenance = signQueueMessage(env, 'callback', message);
    const received: unknown = JSON.parse(JSON.stringify(message));

    expect(verifyQueueMessage(env, 'callback', received, provenance)).toBe('verified');
    expect(verifyQueueMessage(env, 'callback', { ...message, attempts: [1] }, provenance)).toBe(
      'refused'
    );
    expect(verifyQueueMessage(env, 'report', received, provenance)).toBe('refused');
    expect(verifyQueueMessage(env, 'callback', received, undefined)).toBe('unproven');
  });
});
