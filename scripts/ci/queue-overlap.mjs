#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  GLOBAL,
  collectTargetClosures,
  isDependencyInput,
  relativeReferences,
  selectAffected,
  selectGroups,
  workspaceDirectories,
} from '../affected-workspaces.mjs';

const SHA_RE = /^[0-9a-f]{40}$/;
const CANONICAL_REPO = 'Kilo-Org/cloud';
const REQUEST_TIMEOUT_MS = 15_000;
const TOTAL_DEADLINE_MS = 120_000;
const MAX_PAGES = 30;
const MAX_FILES = 3000;
const MAX_CHAIN = 10;
const COMPARE_FILE_LIMIT = 300;
const COMPARE_COMMIT_LIMIT = 250;
const MAX_LOG_BYTES = 8 * 1024 * 1024;

export const STATIC_GLOBAL_PATTERNS = [
  /^pnpm-lock\.yaml$/,
  /^pnpm-workspace\.yaml$/,
  /(^|\/)package\.json$/,
  /^patches\//,
  /^\.github\//,
  /^scripts\//,
  /(^|\/)tsconfig[^/]*\.json$/,
  /(^|\/)\.oxlintrc[^/]*$/,
  /(^|\/)oxlint-plugin[^/]*$/,
  /^tools\/oxlint\//,
  /(^|\/)\.oxfmtrc[^/]*$/,
  /(^|\/)oxfmt[^/]*\.json$/,
  /(^|\/)\.gitattributes$/,
  /(^|\/)\.editorconfig$/,
  /(^|\/)\.prettierignore$/,
  /^config\/env\//,
  /^\.nvmrc$/,
  /^\.npmrc$/,
  /^\.pnpmfile\.cjs$/,
];

export function isStaticGlobalFile(file) {
  return (
    typeof file === 'string' &&
    (STATIC_GLOBAL_PATTERNS.some(pattern => pattern.test(file)) ||
      GLOBAL.some(pattern => pattern.test(file)) ||
      isDependencyInput(file))
  );
}

export function parseMergeGroupHeadRef(headRef) {
  if (typeof headRef !== 'string') return null;
  const match = headRef.match(/^refs\/heads\/gh-readonly-queue\/[^/]+\/pr-(\d+)-([0-9a-f]{40})$/);
  if (!match) return null;
  return { number: Number(match[1]), queueBaseSha: match[2] };
}

export function parseChain(revListOutput, { baseSha, headSha }) {
  const lines = String(revListOutput).split('\n').filter(Boolean);
  if (lines.length === 0 || lines.length > MAX_CHAIN) return null;
  const entries = [];
  let expectedParent = baseSha;
  for (const line of lines) {
    const [sha, parents, subject] = line.split('\t');
    if (!SHA_RE.test(sha ?? '')) return null;
    const parentList = (parents ?? '').split(' ').filter(Boolean);
    if (parentList.length !== 1 || parentList[0] !== expectedParent) return null;
    const prMatch = (subject ?? '').match(/\(#(\d+)\)$/);
    if (!prMatch) return null;
    entries.push({ sha, parentSha: parentList[0], number: Number(prMatch[1]) });
    expectedParent = sha;
  }
  if (entries[entries.length - 1].sha !== headSha) return null;
  const numbers = new Set(entries.map(entry => entry.number));
  if (numbers.size !== entries.length) return null;
  return entries;
}

export function closureForFiles(
  changedFiles,
  { items, references = [], targetClosures, dependencyDirs = [] }
) {
  const selection = selectAffected({
    items,
    changedFiles,
    dependencyDirs,
    references,
    targetClosures,
  });
  if (selection.full) return { full: true, dirs: items.map(item => item.dir), selection };
  return { full: false, dirs: selection.dirs, selection };
}

export function decideOverlap({ entryFiles, otherFiles, entryClosure, otherClosure }) {
  const reasons = [];
  for (const file of entryFiles) {
    if (isStaticGlobalFile(file)) reasons.push(`entry-global:${file}`);
  }
  for (const file of otherFiles) {
    if (isStaticGlobalFile(file)) reasons.push(`drift-global:${file}`);
  }
  if (reasons.length > 0) return { decision: 'overlap', reasons: reasons.slice(0, 8) };
  const otherFileSet = new Set(otherFiles);
  const sharedFiles = entryFiles.filter(file => otherFileSet.has(file));
  if (sharedFiles.length > 0) {
    return {
      decision: 'overlap',
      reasons: sharedFiles.slice(0, 8).map(file => `same-file:${file}`),
    };
  }
  if (entryClosure.full || otherClosure.full) {
    return { decision: 'overlap', reasons: ['unattributed-change-selects-all'] };
  }
  const other = new Set(otherClosure.dirs);
  const shared = entryClosure.dirs.filter(dir => other.has(dir));
  if (shared.length > 0) {
    return { decision: 'overlap', reasons: shared.slice(0, 8).map(dir => `closure:${dir}`) };
  }
  return { decision: 'disjoint', reasons: [] };
}

export function staticJobNamesForGroups({ typecheckGroups = [], lintGroups = [] } = {}) {
  const names = [];
  for (const group of typecheckGroups) {
    names.push(group === 'trpc' ? 'trpc-checks' : `typecheck (${group})`);
  }
  for (const group of lintGroups) {
    names.push(group === 'trpc' ? 'trpc-checks' : `lint (${group})`);
  }
  return [...new Set(names)];
}

export function deferrableQueueJobs({ typecheckGroups = [], lintGroups = [] } = {}) {
  const jobs = [{ id: 'format-check', name: 'format-check' }];
  for (const group of typecheckGroups) {
    jobs.push(
      group === 'trpc'
        ? { id: 'trpc-checks', name: 'trpc-checks' }
        : { id: 'typecheck-groups', name: `typecheck (${group})` }
    );
  }
  for (const group of lintGroups) {
    jobs.push(
      group === 'trpc'
        ? { id: 'trpc-checks', name: 'trpc-checks' }
        : { id: 'lint-groups', name: `lint (${group})` }
    );
  }
  return jobs.filter((job, index) => jobs.findIndex(other => other.name === job.name) === index);
}

export function validatePrRun(run, { prNumber, headSha }) {
  const unknown = reason => ({ status: 'unknown', reason });
  if (!run || typeof run !== 'object') return unknown('proof-run-missing');
  if (run.event !== 'pull_request') return unknown('proof-run-event');
  if (run.status !== 'completed' || run.conclusion !== 'success')
    return unknown('proof-run-not-success');
  if (run.head_sha !== headSha || !SHA_RE.test(headSha)) return unknown('proof-run-head-mismatch');
  if (run.path !== '.github/workflows/ci.yml') return unknown('proof-run-workflow');
  if (run.repository?.full_name !== CANONICAL_REPO) return unknown('proof-run-repo');
  if (run.head_repository?.full_name !== CANONICAL_REPO)
    return unknown('proof-run-fork-or-missing-head-repo');
  if (!Number.isInteger(run.id) || run.id <= 0) return unknown('proof-run-id');
  if (Array.isArray(run.pull_requests) && run.pull_requests.length > 0) {
    const matches = run.pull_requests.filter(pr => pr?.number === prNumber);
    if (matches.length !== 1 || matches[0].head?.sha !== headSha)
      return unknown('proof-run-pr-mismatch');
  }
  return { status: 'proven', runId: run.id };
}

export function testedBaseFromChangesLog(logText) {
  if (typeof logText !== 'string' || logText.length === 0 || logText.length > MAX_LOG_BYTES)
    return null;
  const resolved = [...logText.matchAll(/Resolved base_sha=([0-9a-f]{40})(?![0-9a-f])/g)].map(
    m => m[1]
  );
  const printed = [...logText.matchAll(/"base":\s*"([0-9a-f]{40})"/g)].map(m => m[1]);
  const distinct = [...new Set(resolved)];
  if (distinct.length !== 1) return null;
  if (!printed.includes(distinct[0])) return null;
  return distinct[0];
}

export function validateProofJobs(jobs, requiredNames) {
  if (!Array.isArray(jobs)) return { status: 'unknown', reason: 'proof-jobs-missing', proven: [] };
  const byName = new Map();
  for (const job of jobs) {
    if (job && typeof job.name === 'string') {
      if (!byName.has(job.name)) byName.set(job.name, []);
      byName.get(job.name).push(job);
    }
  }
  const proven = [];
  for (const name of requiredNames) {
    const found = byName.get(name) ?? [];
    if (found.length === 0)
      return { status: 'unknown', reason: `proof-job-missing:${name}`, proven };
    if (!found.every(job => job.status === 'completed' && job.conclusion === 'success')) {
      return { status: 'unknown', reason: `proof-job-not-success:${name}`, proven };
    }
    proven.push(name);
  }
  return { status: 'proven', proven };
}

export function decideStaticDeferral(perEntry, queueJobNames) {
  const reasons = [];
  const attributed = new Set();
  let sawOverlap = false;
  for (const entry of perEntry) {
    if (entry.decision === 'unknown') {
      return { decision: 'unknown', deferred: false, reasons: [entry.reason ?? 'unknown'] };
    }
    if (entry.decision === 'overlap') {
      sawOverlap = true;
      reasons.push(...(entry.reasons ?? ['overlap']));
    }
    for (const name of entry.requiredJobs ?? []) {
      if ((entry.provenJobs ?? []).includes(name)) attributed.add(name);
    }
  }
  if (sawOverlap) return { decision: 'overlap', deferred: false, reasons: reasons.slice(0, 8) };
  for (const name of queueJobNames) {
    if (!attributed.has(name)) {
      return { decision: 'unknown', deferred: false, reasons: [`queue-job-unproven:${name}`] };
    }
  }
  return { decision: 'disjoint', deferred: true, reasons: [] };
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function runGit(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

async function readResponse(url, { token, fetchImpl, deadline }, asText) {
  if (Date.now() > deadline) return { ok: false, reason: 'deadline-exceeded' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetchImpl(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: asText ? 'text/plain' : 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'kilo-ci-queue-overlap',
      },
      signal: controller.signal,
    });
    if (!response.ok) return { ok: false, reason: `api-status-${response.status}` };
    return { ok: true, data: asText ? await response.text() : await response.json() };
  } catch {
    return { ok: false, reason: 'api-request-failed' };
  } finally {
    clearTimeout(timer);
  }
}

const readJson = (url, context) => readResponse(url, context, false);
const readText = (url, context) => readResponse(url, context, true);

async function readPaged(urlBase, context, extract) {
  const items = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const separator = urlBase.includes('?') ? '&' : '?';
    const response = await readJson(`${urlBase}${separator}per_page=100&page=${page}`, context);
    if (!response.ok) return response;
    const batch = extract(response.data);
    if (!Array.isArray(batch)) return { ok: false, reason: 'api-invalid-page' };
    items.push(...batch);
    if (items.length > MAX_FILES) return { ok: false, reason: 'api-too-many-files' };
    if (batch.length < 100) return { ok: true, data: items };
  }
  return { ok: false, reason: 'api-pagination-limit' };
}

export function repoGraph(root = process.cwd()) {
  const dirs = workspaceDirectories(root);
  const items = dirs.map(dir => {
    const manifest = JSON.parse(readFileSync(join(root, dir, 'package.json'), 'utf8'));
    return { name: manifest.name, dir, manifest };
  });
  const references = relativeReferences(dirs);
  return { items, references, targetClosures: collectTargetClosures(items, dirs, references) };
}

export async function evaluateQueueOverlap(
  {
    eventName = process.env.GITHUB_EVENT_NAME ?? '',
    repository = process.env.GITHUB_REPOSITORY ?? '',
    token = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN ?? '',
    apiBase = process.env.GITHUB_API_URL ?? 'https://api.github.com',
    eventPath = process.env.GITHUB_EVENT_PATH ?? '',
    mergeGroupHeadSha = process.env.GITHUB_SHA ?? '',
    cumulativeBaseSha = process.env.BASE_SHA ?? '',
    typecheckGroups = [],
    lintGroups = [],
    deadlineMs = TOTAL_DEADLINE_MS,
  } = {},
  { fetchImpl = globalThis.fetch, graph, git = runGit } = {}
) {
  const done = (decision, deferred, reasons, extra = {}) => ({
    decision,
    deferred,
    reasons,
    ...extra,
  });
  const unknown = reason => done('unknown', false, [reason]);
  try {
    if (eventName !== 'merge_group' || repository !== CANONICAL_REPO)
      return unknown('not-canonical-merge-group');
    if (!token) return unknown('missing-token');
    if (!SHA_RE.test(mergeGroupHeadSha) || !SHA_RE.test(cumulativeBaseSha))
      return unknown('invalid-merge-group-shas');
    if (cumulativeBaseSha === mergeGroupHeadSha) return unknown('empty-merge-group-range');
    let event;
    try {
      event = JSON.parse(readFileSync(eventPath, 'utf8'));
    } catch {
      return unknown('unreadable-event-payload');
    }
    const mergeGroup = event?.merge_group;
    if (!isRecord(mergeGroup)) return unknown('missing-merge-group');
    if (mergeGroup.head_sha !== mergeGroupHeadSha) return unknown('merge-group-head-mismatch');
    const baseRefName =
      typeof mergeGroup.base_ref === 'string' && mergeGroup.base_ref.startsWith('refs/heads/')
        ? mergeGroup.base_ref.slice('refs/heads/'.length)
        : '';
    if (!baseRefName || !SHA_RE.test(mergeGroup.base_sha ?? ''))
      return unknown('invalid-merge-group-base');
    const head = parseMergeGroupHeadRef(mergeGroup.head_ref);
    if (!head) return unknown('unparsable-merge-group-head-ref');

    let chain;
    try {
      const output = git([
        'log',
        '--first-parent',
        '--reverse',
        '--format=%H%x09%P%x09%s',
        `${cumulativeBaseSha}..${mergeGroupHeadSha}`,
      ]);
      chain = parseChain(output, { baseSha: cumulativeBaseSha, headSha: mergeGroupHeadSha });
    } catch {
      return unknown('unreadable-merge-group-history');
    }
    if (!chain) return unknown('unexpected-merge-group-topology');
    const last = chain[chain.length - 1];
    if (last.number !== head.number || last.parentSha !== head.queueBaseSha) {
      return unknown('merge-group-head-ref-mismatch');
    }
    if (mergeGroup.base_sha !== last.parentSha) return unknown('merge-group-base-mismatch');

    const context = { token, fetchImpl, deadline: Date.now() + deadlineMs };
    const repo = `${apiBase}/repos/${CANONICAL_REPO}`;
    const mgRunsResponse = await readJson(
      `${repo}/actions/workflows/ci.yml/runs?event=merge_group&per_page=100`,
      context
    );
    if (!mgRunsResponse.ok) return unknown(mgRunsResponse.reason);
    const mgRuns = mgRunsResponse.data?.workflow_runs;
    if (!Array.isArray(mgRuns)) return unknown('merge-group-runs-invalid');
    for (const entry of chain) {
      const mapping = mgRuns.filter(run => run?.head_sha === entry.sha);
      if (
        mapping.length === 0 ||
        !mapping.some(
          run =>
            parseMergeGroupHeadRef(`refs/heads/${run.head_branch ?? ''}`)?.number === entry.number
        )
      ) {
        return unknown('merge-group-chain-unmapped');
      }
    }

    const { items, references, targetClosures } = graph ?? repoGraph();
    const perEntry = [];

    for (const entry of chain) {
      const fail = reason => perEntry.push({ number: entry.number, decision: 'unknown', reason });
      const prResponse = await readJson(`${repo}/pulls/${entry.number}`, context);
      if (!prResponse.ok) {
        fail(prResponse.reason);
        continue;
      }
      const pr = prResponse.data;
      if (!isRecord(pr) || pr.number !== entry.number) {
        fail('pr-mismatch');
        continue;
      }
      const headSha = pr.head?.sha;
      if (typeof headSha !== 'string' || !SHA_RE.test(headSha)) {
        fail('pr-head-missing');
        continue;
      }
      if (pr.head?.repo?.full_name !== CANONICAL_REPO) {
        fail('pr-fork-or-missing-head-repo');
        continue;
      }
      if (pr.base?.ref !== baseRefName || pr.base?.repo?.full_name !== CANONICAL_REPO) {
        fail('pr-base-mismatch');
        continue;
      }
      const runsResponse = await readJson(
        `${repo}/actions/workflows/ci.yml/runs?event=pull_request&head_sha=${headSha}&per_page=100`,
        context
      );
      if (!runsResponse.ok) {
        fail(runsResponse.reason);
        continue;
      }
      const runs = Array.isArray(runsResponse.data?.workflow_runs)
        ? runsResponse.data.workflow_runs
        : null;
      if (!runs) {
        fail('proof-runs-invalid');
        continue;
      }
      const candidates = runs
        .filter(run => run?.head_sha === headSha && run?.event === 'pull_request')
        .sort((a, b) => String(b.created_at ?? '').localeCompare(String(a.created_at ?? '')));
      let proof = null;
      let lastReason = 'proof-run-not-found';
      for (const run of candidates.slice(0, 3)) {
        const validated = validatePrRun(run, { prNumber: entry.number, headSha });
        if (validated.status === 'proven') {
          proof = validated;
          break;
        }
        lastReason = validated.reason;
      }
      if (!proof) {
        fail(lastReason);
        continue;
      }
      const jobsResponse = await readPaged(
        `${repo}/actions/runs/${proof.runId}/jobs?filter=latest`,
        context,
        data => data?.jobs
      );
      if (!jobsResponse.ok) {
        fail(jobsResponse.reason);
        continue;
      }
      const jobs = jobsResponse.data;
      const changesJobs = jobs.filter(job => job?.name === 'changes');
      if (
        changesJobs.length !== 1 ||
        changesJobs[0].status !== 'completed' ||
        changesJobs[0].conclusion !== 'success' ||
        !Number.isInteger(changesJobs[0].id)
      ) {
        fail('proof-changes-job');
        continue;
      }
      const logResponse = await readText(`${repo}/actions/jobs/${changesJobs[0].id}/logs`, context);
      if (!logResponse.ok) {
        fail(logResponse.reason);
        continue;
      }
      const testedBaseSha = testedBaseFromChangesLog(logResponse.data);
      if (!testedBaseSha) {
        fail('proof-tested-base-unreadable');
        continue;
      }
      let entryFiles;
      try {
        entryFiles = git(['diff', '--no-renames', '--name-only', '-z', entry.parentSha, entry.sha])
          .split('\0')
          .filter(Boolean);
      } catch {
        fail('entry-diff-unreadable');
        continue;
      }
      if (entryFiles.length === 0 || entryFiles.length > MAX_FILES) {
        fail('entry-files-unexpected');
        continue;
      }
      let otherFiles = [];
      if (testedBaseSha !== entry.parentSha) {
        const compareResponse = await readJson(
          `${repo}/compare/${testedBaseSha}...${entry.parentSha}?per_page=100`,
          context
        );
        if (!compareResponse.ok) {
          fail(compareResponse.reason);
          continue;
        }
        const compare = compareResponse.data;
        if (
          !isRecord(compare) ||
          !Array.isArray(compare.files) ||
          compare.files.length >= COMPARE_FILE_LIMIT ||
          typeof compare.total_commits !== 'number' ||
          compare.total_commits > COMPARE_COMMIT_LIMIT ||
          compare.base_commit?.sha !== testedBaseSha ||
          compare.merge_base_commit?.sha !== testedBaseSha
        ) {
          fail('compare-truncated-or-unexpected');
          continue;
        }
        otherFiles = [
          ...new Set(
            compare.files.flatMap(file =>
              [file?.filename, file?.previous_filename].filter(
                name => typeof name === 'string' && name !== ''
              )
            )
          ),
        ];
      }
      const entryClosure = closureForFiles(entryFiles, { items, references, targetClosures });
      const otherClosure = closureForFiles(otherFiles, { items, references, targetClosures });
      const overlap = decideOverlap({ entryFiles, otherFiles, entryClosure, otherClosure });
      const groups = selectGroups(entryClosure.selection);
      const requiredJobs = [
        ...new Set([
          'format-check',
          ...staticJobNamesForGroups({
            typecheckGroups: groups.typecheck_groups,
            lintGroups: groups.lint_groups,
          }),
        ]),
      ];
      const proofJobs = validateProofJobs(jobs, requiredJobs);
      if (proofJobs.status !== 'proven') {
        fail(proofJobs.reason);
        continue;
      }
      perEntry.push({
        number: entry.number,
        decision: overlap.decision,
        reasons: overlap.reasons,
        requiredJobs,
        provenJobs: proofJobs.proven,
        testedBaseSha,
      });
    }

    const queueJobNames = deferrableQueueJobs({ typecheckGroups, lintGroups }).map(job => job.name);
    const result = decideStaticDeferral(perEntry, queueJobNames);
    return done(result.decision, result.deferred, result.reasons, {
      prs: perEntry.map(entry => entry.number),
    });
  } catch {
    return unknown('evaluation-failed');
  }
}

function parseGroupList(value) {
  try {
    const parsed = JSON.parse(value ?? '[]');
    return Array.isArray(parsed) ? parsed.filter(group => typeof group === 'string') : [];
  } catch {
    return [];
  }
}

function isMainModule() {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const result = await evaluateQueueOverlap({
    typecheckGroups: parseGroupList(process.env.TYPECHECK_GROUPS),
    lintGroups: parseGroupList(process.env.LINT_GROUPS),
  });
  const reasons = result.reasons.join(',').slice(0, 300) || '-';
  console.error(
    `queue-overlap decision=${result.decision} deferred=${result.deferred} prs=${(result.prs ?? []).join(',') || '-'} reasons=${reasons}`
  );
  console.log(
    JSON.stringify({
      decision: result.decision,
      deferred: result.deferred,
      reasons: result.reasons,
    })
  );
}
