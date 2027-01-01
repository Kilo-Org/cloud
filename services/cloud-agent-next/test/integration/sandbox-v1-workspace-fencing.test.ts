import { runInDurableObject } from 'cloudflare:test';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { recordSandboxProcessStart } from '../../src/control-plane/sandbox/sandbox-processes.js';
import { sandboxProcesses as sandboxProcessesTable } from '../../src/control-plane/sandbox/sqlite-schema.js';
import { waitFor } from './wait-for.js';
import {
  adoptedStub,
  connect,
  prepareSpec,
  prepareToReady,
} from './sandbox-v1-workspace.helpers.js';

describe('sandbox v1 process and prepare fencing', () => {
  it.each(['capacity', 'not_ready'] as const)(
    'checks %s before admitting a retry with an expired process key',
    async code => {
      const { stub, provider } = await adoptedStub();
      await stub.prepareWorkspaceSandbox({ spec: prepareSpec });
      const { wrapper, allocationId } = await connect(provider);
      await wrapper.hello({ wrapperId: 'wr_retry', allocationId, sandboxV1: true });
      const prepare = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
      if (prepare?.type !== 'sandbox.prepare') throw new Error('expected sandbox.prepare');
      const starts: string[] = [];
      wrapper.onFrame(frame => {
        if (frame.type !== 'sandbox.process.start') return;
        starts.push(frame.processId);
        wrapper.send({
          type: 'sandbox.result',
          requestId: frame.requestId,
          ok: true,
          result: { processId: frame.processId },
        });
      });
      try {
        if (code === 'capacity') {
          wrapper.send({
            type: 'sandbox.result',
            requestId: prepare.requestId,
            ok: true,
            result: { outcome: 'blank', setupExecuted: false },
          });
          await waitFor(async () =>
            expect((await stub.getWorkspaceSandboxStatus()).workspace?.desiredState).toBe('ready')
          );
          wrapper.heartbeat(
            false,
            false,
            Array.from({ length: 64 }, (_, index) => ({
              processId: `p-live-${index}`,
              status: 'running' as const,
            }))
          );
          await waitFor(async () => expect(await stub.getWorkspaceProcesses()).toHaveLength(64));
        } else {
          expect((await stub.getWorkspaceSandboxStatus()).workspace?.desiredState).toBe(
            'preparing'
          );
        }

        await runInDurableObject(stub, async (_instance, state) => {
          const db = drizzle(state.storage, { logger: false });
          for (const [name, ageHours] of [
            ['recent', 1],
            ['expired', 25],
          ] as const) {
            const pid = `p-${name}`;
            const endedAt = Date.now() - ageHours * 60 * 60_000;
            recordSandboxProcessStart(db, {
              pid,
              argv: ['true'],
              cwd: null,
              allocationGeneration: allocationId,
              idempotencyKey: `key-${name}`,
              requestSha256: `sha-${name}`,
              startedAt: endedAt,
            });
            db.update(sandboxProcessesTable)
              .set({ status: 'exited', ended_at: endedAt })
              .where(eq(sandboxProcessesTable.pid, pid))
              .run();
          }
        });

        expect((await stub.getWorkspaceProcesses()).map(row => row.pid)).toContain('p-expired');

        const retry = { processId: 'p-retry', argv: ['true'], timeoutMs: 1_000 };
        await expect(
          stub.startWorkspaceProcess({
            ...retry,
            idempotencyKey: 'key-expired',
            requestSha256: 'sha-expired',
          })
        ).resolves.toMatchObject({ ok: false, error: { code } });
        await expect(
          stub.startWorkspaceProcess({
            ...retry,
            idempotencyKey: 'key-recent',
            requestSha256: 'sha-recent',
          })
        ).resolves.toEqual({ ok: true, processId: 'p-recent', replayed: true });
        expect(starts).toEqual([]);
        const rows = await stub.getWorkspaceProcesses();
        expect(rows).toHaveLength(code === 'capacity' ? 65 : 1);
        expect(rows.map(row => row.pid)).not.toContain('p-retry');
        expect(rows.map(row => row.pid)).not.toContain('p-expired');
      } finally {
        wrapper.close();
      }
    }
  );

  it('does not replay a failed start as a success', async () => {
    const { stub, provider } = await adoptedStub();
    const { wrapper } = await prepareToReady(stub, provider);
    const failed = stub.startWorkspaceProcess({
      processId: 'p-start-fail',
      argv: ['false'],
      timeoutMs: 5_000,
      idempotencyKey: 'key-start-fail',
      requestSha256: 'sha-start-fail',
    });
    const start = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    if (start?.type !== 'sandbox.process.start') throw new Error('expected start');
    wrapper.send({
      type: 'sandbox.result',
      requestId: start.requestId,
      ok: false,
      error: { code: 'unavailable', message: 'The process could not start', retryable: true },
    });
    await expect(failed).resolves.toMatchObject({ ok: false });
    expect(await stub.getWorkspaceProcesses()).toEqual([]);

    const retried = stub.startWorkspaceProcess({
      processId: 'p-start-fail',
      argv: ['false'],
      timeoutMs: 5_000,
      idempotencyKey: 'key-start-fail',
      requestSha256: 'sha-start-fail',
    });
    const again = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    expect(again?.type).toBe('sandbox.process.start');
    if (again?.type !== 'sandbox.process.start') throw new Error('expected retried start');
    wrapper.send({
      type: 'sandbox.result',
      requestId: again.requestId,
      ok: true,
      result: { processId: 'p-start-fail' },
    });
    await expect(retried).resolves.toMatchObject({ ok: true, replayed: false });
  });

  it('refuses a process ID reused for a different request', async () => {
    const { stub, provider } = await adoptedStub();
    const { wrapper } = await prepareToReady(stub, provider);
    const input = {
      processId: 'p-reused-id',
      argv: ['sleep', '30'],
      timeoutMs: 60_000,
      requestSha256: 'sha-original',
    };
    const starting = stub.startWorkspaceProcess(input);
    const start = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    if (start?.type !== 'sandbox.process.start') throw new Error('expected start');
    wrapper.send({
      type: 'sandbox.result',
      requestId: start.requestId,
      ok: true,
      result: { processId: input.processId },
    });
    await expect(starting).resolves.toMatchObject({ ok: true, replayed: false });
    await expect(stub.startWorkspaceProcess(input)).resolves.toMatchObject({
      ok: true,
      replayed: true,
    });
    await expect(
      stub.startWorkspaceProcess({ ...input, argv: ['true'], requestSha256: 'sha-different' })
    ).resolves.toMatchObject({ ok: false, error: { code: 'idempotency_conflict' } });
    expect(await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit'], 75)).toBeNull();
    wrapper.close();
  });

  it('keeps an uncertain start and confirms it through reconnect inventory', async () => {
    const { stub, provider } = await adoptedStub();
    const { wrapper, allocationId } = await prepareToReady(stub, provider);
    const input = {
      processId: 'p-lost-start-ack',
      argv: ['sleep', '30'],
      timeoutMs: 60_000,
      idempotencyKey: 'key-lost-start-ack',
      requestSha256: 'sha-lost-start-ack',
    };
    const start = stub.startWorkspaceProcess(input);
    expect(await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit'])).toMatchObject({
      type: 'sandbox.process.start',
      processId: input.processId,
    });

    const unavailable = { ok: false, error: { code: 'unavailable' } };
    await expect(stub.startWorkspaceProcess(input)).resolves.toMatchObject(unavailable);
    wrapper.close();
    await expect(start).resolves.toMatchObject(unavailable);
    await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('disconnected'));
    await expect(stub.startWorkspaceProcess(input)).resolves.toMatchObject(unavailable);
    expect(await stub.getWorkspaceProcesses()).toMatchObject([
      { pid: input.processId, status: 'starting', idempotencyKey: input.idempotencyKey },
    ]);

    const { wrapper: resumed } = await connect(provider);
    await resumed.hello({
      wrapperId: 'wr_reconnected',
      allocationId,
      sandboxV1: true,
      processes: [{ processId: input.processId, status: 'running' }],
    });
    await waitFor(async () =>
      expect(await stub.getWorkspaceProcesses()).toMatchObject([
        { pid: input.processId, status: 'running', idempotencyKey: input.idempotencyKey },
      ])
    );
    await expect(
      stub.startWorkspaceProcess({ ...input, processId: 'p-same-key' })
    ).resolves.toEqual({ ok: true, processId: input.processId, replayed: true });
    expect(await resumed.nextSkipping(['heartbeat_ack', 'sandbox.process.credit'], 75)).toBeNull();
    resumed.close();
  });

  it('returns the wrapper terminal result for exec', async () => {
    const { stub, provider } = await adoptedStub();
    const { wrapper } = await prepareToReady(stub, provider);
    const exec = stub.execWorkspaceCommand({
      processId: 'p-timeout',
      argv: ['sleep', '30'],
      timeoutMs: 1_000,
    });
    const start = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    if (start?.type !== 'sandbox.process.start') throw new Error('expected start');
    wrapper.send({
      type: 'sandbox.result',
      requestId: start.requestId,
      ok: true,
      result: { processId: 'p-timeout' },
    });
    wrapper.send({
      type: 'sandbox.process.exit',
      processId: 'p-timeout',
      timedOut: true,
      signal: 'SIGTERM',
    });
    await expect(exec).resolves.toMatchObject({
      ok: true,
      exitCode: null,
      signal: 'SIGTERM',
      timedOut: true,
    });
  });

  it('does not complete a preparation after the workspace stopped', async () => {
    const { stub, provider } = await adoptedStub();
    await stub.prepareWorkspaceSandbox({ spec: prepareSpec });
    const { wrapper, allocationId } = await connect(provider);
    await wrapper.hello({ wrapperId: 'wr_fence', allocationId, sandboxV1: true });
    const prepare = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    if (prepare?.type !== 'sandbox.prepare') throw new Error('expected prepare');

    const stopped = await stub.stopWorkspaceSandbox();
    expect(stopped.stopRequested).toBe(true);
    // A late reply from the superseded attempt must not resurrect the record.
    wrapper.send({
      type: 'sandbox.result',
      requestId: prepare.requestId,
      ok: true,
      result: { outcome: 'blank', setupExecuted: false },
    });
    await new Promise(resolve => setTimeout(resolve, 200));
    const status = await stub.getWorkspaceSandboxStatus();
    expect(status.workspace?.desiredState).not.toBe('ready');
    expect(status.workspace?.readyGeneration).toBeNull();
  });
});
