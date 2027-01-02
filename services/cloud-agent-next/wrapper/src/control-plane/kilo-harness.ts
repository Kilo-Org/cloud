import { z } from 'zod';
import { createKiloClient } from '@kilocode/sdk';
import { WrapperBootstrapError } from '../bootstrap-error.js';
import { createWorktreeKiloCleanupClient } from '../control/delete-worktree.js';
import { summarizeWithTimeout } from '../condense-on-complete.js';
import {
  createWrapperKiloClient,
  isKiloServerUnreachableError,
  sameDirectory,
  type WrapperKiloClient,
} from '../kilo-api.js';
import { fetchKiloServer, kiloClientConfig, type KiloServer } from '../kilo-server-auth.js';
import { restoreSession, seedSessionIngestRegistration } from '../restore-session.js';
import { reportRestoreIncomplete } from '../restore-incomplete.js';
import type { Harness } from './harness.js';
import type { WorkloadIdentity } from './workload-identity.js';
import { readSessionSnapshot } from './session-snapshot.js';
import { kiloActivityReads } from './kilo-message-activity.js';
import type { ControlDiagnosticReporter } from '../../../src/shared/control-diagnostics.js';

const RELEASE_CLEANUP_MAX_DEPTH = 8;
const RELEASE_CLEANUP_MAX_NODES = 64;
const RELEASE_CLEANUP_ATTEMPTS = 2;

export type KiloHarnessOptions = {
  onTerminalDiagnostic?: ControlDiagnosticReporter;
  server: KiloServer;
  directory: string;
  /** Unprivileged workload identity used for session restore commands. */
  workload?: WorkloadIdentity;
  client?: WrapperKiloClient;
  restore?: typeof restoreSession;
  seedRegistration?: typeof seedSessionIngestRegistration;
  sessionExists?: (
    client: WrapperKiloClient,
    sessionId: string,
    directory: string,
    signal: AbortSignal
  ) => Promise<boolean>;
  readSnapshot?: typeof readSessionSnapshot;
  log?: (message: string) => void;
};

/**
 * The fields a session read returns that a reuse decision depends on. Only `id`
 * is required: `directory` is compared when the record carries it.
 */
const sessionProbeSchema = z.object({ id: z.string(), directory: z.unknown().optional() });

async function sessionExists(
  client: WrapperKiloClient,
  sessionId: string,
  directory: string,
  signal: AbortSignal
): Promise<boolean> {
  const url = new URL(`/session/${encodeURIComponent(sessionId)}`, client.serverUrl);
  url.searchParams.set('directory', directory);
  const response = await fetchKiloServer(client.server, url, { signal });
  if (response.status === 404) return false;
  if (!response.ok) throw new Error('Kilo session probe failed');
  const parsed = sessionProbeSchema.safeParse(await response.json());
  if (!parsed.success || parsed.data.id !== sessionId) {
    throw new Error('Kilo session probe returned an invalid session');
  }
  // A session is reused only when the record is stored under this route's
  // directory. Otherwise the caller restores or creates its own session, as
  // the v2 opener does.
  const recorded = parsed.data.directory;
  if (typeof recorded !== 'string') return false;
  return sameDirectory(recorded, directory);
}

export function createKiloHarness(options: KiloHarnessOptions): Harness {
  const client =
    options.client ??
    createWrapperKiloClient(
      createKiloClient(kiloClientConfig(options.server, options.directory)),
      options.server,
      options.directory
    );
  const log = options.log ?? (() => undefined);
  return {
    async open(input) {
      const signal = input.signal ?? new AbortController().signal;
      await (options.seedRegistration ?? seedSessionIngestRegistration)(
        input.sessionId,
        input.env,
        signal,
        options.workload === undefined ? {} : { workload: options.workload }
      );
      // Every prepare passes through here, whether it reuses the record or
      // restores history: settle a ruleset that a committed record still owes
      // before the route can accept work.
      await client.settleOutstandingRuleset(input.sessionId, input.directory, signal);
      if (
        await (options.sessionExists ?? sessionExists)(
          client,
          input.sessionId,
          input.directory,
          signal
        )
      ) {
        return true;
      }
      if (input.freshAllocation) {
        await client.ensureSession(input.sessionId, input.directory, signal);
        return true;
      }
      input.onRestore();
      const telemetry = input.snapshotRestore;
      if (telemetry) telemetry.startedAt = performance.now();
      const restored = await (options.restore ?? restoreSession)(
        input.sessionId,
        input.directory,
        undefined,
        {
          env: input.env,
          config: input.config,
          signal,
          restoreFiles: input.restoreFiles,
          ...(options.workload === undefined ? {} : { workload: options.workload }),
          ...(telemetry === undefined ? {} : { timings: telemetry.timings }),
          ...(input.roots === undefined ? {} : { roots: input.roots }),
        }
      );
      if (telemetry?.startedAt !== undefined) {
        telemetry.durationMs = Math.round(performance.now() - telemetry.startedAt);
        telemetry.result = restored.ok
          ? { outcome: restored.diffs.skipped > 0 ? 'partial' : 'restored' }
          : restored.code === 404
            ? { outcome: 'fallback', reason: 'not_found' }
            : { outcome: 'failed', reason: restored.step };
      }
      if (restored.ok) {
        if (restored.diffs.skipped > 0) {
          await reportRestoreIncomplete({
            diffs: restored.diffs,
            identity: `kiloSessionId=${input.sessionId}`,
            log,
          }).catch(() => undefined);
        }
        // The restore re-imported the record, so a marker kept past the probe
        // is applied here; with no marker this is one fast absent read.
        await client.settleOutstandingRuleset(input.sessionId, input.directory, signal);
        return true;
      }
      if (restored.code !== 404) {
        throw new WrapperBootstrapError({
          code: 'WORKSPACE_SETUP_FAILED',
          subtype: restored.subtype ?? 'kilo_import_failed',
          message: restored.error,
          retryable: true,
        });
      }
      await client.ensureSession(input.sessionId, input.directory, signal);
      return true;
    },
    submit: input =>
      client.sendPromptAsync({
        ...input,
        model: input.model === undefined ? undefined : { providerID: 'kilo', modelID: input.model },
      }),
    async command(input) {
      await client.sendCommand({
        ...input,
        model: input.model === undefined ? undefined : { providerID: 'kilo', modelID: input.model },
      });
    },
    async compact(input) {
      const summarized = await client.summarizeSession({
        ...input,
        model: { modelID: input.model },
      });
      if (!summarized) throw new Error('Session summarization failed');
      return 'executed';
    },
    condense: input =>
      summarizeWithTimeout({
        kiloClient: client,
        kiloSessionId: input.sessionId,
        directory: input.directory,
        model: input.model,
        signal: input.signal,
      }),
    answer: ({ reply, directory, interactive, signal }) => {
      if (reply.action === 'permission') {
        return client.answerPermission(
          reply.permissionId,
          reply.response,
          reply.message,
          interactive,
          directory,
          signal
        );
      }
      if (reply.action === 'reject')
        return client.rejectQuestion(reply.questionId, directory, signal);
      return client.answerQuestion(reply.questionId, reply.answers, directory, signal);
    },
    interrupt: input => client.abortSession(input),
    observe: input =>
      (options.readSnapshot ?? readSessionSnapshot)({
        ...input,
        client: { ...client, ...kiloActivityReads(client) },
      }),
    release: input => releaseKiloSessionTree(client, input),
    listCommands: () => client.listCommands(),
    generateCommitMessage: input => client.generateCommitMessage(input),
    updateCloudAgentMcp: (credential, signal) => client.updateCloudAgentMcp(credential, signal),
    isUnavailableError: isKiloServerUnreachableError,
    reads: {
      getSessionDetails: (...args) => client.getSessionDetails(...args),
      getRecentSessionMessages: (...args) => client.getRecentSessionMessages(...args),
      getSessionStatuses: (...args) => client.getSessionStatuses(...args),
      getSessionTodos: (...args) => client.getSessionTodos(...args),
      getSessionDiff: (...args) => client.getSessionDiff(...args),
      getQuestions: (...args) => client.getQuestions(...args),
      getPermissions: (...args) => client.getPermissions(...args),
    },
    terminals: {
      createPty: ({ cwd, title, env }) => client.createPty({ cwd, title, env }),
      resizePty: (id, size, directory) => client.resizePty(id, size, directory),
      deletePty: (id, directory) => client.deletePty(id, directory),
      connectPty: async (id, directory) => ({ socket: client.connectPty(id, directory) }),
      async isIdle(directory, signal) {
        const url = new URL('/pty', options.server.url);
        url.searchParams.set('directory', directory);
        const response = await fetchKiloServer(options.server, url, { signal });
        if (!response.ok) return false;
        const ptys: unknown = await response.json();
        return Array.isArray(ptys) && ptys.length === 0;
      },
    },
    worktree: createWorktreeKiloCleanupClient(options.server),
  };
}

async function releaseKiloSessionTree(
  client: WrapperKiloClient,
  input: Parameters<Harness['release']>[0]
): ReturnType<Harness['release']> {
  const startedAt = Date.now();
  const controller = new AbortController();
  const signal = AbortSignal.any([input.signal, controller.signal]);
  const timer = setTimeout(() => controller.abort(), input.deadlineMs);
  const deadline = new Promise<never>((_, reject) => {
    const abort = () => reject(new Error('release cleanup deadline exceeded'));
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
  void deadline.catch(() => undefined);
  const visited = new Set<string>();
  const queue = [{ id: input.sessionId, depth: 0 }];
  let sessions = 0;
  let failures = 0;
  const attempt = async (operation: () => Promise<void>): Promise<boolean> => {
    for (let number = 1; number <= RELEASE_CLEANUP_ATTEMPTS; number++) {
      if (signal.aborted) return false;
      try {
        await Promise.race([operation(), deadline]);
        return true;
      } catch {
        if (number === RELEASE_CLEANUP_ATTEMPTS) return false;
      }
    }
    return false;
  };
  try {
    while (queue.length > 0 && sessions < RELEASE_CLEANUP_MAX_NODES && !signal.aborted) {
      const next = queue.shift();
      if (!next || visited.has(next.id)) continue;
      visited.add(next.id);
      sessions++;
      const target = { sessionId: next.id, directory: input.directory, signal };
      if (!(await attempt(() => client.abortSessionForCleanup(target)))) failures++;
      if (!(await attempt(() => client.stopSessionProcesses(target)))) failures++;
      if (next.depth >= RELEASE_CLEANUP_MAX_DEPTH) continue;
      let children: Array<{ id: string; directory: string }> = [];
      if (
        !(await attempt(async () => {
          children = await client.children(target);
        }))
      ) {
        failures++;
        continue;
      }
      for (const child of children) {
        if (signal.aborted) break;
        if (visited.has(child.id)) continue;
        // Kilo records canonical paths, so a route reached through a symlink
        // still owns the children stored under its real directory.
        const compared = await attempt(async () => {
          if (await sameDirectory(child.directory, input.directory))
            queue.push({ id: child.id, depth: next.depth + 1 });
        });
        if (!compared) failures++;
      }
    }
    return {
      ok: failures === 0 && !signal.aborted,
      sessions,
      failures,
      elapsedMs: Date.now() - startedAt,
    };
  } finally {
    clearTimeout(timer);
  }
}
