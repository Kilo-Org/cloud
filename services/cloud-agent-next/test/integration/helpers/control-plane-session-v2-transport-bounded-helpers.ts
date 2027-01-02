import { reset, runInDurableObject } from 'cloudflare:test';
import { afterEach, expect } from 'vitest';
import type { SandboxSessionV2 } from '../../../src/control-plane/session/session-do.js';
import type { FakeSandboxPeer } from './fake-sandbox-peer.js';
import {
  alarmAt,
  bounded,
  recover,
  storedRecovery,
} from './control-plane-transport-test-helpers.js';

export function registerBoundedTransportCleanup(): void {
  afterEach(async () => {
    await reset();
  });
}

export const unreachable = () =>
  Object.assign(new Error('Durable Object storage operation exceeded timeout'), {
    retryable: false,
  });

export async function captureQueues(stub: DurableObjectStub<SandboxSessionV2>) {
  const reports: unknown[] = [];
  const callbacks: unknown[] = [];
  await runInDurableObject(stub, instance => {
    instance.env.CLOUD_AGENT_REPORT_QUEUE = {
      send: async (report: unknown) => {
        reports.push(report);
      },
    } as never;
    instance.env.CALLBACK_QUEUE = {
      send: async (job: unknown) => {
        callbacks.push(job);
      },
    } as never;
  });
  return { reports, callbacks };
}

/** Runs one due recovery pass and checks the delay to the next one. */
export async function expectNextPass(
  stub: DurableObjectStub<SandboxSessionV2>,
  peer: FakeSandboxPeer,
  delayMs: number
) {
  const before = Date.now();
  const due = await bounded(recover(stub, peer));
  const after = Date.now();
  const next = await storedRecovery(stub);
  if (next === undefined) throw new Error('Expected the next recovery');
  expect(next.since).toBe(due.since);
  expect(next.dueAt).toBeGreaterThanOrEqual(before + delayMs);
  expect(next.dueAt).toBeLessThanOrEqual(after + delayMs);
  expect(await alarmAt(stub)).toBe(next.dueAt);
}
