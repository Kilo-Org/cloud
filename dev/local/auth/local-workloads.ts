import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { load } from 'js-yaml';
import { z } from 'zod';
import {
  localGrants,
  mergeLocalGrants,
  type LocalGrants,
} from '../../../services/sts/src/policy/local';
import { PolicySchema } from '../../../services/sts/src/policy/schema';
import overrides from './workloads.json';

/**
 * What the local manager serves and the local STS entrypoint grants. A real workload's grants come
 * from its `services/sts/policy/<workload>.yaml`, so they cannot fall behind it; `workloads.json`
 * carries only local-only drivers and the secrets a local Worker reads beside its STS bundle.
 */
const policyDir = fileURLToPath(new URL('../../../services/sts/policy', import.meta.url));

const overridesSchema = z.record(
  z.string(),
  z.strictObject({
    secrets: z.array(z.string()).default([]),
    scopes: z.array(z.string()).default([]),
  })
);

function readLocalWorkloads(): Record<string, LocalGrants> {
  const workloads = new Map<string, LocalGrants>();
  const files = readdirSync(policyDir)
    .filter(name => name.endsWith('.yaml'))
    .sort();
  for (const file of files) {
    const policy = PolicySchema.parse(load(readFileSync(join(policyDir, file), 'utf8')));
    workloads.set(policy.workload, localGrants(policy));
  }
  for (const [workload, extra] of Object.entries(overridesSchema.parse(overrides))) {
    const current = workloads.get(workload) ?? { secrets: [], scopes: [] };
    workloads.set(workload, mergeLocalGrants(current, extra));
  }
  return Object.fromEntries(workloads);
}

export const localWorkloads: Readonly<Record<string, LocalGrants>> = readLocalWorkloads();
