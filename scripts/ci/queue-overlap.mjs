#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

import {
  GLOBAL,
  isDependencyInput,
  selectAffected,
  workspaceGraph,
} from '../affected-workspaces.mjs';
import { isMainModule } from '../validate.mjs';

const REPO = 'Kilo-Org/cloud';
const QUEUE = 'refs/heads/gh-readonly-queue/main/';
const MAX_ENTRIES = 10;
const MAX_COMMITS = 250;
const MAX_FILES = 300;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const RAW = ['--raw', '--no-abbrev', '--no-renames', '-z'];
const isSha = value =>
  typeof value === 'string' && /^[0-9a-f]{40}$/.test(value) && !/^0+$/.test(value);
const unknown = reason => ({ decision: 'unknown', reason });
const overlap = reason => ({ decision: 'overlap', reason });

const staticInputs = [
  ...GLOBAL,
  /^(\.github|scripts|tools\/oxlint|config\/env)\//,
  /(^|\/)package\.json$/,
  /(^|\/)tsconfig[^/]*\.jsonc?$/,
  /(^|\/)\.(oxlintrc|oxfmtrc)[^/]*$/,
  /(^|\/)oxlint-plugin[^/]*$/,
  /(^|\/)(oxlint|oxfmt)[^/]*\.json$/,
  /(^|\/)(oxlint|oxfmt|eslint|prettier)\.config\.[^/]+$/,
  /(^|\/)\.(gitignore|gitattributes|editorconfig|prettierignore)$/,
  /^\.pnpmfile\.mjs$/,
];
const isGlobal = path =>
  isDependencyInput(path) || staticInputs.some(pattern => pattern.test(path));

function runGit(args, timeout) {
  const bytes = execFileSync('git', args, {
    timeout,
    killSignal: 'SIGKILL',
    maxBuffer: 8 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...process.env, GH_TOKEN: '', GIT_TERMINAL_PROMPT: '0' },
  });
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

// The event identifies only the last entry. Earlier squash subjects are hints:
// require the corresponding queue refs to point at those exact commits too.
function queueEntries(git, base, head, group) {
  if (group?.base_ref !== 'refs/heads/main' || group.head_sha !== head) return null;
  const history = git(
    'log',
    '--first-parent',
    '--reverse',
    `-n${MAX_ENTRIES + 1}`,
    '--format=%H%x09%P%x09%s',
    `${base}..${head}`
  );
  const lines = history.trimEnd().split('\n');
  if (lines.length > MAX_ENTRIES) return null;
  const entries = [];
  let parent = base;
  for (const line of lines) {
    const [sha, parents, ...subject] = line.split('\t');
    const number = Number(subject.join('\t').match(/\(#([1-9]\d*)\)$/)?.[1]);
    if (!isSha(sha) || parents !== parent || !Number.isSafeInteger(number)) return null;
    if (entries.some(entry => entry.number === number)) return null;
    entries.push({ sha, parent, number, ref: `${QUEUE}pr-${number}-${parent}` });
    parent = sha;
  }
  const last = entries.at(-1);
  if (parent !== head || last.ref !== group.head_ref || last.parent !== group.base_sha) return null;
  if (entries.length > 1) {
    const earlier = entries.slice(0, -1);
    const refs = new Set(
      git('ls-remote', '--refs', 'origin', ...earlier.map(entry => entry.ref)).split('\n')
    );
    if (!earlier.every(entry => refs.has(`${entry.sha}\t${entry.ref}`))) return null;
  }
  return entries;
}

async function pullHead(number, token, fetchImpl, timeout) {
  const response = await fetchImpl(`https://api.github.com/repos/${REPO}/pulls/${number}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' },
    redirect: 'error',
    signal: AbortSignal.timeout(timeout),
  });
  if (response.status !== 200) {
    await response.body?.cancel();
    return null;
  }
  let size = 0;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let json = '';
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > MAX_RESPONSE_BYTES) return null;
    json += decoder.decode(chunk, { stream: true });
  }
  const pr = JSON.parse(json + decoder.decode());
  if (
    pr?.number !== number ||
    pr.state !== 'open' ||
    pr.base?.ref !== 'main' ||
    pr.head?.repo?.full_name !== REPO ||
    !isSha(pr.head.sha)
  )
    return null;
  return pr.head.sha;
}

// A raw record carries the old/new modes and blob IDs as well as status and
// path. Comparing complete records also catches a changed head at the same path.
function changes(raw) {
  const changed = new Set();
  const deletedFiles = [];
  if (raw) {
    const fields = raw.split('\0');
    if (fields.pop() !== '' || fields.length % 2 !== 0 || fields.length / 2 >= MAX_FILES)
      return null;
    for (let i = 0; i < fields.length; i += 2) {
      const status = fields[i].match(/^:\d{6} \d{6} [0-9a-f]{40} [0-9a-f]{40} ([AMD])$/)?.[1];
      const path = fields[i + 1];
      if (!status || !path) return null;
      if (status === 'D') deletedFiles.push(path);
      changed.add(path);
    }
  }
  return { changedFiles: [...changed], deletedFiles };
}

function driftSince(git, fork, parent) {
  if (fork === parent) return changes('');
  const range = `${fork}..${parent}`;
  const commits = git('rev-list', '--first-parent', '--parents', `-n${MAX_COMMITS + 1}`, range)
    .trim()
    .split('\n');
  if (commits.length > MAX_COMMITS) return null;
  let expected = parent;
  for (const line of commits) {
    const [sha, previous, extra] = line.split(' ');
    if (sha !== expected || !isSha(previous) || extra !== undefined) return null;
    expected = previous;
  }
  if (expected !== fork) return null;
  // A net diff would hide a deletion or a global change followed by a revert.
  return changes(git('log', '--first-parent', '--format=', ...RAW, range));
}

export async function evaluateQueueOverlap(
  env = process.env,
  { fetchImpl = fetch, git: execute = runGit, graph, now = Date.now, group } = {}
) {
  if (env.GITHUB_EVENT_NAME !== 'merge_group' || env.GITHUB_REPOSITORY !== REPO)
    return unknown('not-canonical-merge-group');
  if (env.CI_FAST_GATE !== 'enforce' && env.CI_FAST_GATE !== 'packed') return unknown('disabled');
  if (env.CI_DEPLOY_GATE !== 'enforce') return unknown('deploy-gate-not-enforcing');
  const { BASE_SHA: base, GITHUB_SHA: head, GH_TOKEN: token } = env;
  if (!token || !isSha(base) || !isSha(head) || head === base) return unknown('missing-input');

  const deadline = now() + 120_000;
  const budget = limit => {
    const remaining = deadline - now();
    if (remaining <= 0) throw new Error('deadline');
    return Math.min(remaining, limit);
  };
  const git = (...args) => execute(args, budget(60_000));
  try {
    group ??= JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8')).merge_group;
    const entries = queueEntries(git, base, head, group);
    if (!entries) return unknown('queue-topology');
    for (const { number, sha, parent } of entries) {
      const raw = git('diff', ...RAW, parent, sha);
      const entry = changes(raw);
      if (!entry?.changedFiles.length) return unknown('entry-range');
      if (entry.changedFiles.some(isGlobal)) return overlap('entry-global');
      if (entry.deletedFiles.length) return overlap('entry-deletion');

      const prHead = await pullHead(number, token, fetchImpl, budget(15_000));
      if (!prHead) return unknown('unverified-pull');
      // The changes checkout is shallow. Fetch both sides to a bounded depth;
      // a missing or ambiguous fork is not a reason to use a newer base.
      git(
        'fetch',
        '--quiet',
        '--no-tags',
        '--no-recurse-submodules',
        '--filter=blob:none',
        `--depth=${MAX_COMMITS + 1}`,
        'origin',
        `refs/pull/${number}/head`,
        base
      );
      if (git('rev-parse', '--verify', 'FETCH_HEAD').trim() !== prHead)
        return unknown('head-changed');
      const fork = git('merge-base', '--all', base, prHead).trim();
      if (!isSha(fork)) return unknown('ambiguous-fork');
      const drift = driftSince(git, fork, parent);
      if (!drift) return unknown('drift-range');
      if (drift.changedFiles.some(isGlobal)) return overlap('drift-global');
      if (drift.deletedFiles.length) return overlap('drift-deletion');
      const touched = new Set(drift.changedFiles);
      if (entry.changedFiles.some(path => touched.has(path))) return overlap('same-file');
      if (git('diff', ...RAW, fork, prHead) !== raw) return unknown('head-diff-mismatch');

      // Dependency inputs are global, so dependencyDirs is necessarily empty.
      graph ??= workspaceGraph({ runGit: git });
      const select = files => selectAffected({ ...graph, ...files, dependencyDirs: [] });
      const ours = select(entry);
      const theirs = select(drift);
      if (ours.full || theirs.full) return overlap('unattributed');
      const readers = new Set(theirs.dirs);
      if (ours.dirs.some(dir => readers.has(dir))) return overlap('workspace');
    }
    if (now() >= deadline) return unknown('deadline');
    return { decision: 'disjoint', reason: 'independent' };
  } catch {
    return unknown('lookup-failed');
  }
}

if (isMainModule(import.meta.url, process.argv[1])) {
  const { decision, reason } = await evaluateQueueOverlap();
  console.error(`queue-overlap decision=${decision} reason=${reason}`);
  console.log(decision);
}
