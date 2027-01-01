import { z } from 'zod';
import {
  parseRuntimeHarness,
  REVIEW_BASE_BRANCH_HEADER,
  REVIEW_BASE_BRANCH_VERSION,
  REVIEW_EXPECTED_HEAD_HEADER,
  REVIEW_EXPECTED_HEAD_VERSION,
  REVIEW_PUBLICATION_HEADER,
  REVIEW_PUBLICATION_VERSION,
  RUNTIME_HARNESS_HEADER,
  RUNTIME_HARNESSES,
  RUNTIME_INSTRUCTIONS_HEADER,
  RUNTIME_INSTRUCTIONS_VERSION,
  RUNTIME_WEB_SEARCH_HEADER,
  RUNTIME_WEB_SEARCH_VERSION,
  type RuntimeHarness,
  WORKSPACE_CONFIGURATION_HEADER,
  WORKSPACE_CONFIGURATION_VERSION,
  FRESH_ALLOCATION_HEADER,
  FRESH_ALLOCATION_VERSION,
  WORKTREE_RUNTIME_HEADER,
  WORKTREE_RUNTIME_VERSION,
} from '../../shared/control-plane-runtime-contract.js';
import {
  CLOUD_WAKEUP_CAPABILITY,
  CLOUD_WAKEUP_HEADER,
  CLOUD_WAKEUP_STATE_CAPABILITY,
  CLOUD_WAKEUP_STATE_HEADER,
} from '../../shared/cloud-wakeup.js';
import { sandboxCredentialMatchesHash } from '../../sandbox-control/credential.js';
import {
  rejectSandboxWrapperUpgrade,
  type SandboxLaunch,
} from '../../sandbox-control/socket-admission.js';
import { PROVIDER_DESCRIPTORS } from '../../shared/sandbox-provider.js';
import {
  logControlDiagnostic,
  type ControlDiagnosticFields,
} from '../../sandbox-control/diagnostics.js';
import type { ControlPlaneWrapperFrame } from '../../shared/control-plane-protocol.js';
import { SandboxRuntimeVersionSchema } from '../../shared/sandbox-status.js';
import type { AgentSandboxProvider } from '../../types.js';
import type { AllocationState } from './allocation.js';
import type { DispatchOptions, Platform } from './platform.js';
import type { StoredProviderPin } from './provider-adapters.js';
import { readObservedRuntimeVersions } from './runtime-identity.js';

const CREDENTIAL_HASH_KEY = 'wrapper_credential_hash';
/** The newest wrapper connection and its ordinal, which counts up for the life of the sandbox. */
const RUNTIME_PROXY_CONNECTION_KEY = 'runtime_proxy_connection';
const wrapperSocketAttachmentSchema = z.object({
  credential: z.string().nullable(),
  helloDeadlineAt: z.number().finite().nonnegative().optional(),
  allocationId: z.string().optional(),
  connectionId: z.string().optional(),
  wrapperId: z.string().optional(),
  heartbeatAck: z.literal(true).optional(),
  workspaceSnapshots: z.literal(true).optional(),
  cloudWakeups: z.literal(true).optional(),
  cloudWakeupState: z.literal(true).optional(),
  redactsNamedSecrets: z.literal(true).optional(),
  installsSkillsSh: z.literal(true).optional(),
  worktreeGit: z.literal(true).optional(),
  startCommands: z.literal(true).optional(),
  transferGrants: z.literal(true).optional(),
  previewTunnel: z.literal(true).optional(),
  supportsGitSigning: z.literal(true).optional(),
  /** The wrapper advertised the automatic-git fields and the outcome branch. */
  autoGit: z.literal(true).optional(),
  /** The wrapper runs sandbox v1 interactive terminals (`sandbox.terminal.*`). */
  sandboxTerminals: z.literal(true).optional(),
  workspaceConfiguration: z.literal(true).optional(),
  freshAllocation: z.literal(true).optional(),
  runtimeInstructions: z.literal(true).optional(),
  runtimeWebSearch: z.literal(true).optional(),
  runtimeCapability: z.literal('worktree').optional(),
  runtimeHarness: z.enum(RUNTIME_HARNESSES).optional(),
  /** The wrapper advertised review-publication target support on the upgrade. */
  reviewPublication: z.literal(true).optional(),
  /** The wrapper advertised review expected-head commit support on the upgrade. */
  reviewExpectedHead: z.literal(true).optional(),
  reviewBaseBranch: z.literal(true).optional(),
  kiloCliVersion: SandboxRuntimeVersionSchema.optional(),
  wrapperVersion: SandboxRuntimeVersionSchema.optional(),
  billingCheckedAt: z.number().finite().nonnegative().optional(),
});
type WrapperSocketAttachment = z.infer<typeof wrapperSocketAttachmentSchema>;

export function runtimeHarnessField(runtimeHarness: RuntimeHarness | undefined) {
  return runtimeHarness === undefined ? {} : { runtimeHarness };
}

/**
 * The wrapper's sockets and what binds them. A socket's attachment is the only state that survives
 * hibernation: it says which allocation and connection the socket serves, its hello deadline until
 * the hello is admitted, and what the wrapper advertised. Every loop reads the attachment through
 * the wrapper schema, which a status socket's attachment fails, so status sockets never count here.
 * Also owns the credential hash a hello must present and the connection ordinal.
 */
export function createWrapperLink(ctx: DurableObjectState) {
  /** Sockets whose hello waits on provider validation, so a second hello is ignored meanwhile. */
  const pendingHellos = new WeakSet<WebSocket>();
  const attachment = (ws: WebSocket): WrapperSocketAttachment | null => {
    const parsed = wrapperSocketAttachmentSchema.safeParse(ws.deserializeAttachment());
    return parsed.success ? parsed.data : null;
  };
  return {
    attachment,
    /** Replaces a socket's attachment; a wrapper socket survives hibernation only through it. */
    write(ws: WebSocket, value: WrapperSocketAttachment): void {
      ws.serializeAttachment(value);
    },
    /** Accepts a new wrapper socket with its first attachment, which it hibernates with. */
    accept(ws: WebSocket, value: WrapperSocketAttachment): void {
      ctx.acceptWebSocket(ws);
      ws.serializeAttachment(value);
    },
    /** The socket of the allocation's current connection, or null. */
    bound(state: AllocationState): WebSocket | null {
      if (
        state.kind !== 'connected' ||
        state.allocationId === null ||
        state.connectionId === null
      ) {
        return null;
      }
      for (const ws of ctx.getWebSockets()) {
        const current = attachment(ws);
        if (
          current?.allocationId === state.allocationId &&
          current.connectionId === state.connectionId
        ) {
          return ws;
        }
      }
      return null;
    },
    send(ws: WebSocket, frame: ControlPlaneWrapperFrame): boolean {
      try {
        ws.send(JSON.stringify(frame));
        return true;
      } catch {
        return false;
      }
    },
    capturesWorkspace: (ws: WebSocket) => attachment(ws)?.workspaceSnapshots === true,
    runsTerminals: (ws: WebSocket) => attachment(ws)?.sandboxTerminals === true,
    /** Whether any socket is open on this sandbox, a status socket included. */
    socketsOpen: () => ctx.getWebSockets().length > 0,
    /** The hash of the credential a wrapper hello must present. */
    expected: () => ctx.storage.get<string>(CREDENTIAL_HASH_KEY),
    /**
     * Makes a hello with the credential of this hash acceptable, as a storage entry, so it is
     * written in one put with other keys.
     */
    expect: (hash: string) => ({ [CREDENTIAL_HASH_KEY]: hash }),
    /** Whether a wrapper hello may present `credential`, or why not. */
    async accepts(
      credential: string
    ): Promise<'accepted' | 'missing_credential_hash' | 'credential_mismatch'> {
      const storedHash = await ctx.storage.get<string>(CREDENTIAL_HASH_KEY);
      if (typeof storedHash !== 'string' || storedHash.length === 0)
        return 'missing_credential_hash';
      return (await sandboxCredentialMatchesHash(credential, storedHash))
        ? 'accepted'
        : 'credential_mismatch';
    },
    /** The ordinal of `connectionId` if it is the newest stamped connection, else 0. */
    connectionOrdinal(connectionId: string): number {
      const stamp = ctx.storage.kv.get<{ connectionId: string; ordinal: number }>(
        RUNTIME_PROXY_CONNECTION_KEY
      );
      return stamp?.connectionId === connectionId ? stamp.ordinal : 0;
    },
    helloPending: (ws: WebSocket) => pendingHellos.has(ws),
    holdHello(ws: WebSocket): void {
      pendingHellos.add(ws);
    },
    releaseHello(ws: WebSocket): void {
      pendingHellos.delete(ws);
    },
    /** Sockets of `allocationId` that are open and still waiting for their hello. */
    handshakes(allocationId: string): number {
      return ctx.getWebSockets().filter(ws => {
        const current = attachment(ws);
        return (
          ws.readyState === WebSocket.OPEN &&
          current?.helloDeadlineAt !== undefined &&
          current.allocationId === allocationId
        );
      }).length;
    },
    earliestHelloDeadlineAt(): number | null {
      let earliest: number | null = null;
      for (const ws of ctx.getWebSockets()) {
        const deadline = attachment(ws)?.helloDeadlineAt;
        if (ws.readyState === WebSocket.OPEN && deadline !== undefined) {
          earliest = Math.min(earliest ?? Infinity, deadline);
        }
      }
      return earliest;
    },
    expireUnbound(now: number): void {
      for (const ws of ctx.getWebSockets()) {
        const deadline = attachment(ws)?.helloDeadlineAt;
        if (deadline !== undefined && deadline <= now) {
          ws.serializeAttachment({ credential: null });
          ws.close(1008, 'Hello timeout');
        }
      }
    },
    /**
     * Binds `ws` as its allocation's new connection: stamps the connection ordinal when asked,
     * replaces the allocation's other connections and stores the binding. `disconnect` runs for
     * each replaced socket before it is closed, since its close handler may not run. Returns the
     * new connection id.
     */
    bind(
      ws: WebSocket,
      binding: Omit<WrapperSocketAttachment, 'connectionId'> & { allocationId: string },
      stampOrdinal: boolean,
      disconnect: (socket: WebSocket) => void
    ): string {
      const connectionId = crypto.randomUUID();
      if (stampOrdinal) {
        const previous = ctx.storage.kv.get<{ ordinal: number }>(RUNTIME_PROXY_CONNECTION_KEY);
        ctx.storage.kv.put(RUNTIME_PROXY_CONNECTION_KEY, {
          connectionId,
          ordinal: (previous?.ordinal ?? 0) + 1,
        });
      }
      for (const other of ctx.getWebSockets()) {
        if (other === ws) continue;
        const current = attachment(other);
        if (current?.allocationId !== binding.allocationId || current.connectionId === undefined)
          continue;
        disconnect(other);
        // The attachment stays: the connectionId fence, not the cleared binding,
        // is what stops a replaced socket's late close from disconnecting.
        try {
          other.close(1000, 'replaced');
        } catch {
          // Socket already closed.
        }
      }
      ws.serializeAttachment({ ...binding, connectionId } satisfies WrapperSocketAttachment);
      return connectionId;
    },
    /**
     * Closes the sockets of a connection whose heartbeat timed out, keeping only their credential.
     * `disconnect` runs for each first.
     */
    closeTimedOut(
      allocationId: string,
      connectionId: string,
      disconnect: (socket: WebSocket) => void
    ): void {
      for (const ws of ctx.getWebSockets()) {
        const current = attachment(ws);
        if (current?.allocationId === allocationId && current.connectionId === connectionId) {
          disconnect(ws);
          ws.serializeAttachment({ credential: current.credential ?? null });
          try {
            ws.close(1000, 'heartbeat timeout');
          } catch {
            // Socket already closed.
          }
        }
      }
    },
  };
}

export type WrapperLink = ReturnType<typeof createWrapperLink>;

/** The owners hello admission asks. Each answer is read when it is used. */
export type WrapperOwners = {
  wrapper: WrapperLink;
  allocation: { read(): Promise<AllocationState> };
  provider: { pin(): StoredProviderPin | null; kind(): AgentSandboxProvider };
};

/**
 * Whether a wrapper of `allocationId` holding `credential` may connect now. Every refusal and the
 * acceptance are logged under `diagnosticEvent`.
 */
export async function validateAllocationCredential(
  platform: Platform,
  owners: WrapperOwners,
  allocationId: string,
  credential: string | null,
  runtimeHarness?: RuntimeHarness,
  diagnosticEvent = 'hello_admission'
): Promise<boolean> {
  const state = await owners.allocation.read();
  const admission = {
    sandboxId: platform.sandboxId,
    allocationName: owners.provider.pin()?.allocationName ?? platform.sandboxId,
    runtimeHarness,
    allocationKind: state.kind,
    expectedAllocationId: state.allocationId,
    receivedAllocationId: allocationId,
    credentialPresent: credential !== null,
  };
  const reject = (reason: string, extra: ControlDiagnosticFields = {}): boolean => {
    logControlDiagnostic(diagnosticEvent, { ...admission, accepted: false, reason, ...extra });
    return false;
  };
  if (
    PROVIDER_DESCRIPTORS[owners.provider.kind()].requiresCustomerCredential &&
    owners.provider.pin()?.byoc === undefined
  )
    return reject('byoc_credential_missing');
  if (state.kind === 'stopped' || state.kind === 'stopping') {
    return reject(`allocation_${state.kind}`);
  }
  if (state.allocationId === null || allocationId !== state.allocationId) {
    return reject('allocation_mismatch');
  }
  if (credential === null) return reject('missing_credential');
  const verdict = await owners.wrapper.accepts(credential);
  if (verdict === 'missing_credential_hash')
    return reject('missing_credential_hash', { credentialHashPresent: false });
  if (verdict === 'credential_mismatch')
    return reject('credential_mismatch', { credentialHashPresent: true });
  logControlDiagnostic(diagnosticEvent, { ...admission, accepted: true, reason: 'accepted' });
  return true;
}

/**
 * Accepts a wrapper's WebSocket upgrade for a verified launch credential; call it on the serial
 * queue. At most two sockets of one allocation may wait for their hello at once, and each records
 * the capabilities its upgrade headers advertised and a hello deadline.
 */
export async function acceptWrapperSocket(
  platform: Platform,
  owners: WrapperOwners,
  request: Request,
  launch: SandboxLaunch | null
): Promise<Response> {
  if (
    launch === null ||
    launch.sandboxId !== platform.sandboxId ||
    !(await validateAllocationCredential(platform, owners, launch.allocationId, launch.credential))
  ) {
    return rejectSandboxWrapperUpgrade();
  }
  owners.wrapper.expireUnbound(Date.now());
  if (owners.wrapper.handshakes(launch.allocationId) >= 2) {
    const pair = new WebSocketPair();
    pair[1].accept();
    pair[1].close(1013, 'Handshake capacity');
    return new Response(null, { status: 101, webSocket: pair[0] });
  }
  const pair = new WebSocketPair();
  const observedRuntime = readObservedRuntimeVersions(request.headers);
  owners.wrapper.accept(pair[1], {
    credential: launch.credential,
    allocationId: launch.allocationId,
    ...(request.headers.get(WORKTREE_RUNTIME_HEADER) === WORKTREE_RUNTIME_VERSION
      ? { runtimeCapability: 'worktree' as const }
      : {}),
    ...(request.headers.get(WORKSPACE_CONFIGURATION_HEADER) === WORKSPACE_CONFIGURATION_VERSION
      ? { workspaceConfiguration: true as const }
      : {}),
    ...(request.headers.get(FRESH_ALLOCATION_HEADER) === FRESH_ALLOCATION_VERSION
      ? { freshAllocation: true as const }
      : {}),
    ...(request.headers.get(RUNTIME_INSTRUCTIONS_HEADER) === RUNTIME_INSTRUCTIONS_VERSION
      ? { runtimeInstructions: true as const }
      : {}),
    ...(request.headers.get(RUNTIME_WEB_SEARCH_HEADER) === RUNTIME_WEB_SEARCH_VERSION
      ? { runtimeWebSearch: true as const }
      : {}),
    ...(request.headers.get(REVIEW_PUBLICATION_HEADER) === REVIEW_PUBLICATION_VERSION
      ? { reviewPublication: true as const }
      : {}),
    ...(request.headers.get(REVIEW_EXPECTED_HEAD_HEADER) === REVIEW_EXPECTED_HEAD_VERSION
      ? { reviewExpectedHead: true as const }
      : {}),
    ...(request.headers.get(REVIEW_BASE_BRANCH_HEADER) === REVIEW_BASE_BRANCH_VERSION
      ? { reviewBaseBranch: true as const }
      : {}),
    ...(request.headers.get(CLOUD_WAKEUP_HEADER) === CLOUD_WAKEUP_CAPABILITY
      ? { cloudWakeups: true as const }
      : {}),
    ...(request.headers.get(CLOUD_WAKEUP_STATE_HEADER) === CLOUD_WAKEUP_STATE_CAPABILITY
      ? { cloudWakeupState: true as const }
      : {}),
    ...runtimeHarnessField(parseRuntimeHarness(request.headers.get(RUNTIME_HARNESS_HEADER))),
    ...(observedRuntime.kiloCliVersion === null
      ? {}
      : { kiloCliVersion: observedRuntime.kiloCliVersion }),
    ...(observedRuntime.wrapperVersion === null
      ? {}
      : { wrapperVersion: observedRuntime.wrapperVersion }),
    helloDeadlineAt: Date.now() + platform.timers().wrapperHelloMs,
  });
  await platform.reschedule();
  return new Response(null, { status: 101, webSocket: pair[0] });
}

/**
 * Ends a connection whose heartbeat timed out: the allocation learns first, then its sockets close.
 * A server-side close drops the wrapper without a `webSocketClose`, so each socket's outstanding
 * control requests are failed here instead of waiting out the full request timeout.
 */
export async function closeWrapperConnection(
  platform: Platform,
  owners: { wrapper: WrapperLink; pending: { disconnect(socket: WebSocket): void } },
  state: AllocationState,
  options?: DispatchOptions
): Promise<void> {
  if (state.allocationId === null || state.connectionId === null) return;
  await platform.dispatch(
    {
      type: 'socket-closed',
      at: Date.now(),
      allocationId: state.allocationId,
      connectionId: state.connectionId,
      origin: 'heartbeat_timeout',
    },
    undefined,
    options
  );
  owners.wrapper.closeTimedOut(state.allocationId, state.connectionId, socket =>
    owners.pending.disconnect(socket)
  );
}
