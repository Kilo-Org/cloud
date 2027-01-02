import { runInDurableObject } from 'cloudflare:test';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { expect, it } from 'vitest';
import { readWorkspaceSnapshotAllocation } from '../../src/control-plane/sandbox/workspace-snapshot.js';
import { waitFor } from './wait-for.js';
import { alarmAt, seedAllocation } from './helpers/sandbox-control.js';
import { adoptedStub, prepareSpec, prepareToReady } from './sandbox-v1-workspace.helpers.js';

describe('sandbox v1 lifecycle terminal close', () => {
  it.each(['explicit', 'idle'] as const)(
    'ends open terminals before a %s stop captures the durable disk',
    async kind => {
      const idleTimeoutMs = 1_800_000;
      const { stub, provider } = await adoptedStub({ idleTimeoutMs });
      const actions: string[] = [];
      Object.assign(provider.adapter, {
        workspaceSnapshots: {
          provider: 'cloudflare-containers',
          compatibleBase: async () => ({ currentBaseImage: 'image-test' }),
          capture: async () => {
            actions.push('capture');
            return {
              status: 'stored',
              snapshotId: 'fixture-terminal-snapshot',
              capturedAt: Date.now(),
              baseImage: 'image-test',
              durationMs: 1,
            };
          },
        },
        stop: async () => {
          actions.push('stop');
          return 'terminal';
        },
      });
      const { wrapper } = await prepareToReady(
        stub,
        provider,
        'wr_terminal_stop',
        true,
        prepareSpec,
        undefined,
        { sandboxTerminals: true }
      );
      // An open terminal with no input or output: the wrapper fences capture but is not active.
      wrapper.send({ type: 'heartbeat', active: false, degraded: false, workspaceBusy: true });
      await waitFor(async () =>
        runInDurableObject(stub, (_instance, state) => {
          const disk = readWorkspaceSnapshotAllocation(drizzle(state.storage, { logger: false }));
          expect(disk).toMatchObject({ prepared: true });
          expect(disk?.idleConnectionId).toBeUndefined();
        })
      );
      const ignored = ['heartbeat_ack', 'sandbox.process.credit'] as const;
      let explicit: Promise<{ stopRequested: boolean }> | undefined;
      if (kind === 'explicit') {
        explicit = stub.stopWorkspaceSandbox();
      } else {
        const idle = await stub.getAllocationState();
        await runInDurableObject(stub, (_instance, ctx) => {
          seedAllocation(ctx, { ...idle, lastActivityAt: Date.now() - idleTimeoutMs - 5000 });
        });
        await alarmAt(stub);
      }
      const close = await wrapper.nextSkipping(ignored);
      expect(close).toMatchObject({ type: 'sandbox.terminal.close_all' });
      expect(actions).toEqual([]);
      if (close?.type !== 'sandbox.terminal.close_all') throw new Error('expected close_all');
      wrapper.send({ type: 'sandbox.result', requestId: close.requestId, ok: true, result: {} });
      wrapper.heartbeat(false, false, []);
      await waitFor(() => expect(actions).toEqual(['capture', 'stop']));
      if (explicit !== undefined) {
        await expect(explicit).resolves.toMatchObject({ stopRequested: true });
      }
      await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('stopped'));
      wrapper.close();
    }
  );
});
