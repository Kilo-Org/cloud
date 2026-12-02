/**
 * The deployed profile's capability factory. It deliberately provides no local
 * `sandbox` capability: the deployed driver has no local Docker daemon, so
 * container identity is observed through the e2e Worker surface instead.
 *
 * When the surface URL, internal secret or control-token source is missing, the
 * `sessionSandbox` and `callbacks` capabilities are absent, so every scenario
 * that declares them is `unsupported` — never a silent unauthenticated run.
 */

import type { SandboxAllocation } from '@kilocode/worker-utils/sandbox-allocation';
import { createHttpCallbacks, createHttpSessionSandbox } from './e2e-surface-client.js';
import type { ScenarioEnvironment } from './scenario-capabilities.js';

export type DeployedScenarioEnvironmentInput = {
  surfaceUrl?: string;
  getBearerToken?: () => Promise<string>;
  internalApiSecret?: string;
  expectedAllocation?: SandboxAllocation;
};

export function createDeployedScenarioEnvironment(
  input: DeployedScenarioEnvironmentInput = {}
): ScenarioEnvironment {
  const env: ScenarioEnvironment = {
    profile: 'deployed',
    requireControlPlaneSession: true,
    deployedHttpAuthBoundary: { modelRoutesAuthenticated: true },
  };

  const surfaceUrl = input.surfaceUrl?.trim();
  const internalApiSecret = input.internalApiSecret?.trim();
  if (surfaceUrl && internalApiSecret && input.getBearerToken) {
    const surface = {
      surfaceUrl,
      internalApiSecret,
      getBearerToken: input.getBearerToken,
      ...(input.expectedAllocation !== undefined
        ? { expectedAllocation: input.expectedAllocation }
        : {}),
    };
    env.sessionSandbox = createHttpSessionSandbox(surface);
    env.callbacks = createHttpCallbacks(surface);
  }

  return env;
}
