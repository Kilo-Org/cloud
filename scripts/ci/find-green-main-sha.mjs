#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const KWF_PUBLISHER_APP_ID = 6230287;

const SHA_RE = /^[0-9a-f]{40}$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const WORKFLOW_RE = /^[A-Za-z0-9_.-]+$/;
const DEFAULT_MAX_COMMITS = 40;
const MAX_ALLOWED_COMMITS = 100;

export function parseArgs(argv = process.argv.slice(2), env = process.env) {
  const options = {
    repo: env.GITHUB_REPOSITORY ?? '',
    workflow: '',
    ancestor: '',
    exactSha: '',
    checkName: '',
    maxCommits: DEFAULT_MAX_COMMITS,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = () => {
      index += 1;
      if (index >= argv.length) throw new Error(`Missing value for ${flag}`);
      return argv[index];
    };

    switch (flag) {
      case '--repo':
        options.repo = value();
        break;
      case '--workflow':
        options.workflow = value();
        break;
      case '--ancestor':
        options.ancestor = value();
        break;
      case '--exact-sha':
        options.exactSha = value();
        break;
      case '--check-name':
        options.checkName = value();
        break;
      case '--max-commits': {
        const raw = value();
        if (!/^\d+$/.test(raw))
          throw new Error(`--max-commits must be a positive integer (got '${raw}')`);
        options.maxCommits = Number(raw);
        break;
      }
      default:
        throw new Error(`Unknown argument: ${flag}`);
    }
  }

  if (!REPO_RE.test(options.repo)) {
    throw new Error(`--repo must be owner/name (got '${options.repo}')`);
  }
  if (!WORKFLOW_RE.test(options.workflow)) {
    throw new Error(`--workflow must be a workflow file name (got '${options.workflow}')`);
  }
  if (options.ancestor.startsWith('-')) {
    throw new Error(`--ancestor must not start with '-' (got '${options.ancestor}')`);
  }
  if (options.exactSha && !SHA_RE.test(options.exactSha)) {
    throw new Error(`--exact-sha must be a 40-hex commit SHA (got '${options.exactSha}')`);
  }
  if (
    !Number.isInteger(options.maxCommits) ||
    options.maxCommits < 1 ||
    options.maxCommits > MAX_ALLOWED_COMMITS
  ) {
    throw new Error(`--max-commits must be between 1 and ${MAX_ALLOWED_COMMITS}`);
  }

  return options;
}

export function hasTrustedNativeCheckSuccess(response, checkName) {
  if (!response || typeof response !== 'object' || !Array.isArray(response.check_runs)) {
    throw new Error('Invalid check-runs response: expected a check_runs array');
  }
  return response.check_runs.some(
    run =>
      run !== null &&
      typeof run === 'object' &&
      run.name === checkName &&
      run.status === 'completed' &&
      run.conclusion === 'success' &&
      run.app?.id === KWF_PUBLISHER_APP_ID
  );
}

function defaultGhApi(path) {
  let stdout;
  try {
    stdout = execFileSync('gh', ['api', path], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    const stderr = String(error.stderr ?? '').trim();
    throw new Error(`Failed to look up ${path}${stderr ? `: ${stderr}` : ''}`);
  }
  try {
    return JSON.parse(stdout);
  } catch {
    throw new Error(`Failed to parse GitHub API response for ${path}`);
  }
}

function defaultIsAncestor(sha, ref) {
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', sha, ref], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    return true;
  } catch (error) {
    if (error.status === 1) return false;
    const stderr = String(error.stderr ?? '').trim();
    throw new Error(
      `Failed to test whether ${sha} is an ancestor of ${ref}${stderr ? `: ${stderr}` : ''}`
    );
  }
}

function defaultListCommits(ref, maxCommits) {
  try {
    const stdout = execFileSync(
      'git',
      ['rev-list', '--first-parent', `--max-count=${maxCommits}`, ref],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
    );
    return stdout
      .split('\n')
      .map(line => line.trim())
      .filter(Boolean);
  } catch (error) {
    const stderr = String(error.stderr ?? '').trim();
    throw new Error(`Failed to list commits of ${ref}${stderr ? `: ${stderr}` : ''}`);
  }
}

function workflowRunsPath(repo, workflow, page) {
  return `repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/runs?per_page=100&page=${page}`;
}

function checkRunsPath(repo, sha, checkName) {
  return `repos/${repo}/commits/${sha}/check-runs?check_name=${encodeURIComponent(checkName)}&per_page=100`;
}

function findLatestLegacyGreenMainSha(
  { repo, workflow, ancestor, exactSha },
  { ghApi, isAncestor }
) {
  let page = 1;
  while (true) {
    const response = ghApi(workflowRunsPath(repo, workflow, page));
    if (!response || typeof response !== 'object' || !Array.isArray(response.workflow_runs)) {
      throw new Error(`Failed to parse workflow runs for ${workflow}`);
    }
    const runs = [...response.workflow_runs]
      .sort((left, right) =>
        String(left?.created_at ?? '').localeCompare(String(right?.created_at ?? ''))
      )
      .reverse();
    for (const run of runs) {
      if (
        run?.head_branch !== 'main' ||
        run?.event !== 'push' ||
        run?.status !== 'completed' ||
        run?.conclusion !== 'success'
      ) {
        continue;
      }
      const sha = run.head_sha;
      if (typeof sha !== 'string' || sha === '') continue;
      if (exactSha && sha !== exactSha) continue;
      if (ancestor && !isAncestor(sha, ancestor)) continue;
      return sha;
    }
    if (response.workflow_runs.length < 100) return '';
    page += 1;
  }
}

export function findLatestGreenMainSha(options, deps = {}) {
  const {
    ghApi = defaultGhApi,
    isAncestor = defaultIsAncestor,
    listCommits = defaultListCommits,
  } = deps;
  const { repo, workflow, ancestor = '', exactSha = '', checkName = '' } = options;
  const maxCommits = options.maxCommits ?? DEFAULT_MAX_COMMITS;

  const legacySha = findLatestLegacyGreenMainSha(
    { repo, workflow, ancestor, exactSha },
    { ghApi, isAncestor }
  );

  if (!checkName) return legacySha;

  if (exactSha) {
    if (legacySha === exactSha) return legacySha;
    if (ancestor && !isAncestor(exactSha, ancestor)) return '';
    const response = ghApi(checkRunsPath(repo, exactSha, checkName));
    return hasTrustedNativeCheckSuccess(response, checkName) ? exactSha : '';
  }

  const ref = ancestor || 'HEAD';
  const commits = listCommits(ref, maxCommits);
  for (const sha of commits) {
    if (sha === legacySha) return legacySha;
    const response = ghApi(checkRunsPath(repo, sha, checkName));
    if (hasTrustedNativeCheckSuccess(response, checkName)) return sha;
  }
  return legacySha;
}

async function main() {
  const options = parseArgs(process.argv.slice(2), process.env);
  const sha = findLatestGreenMainSha(options);
  if (sha) process.stdout.write(`${sha}\n`);
}

const invokedDirectly =
  process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url;

if (invokedDirectly) {
  try {
    await main();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
