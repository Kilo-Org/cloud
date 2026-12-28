#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { z } from 'zod';

export const OVERSIZE_ALARM_COMMITS = 64;
const SHA_RE = /^[0-9a-f]{40}$/;
const MAX_GRAPH_COMMITS = 100_000;

const commitSchema = z.object({
  sha: z.string().regex(SHA_RE),
  parents: z.array(z.string().regex(SHA_RE)).max(8),
  tree: z.string().regex(SHA_RE).optional(),
});
const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const timestampSchema = z
  .string()
  .regex(ISO_TIMESTAMP_RE, 'invalid timestamp: ISO-8601 with offset required')
  .refine(value => Number.isFinite(Date.parse(value)), 'invalid timestamp');
const batchInputSchema = z.object({
  candidateSha: z.string().regex(SHA_RE),
  candidateTree: z.string().regex(SHA_RE).optional(),
  inventoryVersion: z.string().min(1).optional(),
  commits: z.array(commitSchema).max(MAX_GRAPH_COMMITS),
  sampled: z
    .object({
      sha: z.string().regex(SHA_RE),
      tree: z.string().regex(SHA_RE).optional(),
      inventoryVersion: z.string().min(1).optional(),
    })
    .nullable()
    .optional()
    .default(null),
  verifiedBaselineSha: z.string().regex(SHA_RE).nullable().optional().default(null),
  baselineState: z.enum(['known', 'missing', 'expired']),
  observedPushRunShas: z.array(z.string().regex(SHA_RE)).nullable().optional().default(null),
  historyState: z.enum(['ok', 'unavailable', 'recent-gap', 'ambiguous']),
});

function graphOf(commits) {
  const graph = new Map();
  for (const commit of commits) {
    if (graph.has(commit.sha)) throw new Error(`duplicate commit in graph: ${commit.sha}`);
    graph.set(commit.sha, commit);
  }
  return graph;
}

export function firstParentChain(commits, tipSha) {
  const graph = graphOf(commits);
  const chain = [];
  const seen = new Set();
  let current = tipSha;
  while (current) {
    if (seen.has(current)) throw new Error('commit graph cycle on first-parent chain');
    seen.add(current);
    const commit = graph.get(current);
    if (!commit) break;
    chain.push(current);
    current = commit.parents[0] ?? null;
  }
  return chain;
}

export function isAncestor(commits, ancestorSha, descendantSha) {
  if (ancestorSha === descendantSha) return true;
  const graph = graphOf(commits);
  const seen = new Set([descendantSha]);
  const queue = [descendantSha];
  while (queue.length > 0) {
    const commit = graph.get(queue.pop());
    if (!commit) continue;
    for (const parent of commit.parents) {
      if (parent === ancestorSha) return true;
      if (!seen.has(parent)) {
        seen.add(parent);
        queue.push(parent);
      }
    }
  }
  return false;
}

export function firstParentRange({ commits, baselineSha, candidateSha }) {
  const graph = graphOf(commits);
  if (!graph.has(candidateSha)) {
    return { kind: 'candidate-unknown', range: [], baselineIndex: -1 };
  }
  if (baselineSha === null) return { kind: 'baseline-unknown', range: [], baselineIndex: -1 };
  const chain = firstParentChain(commits, candidateSha);
  const baselineIndex = chain.indexOf(baselineSha);
  if (baselineIndex !== -1) {
    return { kind: 'ok', range: chain.slice(0, baselineIndex).reverse(), baselineIndex };
  }
  if (isAncestor(commits, candidateSha, baselineSha)) {
    return { kind: 'candidate-before-baseline', range: [], baselineIndex: -1 };
  }
  if (isAncestor(commits, baselineSha, candidateSha)) {
    return { kind: 'second-parent-baseline', range: [], baselineIndex: -1 };
  }
  return { kind: 'divergent', range: [], baselineIndex: -1 };
}

const idle = reason => ({ state: 'idle', reason });
const retryable = (reason, extra = {}) => ({ state: 'retryable', reason, ...extra });
const blocked = (reason, extra = {}) => ({ state: 'blocked', reason, ...extra });

export function decideBatch(rawInput) {
  const parsed = batchInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    return blocked('invalid-input', {
      problems: parsed.error.issues
        .map(issue => `${issue.path.join('.')}: ${issue.message}`)
        .slice(0, 10),
    });
  }
  const input = parsed.data;
  const { candidateSha } = input;
  let candidateInGraph;
  try {
    candidateInGraph = graphOf(input.commits).has(candidateSha);
  } catch (error) {
    return blocked('invalid-graph', { problems: [error.message] });
  }
  if (!candidateInGraph) return blocked('candidate-unknown');
  if (input.baselineState === 'known' && input.verifiedBaselineSha === null) {
    return blocked('baseline-known-without-sha');
  }
  if (input.sampled) {
    const sameSha = input.sampled.sha === candidateSha;
    const sameTree =
      input.candidateTree &&
      input.sampled.tree === input.candidateTree &&
      (input.sampled.inventoryVersion ?? null) === (input.inventoryVersion ?? null);
    if (sameSha || sameTree) return idle('already-sampled');
  }
  if (
    input.verifiedBaselineSha !== null &&
    input.verifiedBaselineSha !== candidateSha &&
    isAncestor(input.commits, candidateSha, input.verifiedBaselineSha)
  ) {
    return blocked('stale-candidate');
  }
  if (
    input.sampled &&
    input.sampled.sha !== candidateSha &&
    isAncestor(input.commits, candidateSha, input.sampled.sha)
  ) {
    return blocked('stale-candidate');
  }
  if (input.historyState === 'unavailable') return retryable('history-unavailable');
  if (input.historyState === 'recent-gap' || input.historyState === 'ambiguous') {
    return retryable(`history-${input.historyState}`);
  }
  const baselineKnown = input.baselineState === 'known' && input.verifiedBaselineSha !== null;
  let range = null;
  let bootstrap = false;
  if (baselineKnown) {
    if (input.verifiedBaselineSha === candidateSha) return idle('no-newer-candidate');
    const reconciled = firstParentRange({
      commits: input.commits,
      baselineSha: input.verifiedBaselineSha,
      candidateSha,
    });
    if (reconciled.kind === 'candidate-before-baseline') return blocked('stale-candidate');
    if (reconciled.kind === 'second-parent-baseline') return blocked('second-parent-baseline');
    if (reconciled.kind === 'divergent') return blocked('divergent-baseline');
    if (reconciled.kind !== 'ok') return blocked(reconciled.kind);
    range = reconciled.range;
    if (range.length === 0) return idle('no-newer-candidate');
  } else {
    bootstrap = true;
  }
  const rangeSet = new Set(range ?? []);
  const observedPushCount =
    input.observedPushRunShas === null
      ? null
      : new Set(
          bootstrap
            ? input.observedPushRunShas
            : input.observedPushRunShas.filter(sha => rangeSet.has(sha))
        ).size;
  return {
    state: 'admitted',
    reason: bootstrap ? 'bootstrap-no-baseline' : 'new-commits',
    candidateSha,
    baselineSha: baselineKnown ? input.verifiedBaselineSha : null,
    bootstrap,
    range,
    commitCount: range === null ? null : range.length,
    oversize: range !== null && range.length > OVERSIZE_ALARM_COMMITS,
    alarm: range !== null && range.length >= OVERSIZE_ALARM_COMMITS,
    observedPushCount,
    pushCountUnknown: observedPushCount === null,
  };
}

const GRAPH_LINE_RE = /^([0-9a-f]{40}) ((?:[0-9a-f]{40} ?)*)$/;

export function parseCommitGraph(text, { maxCommits = MAX_GRAPH_COMMITS } = {}) {
  const commits = [];
  for (const line of String(text ?? '').split('\n')) {
    if (line.trim() === '') continue;
    const match = GRAPH_LINE_RE.exec(line);
    if (!match) throw new Error('unexpected git log line shape');
    const parents = match[2].trim() === '' ? [] : match[2].trim().split(' ');
    commits.push({ sha: match[1], parents });
    if (commits.length > maxCommits) throw new Error('commit graph exceeds the configured bound');
  }
  return z.array(commitSchema).parse(commits);
}

export function readCommitGraph({
  candidateSha,
  baselineSha = null,
  cwd = process.cwd(),
  execFileImpl = execFileSync,
  maxCommits = MAX_GRAPH_COMMITS,
} = {}) {
  if (!SHA_RE.test(candidateSha ?? '')) throw new Error('candidateSha must be a full commit SHA');
  if (baselineSha !== null && !SHA_RE.test(baselineSha))
    throw new Error('baselineSha must be a full commit SHA');
  const args = ['log', '--format=%H %P', candidateSha];
  if (baselineSha !== null) args.push(baselineSha);
  const out = execFileImpl('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return parseCommitGraph(out, { maxCommits });
}

const runSummarySchema = z.object({
  id: z.number().int().positive(),
  run_attempt: z.number().int().positive(),
  head_sha: z.string().regex(SHA_RE),
  status: z.string().min(1),
  conclusion: z.string().nullable().optional(),
  created_at: timestampSchema.optional(),
});
const historyJobSchema = z.object({
  id: z.number().int().positive(),
  run_id: z.number().int().positive().optional(),
  name: z.string().min(1),
  status: z.string().min(1),
  conclusion: z.string().nullable().optional(),
  completed_at: timestampSchema.nullable().optional(),
});

export function summarizeActionsHistory({
  runs,
  jobsByRunId,
  reservationJobName = 'reserve-batch',
}) {
  const parsedRuns = z.array(runSummarySchema).parse(runs);
  const problems = [];
  let lastReservation = null;
  for (const run of parsedRuns) {
    const rawJobs = jobsByRunId?.[String(run.id)];
    if (rawJobs === undefined) {
      problems.push(`jobs-missing-for-run:${run.id}`);
      continue;
    }
    const jobs = z.array(historyJobSchema).parse(rawJobs);
    for (const job of jobs) {
      if (job.run_id !== undefined && job.run_id !== run.id) {
        problems.push(`job-run-mismatch:${job.id}`);
        continue;
      }
      if (job.name !== reservationJobName) continue;
      if (job.status !== 'completed') {
        problems.push(`reservation-not-completed:${job.id}`);
        continue;
      }
      if (job.conclusion !== 'success') continue;
      if (!job.completed_at) {
        problems.push(`reservation-missing-completed-at:${job.id}`);
        continue;
      }
      if (
        lastReservation === null ||
        Date.parse(job.completed_at) > Date.parse(lastReservation.completedAt)
      ) {
        lastReservation = {
          completedAt: job.completed_at,
          workflowConclusion: run.conclusion ?? 'unknown',
          runId: run.id,
        };
      }
    }
  }
  return {
    lastReservation,
    runCount: parsedRuns.length,
    historyState: problems.length > 0 ? 'ambiguous' : 'ok',
    problems,
  };
}

export async function fetchWorkflowRuns({
  repo,
  workflowId,
  token,
  fetchImpl = fetch,
  perPage = 100,
  maxPages = 10,
  baseUrl = 'https://api.github.com',
}) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo ?? ''))
    throw new Error('repo must be owner/name');
  if (!/^[A-Za-z0-9_.-]+$/.test(workflowId ?? '')) throw new Error('workflowId is invalid');
  const pageSchema = z.object({
    total_count: z.number().int().nonnegative(),
    workflow_runs: z.array(runSummarySchema),
  });
  const runs = [];
  let totalCount = null;
  for (let page = 1; page <= maxPages; page += 1) {
    const url = `${baseUrl}/repos/${repo}/actions/workflows/${workflowId}/runs?per_page=${perPage}&page=${page}`;
    const response = await fetchImpl(url, {
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'kilo-ci-deploy-batch',
      },
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`GitHub API ${response.status} listing workflow runs`);
    const parsed = pageSchema.parse(await response.json());
    if (totalCount === null) totalCount = parsed.total_count;
    if (parsed.total_count !== totalCount)
      throw new Error('workflow runs total_count changed between pages');
    runs.push(...parsed.workflow_runs);
    if (runs.length >= totalCount) break;
    if (parsed.workflow_runs.length === 0) break;
  }
  return {
    runs,
    totalCount,
    historyState: runs.length >= totalCount ? 'ok' : 'recent-gap',
  };
}
