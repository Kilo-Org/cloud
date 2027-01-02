import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import type { ControlDiagnosticReporter } from '../../../src/shared/control-diagnostics.js';
import {
  cloudWakeupCommandSchema,
  type CloudWakeupReply,
} from '../../../src/shared/cloud-wakeup.js';
import type {
  ControlPlaneRouteSpec,
  ControlPlaneWrapperFrame,
} from '../../../src/shared/control-plane-protocol.js';
import pluginSource from './cloud-wakeup-plugin.mjs' with { type: 'text' };

const requestSchema = z
  .object({ sessionID: z.string().min(1).max(128), command: cloudWakeupCommandSchema })
  .strict();
const unavailable = { ok: false, error: 'Could not confirm the Cloud wakeup.' } as const;
type RequestFailure = 'deadline_expired' | 'send_failed' | 'closed';
type WakeupRequest = Extract<ControlPlaneWrapperFrame, { type: 'wakeup.request' }>;

export function createWrapperWakeups(options: {
  send(frame: WakeupRequest): boolean;
  clear(spec: ControlPlaneRouteSpec): Promise<void> | undefined;
  report: ControlDiagnosticReporter;
  requestTimeoutMs?: number;
}) {
  const credentials = new Map<string, string>();
  const routes = new Map<
    string,
    { spec: ControlPlaneRouteSpec; key: string; pendingId?: string; endedId?: string }
  >();
  const instructionClears = new Map<string, Promise<void>>();
  const requests = new Map<string, (result: CloudWakeupReply, failure?: RequestFailure) => void>();
  let endpoint: ReturnType<typeof start> | undefined;
  let plugin: Promise<{ root: string; package: string }> | undefined;

  function start() {
    return Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      maxRequestBodySize: 64 * 1024,
      async fetch(request) {
        const reject = (error: string, status: number) => {
          options.report('control.wakeup', { phase: 'wakeup_rejected', statusCode: status });
          return Response.json({ ok: false, error }, { status });
        };
        if (request.method !== 'POST' || new URL(request.url).pathname !== '/wakeups')
          return new Response(null, { status: 404 });
        const presented = request.headers.get('authorization');
        if (!presented?.startsWith('Bearer ') || presented.length !== 50)
          return reject('Invalid runtime secret.', 401);
        const token = Buffer.from(presented.slice(7));
        const input = requestSchema.safeParse(await request.json().catch(() => null));
        if (!input.success) return reject('Invalid wakeup request.', 400);
        const entry = routes.get(input.data.sessionID);
        const spec = entry?.spec;
        const expected = entry ? credentials.get(entry.key) : undefined;
        if (
          !expected ||
          token.byteLength !== expected.length ||
          !timingSafeEqual(Buffer.from(expected), token)
        )
          return reject('Invalid runtime secret or unknown root chat.', 403);
        if (!entry || !spec?.cloudWakeup || spec.kiloSessionId !== input.data.sessionID)
          return reject('Cloud wakeups require an eligible root chat.', 403);
        const requestId = crypto.randomUUID();
        const result = Promise.withResolvers<CloudWakeupReply>();
        if (requests.size >= 64) return reject('Too many wakeup requests.', 503);
        const settle = (reply: CloudWakeupReply, failure?: RequestFailure) => {
          if (!requests.delete(requestId)) return;
          if (failure)
            options.report('control.wakeup', {
              phase: failure,
              wakeupAction: input.data.command.action,
            });
          result.resolve(reply);
        };
        requests.set(requestId, settle);
        const timer = setTimeout(
          () => settle(unavailable, 'deadline_expired'),
          options.requestTimeoutMs ?? 10_000
        );
        try {
          if (
            !options.send({
              type: 'wakeup.request',
              requestId,
              sessionId: spec.sessionId,
              kiloSessionId: spec.kiloSessionId,
              command: input.data.command,
            })
          )
            settle(unavailable, 'send_failed');
          const reply = await result.promise;
          if (reply.ok && reply.wakeup.state === 'pending') {
            const current = routes.get(input.data.sessionID);
            if (current !== undefined) {
              current.pendingId = reply.wakeup.id;
              delete current.endedId;
            }
          }
          await awaitInstructionClears(input.data.sessionID);
          return Response.json(reply);
        } finally {
          clearTimeout(timer);
          requests.delete(requestId);
        }
      },
    });
  }

  async function install() {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cloud-wakeup-'));
    const directory = path.join(root, 'cloud-wakeup');
    try {
      await mkdir(directory);
      await writeFile(path.join(directory, 'server.mjs'), pluginSource, { mode: 0o644 });
      await chmod(root, 0o755);
      return { root, package: pathToFileURL(directory).href };
    } catch (error) {
      await rm(root, { recursive: true, force: true });
      throw error;
    }
  }

  function disconnected() {
    for (const settle of requests.values()) settle(unavailable, 'closed');
  }

  function release(sessionId: string) {
    for (const [id, entry] of routes) if (entry.spec.sessionId === sessionId) routes.delete(id);
  }

  function releaseKey(key: string) {
    credentials.delete(key);
  }

  async function clearInstruction(spec: ControlPlaneRouteSpec) {
    try {
      await options.clear(spec);
    } catch {
      options.report('control.wakeup', { phase: 'wakeup_cleanup_failed' });
    }
  }

  function clearInstructionForPending(
    spec: ControlPlaneRouteSpec,
    pendingId: string
  ): Promise<void> {
    const current = routes.get(spec.kiloSessionId);
    if (
      current !== undefined &&
      current.pendingId !== undefined &&
      current.pendingId !== pendingId
    ) {
      return Promise.resolve();
    }
    return clearInstruction(spec);
  }

  function enqueueInstructionClear(spec: ControlPlaneRouteSpec, pendingId: string): Promise<void> {
    const sessionId = spec.kiloSessionId;
    const previous = instructionClears.get(sessionId);
    const started =
      previous === undefined
        ? clearInstructionForPending(spec, pendingId)
        : previous.catch(() => undefined).then(() => clearInstructionForPending(spec, pendingId));
    const next = started.finally(() => {
      if (instructionClears.get(sessionId) === next) instructionClears.delete(sessionId);
    });
    instructionClears.set(sessionId, next);
    return next;
  }

  async function awaitInstructionClears(sessionId: string): Promise<void> {
    while (true) {
      const pending = instructionClears.get(sessionId);
      if (pending === undefined) return;
      await pending;
    }
  }

  /**
   * Reconciles the process-local active pending ID and retained ended ID with
   * the canonical Session DO snapshot carried by route metadata. Metadata never
   * clobbers a different locally confirmed active ID, and an explicit canonical
   * null leaves local state alone. A canonical ended state clears a stale
   * instruction for the ended ID and retains that ID separately from active
   * pending state so it cannot block adopting a newer pending wakeup.
   */
  function reconcileWakeupState(
    localPendingId: string | undefined,
    localEndedId: string | undefined,
    metadata: ControlPlaneRouteSpec['cloudWakeupState']
  ): { pendingId?: string; endedId?: string; clear: boolean } {
    if (metadata === undefined || metadata === null)
      return { pendingId: localPendingId, endedId: localEndedId, clear: false };
    if (metadata.state === 'pending') {
      if (localPendingId !== undefined)
        return { pendingId: localPendingId, endedId: localEndedId, clear: false };
      return { pendingId: metadata.id, endedId: undefined, clear: false };
    }
    if (localPendingId !== undefined && localPendingId !== metadata.id)
      return { pendingId: localPendingId, endedId: localEndedId, clear: false };
    return { pendingId: undefined, endedId: metadata.id, clear: true };
  }

  return {
    async environment(spec: ControlPlaneRouteSpec, key: string, env: Record<string, string>) {
      const trustedEnv = { ...env };
      delete trustedEnv.KILO_CLOUD_WAKEUP_PLUGIN;
      delete trustedEnv.KILO_CLOUD_WAKEUP_SECRET;
      if (!spec.cloudWakeup) return trustedEnv;
      endpoint ??= start();
      plugin ??= install().catch(error => {
        plugin = undefined;
        throw error;
      });
      let secret = credentials.get(key);
      if (!secret) {
        secret = randomBytes(32).toString('base64url');
        credentials.set(key, secret);
      }
      return {
        ...trustedEnv,
        KILO_CLOUD_WAKEUP_SECRET: secret,
        KILO_CLOUD_WAKEUP_PLUGIN: JSON.stringify({
          package: (await plugin).package,
          options: { url: new URL('/wakeups', endpoint.url).href },
        }),
      };
    },
    register(spec: ControlPlaneRouteSpec, key: string) {
      if (!spec.cloudWakeup) {
        release(spec.sessionId);
        return;
      }
      const existing = routes.get(spec.kiloSessionId);
      const reconciled = reconcileWakeupState(
        existing?.pendingId,
        existing?.endedId,
        spec.cloudWakeupState
      );
      const entry: {
        spec: ControlPlaneRouteSpec;
        key: string;
        pendingId?: string;
        endedId?: string;
      } = existing ?? { spec, key };
      entry.spec = spec;
      entry.key = key;
      if (reconciled.pendingId === undefined) delete entry.pendingId;
      else entry.pendingId = reconciled.pendingId;
      if (reconciled.endedId === undefined) delete entry.endedId;
      else entry.endedId = reconciled.endedId;
      routes.set(spec.kiloSessionId, entry);
      if (reconciled.clear && reconciled.endedId !== undefined)
        void enqueueInstructionClear(spec, reconciled.endedId);
    },
    release,
    releaseKey,
    result(frame: Extract<ControlPlaneWrapperFrame, { type: 'wakeup.result' }>) {
      requests.get(frame.requestId)?.(frame.result);
    },
    async end(sessionId: string, id: string) {
      for (const entry of routes.values()) {
        if (entry.spec.sessionId !== sessionId) continue;
        if (entry.pendingId !== undefined) {
          if (entry.pendingId !== id) continue;
          delete entry.pendingId;
        } else if (entry.endedId !== id) {
          continue;
        }
        delete entry.endedId;
        await enqueueInstructionClear(entry.spec, id);
      }
    },
    disconnected,
    async stop() {
      disconnected();
      routes.clear();
      credentials.clear();
      await endpoint?.stop(true);
      if (plugin) await rm((await plugin).root, { recursive: true, force: true });
    },
    ports: () => (endpoint?.port === undefined ? [] : [endpoint.port]),
  };
}
