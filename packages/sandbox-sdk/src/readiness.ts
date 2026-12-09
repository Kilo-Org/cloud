import { routes } from './endpoints.js';
import {
  SandboxError,
  isWakeRefusal,
  validateInput,
  type Operation,
  type Transport,
} from './transport.js';
import { input, sandboxScopes, wire, type SandboxInfo, type StartSandboxInput } from './types.js';

export function sandboxReadiness(
  transport: Transport,
  sandboxId: string,
  updateInfo?: (info: SandboxInfo) => void
) {
  const params = { sandboxId };

  async function refresh(op: Operation, scope?: typeof sandboxScopes.use) {
    const info = await transport.json(op, routes.sandbox, wire.sandbox, { params, scope });
    updateInfo?.(info);
    return info;
  }

  function start(op: Operation, body: StartSandboxInput) {
    const json = body.freshDisk === undefined ? undefined : validateInput(input.start, body);
    return transport.json(op, routes.start, wire.lifecycle, {
      params,
      json,
      acceptsDeferred: true,
    });
  }

  async function wait(
    op: Operation,
    interval: number,
    mode: 'wake-if-stopped' | 'already-starting'
  ) {
    let wakeIssued = mode === 'already-starting';
    for (;;) {
      const info = await refresh(op, sandboxScopes.use);
      if (info.status === 'running' && info.deletionState === 'active') return info;
      if (
        info.deletionState !== 'active' ||
        ['failed', 'deleted', 'unreachable'].includes(info.status)
      ) {
        throw new SandboxError(
          'The sandbox cannot become ready.',
          'Unavailable',
          'sandbox_not_ready',
          null,
          false,
          {
            status: info.status,
            deletionState: info.deletionState,
          }
        );
      }
      if (info.status === 'stopped') {
        if (wakeIssued) {
          throw new SandboxError(
            'The sandbox stopped before it became ready.',
            'Unavailable',
            'sandbox_not_ready'
          );
        }
        await start(op, {});
        wakeIssued = true;
      }
      await op.sleep(interval);
    }
  }

  async function onReady<T>(op: Operation, action: () => Promise<T>): Promise<T> {
    let retried = false;
    for (;;) {
      try {
        return await action();
      } catch (error) {
        if (!(error instanceof SandboxError) || !isWakeRefusal(error)) throw error;
        const starting = error.code === 'sandbox_starting';
        const interval = Math.max(250, error.retryAfterMs ?? 1_000);
        if (starting || retried) await op.sleep(interval);
        await wait(op, interval, starting ? 'already-starting' : 'wake-if-stopped');
        retried = true;
      }
    }
  }

  return { refresh, start, wait, onReady };
}
