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
const pluginListSchema = z.object({ data: z.array(z.object({ id: z.string() })) });
const boardResultSchema = z.object({ output: agentBoardSchema });

function isRpcUnavailable(error: unknown): error is Kilo2HttpError {
  return (
    error instanceof Kilo2HttpError && error.status === 400 && error.type === 'rpc.unavailable'
  );
}

async function waitForLocationPlugins(api: Kilo2Api, query: string, signal: AbortSignal) {
  for (;;) {
    signal.throwIfAborted();
    const plugins = pluginListSchema.parse(await api.request(`/api/plugin?${query}`, { signal }));
    signal.throwIfAborted();
    if (plugins.data.length > 0) return;
    await sleep(250, undefined, { signal });
  }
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
  const query = kilo2LocationQuery(directory);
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
    return await read(signal, () => {
      emitControlDiagnostic(onDiagnostic, 'control.request', {
        phase: 'failed',
        boardRead: 'initial_discriminator_aborted',
        elapsedMs: Math.round(performance.now() - initialStarted),
        kiloSessionId: sessionID,
        statusCode: 400,
        aborted: true,
      });
    });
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
    report('recovered', 'completed');
    return board;
  } catch (error) {
    if (!startupSignal.aborted && isRpcUnavailable(error)) {
      report('unsupported', 'completed', error.status);
      throw new UnsupportedOperationError();
    }
    report('retry_failed', 'failed', error instanceof Kilo2HttpError ? error.status : undefined);
    startupSignal.throwIfAborted();
    if (error instanceof SyntaxError) throw new Error('Invalid native board JSON');
    throw error;
  }
}
