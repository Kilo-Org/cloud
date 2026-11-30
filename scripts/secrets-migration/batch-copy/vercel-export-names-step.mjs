// D82/S1: the export workflow's inventory step. Reads the project's production names and the team's
// shared variables linked to it, and publishes both lists to the job environment. It fails the step
// rather than deploy with a shorter list.
import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { readProductionNames } from './vercel-export-names.mjs';

export const NAMES_ENV = 'STEP1_EXPORT_NAMES';
export const SHARED_ENV = 'STEP1_SHARED_NAMES';

function log(text) {
  console.log(`[vercel-export] ${text}`);
}

function appendEnv(key, value) {
  appendFileSync(process.env.GITHUB_ENV, `${key}=${value}\n`);
}

/** Returns the exit code: 0 only when both lists are published. */
export async function runNamesStep({ project, env, fetchImpl, write = log, publish = appendEnv }) {
  const read = name => Object.getOwnPropertyDescriptor(env ?? {}, name)?.value;
  const result = await readProductionNames({
    projectId: read('VERCEL_PROJECT_ID'),
    teamId: read('VERCEL_ORG_ID'),
    token: read('VERCEL_TOKEN'),
    ...(fetchImpl === undefined ? {} : { fetchImpl }),
  });
  if (result.outcome !== 'ok') {
    const detail = result.field === undefined ? '' : ` field=${result.field}`;
    write(
      `${project} inventory ${result.outcome}${detail}` +
        (result.status === undefined ? '' : ` HTTP ${result.status}`)
    );
    return 1;
  }
  if (result.names.length === 0) {
    write(`${project} lists no production variable to export`);
    return 1;
  }
  publish(NAMES_ENV, result.names.join(','));
  publish(SHARED_ENV, result.sharedNames.join(','));
  write(`names\t${project}\t${result.names.length}\tshared=${result.sharedNames.length}`);
  return 0;
}

async function main(args) {
  const [project, ...rest] = args;
  if (typeof project !== 'string' || project === '' || rest.length > 0) {
    console.error('Usage: vercel-export-names-step.mjs <vercel-project>');
    return 2;
  }
  return runNamesStep({ project, env: process.env });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await main(process.argv.slice(2));
}
