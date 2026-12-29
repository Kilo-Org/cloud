import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parsePolicySources } from '../../../services/sts/src/policy/load';
import { buildLocalWorkloads, type LocalGrants } from '../../../services/sts/src/policy/local';
import { PolicySchema } from '../../../services/sts/src/policy/schema';
import overrides from './workloads.json';

/**
 * What the local manager serves and the local STS entrypoint grants. A real workload's grants come
 * from its `services/sts/policy/<workload>.yaml`, so they cannot fall behind it; `workloads.json`
 * carries only local-only drivers and the secrets a local Worker reads beside its STS bundle.
 */
const policyDir = fileURLToPath(new URL('../../../services/sts/policy/', import.meta.url).href);

function readLocalWorkloads(): Record<string, LocalGrants> {
  const sources = Object.fromEntries(
    readdirSync(policyDir)
      .filter(name => name.endsWith('.yaml'))
      .sort()
      .map(file => [file, readFileSync(join(policyDir, file), 'utf8')])
  );
  const policies = Object.values(parsePolicySources(sources)).map(document =>
    PolicySchema.parse(document)
  );
  return buildLocalWorkloads(policies, overrides);
}

export const localWorkloads: Readonly<Record<string, LocalGrants>> = readLocalWorkloads();
