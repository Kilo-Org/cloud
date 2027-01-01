import { parseControlPlaneCredential } from '../shared/control-plane-credential.js';
import { getSandboxControlStub } from './stub.js';
import { builderCredentialEnvironmentId } from '../network-secrets/builder-scope.js';
import { builderSandboxId } from '../environment-build/builder-identity.js';
import type { NetworkSecretBatchResolution } from '../network-secrets/contract.js';
import type { SandboxContainers } from '../sandbox-containers/SandboxContainers.js';

export type OutboundCredentialTarget = 'sandbox' | 'environment-build';

type ResolveOutboundCredentialInput = {
  credential: string;
  outboundContainerId: string;
  url: string;
  method: string;
  credentialTarget?: OutboundCredentialTarget;
};

export type ResolveOutboundCredentialsInput = {
  credentials: readonly string[];
  outboundContainerId: string;
  url: string;
  method: string;
  credentialTarget?: OutboundCredentialTarget;
};

type OutboundCredentialStub = {
  resolveCredential?: (input: {
    credential: string;
    outboundContainerId: string;
    url: string;
    method: string;
  }) => Promise<unknown>;
  resolveNetworkSecrets?: (input: {
    credentials: readonly string[];
    outboundContainerId: string;
    url: string;
    method: string;
  }) => Promise<unknown>;
};

type ResolveCredentialStub = OutboundCredentialStub & {
  resolveCredential: NonNullable<OutboundCredentialStub['resolveCredential']>;
};

function batchFailure(error: unknown): NetworkSecretBatchResolution {
  return {
    ok: false,
    retryable: error instanceof Error && Reflect.get(error, 'retryable') === true,
  };
}

/** A receiver that predates an RPC method appears callable through a Workers RPC stub. */
function isRpcMethodUnavailable(error: unknown, method: string): boolean {
  return (
    error instanceof Error &&
    error.message.includes('does not implement the method') &&
    error.message.includes(method)
  );
}

function normalizeBatchResponse(
  response: unknown,
  expectedLength: number
): NetworkSecretBatchResolution[] {
  if (!Array.isArray(response) || response.length !== expectedLength) {
    return Array.from({ length: expectedLength }, () => ({ ok: false, retryable: false }));
  }
  return response.map((entry: unknown): NetworkSecretBatchResolution => {
    if (typeof entry !== 'object' || entry === null) {
      return { ok: false, retryable: false };
    }
    const outcome = entry as { ok?: unknown; result?: unknown; retryable?: unknown };
    if (
      typeof outcome.ok !== 'boolean' ||
      (outcome.ok === true ? !('result' in outcome) : typeof outcome.retryable !== 'boolean')
    ) {
      return { ok: false, retryable: false };
    }
    return outcome.ok === true
      ? { ok: true, result: outcome.result }
      : { ok: false, retryable: outcome.retryable === true };
  });
}

export async function resolveOutboundCredential(
  env: Cloudflare.Env,
  input: ResolveOutboundCredentialInput
): Promise<unknown> {
  const parsed = parseControlPlaneCredential(input.credential);
  if (!parsed) return null;
  if (parsed.purpose === 'kilo') return null;
  if (!input.outboundContainerId) return null;
  const sanitize = (error: unknown) =>
    Object.assign(new Error('Control-plane authorization unavailable'), {
      retryable: error instanceof Error && Reflect.get(error, 'retryable') === true,
    });
  const containers = env.SANDBOX_CONTAINERS;
  if (!containers?.idFromName) throw sanitize(undefined);
  const matchesContainer = (logicalId: string) =>
    containers.idFromName(logicalId).toString() === input.outboundContainerId;
  const recordedContainerTarget = async (): Promise<OutboundCredentialTarget | null> => {
    if (typeof containers.idFromString !== 'function' || typeof containers.get !== 'function') {
      return null;
    }
    let stub: DurableObjectStub<SandboxContainers>;
    try {
      stub = containers.get(containers.idFromString(input.outboundContainerId));
    } catch {
      return null;
    }
    if (typeof stub.outboundCredentialTarget !== 'function') return null;
    try {
      const target = await stub.outboundCredentialTarget();
      return target === 'sandbox' || target === 'environment-build' ? target : null;
    } catch (error) {
      if (isRpcMethodUnavailable(error, 'outboundCredentialTarget')) return null;
      throw sanitize(error);
    }
  };
  // Keep the RPC input strictly to the fields both DOs accept.
  const rpcInput = {
    credential: input.credential,
    outboundContainerId: input.outboundContainerId,
    url: input.url,
    method: input.method,
  };
  const target = input.credentialTarget;
  // An environment builder's network secrets and repository aliases resolve in its build object.
  const builderEnvironmentId = builderCredentialEnvironmentId(parsed.sandboxId);
  if (builderEnvironmentId !== null) {
    if (target !== undefined && target !== 'environment-build') return null;
    if (!matchesContainer(await builderSandboxId(builderEnvironmentId))) return null;
    if (!env.ENVIRONMENT_BUILD) throw sanitize(undefined);
    try {
      return await env.ENVIRONMENT_BUILD.getByName(builderEnvironmentId).resolveCredential(
        rpcInput
      );
    } catch (error) {
      throw sanitize(error);
    }
  }
  if (target !== undefined && target !== 'sandbox') return null;
  if (!matchesContainer(parsed.sandboxId)) return null;
  // A stale sandbox interception carries no target; use the platform-recorded
  // launch target, which same-allocation launch and lease paths fill for legacy
  // records, and fail closed while it is absent.
  if (target === undefined && (await recordedContainerTarget()) !== 'sandbox') return null;
  if (!env.SANDBOX_CONTROL) throw sanitize(undefined);
  try {
    return await getSandboxControlStub(env, parsed.sandboxId).resolveCredential(rpcInput);
  } catch (error) {
    throw sanitize(error);
  }
}

/**
 * Resolves every network-secret alias for one outbound request. Container lookups are memoized
 * for the call, valid aliases are grouped by target DO, and each group issues one
 * resolveNetworkSecrets RPC when the DO supports it, falling back to per-alias resolveCredential.
 */
export async function resolveOutboundCredentials(
  env: Cloudflare.Env,
  input: ResolveOutboundCredentialsInput
): Promise<NetworkSecretBatchResolution[]> {
  const count = input.credentials.length;
  const outcomes: (NetworkSecretBatchResolution | undefined)[] = new Array<
    NetworkSecretBatchResolution | undefined
  >(count);
  if (count === 0) return outcomes as NetworkSecretBatchResolution[];
  const containers = env.SANDBOX_CONTAINERS;
  const hasContainers = typeof containers?.idFromName === 'function';
  const containerIds = new Map<string, string>();
  const matchesContainer = (logicalId: string): boolean => {
    let id = containerIds.get(logicalId);
    if (id === undefined) {
      if (!containers?.idFromName) throw new Error('Container namespace unavailable');
      id = containers.idFromName(logicalId).toString();
      containerIds.set(logicalId, id);
    }
    return id === input.outboundContainerId;
  };
  const builderIds = new Map<string, Promise<string>>();
  const builderIdFor = (environmentId: string): Promise<string> => {
    let id = builderIds.get(environmentId);
    if (id === undefined) {
      id = builderSandboxId(environmentId);
      builderIds.set(environmentId, id);
    }
    return id;
  };
  let recordedTarget: Promise<OutboundCredentialTarget | null> | undefined;
  const recordedContainerTarget = (): Promise<OutboundCredentialTarget | null> => {
    if (recordedTarget === undefined) {
      recordedTarget = (async () => {
        if (
          !hasContainers ||
          !containers ||
          typeof containers.idFromString !== 'function' ||
          typeof containers.get !== 'function'
        ) {
          return null;
        }
        let stub: DurableObjectStub<SandboxContainers>;
        try {
          stub = containers.get(containers.idFromString(input.outboundContainerId));
        } catch {
          return null;
        }
        if (typeof stub.outboundCredentialTarget !== 'function') return null;
        try {
          const target = await stub.outboundCredentialTarget();
          return target === 'sandbox' || target === 'environment-build' ? target : null;
        } catch (error) {
          if (isRpcMethodUnavailable(error, 'outboundCredentialTarget')) return null;
          throw error;
        }
      })();
    }
    return recordedTarget;
  };
  const sandboxCandidates: {
    index: number;
    credential: string;
    sandboxId: string;
    needsRecordedTarget: boolean;
  }[] = [];
  const builderCandidates: { index: number; credential: string; environmentId: string }[] = [];
  const otherCandidates: { index: number; credential: string }[] = [];
  const target = input.credentialTarget;
  for (const [index, credential] of input.credentials.entries()) {
    const parsed = parseControlPlaneCredential(credential);
    if (!parsed || parsed.purpose === 'kilo' || !input.outboundContainerId) {
      outcomes[index] = { ok: true, result: null };
      continue;
    }
    if (!hasContainers) {
      outcomes[index] = { ok: false, retryable: false };
      continue;
    }
    if (parsed.purpose !== 'secret') {
      otherCandidates.push({ index, credential });
      continue;
    }
    const builderEnvironmentId = builderCredentialEnvironmentId(parsed.sandboxId);
    if (builderEnvironmentId !== null) {
      if (target !== undefined && target !== 'environment-build') {
        outcomes[index] = { ok: true, result: null };
        continue;
      }
      builderCandidates.push({ index, credential, environmentId: builderEnvironmentId });
      continue;
    }
    if (target !== undefined && target !== 'sandbox') {
      outcomes[index] = { ok: true, result: null };
      continue;
    }
    let matches: boolean;
    try {
      matches = matchesContainer(parsed.sandboxId);
    } catch (error) {
      outcomes[index] = batchFailure(error);
      continue;
    }
    if (!matches) {
      outcomes[index] = { ok: true, result: null };
      continue;
    }
    sandboxCandidates.push({
      index,
      credential,
      sandboxId: parsed.sandboxId,
      needsRecordedTarget: target === undefined,
    });
  }
  const builderResults = new Map<
    string,
    { ok: true; id: string } | { ok: false; error: unknown }
  >();
  await Promise.all(
    [...new Set(builderCandidates.map(candidate => candidate.environmentId))].map(
      async environmentId => {
        try {
          builderResults.set(environmentId, { ok: true, id: await builderIdFor(environmentId) });
        } catch (error) {
          builderResults.set(environmentId, { ok: false, error });
        }
      }
    )
  );
  let recorded:
    | { ok: true; target: OutboundCredentialTarget | null }
    | { ok: false; error: unknown }
    | undefined;
  if (sandboxCandidates.some(candidate => candidate.needsRecordedTarget)) {
    try {
      recorded = { ok: true, target: await recordedContainerTarget() };
    } catch (error) {
      recorded = { ok: false, error };
    }
  }
  type GroupEntry = { index: number; credential: string };
  type Group = {
    target: 'sandbox' | 'environment-build';
    name: string;
    entries: GroupEntry[];
  };
  const groups = new Map<string, Group>();
  const addToGroup = (groupTarget: Group['target'], name: string, entry: GroupEntry): void => {
    const key = `${groupTarget}:${name}`;
    let group = groups.get(key);
    if (group === undefined) {
      group = { target: groupTarget, name, entries: [] };
      groups.set(key, group);
    }
    group.entries.push(entry);
  };
  for (const candidate of sandboxCandidates) {
    if (candidate.needsRecordedTarget) {
      if (recorded === undefined || !recorded.ok) {
        outcomes[candidate.index] = batchFailure(
          recorded === undefined ? undefined : recorded.error
        );
        continue;
      }
      if (recorded.target !== 'sandbox') {
        outcomes[candidate.index] = { ok: true, result: null };
        continue;
      }
    }
    addToGroup('sandbox', candidate.sandboxId, {
      index: candidate.index,
      credential: candidate.credential,
    });
  }
  for (const candidate of builderCandidates) {
    const idResult = builderResults.get(candidate.environmentId);
    if (idResult === undefined || !idResult.ok) {
      outcomes[candidate.index] = batchFailure(idResult === undefined ? undefined : idResult.error);
      continue;
    }
    let matches: boolean;
    try {
      matches = matchesContainer(idResult.id);
    } catch (error) {
      outcomes[candidate.index] = batchFailure(error);
      continue;
    }
    if (!matches) {
      outcomes[candidate.index] = { ok: true, result: null };
      continue;
    }
    addToGroup('environment-build', candidate.environmentId, {
      index: candidate.index,
      credential: candidate.credential,
    });
  }
  await Promise.all(
    otherCandidates.map(async candidate => {
      try {
        outcomes[candidate.index] = {
          ok: true,
          result: await resolveOutboundCredential(env, {
            credential: candidate.credential,
            outboundContainerId: input.outboundContainerId,
            url: input.url,
            method: input.method,
            ...(target === undefined ? {} : { credentialTarget: target }),
          }),
        };
      } catch (error) {
        outcomes[candidate.index] = batchFailure(error);
      }
    })
  );
  await Promise.all(
    [...groups.values()].map(async group => {
      const assign = (outcome: NetworkSecretBatchResolution): void => {
        for (const entry of group.entries) outcomes[entry.index] = outcome;
      };
      let stub: OutboundCredentialStub;
      try {
        if (group.target === 'sandbox') {
          if (!env.SANDBOX_CONTROL) {
            assign(batchFailure(undefined));
            return;
          }
          stub = getSandboxControlStub(env, group.name);
        } else {
          if (!env.ENVIRONMENT_BUILD) {
            assign(batchFailure(undefined));
            return;
          }
          stub = env.ENVIRONMENT_BUILD.getByName(group.name);
        }
      } catch (error) {
        assign(batchFailure(error));
        return;
      }
      if (typeof stub.resolveNetworkSecrets === 'function') {
        let batchResponse: { response: unknown } | null = null;
        try {
          batchResponse = {
            response: await stub.resolveNetworkSecrets({
              credentials: group.entries.map(entry => entry.credential),
              outboundContainerId: input.outboundContainerId,
              url: input.url,
              method: input.method,
            }),
          };
        } catch (error) {
          if (!isRpcMethodUnavailable(error, 'resolveNetworkSecrets')) {
            assign(batchFailure(error));
            return;
          }
        }
        if (batchResponse !== null) {
          const normalized = normalizeBatchResponse(batchResponse.response, group.entries.length);
          for (const [offset, entry] of group.entries.entries()) {
            outcomes[entry.index] = normalized[offset] ?? { ok: false, retryable: false };
          }
          return;
        }
      }
      if (typeof stub.resolveCredential !== 'function') {
        assign(batchFailure(undefined));
        return;
      }
      const credentialStub = stub as ResolveCredentialStub;
      await Promise.all(
        group.entries.map(async entry => {
          try {
            outcomes[entry.index] = {
              ok: true,
              result: await credentialStub.resolveCredential({
                credential: entry.credential,
                outboundContainerId: input.outboundContainerId,
                url: input.url,
                method: input.method,
              }),
            };
          } catch (error) {
            outcomes[entry.index] = batchFailure(error);
          }
        })
      );
    })
  );
  return outcomes as NetworkSecretBatchResolution[];
}
