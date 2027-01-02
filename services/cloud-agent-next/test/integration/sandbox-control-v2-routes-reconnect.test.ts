import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { CONTROL_PLANE_PROTOCOL_VERSION } from '../../src/shared/control-plane-protocol.js';
import { SANDBOX_NOTIFICATION_LIMITS } from '../../src/control-plane/sandbox/notifications.js';

import { logger } from '../../src/logger.js';

import { FakeWrapper } from './helpers/fake-wrapper.js';

import { waitFor } from './wait-for.js';

import {
  SANDBOX_ID,
  SESSION,
  TIMERS,
  connectAndHello,
  createFakeProvider,
  framesHandled,
  notificationLosses,
  prepareInput,
  readState,
  releaseGate,
  runAlarm,
  setAllocationField,
  setup,
} from './helpers/sandbox-control-v2-routes-helpers.js';
import { registerSandboxControlV2RoutesCleanup } from './helpers/sandbox-control-v2-routes-helpers.js';

registerSandboxControlV2RoutesCleanup();

describe('SandboxControlV2 routes and forwarding', () => {
  it('bounds flood retention while heartbeat, reconnect, alarm and physical stop bypass a held peer', async () => {
    const floodBatches = 20;
    // Each flood batch's text starts with its index, so the peer can tell which ones it got.
    const chunk = (index: number) => `${index}:`.padEnd(500_000, 'x');
    const provider = createFakeProvider();
    const { stub, peer } = await setup(provider);
    await stub.prepare(prepareInput(SESSION));
    const { wrapper, credential, allocationId } = await connectAndHello(provider);
    await wrapper.next();
    wrapper.send({ type: 'session.ready', sessionId: SESSION });
    await waitFor(() =>
      expect(peer.routeUpdatesFor(SESSION)).toContainEqual(
        expect.objectContaining({ state: 'ready' })
      )
    );
    let release: (() => void) | undefined;
    let entered = false;
    // The flood batches the peer received after the held first batch, and their text.
    const delivered: number[] = [];
    let deliveredText = 0;
    await runInDurableObject(stub, instance => {
      instance.sessionPeerFor = (_owner, sessionId) => ({
        ...peer.forSession(sessionId),
        onEvents: async notification => {
          if (!entered) {
            entered = true;
            await new Promise<void>(resolve => {
              release = resolve;
            });
            return;
          }
          for (const event of notification.events) {
            const text = typeof event.properties.text === 'string' ? event.properties.text : '';
            if (text === 'held') continue;
            delivered.push(Number(text.slice(0, text.indexOf(':'))));
            deliveredText += text.length;
          }
        },
      });
    });
    const fields = vi.spyOn(logger, 'withFields');
    wrapper.send({
      type: 'session.events',
      sessionId: SESSION,
      events: [{ type: 'text', properties: { text: 'held' } }],
    });
    await waitFor(() => expect(entered).toBe(true));
    // A flood larger than the retained-bytes bound queues behind the held batch.
    for (let index = 0; index < floodBatches; index++) {
      wrapper.send({
        type: 'session.events',
        sessionId: SESSION,
        events: [{ type: 'text', properties: { text: chunk(index) } }],
      });
    }
    const before = await readState(stub);
    wrapper.heartbeat(true);
    // The heartbeat is ordered after twenty 500 KB flood frames, so give the
    // runtime the standard poll budget to parse and handle them first. A
    // heartbeat blocked behind the held peer still never lands until release.
    await waitFor(async () =>
      expect((await readState(stub)).lastFrameAt).toBeGreaterThan(before.lastFrameAt ?? 0)
    );
    const reconnect = await FakeWrapper.connect({ sandboxId: SANDBOX_ID, credential });
    expect(await reconnect.hello({ wrapperId: 'wr_1', allocationId })).toEqual({
      type: 'welcome',
      protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION,
    });
    expect((await readState(stub)).kind).toBe('connected');
    await setAllocationField(stub, { last_activity_at: Date.now() - TIMERS.idleMs - 1 });
    await runAlarm(stub);
    await waitFor(() => expect(provider.stopCalls).toHaveLength(1), { timeout: 500 });
    expect((await readState(stub)).kind).toBe('stopped');
    await releaseGate(stub, () => release?.());
    // The bound dropped the oldest flood batches and kept the newest, which reach the peer once
    // it answers: every batch is delivered or counted lost, and the peer never got more than the
    // bound retains. The cap on retained entries is in notifications.test.ts, since a flood that
    // reaches it would need over a thousand frames.
    const capacityLost = () =>
      notificationLosses(fields)
        .filter(loss => loss.cause === 'capacity')
        .reduce((sum, loss) => sum + Number(loss.eventCount), 0);
    await waitFor(() => expect(delivered.length + capacityLost()).toBe(floodBatches), {
      timeout: 5_000,
    });
    expect(capacityLost()).toBeGreaterThan(0);
    expect(delivered.length).toBeGreaterThan(0);
    expect(delivered).toEqual(
      Array.from({ length: delivered.length }, (_, index) => capacityLost() + index)
    );
    expect(deliveredText).toBeLessThanOrEqual(SANDBOX_NOTIFICATION_LIMITS.bytes);
    wrapper.close();
    reconnect.close();
  });

  it('keeps surviving events before outcome and delivers a transcript batch after its deadline', async () => {
    const provider = createFakeProvider();
    const { stub, peer } = await setup(provider);
    await stub.prepare(prepareInput(SESSION));
    const { wrapper } = await connectAndHello(provider);
    await wrapper.next();
    const held = Promise.withResolvers<void>();
    const lostResponse = Promise.withResolvers<void>();
    let heldEntered = false;
    const retryAttempts: Array<{ delivery: { id: string; expiresAt: number }; startedAt: number }> =
      [];
    await runInDurableObject(stub, instance => {
      instance.sessionPeerFor = (_owner, sessionId) => {
        const target = peer.forSession(sessionId);
        return {
          ...target,
          onEvents: async notification => {
            if (notification.events.some(event => event.properties.text === 'held')) {
              heldEntered = true;
              await held.promise;
            }
            if (notification.events.some(event => event.properties.text === 'retry')) {
              if (!notification.delivery) throw new Error('Missing transcript delivery');
              retryAttempts.push({ delivery: notification.delivery, startedAt: Date.now() });
              if (retryAttempts.length === 1) return lostResponse.promise;
            }
            await target.onEvents(notification);
          },
        };
      };
    });
    wrapper.send({
      type: 'session.events',
      sessionId: SESSION,
      events: [{ type: 'text', properties: { text: 'held' } }],
    });
    await waitFor(() => expect(heldEntered).toBe(true));
    wrapper.send({
      type: 'session.events',
      sessionId: SESSION,
      events: [{ type: 'text', properties: { text: 'a' } }],
    });
    wrapper.send({
      type: 'session.events',
      sessionId: SESSION,
      events: [{ type: 'text', properties: { text: 'b' } }],
    });
    wrapper.send({
      type: 'session.outcome',
      sessionId: SESSION,
      status: 'completed',
      lastMessageId: 'msg-order',
    });
    // Both batches coalesce into one entry queued ahead of the outcome.
    await framesHandled(stub, wrapper);
    await releaseGate(stub, held.resolve);
    await waitFor(() => expect(peer.outcomes).toHaveLength(1));
    expect(
      peer.events.flatMap(entry => entry.notification.events.map(event => event.properties.text))
    ).toEqual(['held', 'a', 'b']);
    expect(peer.received.slice(-3).map(entry => entry.kind)).toEqual([
      'events',
      'events',
      'outcome',
    ]);

    wrapper.send({
      type: 'session.events',
      sessionId: SESSION,
      events: [{ type: 'text', properties: { text: 'retry' } }],
    });
    await waitFor(() =>
      expect(
        peer.events.flatMap(entry => entry.notification.events.map(event => event.properties.text))
      ).toEqual(['held', 'a', 'b', 'retry'])
    );
    await releaseGate(stub, lostResponse.resolve);
    wrapper.close();
    expect(retryAttempts).toHaveLength(2);
    const [first, retry] = retryAttempts;
    expect(first.delivery).toEqual({ id: expect.any(String), expiresAt: expect.any(Number) });
    expect(retry.delivery).toEqual(first.delivery);
    expect(first.startedAt).toBeLessThan(first.delivery.expiresAt);
    expect(retry.startedAt).toBeGreaterThanOrEqual(first.delivery.expiresAt);
  });

  it('accounts for wrapper events_dropped internally without forwarding a public marker', async () => {
    const provider = createFakeProvider();
    const { stub, peer } = await setup(provider);
    await stub.prepare(prepareInput(SESSION));
    const { wrapper } = await connectAndHello(provider);
    await wrapper.next();
    const before = peer.received.length;
    const fields = vi.spyOn(logger, 'withFields');
    wrapper.send({ type: 'events_dropped', dropped: 321 });
    // The loss is reported once the reporting budget has passed.
    await waitFor(
      () =>
        expect(notificationLosses(fields)).toContainEqual(
          expect.objectContaining({
            cause: 'wrapper',
            droppedCount: 321,
            eventCount: 0,
            attempts: 0,
            droppedBytes: 0,
            maxQueueAgeMs: 0,
          })
        ),
      { timeout: 5_000 }
    );
    expect(peer.received).toHaveLength(before);
    wrapper.close();
  });
});
