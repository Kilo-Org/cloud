import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { SandboxSessionV2 } from '../../src/control-plane/session/session-do.js';
import {
  lastUtsCheckedAt,
  makeUtsRecheckDue,
  openUtsStream,
  readerReads,
} from './helpers/uts-session-stream.js';
import { waitFor } from './wait-for.js';

// This file holds the one stream case so its verifier starts cold: the assertion below is that the
// Session Durable Object's own feed binding is read during the alarm, which a verifier warmed by an
// earlier test would hide.
type SessionNamespace = DurableObjectNamespace<SandboxSessionV2>;
const probes = env as typeof env & { SENTRY_SESSION_STREAM_PROBE: SessionNamespace };

describe('UTS socket recheck over a cold stream verifier', () => {
  it('keeps an open stream through a due revocation recheck', async () => {
    const { stub, socket, closed } = await openUtsStream(probes.SENTRY_SESSION_STREAM_PROBE);
    try {
      await makeUtsRecheckDue(stub);
      const before = await lastUtsCheckedAt(stub);
      const readsBefore = await readerReads();
      await runInDurableObject(stub, instance => instance.alarm());
      // The alarm's recheck read the feed through the Session Durable Object's own binding: a
      // wrapped binding would refuse it as malformed auth and count no admitted read.
      const readsAfter = await readerReads();
      expect(readsAfter.bootstrap + readsAfter.head).toBeGreaterThan(
        readsBefore.bootstrap + readsBefore.head
      );
      await waitFor(async () => expect(await lastUtsCheckedAt(stub)).toBeGreaterThan(before));
      expect(closed).toEqual([]);
      expect(socket.readyState).toBe(WebSocket.OPEN);
    } finally {
      socket.close();
    }
  });
});
