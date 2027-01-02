import { z } from 'zod';
import { setTimeout as sleep } from 'node:timers/promises';
import { boundSlashCommandCatalog } from '../../../src/shared/slash-commands.js';
import { createMessageId } from '../../../src/shared/message-id.js';
import { CLOUD_WAKEUP_INSTRUCTION_KEY } from '../../../src/shared/cloud-wakeup.js';
import { needsRegisteredAgents, resolveRuntimeAgent } from '../../../src/shared/agent-modes.js';
import { fetchKiloServer, type KiloServer } from '../kilo-server-auth.js';
import { DrainSessionError, isKiloServerUnreachableError } from '../kilo-api.js';
import { logToFile } from '../utils.js';
import type {
  Harness,
  HarnessSession,
  ModelCatalogCheck,
  ModelCatalogFailureKind,
} from './harness.js';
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
/**
 * The agent catalog fills in after a location's plugins start; `code` is the
 * readiness signal. Four bounded reads cover the observed startup window
 * without delaying a turn that does not depend on the catalog.
 */
const AGENT_CATALOG_READY_ATTEMPTS = 4;
const AGENT_CATALOG_READY_DELAY_MS = 250;
/**
 * Each catalog read gets its own bound. The turn signal has no deadline, so a
 * hung `/api/agent` read could otherwise consume the turn delivery deadline
 * before the prompt is sent.
 */
const AGENT_CATALOG_READ_TIMEOUT_MS = 3_000;
const agentCatalogSchema = z.array(z.object({ id: z.string() }));
const modelCatalogSchema = z.array(
  z.object({
    id: z.string(),
    providerID: z.string(),
    // Kilo v2's Model.Info lists the variants the model resolves. A malformed list is
    // unknown, not empty, so it keeps the requested variant instead of breaking the turn.
    variants: z
      .array(z.object({ id: z.string() }))
      .nullish()
      .catch(null),
  })
);
type ModelCatalogEntry = z.infer<typeof modelCatalogSchema>[number];
const catalogFailureSchema = z.object({
  kind: z.string(),
  status: z.number().int().optional(),
});
const catalogStatusSchema = z.object({ failure: catalogFailureSchema.nullish() });
type CatalogFailure = z.infer<typeof catalogFailureSchema>;
/** A settled catalog failure that a fresh runtime process can recover from. */
function transientCatalogFailureKind(failure: CatalogFailure): ModelCatalogFailureKind | undefined {
  if (failure.kind === 'network') return 'network';
  if (failure.kind === 'http' && failure.status === 500) return 'http';
  return undefined;
}
/**
 * One elapsed-time budget covers the model reads, status reads and sleeps of a
 * pre-dispatch catalog check. The Gateway catalog fetch continues in the
 * background after the first activation wait, so an empty list or an
 * unavailable status RPC is polled only inside that budget.
 */
const CATALOG_CHECK_BUDGET_MS = 10_000;
const CATALOG_STATUS_SETTLE_DELAY_MS = 250;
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
  catalogCheckBudgetMs?: number;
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
    `/api/experimental/session/${encodeURIComponent(sessionId)}/instructions/entries/${CLOUD_WAKEUP_INSTRUCTION_KEY}`;
  // A harness lives for one runtime. After a location's catalog matched or its
  // retries ran out, its plugins have started; later turns reuse the parsed list
  // to reconcile a stored variant without another read.
  const modelCatalogs = new Map<string, ModelCatalogEntry[]>();
  function findCatalogModel(catalog: readonly ModelCatalogEntry[] | undefined, model: string) {
    return catalog?.find(entry => entry.providerID === 'kilo' && entry.id === model);
  }
  /**
   * The pinned v2 `kilocode.gateway` catalog status RPC. It reports the stored
   * catalog result; it does not force a fetch. `rpc.unavailable` means the
   * location plugins have not registered the RPC yet, so the result is unknown.
   */
  async function readCatalogStatus(input: HarnessSession) {
    try {
      const raw = await api.request(
        `/api/rpc/kilocode.gateway/catalog.status?${locationQuery(input.directory)}`,
        { method: 'POST', body: { input: {} }, signal: input.signal }
      );
      const parsed = z.object({ output: catalogStatusSchema }).safeParse(raw);
      return parsed.success ? parsed.data.output : undefined;
    } catch {
      input.signal?.throwIfAborted();
      return undefined;
    }
  }
  async function checkModelCatalog(
    input: HarnessSession & { model: string }
  ): Promise<ModelCatalogCheck> {
    input.signal?.throwIfAborted();
    const deadline = Date.now() + (options.catalogCheckBudgetMs ?? CATALOG_CHECK_BUDGET_MS);
    const requestSignal = (): AbortSignal => {
      const timeout = AbortSignal.timeout(Math.max(1, deadline - Date.now()));
      return input.signal === undefined ? timeout : AbortSignal.any([input.signal, timeout]);
    };
    try {
      for (;;) {
        input.signal?.throwIfAborted();
        if (Date.now() >= deadline) return { state: 'unavailable' };
        const catalog = modelCatalogSchema.parse(
          await api.data(`/api/model?${locationQuery(input.directory)}`, {
            signal: requestSignal(),
          })
        );
        if (findCatalogModel(catalog, input.model)) {
          modelCatalogs.set(input.directory, catalog);
          return { state: 'ready' };
        }
        if (Date.now() >= deadline) return { state: 'unavailable' };
        const status = await readCatalogStatus({
          sessionId: input.sessionId,
          directory: input.directory,
          signal: requestSignal(),
        });
        input.signal?.throwIfAborted();
        const failure = status?.failure ?? undefined;
        if (failure) {
          const kind = transientCatalogFailureKind(failure);
          if (kind) {
            return {
              state: 'transient_failure',
              kind,
              ...(failure.status === undefined ? {} : { status: failure.status }),
            };
          }
          return { state: 'unavailable' };
        }
        // A settled healthy non-empty catalog with a missing model is not a
        // pending startup. An unavailable status RPC or an empty catalog may
        // still move from pending to failed while the Gateway fetch runs.
        if (status !== undefined && catalog.length > 0) return { state: 'unavailable' };
        const remaining = deadline - Date.now();
        if (remaining <= 0) return { state: 'unavailable' };
        await wait(Math.min(CATALOG_STATUS_SETTLE_DELAY_MS, remaining), input.signal);
      }
    } catch {
      input.signal?.throwIfAborted();
      return { state: 'unavailable' };
    }
  }
  // The registered agents of a location, read fresh for every selection that
  // depends on them. `architect` is the only accepted mode whose dispatch does.
  async function readRegisteredAgents(
    directory: string,
    signal?: AbortSignal
  ): Promise<ReadonlySet<string> | undefined> {
    try {
      for (let attempt = 0; ; attempt++) {
        signal?.throwIfAborted();
        // A hung read ends at its own deadline as unconfirmed; only a turn
        // abort is re-thrown below.
        const deadline = AbortSignal.timeout(AGENT_CATALOG_READ_TIMEOUT_MS);
        const readSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
        const agents = agentCatalogSchema.parse(
          await api.data(`/api/agent?${locationQuery(directory)}`, { signal: readSignal })
        );
        const ids = new Set(agents.map(agent => agent.id));
        // The catalog fills in after a location's plugins start; `code` is the
        // readiness signal. Without it the read proves nothing about absence.
        if (ids.has('code')) return ids;
        if (attempt >= AGENT_CATALOG_READY_ATTEMPTS - 1) return undefined;
        await wait(AGENT_CATALOG_READY_DELAY_MS, readSignal);
      }
    } catch (error) {
      // An aborted turn is a cancellation, not a catalog failure.
      signal?.throwIfAborted();
      options.log?.(
        `kilo2 agent_catalog_unavailable directory_read_failed error=${
          error instanceof Error ? error.message : String(error)
        }`
      );
      return undefined;
    }
  }
  // The catalog can be incomplete while location plugins start. Retry the
  // lookup, not the native call, which Kilo accepts before reporting a missing model.
  async function waitForModel(
    input: HarnessSession,
    model: string
  ): Promise<ModelCatalogEntry | undefined> {
    const cached = modelCatalogs.get(input.directory);
    if (cached) return findCatalogModel(cached, model);
    const path = `/api/model?${locationQuery(input.directory)}`;
    for (let attempt = 0; ; attempt++) {
      input.signal?.throwIfAborted();
      const catalog = modelCatalogSchema.parse(await api.data(path, { signal: input.signal }));
      const entry = findCatalogModel(catalog, model);
      const delay = MODEL_NOT_FOUND_RETRY_DELAYS_MS[attempt];
      // The native call owns the eventual model error and its transcript entry.
      if (delay === undefined || entry) {
        modelCatalogs.set(input.directory, catalog);
        return entry;
      }
      options.log?.(
        `kilo2 model_not_found sessionId=${input.sessionId} attempt=${attempt + 1} retryInMs=${delay}`
      );
      await wait(delay, input.signal);
    }
  }
  /**
   * A stored selection can carry a v1 variant id. Keep a listed variant, map the legacy
   * `instant` to `none` when the model offers it, and drop `thinking` when the model has no
   * variant at all. Every other selection stays as it is; the native call owns its own error.
   */
  function reconcileVariant(
    variant: string | undefined,
    model: ModelCatalogEntry | undefined
  ): string | undefined {
    if (!variant || !model) return variant;
    // Absent variants mean the model lists none; a malformed list leaves the selection alone.
    if (model.variants === null) return variant;
    if (model.variants?.some(item => item.id === variant)) return variant;
    if (variant === 'instant' && model.variants?.some(item => item.id === 'none')) return 'none';
    if (variant === 'thinking' && (model.variants?.length ?? 0) === 0) return undefined;
    return variant;
  }
  async function select(
    input: HarnessSession & { agent?: string; model?: string; variant?: string }
  ) {
    await options.lifecycle.waitForInterrupt(input.sessionId, input.signal);
    const resolveAgent = async () => {
      if (!input.agent) return undefined;
      // A repository or profile agent keeps its own id; only a catalog that is
      // ready and confirms the runtime registers no such agent permits the
      // alias fallback. An unreadable or incomplete catalog preserves the mode.
      const registered = needsRegisteredAgents(input.agent)
        ? await readRegisteredAgents(input.directory, input.signal)
        : undefined;
      return {
        agent: resolveRuntimeAgent(input.agent, registered),
        unconfirmed: needsRegisteredAgents(input.agent) && registered === undefined,
      };
    };
    const selectAgent = async (resolved: { agent: string; unconfirmed: boolean }) => {
      if (resolved.agent !== input.agent)
        options.log?.(
          `kilo2 agent_alias sessionId=${input.sessionId} mode=${input.agent} runtimeAgent=${resolved.agent}`
        );
      else if (resolved.unconfirmed)
        options.log?.(
          `kilo2 agent_catalog_unconfirmed sessionId=${input.sessionId} mode=${input.agent}`
        );
      await post(
        `${kilo2SessionPath(input.sessionId)}/agent`,
        { agent: resolved.agent },
        input.signal
      );
    };
    let resolved = await resolveAgent();
    if (resolved) await selectAgent(resolved);
    if (input.model) {
      const catalogModel = await waitForModel(input, input.model);
      const variant = reconcileVariant(input.variant, catalogModel);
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
      // The model wait proves the location's plugins have started. A catalog
      // read that ran before it could not see an agent registered late.
      if (resolved?.unconfirmed) {
        const confirmed = await resolveAgent();
        if (confirmed && confirmed.agent !== resolved.agent) {
          resolved = confirmed;
          await selectAgent(confirmed);
        }
      }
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
    async clearWakeupInstruction(sessionId) {
      await api.request(wakeupEntry(sessionId), {
        method: 'DELETE',
        signal: AbortSignal.timeout(5_000),
      });
    },
    supportsHistoryPreload: true,
    checkModelCatalog,
    async open(input) {
      try {
        const existing = await session(input.sessionId, input.signal);
        if (existing.location.directory !== input.directory)
          throw new Error('Kilo v2 session belongs to another directory');
      } catch (error) {
        if (!(error instanceof Kilo2HttpError && error.status === 404)) throw error;
        if (!input.freshAllocation && (await restoreKilo2History(api, input))) {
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
      async listSessions(directory) {
        return (await list(directory)).map(info => ({
          id: info.id,
          directory: info.location.directory,
          ...(info.parentID !== undefined ? { parentID: info.parentID } : {}),
        }));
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
      async children(directory, id, listing) {
        return (listing ?? (await list(directory)))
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
