import fs from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { isRuntimeInputPath } from './runtime-input-paths.mjs';

const shaPattern = /^[a-f0-9]{40}$/;
const catalogPath = 'services/cloud-agent-next/runtime-targets.json';
const publicationWorkflowPath = 'cloud-agent-runtime-publish.yml';
const publicationTitlePrefix = 'Publish Cloud Agent runtime ';
const runsPageSize = 20;
const compareFileCap = 300;

export function catalogNeedsPublication(catalog) {
  if (
    !catalog?.default ||
    !catalog.targets ||
    typeof catalog.targets !== 'object' ||
    Array.isArray(catalog.targets)
  )
    throw new Error('Invalid runtime target catalog');
  if (
    [catalog.default, ...Object.values(catalog.targets)].some(
      target =>
        target?.mode !== 'downloaded' ||
        target?.image !== 'runtime-free' ||
        target.interactiveOrgIds !== undefined
    )
  )
    throw new Error('Invalid runtime target: only downloaded runtime-free startup is supported');
  return true;
}

/**
 * Automatic publication is needed only when a runtime input changed since the
 * last published main SHA. Missing, unreadable, diverged, or truncated history
 * fails closed to a full publication.
 */
export function publicationNeeded({ sourceSha, previousSha, files }) {
  if (!shaPattern.test(sourceSha)) throw new Error('Publication check requires an exact SHA');
  if (!previousSha || !shaPattern.test(previousSha)) return true;
  if (!Array.isArray(files)) return true;
  return files.some(isRuntimeInputPath);
}

/** The published source SHA a publication run named: the run title carries it. */
export function publishedShaFromRun(run) {
  const title = typeof run?.display_title === 'string' ? run.display_title : '';
  if (title.startsWith(publicationTitlePrefix)) {
    const sha = title.slice(publicationTitlePrefix.length).trim();
    if (shaPattern.test(sha)) return sha;
  }
  return run?.event === 'workflow_run' && shaPattern.test(run.head_sha ?? '') ? run.head_sha : null;
}

/**
 * Newest-first runs with their jobs; the first run whose `publish-sts` job
 * succeeded is the last published main SHA. Runs whose jobs were skipped
 * published nothing.
 */
export function selectLastPublishedSha(runsWithJobs) {
  for (const { run, jobs } of runsWithJobs) {
    const published = (jobs ?? []).some(
      job => job.name === 'publish-sts' && job.conclusion === 'success'
    );
    if (published) {
      const sha = publishedShaFromRun(run);
      if (sha) return sha;
    }
  }
  return null;
}

async function githubJson(url, token, request) {
  const response = await request(url, {
    headers: {
      Authorization: 'Bearer ' + token,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error('GitHub request failed');
  return response.json();
}

/** The newest main SHA with a successful publisher job, or null when none is readable. */
export async function readLastPublishedSha(token, request = fetch) {
  const runs = await githubJson(
    `https://api.github.com/repos/Kilo-Org/cloud/actions/workflows/${publicationWorkflowPath}/runs?branch=main&status=success&per_page=${runsPageSize}`,
    token,
    request
  );
  const runsWithJobs = [];
  for (const run of runs.workflow_runs ?? []) {
    const jobs = await githubJson(
      `https://api.github.com/repos/Kilo-Org/cloud/actions/runs/${run.id}/jobs?per_page=100`,
      token,
      request
    );
    runsWithJobs.push({ run, jobs: jobs.jobs ?? [] });
    const selected = selectLastPublishedSha(runsWithJobs);
    if (selected) return selected;
  }
  return null;
}

/**
 * Files changed between the last published SHA and the source SHA, or null when
 * the diff cannot be trusted (diverged history, the compare file cap, or a
 * malformed response). Callers fail closed to a full publication on null.
 */
export async function readRuntimeDiffFiles(previousSha, sourceSha, token, request = fetch) {
  const compare = await githubJson(
    `https://api.github.com/repos/Kilo-Org/cloud/compare/${previousSha}...${sourceSha}`,
    token,
    request
  );
  if (compare.status === 'identical') return [];
  if (compare.status !== 'ahead') return null;
  if (!Array.isArray(compare.files) || compare.files.length >= compareFileCap) return null;
  const files = [];
  for (const file of compare.files) {
    if (typeof file?.filename !== 'string') return null;
    files.push(file.filename);
    // A rename out of a runtime input path lists the old path only in previous_filename; the
    // resolver uses --no-renames and selects that commit, so admission must treat it as a change.
    if (Object.hasOwn(file, 'previous_filename')) {
      if (typeof file.previous_filename !== 'string') return null;
      files.push(file.previous_filename);
    }
  }
  return files;
}

/** Read the runtime target catalog exactly as committed at the source SHA. */
export async function readSourceCatalog(sourceSha, token, request = fetch) {
  if (!shaPattern.test(sourceSha)) throw new Error('Publication check requires an exact SHA');
  const response = await request(
    'https://api.github.com/repos/Kilo-Org/cloud/contents/' + catalogPath + '?ref=' + sourceSha,
    {
      headers: {
        Authorization: 'Bearer ' + token,
        Accept: 'application/vnd.github.raw+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      signal: AbortSignal.timeout(30_000),
    }
  );
  if (!response.ok) throw new Error('Runtime target catalog could not be read');
  return JSON.parse(await response.text());
}

async function main() {
  const sourceSha = process.env.SOURCE_SHA ?? '';
  const token = process.env.GITHUB_TOKEN;
  const catalog = await readSourceCatalog(sourceSha, token);
  catalogNeedsPublication(catalog);
  // Any failure to prove the runtime inputs are unchanged falls back to the full publication;
  // only the catalog checks above may fail admission.
  let needed = true;
  try {
    const previousSha = await readLastPublishedSha(token);
    if (previousSha) {
      const files =
        previousSha === sourceSha ? [] : await readRuntimeDiffFiles(previousSha, sourceSha, token);
      needed = publicationNeeded({ sourceSha, previousSha, files });
    }
  } catch {
    needed = true;
  }
  await fs.appendFile(process.env.GITHUB_OUTPUT, 'needed=' + String(needed) + '\n');
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
