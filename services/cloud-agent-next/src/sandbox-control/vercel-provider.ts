import { withTimeout } from '@kilocode/worker-utils';
import { z } from 'zod';
import { AgentSandboxUnavailableError } from '../agent-sandbox/protocol.js';
import {
  VercelSandboxRestClient,
  VercelSandboxRestError,
  type ExecuteCommandInput,
  type VercelSandboxCommand,
  type VercelSandboxSession,
} from '../agent-sandbox/vercel/vercel-sandbox-rest-client.js';
import type { VercelSandboxRuntimeConfig } from '../agent-sandbox/vercel/vercel-runtime-config.js';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { DEADLINE_MS } from './deadlines.js';
import { logControlDiagnostic } from './diagnostics.js';
import type { SecretBinding } from '../auth.js';
import { runtimeProxyOriginProof } from '../runtime-credential-proxy-origin.js';
import { configuredVercelForwardUrl } from '../scm-broker/targets.js';
import { verifiedVercelSandboxIdentityContract } from '../scm-broker/vercel-identity.js';
import type { VercelSandboxNetworkPolicy } from '../agent-sandbox/vercel/vercel-sandbox-rest-client.js';
import {
  buildControlCredentialPolicy,
  buildControlNetworkPolicy,
  type SessionCredentialGrant,
} from './session-credentials.js';
import { restrictVercelEgress } from './vercel-network-policy.js';
import type { ObserveResult } from './provider.js';
import type { ProviderAdapter, ProviderCreateIntent } from './provider.js';
import { ProviderCreationError, SandboxNetworkPolicyError } from './provider.js';
import { CONTROL_WRAPPER_LOG_PATH } from './container-paths.js';
import { readControlWrapperLog } from './control-wrapper-log.js';

const LOG_MAX_BYTES = 1024 * 1024;

const ACTIVE_STATUSES = new Set<VercelSandboxSession['status']>([
  'pending',
  'running',
  'snapshotting',
  'stopping',
]);
const TERMINAL_STATUSES = new Set<VercelSandboxSession['status']>(['stopped', 'failed', 'aborted']);

// Not strict: a stored ref outlives a deploy. A Worker that is rolled back must still decode a ref
// that a newer Worker wrote, or it cannot stop, lease or admit that allocation. Unknown fields are
// dropped, and the adapter trusts only the fields below.
const providerRefSchema = z.object({
  sandboxName: z.string().min(1),
  sessionId: z.string().min(1),
  startSource: z.literal('repository').optional(),
  metadata: z
    .object({
      region: z.string().min(1).max(128),
      sourceSnapshotId: z.string().min(1).max(128).optional(),
      instanceType: z.enum(['small', 'large']).optional(),
    })
    .optional(),
});

export type VercelProviderRef = z.infer<typeof providerRefSchema>;

export const vercelProviderLocatorSchema = z
  .object({
    teamId: z.string().min(1),
    projectId: z.string().min(1),
    snapshotId: z.string().min(1),
    runtimeBuildId: z.string().min(1),
    runtime: z.literal('node24'),
  })
  .strict();
export type VercelProviderLocator = z.infer<typeof vercelProviderLocatorSchema>;

export type VercelControlRestClient = {
  createSandbox: VercelSandboxRestClient['createSandbox'];
  inspectByName: VercelSandboxRestClient['inspectByName'];
  getSession: VercelSandboxRestClient['getSession'];
  executeCommand: (
    sessionId: string,
    input: ExecuteCommandInput & { wait: false }
  ) => Promise<VercelSandboxCommand>;
  extendSessionTimeout: VercelSandboxRestClient['extendSessionTimeout'];
  stopSession: VercelSandboxRestClient['stopSession'];
  readFile: VercelSandboxRestClient['readFile'];
  updateNetworkPolicy: VercelSandboxRestClient['updateNetworkPolicy'];
};

export function encodeVercelProviderRef(ref: VercelProviderRef): string {
  return JSON.stringify(ref);
}

function encodeVercelSessionProviderRef(
  runtime: VercelProviderRef,
  session: VercelSandboxSession
): string {
  const instanceType =
    session.vcpus === 2 && session.memory === 4096
      ? 'small'
      : session.vcpus === 4 && session.memory === 8192
        ? 'large'
        : undefined;
  const metadata = providerRefSchema.shape.metadata.safeParse({
    region: session.region,
    ...(instanceType === undefined ? {} : { instanceType }),
    ...(session.sourceSnapshotId === undefined
      ? {}
      : { sourceSnapshotId: session.sourceSnapshotId }),
  });
  return encodeVercelProviderRef({
    sandboxName: runtime.sandboxName,
    sessionId: runtime.sessionId,
    ...(runtime.startSource === undefined ? {} : { startSource: runtime.startSource }),
    ...(metadata.success ? { metadata: metadata.data } : {}),
  });
}

export function decodeVercelProviderRef(raw: string | null): VercelProviderRef | null {
  if (raw === null) return null;
  try {
    const parsed = providerRefSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function classifyVercelSessionStatus(status: VercelSandboxSession['status']): ObserveResult {
  if (ACTIVE_STATUSES.has(status)) return 'active';
  if (TERMINAL_STATUSES.has(status)) return 'terminal';
  return 'unknown';
}

function isNotFound(error: unknown): boolean {
  return error instanceof VercelSandboxRestError && error.status === 404;
}

/** The egress allowlist of the provider pin, with the logical sandbox that owns the egress route. */
export type VercelRestrictedEgress = { allowlist: readonly string[]; logicalSandboxId: string };

/**
 * The network policy of one sandbox, at create and at each credential refresh.
 * Without an allowlist it is the open policy of today; with one it is the
 * restricted policy, or `invalid_configuration` when it cannot be built.
 */
function buildSandboxNetworkPolicy(
  grants: readonly SessionCredentialGrant[],
  handles: ReadonlyMap<string, readonly string[]> | undefined,
  env: { WORKER_URL?: string } | undefined,
  restricted: VercelRestrictedEgress | undefined,
  originProof: string | undefined
): VercelSandboxNetworkPolicy {
  if (restricted === undefined) return buildControlNetworkPolicy(grants, handles, env, originProof);
  const forwardURL = configuredVercelForwardUrl(env ?? {}, restricted.logicalSandboxId);
  const policy =
    forwardURL === null || !verifiedVercelSandboxIdentityContract
      ? null
      : restrictVercelEgress(
          buildControlCredentialPolicy(grants, handles, originProof),
          restricted.allowlist,
          {
            forwardURL,
            workerHost: new URL(forwardURL).hostname,
          }
        );
  if (policy === null) throw new SandboxNetworkPolicyError();
  return policy;
}

export function createVercelProviderAdapter(deps: {
  sandboxName: string;
  env?: { WORKER_URL?: string; NEXTAUTH_SECRET?: SecretBinding };
  /** The invocation's context, for a secret read's bundle revalidation. */
  ctx?: SecretsExecutionContext;
  restrictedEgress?: VercelRestrictedEgress;
  config?: VercelSandboxRuntimeConfig;
  restClient?: VercelControlRestClient;
  now?: () => number;
  /**
   * Authoritative contained grants for this sandbox, read at create and on
   * every credential refresh. Required: a Vercel sandbox must never open
   * without a network policy derived from current grants, and a reader failure
   * must prevent the REST create.
   */
  readContainedGrants: () => Promise<readonly SessionCredentialGrant[]>;
  readAcceptedRuntimeProxyHandles?: () => Promise<ReadonlyMap<string, readonly string[]>>;
}): ProviderAdapter {
  const config = deps.config;
  if (!config) {
    const unavailable = async (): Promise<never> => {
      throw new ProviderCreationError('invalid_configuration');
    };
    return {
      ensureBillingAdmission: unavailable,
      create: unavailable,
      launch: unavailable,
      observe: async () => ({ status: 'unknown' }),
      stop: async () => 'retryable',
      ensureLeaseAtLeast: unavailable,
      logs: async () => 'Vercel sandbox runtime configuration is unavailable',
      applyContainedCredentials: unavailable,
    };
  }
  const restClient =
    deps.restClient ??
    new VercelSandboxRestClient({
      accessToken: config.accessToken,
      teamId: config.teamId,
      scope: config.scope,
      projectId: config.projectId,
      fetch,
    });
  const now = deps.now ?? Date.now;
  // Grants carry the logical sandbox id, which the Sandbox DO uses as this
  // sandbox's egress id when it checks the runtime proxy origin proof.
  const controlNetworkPolicy = async (grants: readonly SessionCredentialGrant[]) => {
    const sandboxId = grants[0]?.sandboxId;
    const originProof =
      sandboxId === undefined
        ? null
        : await runtimeProxyOriginProof(deps.env ?? {}, sandboxId, deps.ctx);
    return buildSandboxNetworkPolicy(
      grants,
      await deps.readAcceptedRuntimeProxyHandles?.(),
      deps.env,
      deps.restrictedEgress,
      originProof ?? undefined
    );
  };
  const decodeOwnedProviderRef = (ref: string | null): VercelProviderRef | null => {
    const parsed = decodeVercelProviderRef(ref);
    return parsed?.sandboxName === deps.sandboxName ? parsed : null;
  };
  const ensureBillingAdmission: ProviderAdapter['ensureBillingAdmission'] = async (
    _ref,
    billing
  ) => {
    if (billing) {
      throw new AgentSandboxUnavailableError(
        'Container billing admission is unavailable for Vercel sandbox sessions',
        'billing_blocked'
      );
    }
  };

  return {
    environmentSnapshots: { provider: 'vercel', phase: 'create' },
    ensureBillingAdmission,
    describeRuntime(ref) {
      const parsed = decodeOwnedProviderRef(ref);
      if (parsed === null) return undefined;
      return {
        provider: 'vercel',
        sandboxId: parsed.sandboxName,
        instanceId: parsed.sessionId,
        ...(parsed.metadata?.instanceType === undefined
          ? {}
          : { instanceType: parsed.metadata.instanceType }),
        ...(parsed.metadata === undefined ? {} : { region: parsed.metadata.region }),
        snapshotId: parsed.metadata?.sourceSnapshotId ?? config.snapshotId,
        runtimeBuildId: config.runtimeBuildId,
        startSource: 'snapshot',
      };
    },
    async create(intent: ProviderCreateIntent) {
      // Read the authoritative grants and build the policy before the REST
      // create: the sandbox must never open with an empty or stale policy, so a
      // reader failure prevents the create entirely.
      const networkPolicy = await controlNetworkPolicy(await deps.readContainedGrants());
      const created = await restClient
        .createSandbox({
          name: intent.allocationName ?? deps.sandboxName,
          operationId: intent.intentId,
          runtimeBuildId: config.runtimeBuildId,
          source: {
            type: 'snapshot',
            snapshotId: intent.snapshot?.snapshotId ?? config.snapshotId,
          },
          runtime: config.runtime,
          timeoutMs: config.initialTimeoutMs,
          ...(config.resources === undefined ? {} : { resources: config.resources }),
          networkPolicy,
        })
        .catch((error: unknown) => {
          if (
            error instanceof VercelSandboxRestError &&
            (error.kind === 'invalid_configuration' || error.kind === 'invalid_request')
          ) {
            throw new ProviderCreationError('invalid_configuration');
          }
          throw error;
        });
      const providerRef = encodeVercelSessionProviderRef(
        {
          ...created.runtime,
          ...(intent.snapshot === undefined ? {} : { startSource: 'repository' as const }),
        },
        created.session
      );
      return { providerRef };
    },
    async launch(ref, { command, env }) {
      const parsed = decodeOwnedProviderRef(ref);
      if (!parsed) throw new ProviderCreationError('invalid_configuration');
      const [executable, ...args] = command.argv;
      if (!executable) throw new ProviderCreationError('invalid_configuration');
      await restClient.executeCommand(parsed.sessionId, {
        command: executable,
        args,
        cwd: '/',
        env: {
          ...env,
          PROVIDER_INSTANCE_ID: ref,
          WRAPPER_LOG_PATH: CONTROL_WRAPPER_LOG_PATH,
        },
        sudo: command.user === 'root',
        wait: false,
      });
      return { startSource: parsed.startSource ?? 'image' };
    },
    async observe(ref, intent) {
      const parsed = decodeOwnedProviderRef(ref);
      try {
        if (parsed) {
          const { session } = await restClient.getSession(parsed.sessionId, parsed.sandboxName);
          return { status: classifyVercelSessionStatus(session.status) };
        }
        if (ref !== null || !intent) return { status: 'unknown' };
        const inspected = await restClient.inspectByName({
          name: intent.allocationName ?? deps.sandboxName,
          operationId: intent.intentId,
          runtimeBuildId: config.runtimeBuildId,
          snapshotId: config.snapshotId,
          runtime: config.runtime,
          ...(config.resources === undefined ? {} : { resources: config.resources }),
        });
        if (!inspected) {
          return {
            status: now() < intent.createdAt + DEADLINE_MS.createSettle ? 'unknown' : 'terminal',
          };
        }
        const providerRef = encodeVercelSessionProviderRef(inspected.runtime, inspected.session);
        return {
          status: classifyVercelSessionStatus(inspected.session.status),
          providerRef,
        };
      } catch (error) {
        return { status: parsed && isNotFound(error) ? 'terminal' : 'unknown' };
      }
    },
    async stop(ref, intent) {
      const parsed = decodeOwnedProviderRef(ref);
      const diagnostic = {
        provider: 'vercel',
        allocationName: deps.sandboxName,
        intentId: intent?.intentId,
        providerSessionId: parsed?.sessionId,
      };
      if (parsed === null) {
        logControlDiagnostic('native_stop', { ...diagnostic, result: 'invalid_reference' });
        return 'retryable';
      }
      const startedAt = now();
      logControlDiagnostic('native_stop', { ...diagnostic, result: 'started' });
      try {
        const session = await restClient.stopSession(parsed.sessionId, parsed.sandboxName);
        const result = TERMINAL_STATUSES.has(session.status) ? 'terminal' : 'retryable';
        logControlDiagnostic('native_stop', {
          ...diagnostic,
          result,
          durationMs: now() - startedAt,
        });
        return result;
      } catch (error) {
        const result = isNotFound(error) ? 'terminal' : 'retryable';
        logControlDiagnostic('native_stop', {
          ...diagnostic,
          result,
          durationMs: now() - startedAt,
        });
        return result;
      }
    },
    async ensureLeaseAtLeast(ref, ms) {
      const parsed = decodeOwnedProviderRef(ref);
      const diagnostic = {
        provider: 'vercel',
        allocationName: deps.sandboxName,
        providerSessionId: parsed?.sessionId,
        requestedLeaseMs: ms,
      };
      if (parsed === null) {
        logControlDiagnostic('native_lease', { ...diagnostic, action: 'invalid_reference' });
        return;
      }
      const { session } = await restClient.getSession(parsed.sessionId, parsed.sandboxName);
      if (session.status !== 'running') {
        logControlDiagnostic('native_lease', { ...diagnostic, action: 'not_running' });
        return;
      }
      const startedAt = session.startedAt ?? session.requestedAt;
      const remaining = startedAt + session.timeout - now();
      logControlDiagnostic('native_lease', {
        ...diagnostic,
        remainingMs: remaining,
        action: remaining > ms ? 'sufficient_remaining' : 'extension',
        extensionMs: remaining > ms ? undefined : Math.max(ms, config.extendDurationMs),
      });
      if (remaining > ms) return;
      await restClient.extendSessionTimeout(
        parsed.sessionId,
        parsed.sandboxName,
        Math.max(ms, config.extendDurationMs)
      );
    },
    async logs(ref) {
      const parsed = decodeOwnedProviderRef(ref);
      if (parsed === null) return `vercel ${ref}`;
      try {
        return await withTimeout(
          readControlWrapperLog(path =>
            restClient
              .readFile(parsed.sessionId, path, LOG_MAX_BYTES)
              .then(bytes => new TextDecoder().decode(bytes))
          ),
          DEADLINE_MS.stopAttempt,
          'Vercel sandbox logs timed out'
        );
      } catch {
        return `vercel ${parsed.sessionId} logs unavailable`;
      }
    },
    async applyContainedCredentials(providerRef, grants) {
      const parsed = decodeOwnedProviderRef(providerRef);
      if (parsed === null) throw new Error('Invalid Vercel sandbox provider reference');
      const networkPolicy = await controlNetworkPolicy(grants);
      const session = await restClient.updateNetworkPolicy(
        parsed.sessionId,
        parsed.sandboxName,
        networkPolicy
      );
      if (session.id !== parsed.sessionId || session.sourceSandboxName !== parsed.sandboxName) {
        throw new Error('Vercel sandbox policy update returned a different session');
      }
      if (session.status !== 'running') throw new Error('Vercel sandbox session is not running');
    },
  };
}
