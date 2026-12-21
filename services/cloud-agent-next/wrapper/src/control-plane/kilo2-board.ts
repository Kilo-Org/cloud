import { z } from 'zod';
import { setTimeout as sleep } from 'node:timers/promises';
import { AGENT_BOARD_PAGE_LIMIT, agentBoardSchema } from '../../../src/shared/agent-board.js';
import {
  emitControlDiagnostic,
  type ControlDiagnosticReporter,
  type controlDiagnosticFieldsSchema,
} from '../../../src/shared/control-diagnostics.js';
import { UnsupportedOperationError } from './harness.js';
import { Kilo2HttpError, type Kilo2Api } from './kilo2-api.js';
import { kilo2LocationQuery } from './kilo2-reads.js';

export const BOARD_STARTUP_TIMEOUT_MS = 10_000;
export const BOARD_UNAVAILABLE_CACHE_MAX_ENTRIES = 16;
export const BOARD_UNAVAILABLE_CACHE_TTL_MS = 60_000;
const pluginListSchema = z.object({ data: z.array(z.object({ id: z.string() })) });
const boardResultSchema = z.object({ output: agentBoardSchema });

type PluginWaiter = {
  resolve: () => void;
  reject: (error: unknown) => void;
};

type PluginPoll = {
  controller: AbortController;
  waiters: Set<PluginWaiter>;
  settled: boolean;
};

const pluginPolls = new WeakMap<Kilo2Api, Map<string, PluginPoll>>();
const boardUnavailableCache = new WeakMap<Kilo2Api, Map<string, { expiresAt: number }>>();
const boardCacheGenerations = new WeakMap<Kilo2Api, number>();

function boardCacheGeneration(api: Kilo2Api) {
  return boardCacheGenerations.get(api) ?? 0;
}

function invalidateBoardCache(api: Kilo2Api) {
  boardCacheGenerations.set(api, boardCacheGeneration(api) + 1);
}

function detachPluginPoll(api: Kilo2Api, query: string, entry: PluginPoll) {
  const polls = pluginPolls.get(api);
  if (!polls || polls.get(query) !== entry) return;
  polls.delete(query);
  if (polls.size === 0) pluginPolls.delete(api);
}

function settlePluginPoll(api: Kilo2Api, query: string, entry: PluginPoll) {
  if (entry.settled) return false;
  entry.settled = true;
  detachPluginPoll(api, query, entry);
  return true;
}

function startPluginPoll(api: Kilo2Api, query: string, entry: PluginPoll) {
  void pollLocationPlugins(api, query, entry.controller.signal).then(
    () => {
      if (!settlePluginPoll(api, query, entry)) return;
      const waiters = [...entry.waiters];
      entry.waiters.clear();
      for (const waiter of waiters) waiter.resolve();
    },
    error => {
      if (!settlePluginPoll(api, query, entry)) return;
      const waiters = [...entry.waiters];
      entry.waiters.clear();
      for (const waiter of waiters) waiter.reject(error);
    }
  );
}

function getOrStartPluginPoll(api: Kilo2Api, query: string) {
  let polls = pluginPolls.get(api);
  if (!polls) {
    polls = new Map();
    pluginPolls.set(api, polls);
  }
  const existing = polls.get(query);
  if (existing) return existing;
  const entry: PluginPoll = {
    controller: new AbortController(),
    waiters: new Set(),
    settled: false,
  };
  polls.set(query, entry);
  startPluginPoll(api, query, entry);
  return entry;
}

function isBoardUnavailableCached(api: Kilo2Api, query: string) {
  const entries = boardUnavailableCache.get(api);
  const entry = entries?.get(query);
  if (!entries || !entry) return false;
  if (Date.now() < entry.expiresAt) return true;
  entries.delete(query);
  if (entries.size === 0) boardUnavailableCache.delete(api);
  return false;
}

function cacheBoardUnavailable(api: Kilo2Api, query: string, generation: number) {
  if (boardCacheGeneration(api) !== generation) return;
  const now = Date.now();
  let entries = boardUnavailableCache.get(api);
  if (!entries) {
    entries = new Map();
    boardUnavailableCache.set(api, entries);
  }
  for (const [key, entry] of entries) {
    if (entry.expiresAt <= now) entries.delete(key);
  }
  if (!entries.has(query) && entries.size >= BOARD_UNAVAILABLE_CACHE_MAX_ENTRIES) {
    const oldest = entries.keys().next().value;
    if (oldest !== undefined) entries.delete(oldest);
  }
  entries.set(query, { expiresAt: now + BOARD_UNAVAILABLE_CACHE_TTL_MS });
}

function invalidateBoardUnavailableCache(api: Kilo2Api, query: string) {
  invalidateBoardCache(api);
  const entries = boardUnavailableCache.get(api);
  if (!entries) return;
  entries.delete(query);
  if (entries.size === 0) boardUnavailableCache.delete(api);
}

export function invalidateKilo2BoardCache(api: Kilo2Api, directory?: string) {
  if (directory === undefined) {
    invalidateBoardCache(api);
    boardUnavailableCache.delete(api);
    return;
  }
  invalidateBoardUnavailableCache(api, kilo2LocationQuery(directory));
}

function isRpcUnavailable(error: unknown): error is Kilo2HttpError {
  return (
    error instanceof Kilo2HttpError && error.status === 400 && error.type === 'rpc.unavailable'
  );
}

async function pollLocationPlugins(api: Kilo2Api, query: string, signal: AbortSignal) {
  for (;;) {
    signal.throwIfAborted();
    const plugins = pluginListSchema.parse(await api.request(`/api/plugin?${query}`, { signal }));
    signal.throwIfAborted();
    if (plugins.data.length > 0) return;
    await sleep(250, undefined, { signal });
  }
}

async function waitForLocationPlugins(api: Kilo2Api, query: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const entry = getOrStartPluginPoll(api, query);
  await new Promise<void>((resolve, reject) => {
    const waiter: PluginWaiter = {
      resolve() {
        signal.removeEventListener('abort', onAbort);
        resolve();
      },
      reject(error) {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    };
    const onAbort = () => {
      if (!entry.waiters.delete(waiter)) return;
      signal.removeEventListener('abort', onAbort);
      if (entry.waiters.size === 0 && settlePluginPoll(api, query, entry)) {
        entry.controller.abort();
      }
      reject(signal.reason);
    };
    entry.waiters.add(waiter);
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Reads the newest page of the shared agent board owned by a root session. */
export async function readKilo2AgentBoard(
  api: Kilo2Api,
  sessionID: string,
  directory: string,
  signal: AbortSignal,
  onDiagnostic?: ControlDiagnosticReporter,
  startupTimeoutMs = BOARD_STARTUP_TIMEOUT_MS
) {
  signal.throwIfAborted();
  const query = kilo2LocationQuery(directory);
  if (isBoardUnavailableCached(api, query)) {
    const cachedStarted = performance.now();
    emitControlDiagnostic(onDiagnostic, 'control.request', {
      phase: 'completed',
      boardRead: 'unsupported',
      elapsedMs: Math.round(performance.now() - cachedStarted),
      kiloSessionId: sessionID,
      statusCode: 400,
    });
    throw new UnsupportedOperationError();
  }
  const cacheGeneration = boardCacheGeneration(api);
  async function read(requestSignal: AbortSignal, onDiscriminatorAbort?: () => void) {
    const result = boardResultSchema.parse(
      await api.request(`/api/rpc/kilocode.board/get?${query}`, {
        method: 'POST',
        body: { input: { sessionID, limit: AGENT_BOARD_PAGE_LIMIT } },
        signal: requestSignal,
        readRpcUnavailable: { onAbort: onDiscriminatorAbort },
      })
    );
    requestSignal.throwIfAborted();
    if (result.output.ownerSessionID !== sessionID) throw new Error('Board owner mismatch');
    return result.output;
  }

  const initialStarted = performance.now();
  try {
    const board = await read(signal, () => {
      emitControlDiagnostic(onDiagnostic, 'control.request', {
        phase: 'failed',
        boardRead: 'initial_discriminator_aborted',
        elapsedMs: Math.round(performance.now() - initialStarted),
        kiloSessionId: sessionID,
        statusCode: 400,
        aborted: true,
      });
    });
    invalidateBoardUnavailableCache(api, query);
    return board;
  } catch (error) {
    if (!isRpcUnavailable(error)) throw error;
  }

  const started = performance.now();
  const startupSignal = AbortSignal.any([signal, AbortSignal.timeout(startupTimeoutMs)]);
  function report(
    boardRead: NonNullable<z.infer<typeof controlDiagnosticFieldsSchema>['boardRead']>,
    phase: 'retry_scheduled' | 'completed' | 'failed',
    statusCode?: number,
    aborted?: true
  ) {
    emitControlDiagnostic(onDiagnostic, 'control.request', {
      phase,
      boardRead,
      elapsedMs: Math.round(performance.now() - started),
      kiloSessionId: sessionID,
      ...(statusCode === undefined ? {} : { statusCode }),
      ...(aborted ? { aborted } : {}),
    });
  }

  report('startup_retry', 'retry_scheduled', 400);
  try {
    await waitForLocationPlugins(api, query, startupSignal);
    startupSignal.throwIfAborted();
  } catch (error) {
    report(
      'readiness_failed',
      'failed',
      error instanceof Kilo2HttpError ? error.status : undefined,
      startupSignal.aborted ? true : undefined
    );
    startupSignal.throwIfAborted();
    if (error instanceof SyntaxError) throw new Error('Invalid native plugin list JSON');
    throw error;
  }

  try {
    const board = await read(startupSignal);
    invalidateBoardUnavailableCache(api, query);
    report('recovered', 'completed');
    return board;
  } catch (error) {
    if (!startupSignal.aborted && isRpcUnavailable(error)) {
      cacheBoardUnavailable(api, query, cacheGeneration);
      report('unsupported', 'completed', error.status);
      throw new UnsupportedOperationError();
    }
    report('retry_failed', 'failed', error instanceof Kilo2HttpError ? error.status : undefined);
    startupSignal.throwIfAborted();
    if (error instanceof SyntaxError) throw new Error('Invalid native board JSON');
    throw error;
  }
}
