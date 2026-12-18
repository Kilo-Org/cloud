import { parseControlPlaneCredential } from '../shared/control-plane-credential.js';
import { getSandboxControlStub } from './stub.js';
import { builderCredentialEnvironmentId } from '../network-secrets/builder-scope.js';
import { builderSandboxId } from '../environment-build/builder-identity.js';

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
  const containers = env.SANDBOX_CONTAINERS;
  if (!containers?.idFromName) return null;
  const sanitize = (error: unknown) =>
    Object.assign(new Error('Control-plane authorization unavailable'), {
      retryable: error instanceof Error && Reflect.get(error, 'retryable') === true,
    });
  const matchesContainer = (logicalId: string) =>
    containers.idFromName(logicalId).toString() === input.outboundContainerId;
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
    if (!env.ENVIRONMENT_BUILD) return null;
    if (!matchesContainer(await builderSandboxId(builderEnvironmentId))) return null;
    try {
      return await env.ENVIRONMENT_BUILD.getByName(builderEnvironmentId).resolveCredential(
        rpcInput
      );
    } catch (error) {
      throw sanitize(error);
    }
  }
  if (target !== undefined && target !== 'sandbox') return null;
  if (!env.SANDBOX_CONTROL) return null;
  if (!matchesContainer(parsed.sandboxId)) return null;
  try {
    return await getSandboxControlStub(env, parsed.sandboxId).resolveCredential(rpcInput);
  } catch (error) {
    throw sanitize(error);
  }
}
