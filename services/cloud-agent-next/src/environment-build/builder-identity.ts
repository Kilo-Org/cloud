import { z } from 'zod';
import { hashToSandboxId } from '../sandbox-id.js';
import type { SandboxId } from '../types.js';

/** All non-native providers name one physical builder per immutable build ID. */
export function builderAllocationSandboxName(buildId: string): `ses-${string}` {
  return `ses-envbuild-${buildId.replaceAll('-', '').slice(0, 40)}`;
}

/** Broker credentials use a valid isolated logical ID, independent of the provider display name. */
export function builderSandboxIdForBuild(buildId: string): `ses-${string}` {
  const id = z.uuid().parse(buildId);
  return `ses-${id.replaceAll('-', '').toLowerCase()}`;
}

/** The one builder container DO name for an environment. */
export function builderSandboxId(environmentId: string): Promise<SandboxId> {
  return hashToSandboxId(`environment-build:v1:${environmentId}`, 'sbx');
}
