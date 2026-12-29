import fs from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const shaPattern = /^[a-f0-9]{40}$/;
const catalogPath = 'services/cloud-agent-next/runtime-targets.json';
const publicationWorkflowPath = 'cloud-agent-runtime-publish.yml';
const publicationTitlePrefix = 'Publish Cloud Agent runtime ';
const runsPageSize = 100;
const maxRunPages = 5;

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
 * Publication is needed unless the resolved runtime-source commit already has a
 * published runtime: an exact Actions cache marker proves it in O(1), otherwise
 * the last published run's SHA must equal the resolved runtime-source SHA. A
 * revert commit is a new runtime-source commit even when its tree matches an
 * older published SHA, so it must publish its own handoff.
 */
export function publicationNeeded({ resolvedSha, lastPublishedSha, cacheHit = false } = {}) {
  if (!shaPattern.test(resolvedSha ?? ''))
    throw new Error('Publication check requires an exact resolved runtime SHA');
  if (cacheHit === true || cacheHit === 'true') return false;
  return lastPublishedSha !== resolvedSha;
}

function publishedShaFromRun(run) {
  const title = typeof run?.display_title === 'string' ? run.display_title : '';
  if (title.startsWith(publicationTitlePrefix)) {
    const sha = title.slice(publicationTitlePrefix.length).trim();
    if (shaPattern.test(sha)) return sha;
  }
  return run?.event === 'workflow_run' && shaPattern.test(run.head_sha ?? '') ? run.head_sha : null;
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

/**
 * The newest main SHA with a successful publisher job. Reads up to 5 pages of
 * 100 successful workflow runs; a run whose `publish-sts` job was skipped
 * published nothing.
 */
export async function readLastPublishedSha(token, request = fetch) {
  for (let page = 1; page <= maxRunPages; page++) {
    const runs = await githubJson(
      `https://api.github.com/repos/Kilo-Org/cloud/actions/workflows/${publicationWorkflowPath}/runs?branch=main&status=success&per_page=${runsPageSize}&page=${page}`,
      token,
      request
    );
    const workflowRuns = Array.isArray(runs.workflow_runs) ? runs.workflow_runs : [];
    for (const run of workflowRuns) {
      const jobs = await githubJson(
        `https://api.github.com/repos/Kilo-Org/cloud/actions/runs/${run.id}/jobs?per_page=100`,
        token,
        request
      );
      const published = (jobs.jobs ?? []).some(
        job => job.name === 'publish-sts' && job.conclusion === 'success'
      );
      if (published) {
        const sha = publishedShaFromRun(run);
        if (sha) return sha;
      }
    }
    if (workflowRuns.length < runsPageSize) break;
  }
  return null;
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
  // Any failure to prove the resolved runtime source is already published falls back to a full
  // publication; only the catalog checks above may fail admission.
  let needed = true;
  try {
    const resolvedSha = process.env.RESOLVED_SHA ?? '';
    const cacheHit = process.env.PUBLISHED_CACHE_HIT === 'true';
    if (cacheHit) {
      needed = publicationNeeded({ resolvedSha, lastPublishedSha: null, cacheHit: true });
    } else {
      const lastPublishedSha = await readLastPublishedSha(token);
      needed = publicationNeeded({ resolvedSha, lastPublishedSha, cacheHit: false });
    }
  } catch {
    needed = true;
  }
  await fs.appendFile(process.env.GITHUB_OUTPUT, 'needed=' + String(needed) + '\n');
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
