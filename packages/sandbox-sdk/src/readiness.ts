import type { z } from 'zod';
import { routes } from './endpoints.js';
import { SandboxError, isWakeRefusal, type Operation, type Transport } from './transport.js';
import { sandboxScopes, wire, type SandboxInfo } from './types.js';

type WaitMode = 'wake-if-stopped' | 'already-starting';
type Lifecycle = z.output<typeof wire.lifecycle>;

type WaitWaiter = {
  op: Operation;
  interval: number;
  mode: WaitMode;
  updateInfo?: (info: SandboxInfo) => void;
  settled: boolean;
  resolve: (info: SandboxInfo) => void;
  reject: (reason: unknown) => void;
  abort: () => void;
};

type WaitFlight = {
  waiters: WaitWaiter[];
  interval: number;
  mayWake: boolean;
  wakeIssued: boolean;
  lastPollAt: number;
  interruptSleep?: () => void;
  finished: boolean;
  running: boolean;
};

type StartWaiter = {
  op: Operation;
  settled: boolean;
  resolve: (value: Lifecycle) => void;
  reject: (reason: unknown) => void;
  abort: () => void;
};

type StartFlight = {
  waiters: StartWaiter[];
  finished: boolean;
  running: boolean;
};

const waitFlights = new WeakMap<Transport, Map<string, WaitFlight>>();
const startFlights = new WeakMap<Transport, Map<string, StartFlight>>();

function deleteWaitFlight(
  transport: Transport,
  sandboxId: string,
  map: Map<string, WaitFlight>,
  flight: WaitFlight
) {
  if (map.get(sandboxId) !== flight) return;
  map.delete(sandboxId);
  if (map.size === 0) waitFlights.delete(transport);
}

function settleWaitFlight(
  transport: Transport,
  sandboxId: string,
  map: Map<string, WaitFlight>,
  flight: WaitFlight,
  settle: (waiter: WaitWaiter) => void
) {
  flight.finished = true;
  deleteWaitFlight(transport, sandboxId, map, flight);
  const waiters = flight.waiters;
  flight.waiters = [];
  for (const waiter of waiters) {
    if (waiter.settled) continue;
    waiter.settled = true;
    waiter.op.signal.removeEventListener('abort', waiter.abort);
    settle(waiter);
  }
}

function deleteStartFlight(
  transport: Transport,
  sandboxId: string,
  map: Map<string, StartFlight>,
  flight: StartFlight
) {
  if (map.get(sandboxId) !== flight) return;
  map.delete(sandboxId);
  if (map.size === 0) startFlights.delete(transport);
}

function settleStartFlight(
  transport: Transport,
  sandboxId: string,
  map: Map<string, StartFlight>,
  flight: StartFlight,
  settle: (waiter: StartWaiter) => void
) {
  flight.finished = true;
  deleteStartFlight(transport, sandboxId, map, flight);
  const waiters = flight.waiters;
  flight.waiters = [];
  for (const waiter of waiters) {
    if (waiter.settled) continue;
    waiter.settled = true;
    waiter.op.signal.removeEventListener('abort', waiter.abort);
    settle(waiter);
  }
}

function refreshWaitFlight(flight: WaitFlight) {
  let interval = Infinity;
  let mayWake = false;
  for (const waiter of flight.waiters) {
    if (waiter.interval < interval) interval = waiter.interval;
    if (waiter.mode === 'wake-if-stopped') mayWake = true;
  }
  const shortened = interval < flight.interval;
  if (interval !== Infinity) flight.interval = interval;
  flight.mayWake = mayWake;
  if (shortened) flight.interruptSleep?.();
}

function sleepUntil(flight: WaitFlight, op: Operation, ms: number): Promise<void> {
  if (op.signal.aborted) return Promise.reject(op.signal.reason);
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    let done = false;
    const finish = (failed: boolean, reason?: unknown) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      op.signal.removeEventListener('abort', onAbort);
      if (flight.interruptSleep === wake) flight.interruptSleep = undefined;
      if (failed) reject(reason);
      else resolve();
    };
    const wake = () => finish(false);
    const onAbort = () => finish(true, op.signal.reason);
    const timer = setTimeout(wake, Math.min(ms, 2_147_483_647));
    op.signal.addEventListener('abort', onAbort, { once: true });
    flight.interruptSleep = wake;
  });
}

function attachWaitWaiter(
  transport: Transport,
  sandboxId: string,
  map: Map<string, WaitFlight>,
  flight: WaitFlight,
  op: Operation,
  interval: number,
  mode: WaitMode,
  updateInfo?: (info: SandboxInfo) => void
): Promise<SandboxInfo> {
  let waiter!: WaitWaiter;
  const promise = new Promise<SandboxInfo>((resolve, reject) => {
    waiter = {
      op,
      interval,
      mode,
      updateInfo,
      settled: false,
      resolve,
      reject,
      abort: () => {},
    };
  });
  waiter.abort = () => {
    if (waiter.settled) return;
    waiter.settled = true;
    waiter.reject(op.signal.reason);
    const index = flight.waiters.indexOf(waiter);
    if (index >= 0) flight.waiters.splice(index, 1);
    if (flight.waiters.length === 0) {
      flight.finished = true;
      flight.interruptSleep?.();
      deleteWaitFlight(transport, sandboxId, map, flight);
    } else {
      refreshWaitFlight(flight);
    }
  };
  op.signal.addEventListener('abort', waiter.abort, { once: true });
  flight.waiters.push(waiter);
  refreshWaitFlight(flight);
  if (!flight.running) {
    flight.running = true;
    void runWaitFlight(transport, sandboxId, map, flight).catch(() => undefined);
  }
  return promise;
}

function joinExistingWaitFlight(
  transport: Transport,
  sandboxId: string,
  op: Operation,
  mode: WaitMode,
  interval: number,
  updateInfo?: (info: SandboxInfo) => void
): Promise<SandboxInfo> | undefined {
  if (op.signal.aborted) return Promise.reject(op.signal.reason);
  const map = waitFlights.get(transport);
  const flight = map?.get(sandboxId);
  if (!map || !flight || flight.finished || flight.waiters.length === 0) return undefined;
  return attachWaitWaiter(transport, sandboxId, map, flight, op, interval, mode, updateInfo);
}

function waitForReady(
  transport: Transport,
  sandboxId: string,
  op: Operation,
  interval: number,
  mode: WaitMode,
  updateInfo?: (info: SandboxInfo) => void
): Promise<SandboxInfo> {
  if (op.signal.aborted) return Promise.reject(op.signal.reason);
  let map = waitFlights.get(transport);
  if (!map) {
    map = new Map();
    waitFlights.set(transport, map);
  }
  let flight = map.get(sandboxId);
  if (!flight || flight.finished || flight.waiters.length === 0) {
    flight = {
      waiters: [],
      interval,
      mayWake: false,
      wakeIssued: false,
      lastPollAt: 0,
      finished: false,
      running: false,
    };
    map.set(sandboxId, flight);
  }
  return attachWaitWaiter(transport, sandboxId, map, flight, op, interval, mode, updateInfo);
}

function attachStartWaiter(
  transport: Transport,
  sandboxId: string,
  map: Map<string, StartFlight>,
  flight: StartFlight,
  op: Operation
): Promise<Lifecycle> {
  let waiter!: StartWaiter;
  const promise = new Promise<Lifecycle>((resolve, reject) => {
    waiter = {
      op,
      settled: false,
      resolve,
      reject,
      abort: () => {},
    };
  });
  waiter.abort = () => {
    if (waiter.settled) return;
    waiter.settled = true;
    waiter.reject(op.signal.reason);
    const index = flight.waiters.indexOf(waiter);
    if (index >= 0) flight.waiters.splice(index, 1);
    if (flight.waiters.length === 0) {
      flight.finished = true;
      deleteStartFlight(transport, sandboxId, map, flight);
    }
  };
  op.signal.addEventListener('abort', waiter.abort, { once: true });
  flight.waiters.push(waiter);
  if (!flight.running) {
    flight.running = true;
    void runStartFlight(transport, sandboxId, map, flight).catch(() => undefined);
  }
  return promise;
}

function startSandbox(transport: Transport, sandboxId: string, op: Operation): Promise<Lifecycle> {
  if (op.signal.aborted) return Promise.reject(op.signal.reason);
  let map = startFlights.get(transport);
  if (!map) {
    map = new Map();
    startFlights.set(transport, map);
  }
  let flight = map.get(sandboxId);
  if (!flight || flight.finished || flight.waiters.length === 0) {
    flight = { waiters: [], finished: false, running: false };
    map.set(sandboxId, flight);
  }
  return attachStartWaiter(transport, sandboxId, map, flight, op);
}

async function runWaitFlight(
  transport: Transport,
  sandboxId: string,
  map: Map<string, WaitFlight>,
  flight: WaitFlight
) {
  const params = { id: sandboxId };
  try {
    for (;;) {
      if (flight.finished || flight.waiters.length === 0) return;
      const leader = flight.waiters[0];
      let info: SandboxInfo;
      try {
        info = await transport.json(leader.op, routes.sandbox, wire.sandbox, {
          params,
          scope: sandboxScopes.use,
        });
      } catch (error) {
        if (leader.op.signal.aborted && !flight.finished && flight.waiters.length > 0) continue;
        if (flight.finished || flight.waiters.length === 0) return;
        settleWaitFlight(transport, sandboxId, map, flight, waiter => waiter.reject(error));
        return;
      }
      if (flight.finished) return;
      for (const waiter of [...flight.waiters]) {
        if (!waiter.settled) waiter.updateInfo?.(info);
      }
      if (flight.finished || flight.waiters.length === 0) return;
      if (info.status === 'running' && info.deletionState === 'active') {
        settleWaitFlight(transport, sandboxId, map, flight, waiter => waiter.resolve(info));
        return;
      }
      if (
        info.deletionState !== 'active' ||
        ['failed', 'deleted', 'unreachable'].includes(info.status)
      ) {
        const error = new SandboxError(
          'The sandbox cannot become ready.',
          'Unavailable',
          'sandbox_not_ready',
          null,
          false,
          {
            status: info.status,
            deletionState: info.deletionState,
            errorCode: info.errorCode,
          }
        );
        settleWaitFlight(transport, sandboxId, map, flight, waiter => waiter.reject(error));
        return;
      }
      if (info.status === 'stopped') {
        if (!flight.mayWake || flight.wakeIssued) {
          const error = new SandboxError(
            'The sandbox stopped before it became ready.',
            'Unavailable',
            'sandbox_not_ready'
          );
          settleWaitFlight(transport, sandboxId, map, flight, waiter => waiter.reject(error));
          return;
        }
        const wake = flight.waiters[0];
        if (wake.op.signal.aborted) continue;
        try {
          await startSandbox(transport, sandboxId, wake.op);
        } catch (error) {
          if (wake.op.signal.aborted && !flight.finished && flight.waiters.length > 0) continue;
          if (flight.finished || flight.waiters.length === 0) return;
          settleWaitFlight(transport, sandboxId, map, flight, waiter => waiter.reject(error));
          return;
        }
        if (flight.finished) return;
        flight.wakeIssued = true;
      }
      flight.lastPollAt = Date.now();
      while (!flight.finished && flight.waiters.length > 0) {
        const remaining = flight.lastPollAt + flight.interval - Date.now();
        if (remaining <= 0) break;
        const sleeper = flight.waiters[0];
        try {
          await sleepUntil(flight, sleeper.op, remaining);
        } catch (error) {
          if (sleeper.op.signal.aborted && !flight.finished && flight.waiters.length > 0) continue;
          if (flight.finished || flight.waiters.length === 0) return;
          settleWaitFlight(transport, sandboxId, map, flight, waiter => waiter.reject(error));
          return;
        }
      }
    }
  } catch (error) {
    if (!flight.finished && flight.waiters.length > 0) {
      settleWaitFlight(transport, sandboxId, map, flight, waiter => waiter.reject(error));
    }
  }
}

async function runStartFlight(
  transport: Transport,
  sandboxId: string,
  map: Map<string, StartFlight>,
  flight: StartFlight
) {
  try {
    for (;;) {
      if (flight.finished || flight.waiters.length === 0) return;
      const leader = flight.waiters[0];
      let lifecycle: Lifecycle;
      try {
        lifecycle = await transport.json(leader.op, routes.start, wire.lifecycle, {
          params: { id: sandboxId },
          acceptsDeferred: true,
        });
      } catch (error) {
        if (leader.op.signal.aborted && !flight.finished && flight.waiters.length > 0) continue;
        if (flight.finished || flight.waiters.length === 0) return;
        settleStartFlight(transport, sandboxId, map, flight, waiter => waiter.reject(error));
        return;
      }
      if (flight.finished) return;
      settleStartFlight(transport, sandboxId, map, flight, waiter => waiter.resolve(lifecycle));
      return;
    }
  } catch (error) {
    if (!flight.finished && flight.waiters.length > 0) {
      settleStartFlight(transport, sandboxId, map, flight, waiter => waiter.reject(error));
    }
  }
}

export function sandboxReadiness(
  transport: Transport,
  sandboxId: string,
  updateInfo?: (info: SandboxInfo) => void
) {
  const params = { id: sandboxId };

  async function refresh(op: Operation, scope?: typeof sandboxScopes.use) {
    const info = await transport.json(op, routes.sandbox, wire.sandbox, { params, scope });
    updateInfo?.(info);
    return info;
  }

  function start(op: Operation) {
    return startSandbox(transport, sandboxId, op);
  }

  function wait(op: Operation, interval: number, mode: WaitMode) {
    return waitForReady(transport, sandboxId, op, interval, mode, updateInfo);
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
        if (starting) {
          const joined = joinExistingWaitFlight(
            transport,
            sandboxId,
            op,
            'already-starting',
            interval,
            updateInfo
          );
          if (joined) {
            await joined;
          } else {
            await op.sleep(interval);
            await wait(op, interval, 'already-starting');
          }
        } else {
          if (retried) await op.sleep(interval);
          await wait(op, interval, 'wake-if-stopped');
        }
        retried = true;
      }
    }
  }

  return { refresh, start, wait, onReady };
}
