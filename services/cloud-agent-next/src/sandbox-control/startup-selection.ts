import { runtimeStartupConfigSchema } from '../shared/runtime-startup-config.js';
import { PROVIDER_DESCRIPTORS } from '../shared/sandbox-provider.js';
import type { AgentSandboxProvider, Env } from '../types.js';
import { ProviderCreationError } from './provider.js';
import { RetiredSandboxProviderError } from './retired-cloudflare-provider.js';

export type StartupMode = 'preinstalled' | 'downloaded';
export type NativeRuntimeImage = 'all-in-one' | 'runtime-free';
export type StartupSelection = { mode: 'downloaded'; image: 'runtime-free'; descriptor: string };

type StartupEnv = Pick<
  Env,
  | 'RUNTIME_STARTUP_MODE'
  | 'NATIVE_RUNTIME_IMAGE'
  | 'RUNTIME_RELEASE_DESCRIPTOR'
  | 'RUNTIME_INTERACTIVE_ORG_IDS'
>;

function startupTarget(
  env: StartupEnv,
  provider: AgentSandboxProvider
): { mode: 'downloaded'; image: 'runtime-free' } {
  if (PROVIDER_DESCRIPTORS[provider].retired) throw new RetiredSandboxProviderError('create');
  if (PROVIDER_DESCRIPTORS[provider].requiresCustomerCredential)
    return { mode: 'downloaded', image: 'runtime-free' };
  // A retired v1 rollout gate must fail preflight, not silently fall back.
  if (env.RUNTIME_INTERACTIVE_ORG_IDS !== undefined)
    throw new ProviderCreationError('invalid_configuration');
  const selected = runtimeStartupConfigSchema.safeParse({
    mode: env.RUNTIME_STARTUP_MODE ?? 'downloaded',
    image: env.NATIVE_RUNTIME_IMAGE ?? 'runtime-free',
  });
  if (!selected.success) throw new ProviderCreationError('invalid_configuration');
  const { mode, image } = selected.data;
  return { mode, image };
}

/**
 * Resolve trusted deployment configuration once per create attempt. Cloud Agent
 * publishes and installs one Kilo v2 release, so a missing descriptor fails
 * preflight instead of falling back to another harness.
 */
export function selectStartup(env: StartupEnv, provider: AgentSandboxProvider): StartupSelection {
  const target = startupTarget(env, provider);
  const descriptor = env.RUNTIME_RELEASE_DESCRIPTOR;
  if (!descriptor) throw new ProviderCreationError('invalid_configuration');
  return { ...target, descriptor };
}
