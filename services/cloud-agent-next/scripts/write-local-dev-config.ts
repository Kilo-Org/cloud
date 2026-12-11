import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'jsonc-parser';
import { z } from 'zod';

const serviceDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const serviceBindingSchema = z.looseObject({
  binding: z.string(),
  service: z.string().optional(),
});

const configSchema = z.looseObject({
  env: z.record(z.string(), z.looseObject({ services: z.array(serviceBindingSchema).optional() })),
});

/**
 * Writes the local dev copy of `wrangler.jsonc` (or the chosen Kilo v2 config) with the local STS
 * broker added. A named `dev` environment cannot commit an STS binding: the repository rule
 * requires `sts-<env>`, and no `sts-dev` deployment exists. The local launcher registers Session
 * Sync as `session-sync`, so the copy also points the binding at that name.
 */
export async function writeLocalDevConfig(directory = serviceDir): Promise<string> {
  const kilo2Path = path.join(directory, 'wrangler.kilo2-local.json');
  const sourcePath = await fs
    .access(kilo2Path)
    .then(() => kilo2Path)
    .catch(() => path.join(directory, 'wrangler.jsonc'));
  const config = configSchema.parse(parse(await fs.readFile(sourcePath, 'utf8')));
  const dev = config.env.dev;
  if (dev === undefined) throw new Error(`${sourcePath} has no env.dev block to extend`);

  const services = dev.services ?? [];
  if (!services.some(binding => binding.binding === 'SESSION_SYNC')) {
    throw new Error(`${sourcePath} env.dev does not bind SESSION_SYNC`);
  }
  for (const binding of services) {
    if (binding.binding === 'SESSION_SYNC') binding.service = 'session-sync';
  }

  dev.services = [
    ...services.filter(binding => binding.binding !== 'STS'),
    {
      binding: 'STS',
      service: 'sts-local',
      entrypoint: 'SecretsBroker',
      props: { caller: 'cloud-agent-next' },
    },
  ];

  const outputPath = path.join(directory, 'wrangler.local-dev.json');
  await fs.writeFile(outputPath, `${JSON.stringify(config, null, 2)}\n`);
  return outputPath;
}

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) {
  await writeLocalDevConfig();
}
