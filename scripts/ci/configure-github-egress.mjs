import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { jsoncToJson } from '../jsonc.mjs';

const organizationIds = process.env.GITHUB_EGRESS_ORG_IDS?.trim();
if (organizationIds) {
  const worker = process.argv[2];
  if (!worker)
    throw new Error('Usage: node scripts/ci/configure-github-egress.mjs <worker directory>');

  // Wrangler can print a truncated list, so mask each ID in addition to the full secret.
  if (process.env.GITHUB_ACTIONS === 'true') {
    for (const [id] of organizationIds.matchAll(/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/gi)) {
      console.log(`::add-mask::${id}`);
    }
  }

  // Cloud Agent generates its deploy config before this step. Use the same file as the bundle hash.
  const generated = join(worker, 'wrangler.runtime-generated.json');
  const file = existsSync(generated) ? generated : join(worker, 'wrangler.jsonc');
  const config = JSON.parse(jsoncToJson(readFileSync(file, 'utf8')));
  config.vars = { ...config.vars, GITHUB_EGRESS_ORG_IDS: organizationIds };
  writeFileSync(file, `${JSON.stringify(config)}\n`);
}
