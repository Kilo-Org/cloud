import { parseControlPlaneCredential } from '../shared/control-plane-credential.js';
import { getSandboxControlStub } from './stub.js';
import { builderCredentialEnvironmentId } from '../network-secrets/builder-scope.js';

export async function resolveOutboundCredential(
  env: Cloudflare.Env,
  input: { credential: string; outboundContainerId: string; url: string; method: string }
): Promise<unknown> {
  const parsed = parseControlPlaneCredential(input.credential);
  if (!parsed) return null;
  // An environment builder's network secrets and repository aliases resolve in its build object.
  const builderEnvironmentId = builderCredentialEnvironmentId(parsed.sandboxId);
  if (builderEnvironmentId !== null && parsed.purpose === 'kilo') return null;
  const sanitize = (error: unknown) =>
    Object.assign(new Error('Control-plane authorization unavailable'), {
      retryable: error instanceof Error && Reflect.get(error, 'retryable') === true,
    });
  if (builderEnvironmentId !== null) {
    try {
      return await env.ENVIRONMENT_BUILD.getByName(builderEnvironmentId).resolveCredential(input);
    } catch (error) {
      throw sanitize(error);
    }
  }
  if (!env.SANDBOX_CONTROL) return null;
  try {
    return await getSandboxControlStub(env, parsed.sandboxId).resolveCredential(input);
  } catch (error) {
    throw sanitize(error);
  }
}
