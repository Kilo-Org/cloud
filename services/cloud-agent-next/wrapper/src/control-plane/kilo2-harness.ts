import { z } from 'zod';
import { setTimeout as sleep } from 'node:timers/promises';
import { boundSlashCommandCatalog } from '../../../src/shared/slash-commands.js';
import { createMessageId } from '../../../src/shared/message-id.js';
import { fetchKiloServer, type KiloServer } from '../kilo-server-auth.js';
import { DrainSessionError, isKiloServerUnreachableError } from '../kilo-api.js';
import { logToFile } from '../utils.js';
import type { Harness, HarnessSession } from './harness.js';
import { readSessionSnapshot } from './session-snapshot.js';
import { createKilo2Api, Kilo2HttpError, kilo2FormSchema, kilo2SessionPath } from './kilo2-api.js';
import { createKilo2Reads, kilo2LocationQuery as locationQuery } from './kilo2-reads.js';
import { restoreKilo2History } from './kilo2-history.js';
import type { Kilo2Lifecycle } from './kilo2-lifecycle.js';
import { readKilo2BackgroundActivity } from './kilo2-background.js';
import { readKilo2AgentBoard } from './kilo2-board.js';
import { createKilo2Terminals } from './kilo2-terminals.js';
import type { ControlDiagnosticReporter } from '../../../src/shared/control-diagnostics.js';

const MCP_SERVER_NAME = 'kilo-cloud-agent';
const MODEL_NOT_FOUND_RETRY_DELAYS_MS = [
  1_000, 2_000, 2_000, 2_000, 2_000, 3_000, 3_000, 3_000, 3_000, 3_000, 3_000, 3_000,
];
/** A warm-turn variant lookup must never delay a prompt; an unanswered read is inconclusive. */
const VARIANT_CATALOG_TIMEOUT_MS = 2_000;
const modelCatalogSchema = z.array(
  z.object({
    id: z.string(),
    providerID: z.string(),
    // A catalog without a usable variant list is inconclusive, never an omission.
    variants: z
      .array(z.object({ id: z.string() }).passthrough())
      .optional()
      .catch(undefined),
  })
);
type ModelCatalogEntry = z.infer<typeof modelCatalogSchema>[number];
const mcpServerSchema = z.object({
  name: z.string(),
  status: z.object({ status: z.string() }),
});

export function createKilo2Harness(options: {
  server: KiloServer;
  directory: string;
  lifecycle: Kilo2Lifecycle;
  log?: (message: string) => void;
  onTerminalDiagnostic?: ControlDiagnosticReporter;
  wait?: (delayMs: number, signal?: AbortSignal) => Promise<void>;
}): Harness {
  const api = createKilo2Api(options.server);
  const { reads, session, list } = createKilo2Reads(api, options.directory);
  const wait = options.wait ?? ((ms, signal) => sleep(ms, undefined, { signal }));
  const post = (path: string, body: unknown, signal?: AbortSignal) =>
    api.request(path, { method: 'POST', body, signal });
  // Context can contain a one-shot startup-failure note; never inherit it into a new turn.
  const replaceCloudAgentContext = (input: HarnessSession, context = '') =>
    api.request(
      `/api/experimental/session/${encodeURIComponent(input.sessionId)}/instructions/entries/cloud-agent-context`,
      { method: 'PUT', body: { value: context }, signal: input.signal }
    );
  const wakeupEntry = (sessionId: string) =>
    `/api/experimental/session/${encodeURIComponent(sessionId)}/instructions/entries/cloud-wakeup`;
  // A harness lives for one runtime. After a location's catalog matched or its
  // retries ran out, its plugins have started; later turns skip the readiness
  // lookup. The same readiness read is the variant check's source on a cold start.
  const startedModelLocations = new Set<string>();
  const variantCatalogReads = new Map<string, Promise<ModelCatalogEntry[] | undefined>>();
  // The turn owner reads this after a successful submit or command.
  let pendingVariantFallback: { model: string; variant: string } | undefined;
  const modelCatalogPath = (directory: string) => `/api/model?${locationQuery(directory)}`;
  const explicitVariant = (variant: string | undefined): variant is string =>
    variant !== undefined && variant !== '' && variant !== 'default';
  // The warm-turn lookup is one short best-effort read. A failure or timeout is
  // inconclusive: the caller keeps the selection the user asked for.
  async function readWarmVariantCatalog(
    input: HarnessSession
  ): Promise<ModelCatalogEntry[] | undefined> {
    const inflight = variantCatalogReads.get(input.directory);
    if (inflight !== undefined) return await inflight;
    const read = (async () => {
      try {
        const timeout = AbortSignal.timeout(VARIANT_CATALOG_TIMEOUT_MS);
        const signal =
          input.signal === undefined ? timeout : AbortSignal.any([input.signal, timeout]);
        return modelCatalogSchema.parse(
          await api.data(modelCatalogPath(input.directory), { signal })
        );
      } catch {
        // The turn's own cancellation is not a catalog result.
        input.signal?.throwIfAborted();
        return undefined;
      } finally {
        variantCatalogReads.delete(input.directory);
      }
    })();
    variantCatalogReads.set(input.directory, read);
    return await read;
  }
  /**
   * The catalog a variant decision may trust. A cold start runs the readiness
   * lookup, which also seeds the first check. A warm turn reads once, and only
   * when the turn carries an explicit non-default variant; an inconclusive read
   * returns undefined so the selection stays unchanged.
   */
  async function readyVariantCatalog(
    input: HarnessSession & { variant?: string },
    model: string
  ): Promise<ModelCatalogEntry[] | undefined> {
    if (startedModelLocations.has(input.directory)) {
      if (!explicitVariant(input.variant)) return undefined;
      return await readWarmVariantCatalog(input);
    }
    // The catalog can be incomplete while location plugins start. Retry the
    // lookup, not the native call, which Kilo accepts before reporting a missing model.
    const path = modelCatalogPath(input.directory);
    for (let attempt = 0; ; attempt++) {
      input.signal?.throwIfAborted();
      const catalog = modelCatalogSchema.parse(await api.data(path, { signal: input.signal }));
      const delay = MODEL_NOT_FOUND_RETRY_DELAYS_MS[attempt];
      // The native call owns the eventual model error and its transcript entry.
      if (
        delay === undefined ||
        catalog.some(entry => entry.providerID === 'kilo' && entry.id === model)
      ) {
        startedModelLocations.add(input.directory);
        return catalog;
      }
      options.log?.(
        `kilo2 model_not_found sessionId=${input.sessionId} attempt=${attempt + 1} retryInMs=${delay}`
      );
      await wait(delay, input.signal);
    }
  }
  /**
   * Omit a variant only when the ready catalog lists the exact Kilo model with a
   * usable variant list that excludes it. A missing catalog, model or list keeps
   * the requested selection unchanged.
   */
  function resolveVariant(
    input: { variant?: string },
    model: string,
    catalog: ModelCatalogEntry[] | undefined
  ) {
    const variant = input.variant;
    if (!explicitVariant(variant)) return variant;
    const entry = catalog?.find(item => item.providerID === 'kilo' && item.id === model);
    if (entry?.variants === undefined) return variant;
    return entry.variants.some(item => item.id === variant) ? variant : undefined;
  }
  async function select(
    input: HarnessSession & { agent?: string; model?: string; variant?: string }
  ) {
    await options.lifecycle.waitForInterrupt(input.sessionId, input.signal);
    if (input.agent)
      await post(
        `${kilo2SessionPath(input.sessionId)}/agent`,
        { agent: input.agent },
        input.signal
      );
    if (input.model) {
      // The readiness read precedes the model switch, so a dropped variant is
      // never applied to the native session and the prompt is admitted once.
      const catalog = await readyVariantCatalog(input, input.model);
      const variant = resolveVariant(input, input.model, catalog);
      await post(
        `${kilo2SessionPath(input.sessionId)}/model`,
        {
          model: {
            providerID: 'kilo',
            id: input.model,
            ...(variant ? { variant } : {}),
          },
        },
        input.signal
      );
      if (explicitVariant(input.variant) && variant === undefined)
        pendingVariantFallback = { model: input.model, variant: input.variant };
    }
  }
  async function interrupt(input: HarnessSession) {
    const signal = input.signal ?? AbortSignal.timeout(10_000);
    return options.lifecycle.interrupt(input.sessionId, signal, async waitForClose => {
      const result = z
        .object({ interrupted: z.boolean() })
        .parse(await post(`${kilo2SessionPath(input.sessionId)}/interrupt`, undefined, signal));
      if (result.interrupted) await waitForClose();
      const active = z
        .record(z.string(), z.unknown())
        .parse(await api.data('/api/session/active', { signal }));
      return !(input.sessionId in active);
    });
  }
  async function compact(input: Parameters<Harness['compact']>[0]) {
    await select(input);
    await options.lifecycle.waitForInterrupt(input.sessionId, input.signal);
    await replaceCloudAgentContext(input);
    let outcome: Awaited<ReturnType<Harness['compact']>> = 'executed';
    try {
      await post(
        `${kilo2SessionPath(input.sessionId)}/compact`,
        { id: input.messageId },
        input.signal
      );
    } catch (error) {
      if (!(error instanceof Kilo2HttpError && error.status === 409)) throw error;
      outcome = 'replayed';
    }
    await post(
      `/api/experimental/session/${encodeURIComponent(input.sessionId)}/wait`,
      undefined,
      input.signal ?? AbortSignal.timeout(180_000)
    );
    const result = z
      .object({
        id: z.literal(input.messageId),
        type: z.literal('compaction'),
        status: z.enum(['completed', 'failed']),
        error: z.object({ type: z.string().optional(), message: z.string() }).optional(),
      })
      .parse(
        await api.data(
          `${kilo2SessionPath(input.sessionId)}/message/${encodeURIComponent(input.messageId)}`,
          { signal: input.signal }
        )
      );
    // Kilo v2 0.0.0-v2-77 reports an empty compaction with this exact type and message.
    if (
      result.status === 'failed' &&
      !(
        result.error?.type === 'compaction.unavailable' &&
        result.error.message === 'Nothing to compact yet'
      )
    )
      throw new Error(
        `Kilo v2 compaction failed: ${result.error?.message ?? 'Unknown native failure'}`
      );
    return outcome;
  }
  async function remove(path: string, signal?: AbortSignal) {
    try {
      await api.request(path, { method: 'DELETE', signal });
    } catch (error) {
      if (!(error instanceof Kilo2HttpError && error.status === 404)) throw error;
    }
  }
  const kilo2Terminals = createKilo2Terminals({
    api,
    server: options.server,
    onDiagnostic: options.onTerminalDiagnostic,
    listSessionIds: async (directory, signal) =>
      (await list(directory, signal)).map(info => info.id),
  });
  const { terminals, removeSessionTerminals: stopSessionProcesses } = kilo2Terminals;
  async function updateCloudAgentMcp(
    credential: Parameters<Harness['updateCloudAgentMcp']>[0],
    signal?: AbortSignal
  ) {
    const query = locationQuery(options.directory);
    for (let attempt = 0; attempt < 2; attempt++) {
      signal?.throwIfAborted();
      try {
        await api.request(`/api/experimental/mcp/${encodeURIComponent(MCP_SERVER_NAME)}?${query}`, {
          method: 'PUT',
          body: {
            config: {
              type: 'remote',
              url: credential.url,
              oauth: false,
              headers: { Authorization: `Bearer ${credential.token}` },
            },
          },
          signal,
        });
        const servers = z
          .array(mcpServerSchema)
          .parse(await api.data(`/api/mcp?${query}`, { signal }));
        if (servers.find(server => server.name === MCP_SERVER_NAME)?.status.status === 'connected')
          return;
      } catch {
        signal?.throwIfAborted();
      }
    }
    throw new Error('Cloud Agent MCP credential refresh failed');
  }
  return {
    takeVariantFallback() {
      const fallback = pendingVariantFallback;
      pendingVariantFallback = undefined;
      return fallback;
    },
    async clearWakeupInstruction(sessionId) {
      await api.request(wakeupEntry(sessionId), {
        method: 'DELETE',
        signal: AbortSignal.timeout(5_000),
      });
    },
    supportsHistoryPreload: true,
    async open(input) {
      try {
        const existing = await session(input.sessionId, input.signal);
        if (existing.location.directory !== input.directory)
          throw new Error('Kilo v2 session belongs to another directory');
      } catch (error) {
        if (!(error instanceof Kilo2HttpError && error.status === 404)) throw error;
        if (await restoreKilo2History(api, input)) {
          // Cloud history carries no workspace patches for v2, so only messages restore.
          if (input.restoreFiles)
            logToFile(`kilo2 restore sessionId=${input.sessionId} phase=files_unsupported`);
        } else
          await post(
            '/api/session',
            { id: input.sessionId, location: { directory: input.directory } },
            input.signal
          );
      }
      // Native history stays in kilo2's database and is restored from local Cloud history.
      return true;
    },
    async submit(input) {
      await select(input);
      await options.lifecycle.waitForInterrupt(input.sessionId, input.signal);
      await replaceCloudAgentContext(input, input.context);
      if (input.wakeup) {
        await api.request(
          wakeupEntry(input.sessionId),
          input.wakeup.instruction === null
            ? { method: 'DELETE', signal: input.signal }
            : { method: 'PUT', body: { value: input.wakeup.instruction }, signal: input.signal }
        );
      }
      await post(
        `${kilo2SessionPath(input.sessionId)}/prompt`,
        {
          id: input.messageId,
          text: input.parts
            ? input.parts
                .filter(part => part.type === 'text')
                .map(part => part.text)
                .join('\n')
            : (input.prompt ?? ''),
          files: input.parts
            ?.filter(part => part.type === 'file')
            .map(part => ({ uri: part.url, name: part.filename })),
          delivery: input.wakeup?.firing ? 'queue' : 'steer',
        },
        input.signal
      );
    },
    async command(input) {
      await select(input);
      await options.lifecycle.waitForInterrupt(input.sessionId, input.signal);
      await replaceCloudAgentContext(input);
      // The native command API has no message id; the command creates its own user message.
      await post(
        `${kilo2SessionPath(input.sessionId)}/command`,
        { name: input.command, text: input.args ?? '' },
        input.signal
      );
    },
    compact,
    async condense(input) {
      try {
        await compact({ ...input, messageId: createMessageId() });
        return { success: true, wasAborted: false };
      } catch (error) {
        return {
          success: false,
          wasAborted: input.signal?.aborted ?? false,
          error: error instanceof Error ? error.message : 'Kilo v2 compaction failed',
        };
      }
    },
    async answer({ reply, directory, signal }) {
      if (reply.action === 'permission') {
        const pending = await reads.getPermissions(directory, signal);
        const request = pending.find(item => item.id === reply.permissionId);
        if (!request) return false;
        try {
          await post(
            `${kilo2SessionPath(request.sessionID)}/permission/${encodeURIComponent(request.id)}/reply`,
            { decision: reply.response, ...(reply.message ? { message: reply.message } : {}) },
            signal
          );
        } catch (error) {
          if (error instanceof Kilo2HttpError && error.status === 404) {
            const pending = await reads.getPermissions(directory, signal);
            if (!pending.some(item => item.id === reply.permissionId)) return false;
          }
          throw error;
        }
      } else {
        const pending = z
          .array(kilo2FormSchema)
          .parse(await api.data(`/api/form?${locationQuery(directory)}`, { signal }));
        const form = pending.find(item => item.id === reply.questionId);
        if (!form) return false;
        const path = `${kilo2SessionPath(form.sessionID)}/form/${encodeURIComponent(form.id)}`;
        if (reply.action === 'reject') await remove(path, signal);
        else
          await post(
            `${path}/reply`,
            {
              answer: Object.fromEntries(
                form.fields.map((field, index) => {
                  const selected = reply.answers[index] ?? [];
                  const values = selected.map(
                    label => field.options?.find(option => option.label === label)?.value ?? label
                  );
                  return [field.key, field.type === 'multiselect' ? values : (values[0] ?? '')];
                })
              ),
            },
            signal
          );
      }
      return true;
    },
    interrupt,
    async drainSession(input) {
      const request: BunFetchRequestInit = {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input: { sessionID: input.sessionId, token: input.token } }),
        // Bun's socket idle timeout can expire while native background work runs.
        // The completion owner and native supervisor bound this wait instead.
        timeout: false,
        signal: input.signal,
      };
      let response: Response;
      try {
        response = await fetchKiloServer(
          options.server,
          `/api/rpc/kilocode.session-drain/drain?${locationQuery(input.directory)}`,
          request
        );
      } catch (error) {
        if (input.signal?.aborted) throw error;
        throw new DrainSessionError('transient', 'Kilo v2 drain request failed', { cause: error });
      }
      if (!response.ok) {
        const status = response.status;
        const transient = status === 408 || status === 429 || status >= 500;
        await response.body?.cancel();
        throw new DrainSessionError(transient ? 'transient' : 'definitive', `HTTP ${status}`, {
          status,
        });
      }
      try {
        const result = z.object({ output: z.boolean() }).parse(await response.json());
        if (!result.output)
          throw new DrainSessionError('anomalous', 'Session drain returned false');
        return true;
      } catch (error) {
        if (input.signal?.aborted || error instanceof DrainSessionError) throw error;
        throw new DrainSessionError(
          error instanceof TypeError ? 'transient' : 'anomalous',
          'Kilo v2 drain returned no boolean result',
          {
            cause: error,
          }
        );
      }
    },
    observe: input => readSessionSnapshot({ ...input, client: reads }),
    async release(input) {
      const start = Date.now();
      const signal = AbortSignal.any([input.signal, AbortSignal.timeout(input.deadlineMs)]);
      let failures = 0;
      // A failed discovery or an oversized tree still releases the root and nearest descendants.
      const sessions = await list(input.directory, signal).catch(() => {
        failures++;
        return [];
      });
      const ids = new Set([input.sessionId]);
      for (let depth = 0; depth < 8; depth++)
        for (const item of sessions) if (item.parentID && ids.has(item.parentID)) ids.add(item.id);
      const bounded = [...ids].slice(0, 64);
      failures += ids.size - bounded.length;
      for (const sessionId of bounded) {
        try {
          if (!(await interrupt({ ...input, sessionId, signal }))) failures++;
          await stopSessionProcesses(sessionId, signal);
        } catch (error) {
          if (!(error instanceof Kilo2HttpError && error.status === 404)) failures++;
        }
      }
      return {
        ok: failures === 0,
        sessions: bounded.length,
        failures,
        elapsedMs: Date.now() - start,
      };
    },
    async listCommands() {
      const commands = z
        .array(z.object({ name: z.string(), description: z.string().optional() }).passthrough())
        .parse(await api.data(`/api/command?${locationQuery(options.directory)}`));
      return boundSlashCommandCatalog(
        commands.map(command => ({
          name: command.name,
          description: command.description ?? '',
          hints: [],
        }))
      );
    },
    async generateCommitMessage(input) {
      const query = locationQuery(input.path);
      // Model reads wait for location plugins; RPC dispatch no longer does.
      await api.request(`/api/model/default?${query}`, { signal: input.signal });
      const result = z
        .object({ output: z.object({ message: z.string() }) })
        .parse(
          await post(
            `/api/rpc/kilocode.commit-message/generate?${query}`,
            { input: { path: input.path } },
            input.signal
          )
        );
      return result.output;
    },
    isUnavailableError: isKiloServerUnreachableError,
    updateCloudAgentMcp,
    reads: {
      ...reads,
      getBackgroundActivity: (id, directory, signal) =>
        readKilo2BackgroundActivity(api, id, directory, signal),
      getAgentBoard: (id, directory, signal, onDiagnostic) =>
        readKilo2AgentBoard(api, id, directory, signal, onDiagnostic),
    },
    terminals,
    worktree: {
      async listSessionIds(directory) {
        return (await list(directory)).map(info => info.id);
      },
      async getSession(directory, id) {
        try {
          const info = await session(id);
          return info.location.directory === directory ? { id, directory } : null;
        } catch (error) {
          if (error instanceof Kilo2HttpError && error.status === 404) return null;
          throw error;
        }
      },
      async children(directory, id) {
        return (await list(directory))
          .filter(info => info.parentID === id)
          .map(info => ({ id: info.id, directory }));
      },
      async abortSession(directory, sessionId) {
        if (!(await interrupt({ directory, sessionId })))
          throw new Error('Kilo v2 cancellation was not confirmed');
      },
      async stopSessionProcesses(directory, sessionId) {
        if (!(await interrupt({ directory, sessionId })))
          throw new Error('Kilo v2 cancellation was not confirmed');
        await stopSessionProcesses(sessionId);
      },
      async deleteSession(_directory, id) {
        await remove(kilo2SessionPath(id));
      },
      async closeTerminals(directory) {
        await kilo2Terminals.closeDirectory(directory);
      },
      async disposeDirectory(directory) {
        // V2 locations are process-owned caches. Cloud removes the directory after
        // session and PTY cleanup; there is no per-location disposal endpoint.
        if (
          (await list(directory)).length ||
          !(await terminals.isIdle(directory, AbortSignal.timeout(20_000)))
        )
          throw new Error('Kilo v2 directory still has native resources');
      },
    },
  };
}
