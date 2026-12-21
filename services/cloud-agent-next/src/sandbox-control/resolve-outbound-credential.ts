import { parseControlPlaneCredential } from '../shared/control-plane-credential.js';
import { getSandboxControlStub } from './stub.js';
import { builderCredentialEnvironmentId } from '../network-secrets/builder-scope.js';
import { builderSandboxId } from '../environment-build/builder-identity.js';
import type { SandboxContainers } from '../sandbox-containers/SandboxContainers.js';

export type OutboundCredentialTarget = 'sandbox' | 'environment-build';

type ResolveOutboundCredentialInput = {
  credential: string;
  outboundContainerId: string;
  url: string;
  method: string;
  credentialTarget?: OutboundCredentialTarget;
};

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
