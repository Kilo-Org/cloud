#!/usr/bin/env node
// The commit of the deployment that serves an environment, for the app gate.
//
// The stage job stamps every deployment it creates with
// `-m kiloCommitSha=<sha>`, and promoting a deployment moves the project's
// aliases to it. This script reads back what Vercel actually serves, so the gate
// diffs an app's inputs from its live deployment instead of from a release
// record that a workflow wrote.
//
// A deployment serves traffic only when Vercel assigned it an alias: the
// production stage creates its deployment with `--skip-domain`, so one that was
// staged but never promoted carries no alias and is not live. An older
// deployment whose alias is stale only names an older commit, whose diff is
// wider — that can add a stage, never skip one.
//
// Usage: node scripts/vercel-live-commit.mjs --project <id> --environment <env>
// Environment: VERCEL_PROJECT_TOKEN (required), VERCEL_ORG_ID (team, optional).
// Prints the commit on stdout and the reason on stderr; any failure prints
// nothing on stdout and exits 0, so the caller stages the app.
import { fileURLToPath } from 'node:url';

const COMMIT = /^[0-9a-f]{40}$/;

/**
 * The live deployment's commit from the project's deployment list (newest
 * first). `environment` is `production` or the custom environment's slug.
 */
export function liveCommit(deployments, environment) {
  const list = Array.isArray(deployments) ? deployments : [];
  const serving = list.filter(deployment => {
    if (deployment?.readyState !== 'READY') return false;
    if (!Array.isArray(deployment.alias) || deployment.alias.length === 0) return false;
    const target = deployment.target ?? '';
    const custom = deployment.customEnvironment?.slug ?? '';
    return environment === 'production'
      ? target === 'production'
      : target === environment || custom === environment;
  });
  if (serving.length === 0) return { sha: '', reason: 'no-live-deployment' };
  const newest = serving.reduce((left, right) =>
    Number(right.created ?? right.createdAt ?? 0) > Number(left.created ?? left.createdAt ?? 0)
      ? right
      : left
  );
  const sha = String(newest.meta?.kiloCommitSha ?? '').trim();
  if (!COMMIT.test(sha)) {
    return { sha: '', reason: sha ? 'live-commit-not-a-sha' : 'no-live-commit' };
  }
  return { sha, reason: 'live-commit' };
}

async function main(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    if (!argv[index].startsWith('--')) continue;
    const name = argv[index].slice(2);
    const value = argv[index + 1];
    if (value !== undefined && !value.startsWith('--')) {
      options[name] = value;
      index += 1;
    }
  }

  const project = options.project ?? '';
  const environment = options.environment ?? 'production';
  const token = process.env.VERCEL_PROJECT_TOKEN ?? '';
  if (!project || !token) {
    console.error(
      'usage: vercel-live-commit.mjs --project <id> --environment <env> (needs VERCEL_PROJECT_TOKEN)'
    );
    return 2;
  }

  const query = new URLSearchParams({ projectId: project, limit: '20' });
  if (process.env.VERCEL_ORG_ID) query.set('teamId', process.env.VERCEL_ORG_ID);

  let response;
  try {
    response = await fetch(`https://api.vercel.com/v7/deployments?${query}`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(15000),
    });
  } catch (error) {
    console.error(`live read failed: ${error.message}`);
    return 0;
  }
  if (!response.ok) {
    console.error(`live read failed: http ${response.status}`);
    return 0;
  }
  let body;
  try {
    body = await response.json();
  } catch {
    console.error('live read failed: malformed response');
    return 0;
  }

  const live = liveCommit(body?.deployments, environment);
  console.error(`live ${environment}: ${live.reason}${live.sha ? ` (${live.sha})` : ''}`);
  if (live.sha) process.stdout.write(`${live.sha}\n`);
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
