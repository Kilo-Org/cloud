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
    { spec: ControlPlaneRouteSpec; key: string; pendingId?: string }
  >();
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
          if (reply.ok && reply.wakeup.state === 'pending') entry.pendingId = reply.wakeup.id;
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

  /**
   * Reconciles the process-local pending ID with the canonical Session DO
   * snapshot carried by route metadata. Metadata never clobbers a different
   * locally confirmed ID, and an explicit canonical null leaves local state
   * alone. A canonical ended state for the known (or unknown) ID clears a stale
   * instruction while keeping the ID so a later wakeup.end remains idempotent.
   */
  function reconcilePendingId(
    localId: string | undefined,
    metadata: ControlPlaneRouteSpec['cloudWakeupState']
  ): { pendingId?: string; clear: boolean } {
    if (metadata === undefined || metadata === null) return { pendingId: localId, clear: false };
    if (metadata.state === 'pending') {
      return { pendingId: localId ?? metadata.id, clear: false };
    }
    if (localId !== undefined && localId !== metadata.id) {
      return { pendingId: localId, clear: false };
    }
    return { pendingId: metadata.id, clear: true };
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
      const reconciled = reconcilePendingId(existing?.pendingId, spec.cloudWakeupState);
      routes.set(spec.kiloSessionId, {
        spec,
        key,
        ...(reconciled.pendingId === undefined ? {} : { pendingId: reconciled.pendingId }),
      });
      if (reconciled.clear) void clearInstruction(spec);
    },
    release,
    releaseKey,
    result(frame: Extract<ControlPlaneWrapperFrame, { type: 'wakeup.result' }>) {
      requests.get(frame.requestId)?.(frame.result);
    },
    async end(sessionId: string, id: string) {
      for (const entry of routes.values()) {
        if (entry.spec.sessionId !== sessionId || entry.pendingId !== id) continue;
        delete entry.pendingId;
        await clearInstruction(entry.spec);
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
