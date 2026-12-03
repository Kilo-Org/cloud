// D82/S1: the export workflow's preflight step. Refuses before any deployment when a project's
// live Vercel configuration would bypass the app's committed build script (and so its exporter).
// The refusal never prints the configured command: it can carry an inline value.
import { fileURLToPath } from 'node:url';

import { runVercelBuildPreflight } from './vercel-build-preflight.mjs';

export const PREFIX = '[vercel-export]';

function log(text) {
  console.log(`${PREFIX} ${text}`);
}

/** Returns the exit code: 0 only when the live configuration is proven to run the build script. */
export async function runPreflightStep({ project, env, fetchImpl, write = log }) {
  const read = name => Object.getOwnPropertyDescriptor(env ?? {}, name)?.value;
  const result = await runVercelBuildPreflight({
    project,
    projectId: read('VERCEL_PROJECT_ID'),
    teamId: read('VERCEL_ORG_ID'),
    token: read('VERCEL_TOKEN'),
    ...(fetchImpl === undefined ? {} : { fetchImpl }),
  });
  if (result.outcome === 'admitted') {
    write(`preflight\t${project}\tadmitted\t${result.buildCommand}`);
    return 0;
  }
  if (result.outcome === 'bypasses_build_script') {
    write(`build command override refused for ${project}`);
    return 1;
  }
  const detail = result.framework ?? (result.status === undefined ? '' : `HTTP ${result.status}`);
  write(`preflight\t${project}\t${result.outcome}${detail === '' ? '' : `\t${detail}`}`);
  return 1;
}

async function main(args) {
  const [project, ...rest] = args;
  if (typeof project !== 'string' || project === '' || rest.length > 0) {
    console.error('Usage: vercel-build-preflight-step.mjs <vercel-project>');
    return 2;
  }
  return runPreflightStep({ project, env: process.env });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await main(process.argv.slice(2));
}
