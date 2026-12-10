import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { jsoncToJson } from '../jsonc.mjs';

const { BUNDLE_TAG, CLOUDFLARE_API_TOKEN, RUNNER_TEMP, SOURCE_SHA, TARGET_ENVIRONMENT, WORKER } =
  process.env;
if (!CLOUDFLARE_API_TOKEN) throw new Error('STS did not return a deploy token');

const configPath = 'wrangler.jsonc';
const config = JSON.parse(jsoncToJson(readFileSync(configPath, 'utf8')));
const environment = TARGET_ENVIRONMENT === 'production' ? undefined : TARGET_ENVIRONMENT;
for (const block of [config, config.env?.[environment]]) {
  // --no-bundle skips bundling, not Wrangler custom builds or container builds.
  if (block?.build?.command || block?.containers?.length || block?.base_dir) {
    throw new Error(
      'The prebuilt Worker deploy cannot run custom builds or override the module root'
    );
  }
}

// The config from the checkout supplies bindings and migrations. The verified archive supplies
// only the entry and its sibling modules; Wrangler applies the checked-in rules without rebundling.
const entry = join(RUNNER_TEMP, 'worker-bundle', 'index.js');
const args = ['deploy', entry, '--config', configPath, '--no-bundle'];
if (environment) args.push('--env', environment);
if (BUNDLE_TAG) args.push('--tag', BUNDLE_TAG);
if (WORKER === 'services/sts') {
  if (!SOURCE_SHA) throw new Error('The STS deploy requires the checked-out commit SHA');
  args.push('--var', `STS_BUILD_GIT_SHA:${SOURCE_SHA}`);
}
const { error, status } = spawnSync('./node_modules/.bin/wrangler', args, { stdio: 'inherit' });
if (error) throw error;
process.exitCode = status ?? 1;
