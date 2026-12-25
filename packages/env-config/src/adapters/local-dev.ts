import type { LocalDerivation } from '../schema';
import type { LoadedManifest, ResolvedTargetVar } from '../load';

export type LocalEnvEntry = {
  key: string;
  value: string;
  description: string;
  localDerivation?: LocalDerivation;
};

/**
 * Returns sorted resolved `dev` variables for one `local` target (consumed by `dev/local/env-sync`).
 */
export function exportLocalTargetVars(manifest: LoadedManifest, targetId: string): LocalEnvEntry[] {
  const target = manifest.targets.get(targetId);
  if (!target) {
    throw new Error(`Unknown manifest target: ${targetId}`);
  }
  if (target.definition.kind !== 'local') {
    throw new Error(`Target '${targetId}' is kind '${target.definition.kind}', expected 'local'`);
  }

  return [...target.dev.values()]
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map((item: ResolvedTargetVar) => ({
      key: item.key,
      value: item.value,
      description: item.description,
      localDerivation: item.localDerivation,
    }));
}
