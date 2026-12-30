import { z } from 'zod';

export const PUBLICATION_WORKFLOW = 'cloud-agent-runtime-publish.yml';
const CI_WORKFLOW = 'ci.yml';
const NO_RUN_GRACE_MS = 10 * 60_000;
const RUNS_PAGE_SIZE = 100;
const MAX_PUBLICATION_RUN_PAGES = 10;

/** Must match `run-name` in the publication workflow; the deploy finds its runs by this title. */
export const publicationRunTitle = (sourceSha: string) =>
  'Publish Cloud Agent runtime ' + sourceSha;

const publicationRunsSchema = z.object({
  workflow_runs: z.array(
    z.object({
      display_title: z.string(),
      head_branch: z.string().nullable(),
      status: z.string(),
      conclusion: z.string().nullable(),
      html_url: z.string(),
    })
  ),
});
export type PublicationRun = z.infer<typeof publicationRunsSchema>['workflow_runs'][number];

const ciRunsSchema = z.object({
  workflow_runs: z.array(
    z.object({
      status: z.string(),
      conclusion: z.string().nullable(),
      updated_at: z.string().datetime(),
    })
  ),
});
export type CiRun = z.infer<typeof ciRunsSchema>['workflow_runs'][number];

async function readWorkflowRuns(
  repository: string,
  token: string,
  workflow: string,
  query: string,
  request: typeof fetch,
  signal?: AbortSignal
): Promise<unknown> {
  const requestTimeout = AbortSignal.timeout(30_000);
  const response = await request(
    `https://api.github.com/repos/${repository}/actions/workflows/${workflow}/runs?${query}`,
    {
      headers: {
        Authorization: 'Bearer ' + token,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      signal: signal ? AbortSignal.any([signal, requestTimeout]) : requestTimeout,
    }
  );
  if (!response.ok) throw new Error(`${workflow} runs could not be read (${response.status})`);
  return response.json();
}

export type PublicationRunSet = {
  sourceRuns: PublicationRun[];
  runtimeRuns: PublicationRun[];
};

/**
 * Completed publication runs titled for either the deployed source SHA or its resolved runtime
 * source SHA, matched in one paginated pass. Active runs are discovered separately by status
 * filters; stop immediately once the source SHA matched (or an unexpected active run appears).
 * Dispatches on other refs fail admission and never publish.
 */
export async function readPublicationRuns(
  sourceSha: string,
  runtimeSourceSha: string,
  repository: string,
  token: string,
  request: typeof fetch = fetch,
  signal?: AbortSignal
): Promise<PublicationRunSet> {
  const sourceTitle = publicationRunTitle(sourceSha);
  const sameSha = runtimeSourceSha === sourceSha;
  const runtimeTitle = sameSha ? undefined : publicationRunTitle(runtimeSourceSha);
  const sourceRuns: PublicationRun[] = [];
  const runtimeRuns: PublicationRun[] = [];
  let sourceMatched = false;
  for (let page = 1; page <= MAX_PUBLICATION_RUN_PAGES; page++) {
    const { workflow_runs: runs } = publicationRunsSchema.parse(
      await readWorkflowRuns(
        repository,
        token,
        PUBLICATION_WORKFLOW,
        `branch=main&status=completed&per_page=${RUNS_PAGE_SIZE}&page=${page}`,
        request,
        signal
      )
    );
    for (const run of runs) {
      if (run.head_branch !== 'main') continue;
      if (run.display_title === sourceTitle) {
        sourceRuns.push(run);
        sourceMatched = true;
      }
      if (runtimeTitle !== undefined && run.display_title === runtimeTitle) {
        runtimeRuns.push(run);
      }
    }
    const matched = sameSha ? sourceRuns : [...sourceRuns, ...runtimeRuns];
    if (matched.some(run => run.status !== 'completed' && run.conclusion !== 'skipped')) break;
    if (sourceMatched) break;
    if (runs.length < RUNS_PAGE_SIZE) break;
  }
  return { sourceRuns, runtimeRuns: sameSha ? sourceRuns : runtimeRuns };
}

/** Main push CI runs for the SHA; only their success starts an automatic publication. */
export async function readCiRuns(
  sourceSha: string,
  repository: string,
  token: string,
  request: typeof fetch = fetch,
  signal?: AbortSignal
): Promise<CiRun[]> {
  return ciRunsSchema.parse(
    await readWorkflowRuns(
      repository,
      token,
      CI_WORKFLOW,
      `head_sha=${sourceSha}&event=push&branch=main&per_page=10`,
      request,
      signal
    )
  ).workflow_runs;
}

/** Skipped runs belong to unsuccessful CI attempts and never publish. */
const publicationAttempts = (runs: readonly PublicationRun[]) =>
  runs.filter(run => run.conclusion !== 'skipped');

/**
 * Explain why waiting for a missing handoff cannot succeed, or return null while it still can.
 * Any queued or running publication (including a re-run) keeps the deploy waiting. A publication
 * run starts only after main CI for the SHA succeeds, so queued or running CI keeps the deploy
 * waiting and the no-run grace counts from that success.
 */
export function publicationFailure(
  sourceSha: string,
  runs: readonly PublicationRun[],
  ciRuns: readonly CiRun[],
  waitedMs: number,
  now = Date.now()
): string | null {
  const attempts = publicationAttempts(runs);
  if (attempts.some(run => run.status !== 'completed')) return null;
  const retry = `Re-run publication with: gh workflow run ${PUBLICATION_WORKFLOW} --ref main -f source_sha=${sourceSha}`;
  if (attempts.length > 0) {
    const outcomes = attempts
      .map(run => `${run.conclusion ?? 'unknown'} ${run.html_url}`)
      .join(', ');
    return `Runtime publication for ${sourceSha} finished without a handoff (${outcomes}). ${retry}`;
  }
  if (ciRuns.some(run => run.status !== 'completed')) return null;
  const ciSuccesses = ciRuns
    .filter(run => run.conclusion === 'success')
    .map(run => Date.parse(run.updated_at));
  if (ciSuccesses.length === 0) {
    // Completed failed CI means no automatic publication can start for this SHA.
    if (ciRuns.length === 0 && waitedMs < NO_RUN_GRACE_MS) return null;
    return `No successful main CI run exists for ${sourceSha}; runtime publication starts only after one succeeds.`;
  }
  if (now - Math.max(...ciSuccesses) < NO_RUN_GRACE_MS) return null;
  return `No runtime publication run for ${sourceSha} started within ${NO_RUN_GRACE_MS / 60_000} minutes of its CI succeeding. ${retry}`;
}

/**
 * Read run state for the deployed source SHA and its resolved runtime source SHA. An active
 * publication for either SHA keeps waiting; a completed publication run for the source SHA only
 * fails the wait once neither SHA has an active run (the caller rechecks the durable R2 handoff
 * before treating that failure as terminal). CI is read only while the source SHA has no
 * publication attempt.
 */
export async function probePublication(
  sourceSha: string,
  runtimeSourceSha: string,
  repository: string,
  token: string,
  waitedMs: number,
  request: typeof fetch = fetch,
  signal?: AbortSignal
): Promise<string | null> {
  const titles = new Set([publicationRunTitle(sourceSha), publicationRunTitle(runtimeSourceSha)]);
  for (const status of ['requested', 'waiting', 'pending', 'queued', 'in_progress']) {
    for (let page = 1; page <= MAX_PUBLICATION_RUN_PAGES; page++) {
      const pageQuery = page === 1 ? '' : `&page=${page}`;
      const { workflow_runs: runs } = publicationRunsSchema.parse(
        await readWorkflowRuns(
          repository,
          token,
          PUBLICATION_WORKFLOW,
          `branch=main&status=${status}&per_page=${RUNS_PAGE_SIZE}${pageQuery}`,
          request,
          signal
        )
      );
      if (runs.some(run => run.head_branch === 'main' && titles.has(run.display_title)))
        return null;
      if (runs.length < RUNS_PAGE_SIZE) break;
    }
  }
  const { sourceRuns, runtimeRuns } = await readPublicationRuns(
    sourceSha,
    runtimeSourceSha,
    repository,
    token,
    request,
    signal
  );
  const sourceAttempts = publicationAttempts(sourceRuns);
  if (sourceAttempts.some(run => run.status !== 'completed')) return null;
  if (publicationAttempts(runtimeRuns).some(run => run.status !== 'completed')) return null;
  if (sourceAttempts.length > 0) return publicationFailure(sourceSha, sourceRuns, [], waitedMs);
  const ciRuns = await readCiRuns(sourceSha, repository, token, request, signal);
  return publicationFailure(sourceSha, sourceRuns, ciRuns, waitedMs);
}
