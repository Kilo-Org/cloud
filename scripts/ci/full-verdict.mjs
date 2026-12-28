#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { isMainModule } from '../validate.mjs';
import { decodeExecutionRecordLines } from './execution-record.mjs';
import { fullInventory } from './full-inventory.mjs';

export const FULL_VERDICT_SCHEMA = 'full-shadow-verdict-v1';
export const MAX_SAMPLE = 20;
export const MAX_JOB_LOG_BYTES = 16 * 1024 * 1024;
const SHA_RE = /^[0-9a-f]{40}$/;
const API_BASE = 'https://api.github.com';
const REQUEST_TIMEOUT_MS = 30_000;

export const CONTROL_JOBS = new Set([
  'changes',
  'mobile-changes',
  'typecheck',
  'lint',
  'test',
  'mobile-test-result',
  'e2e-chrome',
]);

const QUALIFIERS = new Set(['', 'shadow-ci', 'shadow-mobile', 'shadow-extension']);
const SETUP_STEP_RE =
  /^(Set up job|Set up runner|Initialize containers|Fast warm checkout|Run useblacksmith\/checkout|Setup |Mount pnpm store|Install dependencies|Restore |Compute |Plan |Create the identity-store|Download |Resolve |Post |Stop containers|Complete )/;

const stepSchema = z.object({
  name: z.string().min(1),
  status: z.string().min(1),
  conclusion: z.string().nullable().optional(),
  number: z.number().int().optional(),
});
const jobSchema = z.object({
  id: z.number().int().positive(),
  name: z.string().min(1),
  status: z.string().min(1),
  conclusion: z.string().nullable().optional(),
  steps: z.array(stepSchema).optional().default([]),
});
const logSchema = z.discriminatedUnion('available', [
  z.object({ available: z.literal(true), text: z.string(), truncated: z.boolean().optional() }),
  z.object({ available: z.literal(false), reason: z.string().min(1) }),
]);
const observationSchema = z.object({
  candidate: z.object({
    repo: z.string().min(1),
    runId: z.string().min(1),
    runAttempt: z.string().min(1),
    headSha: z.string().regex(SHA_RE),
    tree: z.string().regex(SHA_RE),
  }),
  inventory: z.object({
    families: z.record(z.string(), z.array(z.string())),
    cloudAgentRows: z.array(z.string()).optional().default([]),
    total: z.number().int().nonnegative().optional(),
  }),
  jobs: z.array(jobSchema),
  logs: z.record(z.string(), logSchema).optional().default({}),
  scriptCommands: z.record(z.string(), z.array(z.string())).optional().default({}),
  controlJobs: z.array(z.string()).optional().default([]),
  qualifiers: z.array(z.string()).optional(),
  apiProblems: z.array(z.string()).optional().default([]),
});

export function inventoryDigest(inventory) {
  const families = {};
  for (const key of Object.keys(inventory.families ?? {}).sort()) {
    families[key] = [...inventory.families[key]].sort();
  }
  const canonical = JSON.stringify({ families, rows: [...(inventory.cloudAgentRows ?? [])] });
  return createHash('sha256').update(canonical).digest('hex');
}

function stripQualifier(name, qualifiers) {
  const sep = name.indexOf(' / ');
  if (sep === -1) return { name, qualifier: '' };
  const qualifier = name.slice(0, sep);
  if (!qualifiers.has(qualifier)) return null;
  return { name: name.slice(sep + 3), qualifier };
}

const DB_STEPS = {
  'container-usage': 'Run container usage Postgres tests',
  'session-ingest-do': 'Run Session Ingest Durable Object regressions',
  'session-ingest-pg': 'Run Session Ingest Postgres tests',
  'worker-utils': 'Run worker-utils membership Postgres tests',
};
const UTS_STEPS = suite => {
  if (suite.startsWith('identity-store-')) {
    return {
      alternatives: [
        'Run UTS identity-store tests',
        'Run UTS identity-store tests against private Postgres',
      ],
    };
  }
  if (suite === 'issuance-receipts') {
    return {
      alternatives: [
        'Exercise UTS issuance receipts over local HTTP',
        'Exercise UTS issuance receipts against private Postgres',
      ],
    };
  }
  if (suite === 'migration-gate')
    return { steps: ['Exercise the UTS migration gate over local TLS'] };
  return { steps: [] };
};
function workspaceStep(identity) {
  const [name, suite] = identity.split('#');
  if (!suite) return 'Run tests';
  if (name === 'kilo-extension') return 'Run kilo-extension tests';
  if (name === 'cloudflare-sts') {
    if (suite === 'mint') return 'Run STS mint tests';
    if (suite.startsWith('rest-')) return 'Run remaining STS tests';
    return 'Run STS repo and runtime tests';
  }
  if (name === 'cloudflare-uts') {
    return suite === 'repo-script'
      ? 'Run UTS repo, script, and unit tests'
      : 'Run UTS Worker test shards';
  }
  if (name === 'auto-routing-benchmark') {
    if (suite === 'deploy') return 'Run auto-routing-benchmark deploy tests';
    if (suite === 'python') return 'Run auto-routing-benchmark Python tests';
    return 'Run auto-routing-benchmark vitest tests';
  }
  if (name === 'kilo-chat') return 'Run kilo-chat tests';
  if (name === 'cloudflare-session-sync') {
    return suite === 'scripts' ? 'Run session-sync script tests' : 'Run session-sync vitest shards';
  }
  return 'Run tests';
}

export function expectedJobs(inventory) {
  const families = inventory.families ?? {};
  const expectations = [];
  const add = (family, identity, jobName, evidence) =>
    expectations.push({ family, identity, jobName, ...evidence });
  for (const identity of families.dedicated ?? []) {
    if (identity === 'trpc-checks') {
      add('dedicated', identity, 'trpc-checks', {
        kind: 'steps',
        steps: ['Typecheck and lint (trpc)'],
      });
    } else if (identity === 'session-sync-postgres') {
      add('dedicated', identity, identity, {
        kind: 'steps',
        steps: [
          'Run session-sync account database tests',
          'Run auto-routing manual request label tests',
        ],
      });
    } else {
      add('dedicated', identity, identity, { kind: 'job' });
    }
  }
  for (const group of families.typecheck ?? []) {
    if (group === 'trpc')
      add('typecheck', group, 'trpc-checks', {
        kind: 'steps',
        steps: ['Typecheck and lint (trpc)'],
      });
    else add('typecheck', group, `typecheck (${group})`, { kind: 'job' });
  }
  for (const group of families.lint ?? []) {
    if (group === 'trpc')
      add('lint', group, 'trpc-checks', { kind: 'steps', steps: ['Typecheck and lint (trpc)'] });
    else add('lint', group, `lint (${group})`, { kind: 'job' });
  }
  const webTotal = (families.web ?? []).length;
  for (const identity of families.web ?? []) {
    const shard = identity.replace(/^web-shard-/, '');
    add('web', identity, `web-test (${shard}/${webTotal})`, {
      kind: 'records',
      recordJob: 'web-test',
      recordProject: 'apps/web',
      recordShard: shard,
    });
  }
  for (const identity of families.scripts ?? []) {
    const shard = identity.replace(/^test-scripts-/, '');
    add('scripts', identity, `test-scripts (${shard})`, {
      kind: 'script-records',
      recordShard: shard,
    });
  }
  for (const suite of families.db ?? []) {
    add('db', suite, `test-scripts-db (${suite})`, {
      kind: 'steps',
      steps: DB_STEPS[suite] ? [DB_STEPS[suite]] : [],
    });
  }
  for (const suite of families.uts ?? []) {
    const spec = UTS_STEPS(suite);
    add(
      'uts',
      suite,
      `uts-postgres (${suite})`,
      spec.alternatives
        ? { kind: 'alternatives', alternatives: spec.alternatives }
        : { kind: 'steps', steps: spec.steps }
    );
  }
  const cloudAgentRows = inventory.cloudAgentRows ?? [];
  const coveredParts = new Set();
  for (const row of cloudAgentRows) {
    for (const part of row.split('+')) {
      coveredParts.add(part);
      add('cloud-agent', part, `cloud-agent-next (${row})`, { kind: 'cloud-agent-part', part });
    }
  }
  for (const part of families['cloud-agent'] ?? []) {
    if (!coveredParts.has(part)) {
      add('cloud-agent', part, `cloud-agent-next (${part})`, { kind: 'cloud-agent-part', part });
    }
  }
  for (const identity of families.workspaces ?? []) {
    const [name, suite] = identity.split('#');
    add('workspaces', identity, suite ? `test (${name} ${suite})` : `test (${name})`, {
      kind: 'workspace',
      steps: [workspaceStep(identity)],
    });
  }
  for (const identity of families.mobile ?? []) {
    const shardMatch = /^mobile-test-(\d+)\/(\d+)$/.exec(identity);
    if (shardMatch) {
      add('mobile', identity, `mobile-test (${identity.replace('mobile-test-', '')})`, {
        kind: 'records',
        recordJob: 'mobile-test',
        recordProject: 'apps/mobile',
        recordShard: shardMatch[1],
      });
    } else if (identity === 'prepare-harness-sdk') {
      add('mobile', identity, identity, { kind: 'steps', steps: ['Upload the harness SDK build'] });
    } else if (identity === 'prepare-trpc') {
      add('mobile', identity, identity, { kind: 'steps', steps: ['Upload the tRPC declarations'] });
    } else {
      add('mobile', identity, identity, { kind: 'job' });
    }
  }
  for (const identity of families.extension ?? []) {
    const shardMatch = /^e2e-chrome-(\d+)\/(\d+)$/.exec(identity);
    if (shardMatch) {
      add('extension', identity, `e2e-chrome (${identity.replace('e2e-chrome-', '')})`, {
        kind: 'job',
      });
    } else if (identity === 'build-firefox') {
      add('extension', identity, 'verify', { kind: 'steps', steps: ['Build (Firefox MV3)'] });
    } else if (identity === 'verify') {
      add('extension', identity, 'verify', {
        kind: 'steps',
        steps: ['Verify (typecheck, lint, unit tests)'],
      });
    } else {
      add('extension', identity, identity, { kind: 'job' });
    }
  }
  return expectations;
}

function stepState(job, name) {
  const step = (job.steps ?? []).find(s => s.name === name);
  if (!step) return 'absent';
  if (step.status !== 'completed') return 'incomplete';
  return step.conclusion ?? 'unknown';
}
function failedExecutionStep(job) {
  return (job.steps ?? []).some(s => s.conclusion === 'failure' && !SETUP_STEP_RE.test(s.name));
}
function hasSetupFailureOnly(job) {
  const failed = (job.steps ?? []).filter(s => s.conclusion === 'failure');
  return failed.length > 0 && failed.every(s => SETUP_STEP_RE.test(s.name));
}

const CA_LINE_RE =
  /^.*Cloud Agent logical part ([A-Za-z0-9_-]+): (passed|failed \(exit \d+\)|cancelled \([^)]*\))\s*$/;

export function parseCloudAgentTerminalLines(text) {
  const parts = new Map();
  for (const line of String(text ?? '').split('\n')) {
    const match = CA_LINE_RE.exec(line.replace(/\r$/, ''));
    if (!match) continue;
    const list = parts.get(match[1]) ?? [];
    list.push(
      match[2] === 'passed' ? 'passed' : match[2].startsWith('failed') ? 'failed' : 'cancelled'
    );
    parts.set(match[1], list);
  }
  return parts;
}

function recordProblems(records, candidate, expectation) {
  const problems = [];
  for (const record of records) {
    if (record.testedSha !== candidate.headSha) problems.push('record-sha-mismatch');
    if (record.tree !== candidate.tree) problems.push('record-tree-mismatch');
    if (String(record.runId) !== candidate.runId) problems.push('record-run-mismatch');
    if (String(record.runAttempt) !== candidate.runAttempt)
      problems.push('record-attempt-mismatch');
    if (expectation.recordJob && record.job !== expectation.recordJob)
      problems.push('record-job-mismatch');
    if (expectation.recordProject && record.project !== expectation.recordProject)
      problems.push('record-project-mismatch');
    if (expectation.recordShard != null && String(record.shard) !== String(expectation.recordShard))
      problems.push('record-shard-mismatch');
  }
  return [...new Set(problems)];
}

function evaluateRecords(expectation, job, log, candidate, scriptCommands) {
  if (!log) return { state: 'inconclusive', reason: 'log-not-fetched' };
  if (!log.available) return { state: 'inconclusive', reason: `log-unavailable:${log.reason}` };
  const decoded = decodeExecutionRecordLines(log.text);
  const records = decoded.records;
  if (expectation.kind === 'cloud-agent-part') return null;
  const matching =
    expectation.kind === 'script-records'
      ? records.filter(r => r.runner === 'script' && r.project === 'scripts')
      : records;
  const provenance = recordProblems(matching, candidate, {
    ...expectation,
    recordShard:
      expectation.kind === 'script-records' ? expectation.recordShard : expectation.recordShard,
  });
  if (provenance.length > 0) return { state: 'inconclusive', reason: provenance.join(',') };
  const finalByFile = new Map();
  for (const record of matching) {
    const key = record.file ?? record.commandId;
    const current = finalByFile.get(key);
    if (!current || (record.attempt ?? 1) >= (current.attempt ?? 1)) finalByFile.set(key, record);
  }
  const finalRecords = [...finalByFile.values()];
  if (finalRecords.some(r => r.status === 'failed'))
    return { state: 'failed', reason: 'record-failed' };
  if (!decoded.complete) return { state: 'unproven', reason: 'records-incomplete' };
  if (log.truncated) return { state: 'unproven', reason: 'log-truncated' };
  if (matching.length === 0) return { state: 'unproven', reason: 'records-empty' };
  if (matching.some(r => (r.recovery && r.recovery !== 'none') || r.status === 'failed'))
    return { state: 'unproven', reason: 'record-recovered' };
  if (expectation.kind === 'script-records') {
    const expected = scriptCommands[expectation.recordShard];
    if (!expected) return { state: 'unproven', reason: 'script-commands-unknown' };
    const seen = matching.map(r => r.commandId);
    if (matching.some(r => r.status !== 'passed'))
      return { state: 'unproven', reason: 'script-record-not-passed' };
    const missing = expected.filter(name => !seen.includes(name));
    const extra = seen.filter(name => !expected.includes(name));
    if (new Set(seen).size !== seen.length)
      return { state: 'unproven', reason: 'script-record-duplicate' };
    if (missing.length > 0)
      return { state: 'unproven', reason: `script-commands-missing:${missing[0]}` };
    if (extra.length > 0) return { state: 'unproven', reason: `script-commands-extra:${extra[0]}` };
    return { state: 'proven', reason: 'script-records' };
  }
  if (finalRecords.some(r => r.status !== 'passed' && r.status !== 'skipped'))
    return { state: 'unproven', reason: 'record-not-passed' };
  if (!finalRecords.some(r => r.status === 'passed'))
    return { state: 'unproven', reason: 'records-no-executed-assertions' };
  if (finalRecords.some(r => !r.file)) return { state: 'unproven', reason: 'record-no-file' };
  return { state: 'proven', reason: 'execution-records' };
}

export function reconcileFullRun(rawObservation) {
  const parsed = observationSchema.safeParse(rawObservation);
  if (!parsed.success) {
    return finish({
      verdict: 'inconclusive',
      candidate: null,
      digest: null,
      results: [],
      unexpected: [],
      duplicates: [],
      reasons: ['invalid-observation'],
    });
  }
  const obs = parsed.data;
  const { candidate, inventory } = obs;
  const qualifiers = new Set(obs.qualifiers ?? [...QUALIFIERS]);
  const control = new Set([...CONTROL_JOBS, ...obs.controlJobs]);
  const expectations = expectedJobs(inventory);
  const expectedNames = new Set(expectations.map(e => e.jobName));
  const byName = new Map();
  const unexpected = [];
  const duplicates = [];
  const reasons = [...obs.apiProblems];
  const seenIds = new Set();
  for (const job of obs.jobs) {
    if (seenIds.has(job.id)) duplicates.push(`job-id:${job.id}`);
    seenIds.add(job.id);
    const stripped = stripQualifier(job.name, qualifiers);
    if (stripped === null) {
      unexpected.push({ name: job.name, reason: 'unknown-qualifier' });
      continue;
    }
    const name = stripped.name;
    if (control.has(name)) continue;
    if (name === 'uts-migrations') {
      if (job.conclusion === 'success')
        unexpected.push({ name: job.name, reason: 'production-migration-ran' });
      continue;
    }
    if (!expectedNames.has(name)) {
      const reason = name.startsWith('test (kilo-extension ')
        ? 'extension-workspace-row-owned-by-extension-workflow'
        : 'no-inventory-identity';
      unexpected.push({ name: job.name, reason });
      continue;
    }
    if (byName.has(name)) duplicates.push(name);
    else byName.set(name, job);
  }
  const results = expectations.map(expectation => {
    const label = `${expectation.family}:${expectation.identity}`;
    const job = byName.get(expectation.jobName);
    if (!job) return { label, ...expectation, state: 'missing', reason: 'job-absent' };
    if (job.status !== 'completed')
      return { label, ...expectation, state: 'inconclusive', reason: 'job-not-completed' };
    const conclusion = job.conclusion ?? 'unknown';
    if (conclusion === 'cancelled')
      return { label, ...expectation, state: 'inconclusive', reason: 'job-cancelled' };
    if (conclusion === 'skipped' || conclusion === 'neutral')
      return { label, ...expectation, state: 'missing', reason: `job-${conclusion}` };
    if (conclusion === 'failure') {
      if (hasSetupFailureOnly(job))
        return { label, ...expectation, state: 'inconclusive', reason: 'setup-failure' };
      if (expectation.kind === 'records' || expectation.kind === 'script-records') {
        const log = obs.logs[String(job.id)];
        const evaluated = log?.available
          ? evaluateRecords(expectation, job, log, candidate, obs.scriptCommands)
          : null;
        if (evaluated?.state === 'failed') return { label, ...expectation, ...evaluated };
        if (evaluated?.state === 'inconclusive') return { label, ...expectation, ...evaluated };
      }
      if (
        failedExecutionStep(job) ||
        expectation.kind === 'job' ||
        expectation.kind === 'workspace'
      )
        return { label, ...expectation, state: 'failed', reason: 'job-failed' };
      return {
        label,
        ...expectation,
        state: 'inconclusive',
        reason: 'job-failed-before-execution',
      };
    }
    if (conclusion !== 'success')
      return {
        label,
        ...expectation,
        state: 'inconclusive',
        reason: `job-conclusion-${conclusion}`,
      };
    switch (expectation.kind) {
      case 'job':
        return { label, ...expectation, state: 'proven', reason: 'job-success' };
      case 'steps': {
        for (const name of expectation.steps) {
          const state = stepState(job, name);
          if (state === 'failure')
            return { label, ...expectation, state: 'failed', reason: 'step-failed' };
          if (state !== 'success')
            return { label, ...expectation, state: 'unproven', reason: `step-not-run:${name}` };
        }
        return { label, ...expectation, state: 'proven', reason: 'step-success' };
      }
      case 'alternatives': {
        const states = expectation.alternatives.map(name => stepState(job, name));
        if (states.includes('failure'))
          return { label, ...expectation, state: 'failed', reason: 'step-failed' };
        const successes = states.filter(s => s === 'success').length;
        if (successes !== 1)
          return {
            label,
            ...expectation,
            state: 'unproven',
            reason: `alternative-count:${successes}`,
          };
        return { label, ...expectation, state: 'proven', reason: 'alternative-step-success' };
      }
      case 'workspace': {
        const state = stepState(job, expectation.steps[0]);
        if (state === 'failure')
          return { label, ...expectation, state: 'failed', reason: 'step-failed' };
        if (state !== 'success')
          return { label, ...expectation, state: 'unproven', reason: 'command-step-not-run' };
        return { label, ...expectation, state: 'unproven', reason: 'no-execution-record' };
      }
      case 'cloud-agent-part': {
        const log = obs.logs[String(job.id)];
        if (!log)
          return { label, ...expectation, state: 'inconclusive', reason: 'log-not-fetched' };
        if (!log.available)
          return {
            label,
            ...expectation,
            state: 'inconclusive',
            reason: `log-unavailable:${log.reason}`,
          };
        const lines = parseCloudAgentTerminalLines(log.text).get(expectation.part) ?? [];
        if (lines.includes('failed'))
          return { label, ...expectation, state: 'failed', reason: 'part-failed' };
        if (lines.includes('cancelled'))
          return { label, ...expectation, state: 'inconclusive', reason: 'part-cancelled' };
        if (lines.length === 1 && lines[0] === 'passed')
          return { label, ...expectation, state: 'proven', reason: 'part-terminal-line' };
        if (lines.length === 0)
          return { label, ...expectation, state: 'unproven', reason: 'part-terminal-line-missing' };
        return { label, ...expectation, state: 'unproven', reason: 'part-terminal-line-duplicate' };
      }
      case 'records':
      case 'script-records': {
        const evaluated = evaluateRecords(
          expectation,
          job,
          obs.logs[String(job.id)],
          candidate,
          obs.scriptCommands
        );
        return { label, ...expectation, ...evaluated };
      }
      default:
        return { label, ...expectation, state: 'unproven', reason: 'unknown-evidence-kind' };
    }
  });
  const ownership = [];
  const extensionVerify = results.some(r => r.label === 'extension:verify');
  const extensionWorkspace = (inventory.families.workspaces ?? []).some(id =>
    id.startsWith('kilo-extension#')
  );
  if (extensionVerify && extensionWorkspace) ownership.push('duplicate-extension-owner');
  const hasProvenanceFailure = results.some(
    r =>
      r.state === 'inconclusive' &&
      /record-(sha|tree|run|attempt|job|project|shard)-mismatch/.test(r.reason)
  );
  const hasFailure = results.some(r => r.state === 'failed');
  const hasInconclusive = results.some(r => r.state === 'inconclusive') || reasons.length > 0;
  const hasCoverage =
    results.some(r => r.state === 'missing' || r.state === 'unproven') ||
    unexpected.length > 0 ||
    duplicates.length > 0 ||
    ownership.length > 0;
  let verdict;
  if (hasProvenanceFailure) verdict = 'inconclusive';
  else if (hasFailure) verdict = 'red';
  else if (hasInconclusive) verdict = 'inconclusive';
  else if (hasCoverage || results.length === 0) verdict = 'incomplete';
  else verdict = 'complete-green';
  return finish({
    verdict,
    candidate,
    digest: inventoryDigest(inventory),
    results,
    unexpected,
    duplicates,
    reasons: [...reasons, ...ownership],
  });
}

function sample(list) {
  return { items: list.slice(0, MAX_SAMPLE), overflow: Math.max(0, list.length - MAX_SAMPLE) };
}
function finish({ verdict, candidate, digest, results, unexpected, duplicates, reasons }) {
  const byState = state =>
    results
      .filter(r => r.state === state)
      .map(r => r.label)
      .sort();
  const byFamily = {};
  for (const result of results) {
    byFamily[result.family] ??= {
      expected: 0,
      proven: 0,
      failed: 0,
      unproven: 0,
      missing: 0,
      inconclusive: 0,
    };
    byFamily[result.family].expected += 1;
    byFamily[result.family][result.state] += 1;
  }
  const proven = byState('proven');
  const failed = byState('failed');
  const unproven = byState('unproven');
  const missing = byState('missing');
  const inconclusive = byState('inconclusive');
  const unexpectedLabels = unexpected.map(u => `${u.name} (${u.reason})`).sort();
  return {
    schema: FULL_VERDICT_SCHEMA,
    shadowOnly: true,
    verdict,
    candidate,
    inventoryDigest: digest,
    totals: {
      expected: results.length,
      proven: proven.length,
      failed: failed.length,
      unproven: unproven.length,
      missing: missing.length,
      inconclusive: inconclusive.length,
      unexpected: unexpectedLabels.length,
      duplicate: duplicates.length,
    },
    byFamily,
    samples: {
      proven: sample(proven),
      failed: sample(failed),
      unproven: sample(
        unproven.map(label => `${label} (${results.find(r => r.label === label)?.reason ?? ''})`)
      ),
      missing: sample(
        missing.map(label => `${label} (${results.find(r => r.label === label)?.reason ?? ''})`)
      ),
      inconclusive: sample(
        inconclusive.map(
          label => `${label} (${results.find(r => r.label === label)?.reason ?? ''})`
        )
      ),
      unexpected: sample(unexpectedLabels),
      duplicate: sample([...duplicates].sort()),
    },
    reasons: [...new Set(reasons)].slice(0, MAX_SAMPLE),
    results,
  };
}

export function formatVerdictRecord(verdict) {
  const { results: _results, ...bounded } = verdict;
  return `full-shadow-verdict ${JSON.stringify(bounded)}`;
}
function escapeCell(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\|/g, '\\|')
    .replace(/`/g, '&#96;')
    .replace(/\r?\n/g, ' ');
}
export function formatVerdictSummary(verdict) {
  const lines = [
    '## Full shadow verdict',
    '',
    `Verdict: \`${escapeCell(verdict.verdict)}\` (shadow only)`,
    '',
    '| Family | Expected | Proven | Failed | Unproven | Missing | Inconclusive |',
    '|---|---|---|---|---|---|---|',
  ];
  for (const [family, counts] of Object.entries(verdict.byFamily).sort()) {
    lines.push(
      `| ${escapeCell(family)} | ${counts.expected} | ${counts.proven} | ${counts.failed} | ${counts.unproven} | ${counts.missing} | ${counts.inconclusive} |`
    );
  }
  const list = (title, sampled) => {
    if (sampled.items.length === 0) return;
    lines.push('', `### ${title}`, '');
    for (const item of sampled.items) lines.push(`- \`${escapeCell(item)}\``);
    if (sampled.overflow > 0) lines.push(`- … ${sampled.overflow} more`);
  };
  list('Failed', verdict.samples.failed);
  list('Unproven', verdict.samples.unproven);
  list('Missing', verdict.samples.missing);
  list('Inconclusive', verdict.samples.inconclusive);
  list('Unexpected jobs', verdict.samples.unexpected);
  return `${lines.join('\n')}\n`;
}

const jobsPageSchema = z.object({
  total_count: z.number().int().nonnegative(),
  jobs: z.array(jobSchema),
});
const runSchema = z.object({
  id: z.number().int().positive(),
  run_attempt: z.number().int().positive(),
  head_sha: z.string().regex(SHA_RE),
  status: z.string().min(1),
  conclusion: z.string().nullable().optional(),
});

async function fetchJson(url, { token, fetchImpl }) {
  const response = await fetchImpl(url, {
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'kilo-ci-full-verdict',
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`GitHub API ${response.status} for ${new URL(url).pathname}`);
  return response.json();
}

export async function fetchAttemptJobs({
  repo,
  runId,
  runAttempt,
  token,
  fetchImpl = fetch,
  maxPages = 50,
}) {
  const jobs = [];
  let total = null;
  for (let page = 1; page <= maxPages; page += 1) {
    const url = `${API_BASE}/repos/${repo}/actions/runs/${runId}/attempts/${runAttempt}/jobs?per_page=100&page=${page}`;
    const parsed = jobsPageSchema.parse(await fetchJson(url, { token, fetchImpl }));
    if (total === null) total = parsed.total_count;
    if (parsed.total_count !== total) throw new Error('jobs total_count changed between pages');
    jobs.push(...parsed.jobs);
    if (jobs.length >= total) break;
    if (parsed.jobs.length === 0) throw new Error('jobs page empty before total_count reached');
  }
  if (jobs.length !== total) throw new Error(`jobs pagination incomplete: ${jobs.length}/${total}`);
  if (new Set(jobs.map(j => j.id)).size !== jobs.length)
    throw new Error('duplicate job id in attempt jobs');
  return jobs;
}

export async function fetchRunAttempt({ repo, runId, runAttempt, token, fetchImpl = fetch }) {
  const url = `${API_BASE}/repos/${repo}/actions/runs/${runId}/attempts/${runAttempt}`;
  const run = runSchema.parse(await fetchJson(url, { token, fetchImpl }));
  if (String(run.id) !== String(runId) || String(run.run_attempt) !== String(runAttempt)) {
    throw new Error('run attempt response does not match the requested run');
  }
  return run;
}

async function readBoundedBody(response, maxBytes) {
  if (!response.body) return { text: await response.text(), truncated: false };
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      truncated = true;
      await reader.cancel();
      break;
    }
    chunks.push(Buffer.from(value));
  }
  return { text: Buffer.concat(chunks).toString('utf8'), truncated };
}

export async function fetchJobLog({
  repo,
  jobId,
  token,
  fetchImpl = fetch,
  maxBytes = MAX_JOB_LOG_BYTES,
}) {
  const url = `${API_BASE}/repos/${repo}/actions/jobs/${jobId}/logs`;
  const first = await fetchImpl(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'kilo-ci-full-verdict',
    },
    redirect: 'manual',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (first.status >= 300 && first.status < 400) {
    const location = first.headers.get('location');
    if (!location) throw new Error('job log redirect without location');
    const second = await fetchImpl(location, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    if (!second.ok) throw new Error(`job log download ${second.status}`);
    const { text, truncated } = await readBoundedBody(second, maxBytes);
    return { available: true, text, truncated };
  }
  if (!first.ok) throw new Error(`job log request ${first.status}`);
  const { text, truncated } = await readBoundedBody(first, maxBytes);
  return { available: true, text, truncated };
}

export function recordBearingJobNames(inventory) {
  return new Set(
    expectedJobs(inventory)
      .filter(
        e => e.kind === 'records' || e.kind === 'script-records' || e.kind === 'cloud-agent-part'
      )
      .map(e => e.jobName)
  );
}

export async function collectObservation({
  repo,
  runId,
  runAttempt,
  token,
  fetchImpl = fetch,
  tree,
  inventory,
  scriptCommands,
  jobs: givenJobs,
  run: givenRun,
  logs: givenLogs,
}) {
  const run = givenRun ?? (await fetchRunAttempt({ repo, runId, runAttempt, token, fetchImpl }));
  const jobs = givenJobs ?? (await fetchAttemptJobs({ repo, runId, runAttempt, token, fetchImpl }));
  const logs = givenLogs ?? {};
  if (!givenLogs) {
    const bearing = recordBearingJobNames(inventory);
    const targets = jobs.filter(job => {
      const stripped = stripQualifier(job.name, QUALIFIERS);
      return (
        stripped &&
        bearing.has(stripped.name) &&
        job.status === 'completed' &&
        job.conclusion !== 'skipped'
      );
    });
    const queue = [...targets];
    const workers = Array.from({ length: Math.min(4, queue.length) }, async () => {
      while (queue.length > 0) {
        const job = queue.shift();
        try {
          logs[String(job.id)] = await fetchJobLog({ repo, jobId: job.id, token, fetchImpl });
        } catch (error) {
          logs[String(job.id)] = { available: false, reason: error.message.slice(0, 120) };
        }
      }
    });
    await Promise.all(workers);
  }
  return {
    candidate: {
      repo,
      runId: String(runId),
      runAttempt: String(runAttempt),
      headSha: run.head_sha,
      tree,
    },
    inventory,
    jobs,
    logs,
    scriptCommands,
  };
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) throw new Error(`unknown argument: ${arg}`);
    const [key, inline] = arg.slice(2).split('=', 2);
    args[key] = inline ?? argv[++i];
    if (args[key] === undefined) throw new Error(`missing value for --${key}`);
  }
  return args;
}

export async function runFullVerdictCli({
  argv = process.argv.slice(2),
  env = process.env,
  stdout = process.stdout,
} = {}) {
  const args = parseArgs(argv);
  const repo = args.repo ?? 'Kilo-Org/cloud';
  const runId = args['run-id'] ?? env.GITHUB_RUN_ID;
  const runAttempt = args.attempt ?? env.GITHUB_RUN_ATTEMPT ?? '1';
  if (!runId) throw new Error('--run-id is required');
  if (!args.tree) throw new Error('--tree is required');
  const inventory = fullInventory();
  let scriptCommands;
  if (args['script-commands-file']) {
    scriptCommands = JSON.parse(readFileSync(args['script-commands-file'], 'utf8'));
  } else {
    const { expectedScriptCommands } = await import('./run-test-scripts.mjs');
    scriptCommands = Object.fromEntries(
      (inventory.families.scripts ?? []).map(identity => {
        const shard = identity.replace(/^test-scripts-/, '');
        return [shard, expectedScriptCommands(shard)];
      })
    );
  }
  let jobs;
  let run;
  let logs;
  if (args['jobs-file']) {
    const parsed = JSON.parse(readFileSync(args['jobs-file'], 'utf8'));
    jobs = Array.isArray(parsed) ? parsed : parsed.jobs;
    run = args['run-file']
      ? JSON.parse(readFileSync(args['run-file'], 'utf8'))
      : { head_sha: args['head-sha'] };
    if (!run.head_sha) throw new Error('--run-file or --head-sha is required with --jobs-file');
    logs = {};
    if (args['logs-dir']) {
      for (const file of readdirSync(args['logs-dir'])) {
        if (!file.endsWith('.log')) continue;
        logs[file.slice(0, -4)] = {
          available: true,
          text: readFileSync(join(args['logs-dir'], file), 'utf8'),
        };
      }
    }
  }
  const observation = await collectObservation({
    repo,
    runId,
    runAttempt,
    token: env.GH_TOKEN ?? env.GITHUB_TOKEN ?? '',
    tree: args.tree,
    inventory,
    scriptCommands,
    ...(jobs ? { jobs, run, logs } : {}),
  });
  const verdict = reconcileFullRun(observation);
  stdout.write(`${formatVerdictRecord(verdict)}\n`);
  if (args['summary-file']) {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(args['summary-file'], formatVerdictSummary(verdict));
  }
  if (args['verdict-file']) {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(args['verdict-file'], `${JSON.stringify(verdict, null, 2)}\n`);
  }
  return verdict;
}

if (isMainModule(import.meta.url, process.argv[1])) {
  try {
    const verdict = await runFullVerdictCli();
    if (process.env.GITHUB_STEP_SUMMARY) {
      const { appendFileSync } = await import('node:fs');
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, formatVerdictSummary(verdict));
    }
  } catch (error) {
    console.error(`full-verdict: ${error.message}`);
    process.exit(1);
  }
}
