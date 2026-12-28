#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { isMainModule } from '../validate.mjs';
import {
  decodeExecutionRecordLines,
  EXECUTION_RECORD_BATCH_SCHEMA,
  EXECUTION_RECORD_MARKER,
  EXECUTION_RECORD_TRAILER_SCHEMA,
} from './execution-record.mjs';
import { fullInventory, missingObligations } from './full-inventory.mjs';

export const FULL_VERDICT_SCHEMA = 'full-verdict-v1';
export const MAX_SAMPLE = 20;
export const MAX_SAMPLE_ITEM_CHARS = 200;
export const MAX_JOB_LOG_BYTES = 16 * 1024 * 1024;
const SHA_RE = /^[0-9a-f]{40}$/;
const API_BASE = 'https://api.github.com';
const REQUEST_TIMEOUT_MS = 30_000;

export const EXCLUDED_JOBS = {
  'full-tests': 'the verdict job itself; it is still running when the verdict is computed',
  'deploy-gate': 'the gate consumer; it runs only after the verdict',
  'uts-migrations':
    'production migrations run after the verdict and need it (nested jobs included)',
};

export const CONTROL_JOBS = new Set([
  'changes',
  'mobile-changes',
  'typecheck',
  'lint',
  'test',
  'mobile-test-result',
  'e2e-chrome',
]);

const KNOWN_FAMILIES = new Set([
  'workspaces',
  'typecheck',
  'lint',
  'web',
  'scripts',
  'db',
  'uts',
  'cloud-agent',
  'filters',
  'dedicated',
  'mobile',
  'extension',
]);
const STATE_RANK = { proven: 0, unproven: 1, missing: 2, inconclusive: 3, failed: 4 };
export const FULL_SELECTION_STEP = 'Enforce full selection v1';
const SETUP_STEP_RE =
  /^(Set up job|Set up runner|Initialize containers|Fast warm checkout|Run useblacksmith\/checkout|Setup |Mount pnpm store|Install |Cache |Save |Populate |Restore |Compute |Plan |Create the identity-store|Create the manual|Build the SSH test server|Probe |Download |Resolve |Post |Stop containers|Complete )/;

const stepSchema = z.object({
  name: z.string().min(1),
  status: z.string().min(1),
  conclusion: z.string().nullable().optional(),
  number: z.number().int().optional(),
});
const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const jobSchema = z.object({
  id: z.number().int().positive(),
  run_id: z.number().int().positive(),
  run_attempt: z.number().int().positive(),
  head_sha: z.string().regex(SHA_RE),
  started_at: z.string().regex(ISO_TIMESTAMP_RE).nullable().optional(),
  name: z.string().min(1),
  status: z.string().min(1),
  conclusion: z.string().nullable().optional(),
  steps: z.array(stepSchema).optional().default([]),
});
const qualifierSchema = z.string().min(1).max(128).nullable().optional().default(null);
const logSchema = z.discriminatedUnion('available', [
  z.object({ available: z.literal(true), text: z.string(), truncated: z.boolean().optional() }),
  z.object({ available: z.literal(false), reason: z.string().min(1) }),
]);
const observationSchema = z.object({
  candidate: z.object({
    repo: z.string().min(1),
    workflow: z.string().min(1).optional(),
    runId: z.string().min(1),
    runAttempt: z.string().min(1),
    runStartedAt: z.string().regex(ISO_TIMESTAMP_RE).optional(),
    headSha: z.string().regex(SHA_RE),
    tree: z.string().regex(SHA_RE),
  }),
  mode: z.enum(['enforce', 'replay']).optional().default('enforce'),
  firewallConfigured: z.boolean().optional(),
  ciQualifier: qualifierSchema,
  mobileQualifier: qualifierSchema,
  extensionQualifier: qualifierSchema,
  missingObligations: z.array(z.string()).optional(),
  inventory: z.object({
    families: z.record(z.string(), z.array(z.string())),
    cloudAgentRows: z.array(z.string()).optional().default([]),
    total: z.number().int().nonnegative().optional(),
  }),
  jobs: z.array(jobSchema),
  logs: z.record(z.string(), logSchema).optional().default({}),
  scriptCommands: z.record(z.string(), z.array(z.string())).optional().default({}),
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

function parseJobName(rawName, ciQualifier) {
  let rest = rawName;
  let strippedCi = false;
  if (ciQualifier && rest.startsWith(`${ciQualifier} / `)) {
    rest = rest.slice(ciQualifier.length + 3);
    strippedCi = true;
  }
  if (rest === 'vercel-firewall-rules / verify') {
    return { name: 'vercel-firewall-rules', qualifier: ciQualifier ?? '' };
  }
  if (strippedCi) return { name: rest, qualifier: ciQualifier };
  const sep = rest.indexOf(' / ');
  if (sep === -1) return { name: rest, qualifier: '' };
  return { name: rest.slice(sep + 3), qualifier: rest.slice(0, sep) };
}
function isMigrationJobName(rawName, ciQualifier) {
  const prefixes = ['', ...(ciQualifier ? [`${ciQualifier} / `] : [])];
  return prefixes.some(
    prefix =>
      rawName === `${prefix}uts-migrations` || rawName.startsWith(`${prefix}uts-migrations / `)
  );
}
const jobKey = (qualifier, name) => `${qualifier}\x00${name}`;

const DEDICATED_STEPS = {
  'format-check': ['Format check'],
  'repo-guards': ['Run plugin and inventory guards'],
  'browser-acl': ['Check browser table privileges'],
  'ci-wiring': [
    'Check runtime publication workflow admission',
    'Test workflow wiring',
    'Test release workflow wiring',
  ],
  'harness-sdk': ['Check harness-sdk'],
  'mobile-diagram-host': ['Check the diagram host page in a browser'],
  'mobile-ssh-rust': ['Check formatting', 'Lint', 'Test'],
  'mobile-ssh-rust-integration': ['Run the integration suites'],
  'sts-db-lease-postgres': ['Run STS database-lease PostgreSQL tests'],
  'webhook-execution-callbacks': ['Test webhook callback settlement'],
  'build-ai-gateway-secure-proxy': ['Build ai-gateway-secure-proxy'],
  build: ['Build application'],
  'dependency-cycle-check': ['Dependency cycle check'],
  'build-ai-gateway': ['Check ai-gateway Vercel config', 'Build ai-gateway'],
  'drizzle-check': ['Drizzle check'],
};
const TRPC_TYPECHECK_STEP = 'tRPC typecheck verified';
const TRPC_LINT_STEP = 'tRPC lint verified';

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
function workspaceSteps(identity) {
  const [name, suite] = identity.split('#');
  if (!suite) {
    if (name === '@kilocode/github-egress') return ['Run tests', 'Test AWS templates'];
    if (name === 'kilo-mcp') return ['Run tests', 'Run kilo-mcp official MCP conformance'];
    return ['Run tests'];
  }
  if (name === 'kilo-extension') return ['Run kilo-extension tests'];
  if (name === 'cloudflare-sts') {
    if (suite === 'mint') return ['Run STS mint tests'];
    if (suite.startsWith('rest-')) return ['Run remaining STS tests'];
    return ['Run STS repo and runtime tests'];
  }
  if (name === 'cloudflare-uts') {
    return suite === 'repo-script'
      ? ['Run UTS repo, script, and unit tests']
      : ['Run UTS Worker test shards'];
  }
  if (name === 'auto-routing-benchmark') {
    if (suite === 'deploy') return ['Run auto-routing-benchmark deploy tests'];
    if (suite === 'python') return ['Run auto-routing-benchmark Python tests'];
    return ['Run auto-routing-benchmark vitest tests'];
  }
  if (name === 'kilo-chat') return ['Run kilo-chat tests'];
  if (name === 'cloudflare-session-sync') {
    return suite === 'scripts'
      ? ['Run session-sync script tests']
      : ['Run session-sync vitest shards'];
  }
  return ['Run tests'];
}

export function expectedJobs(
  inventory,
  {
    ciQualifier = null,
    mobileQualifier = null,
    extensionQualifier = null,
    firewallConfigured = true,
  } = {}
) {
  const families = inventory.families ?? {};
  const expectations = [];
  const qualifierFor = family =>
    family === 'mobile'
      ? (mobileQualifier ?? '')
      : family === 'extension'
        ? (extensionQualifier ?? '')
        : (ciQualifier ?? '');
  const add = (family, identity, jobName, evidence) =>
    expectations.push({ family, identity, jobName, qualifier: qualifierFor(family), ...evidence });
  for (const identity of families.dedicated ?? []) {
    if (identity === 'vercel-firewall-rules' && firewallConfigured === false) continue;
    if (identity === 'trpc-checks') {
      add('dedicated', identity, 'trpc-checks', {
        kind: 'steps',
        steps: [TRPC_TYPECHECK_STEP, TRPC_LINT_STEP],
      });
    } else if (identity === 'session-sync-postgres') {
      add('dedicated', identity, identity, {
        kind: 'steps',
        steps: [
          'Run session-sync account database tests',
          'Run auto-routing manual request label tests',
        ],
      });
    } else if (identity === 'vercel-firewall-rules') {
      add('dedicated', identity, identity, { kind: 'job' });
    } else {
      add('dedicated', identity, identity, {
        kind: 'steps',
        steps: DEDICATED_STEPS[identity] ?? [],
      });
    }
  }
  for (const group of families.typecheck ?? []) {
    if (group === 'trpc')
      add('typecheck', group, 'trpc-checks', { kind: 'steps', steps: [TRPC_TYPECHECK_STEP] });
    else add('typecheck', group, `typecheck (${group})`, { kind: 'steps', steps: ['Typecheck'] });
  }
  for (const group of families.lint ?? []) {
    if (group === 'trpc')
      add('lint', group, 'trpc-checks', { kind: 'steps', steps: [TRPC_LINT_STEP] });
    else add('lint', group, `lint (${group})`, { kind: 'steps', steps: ['Lint'] });
  }
  const webTotal = (families.web ?? []).length;
  for (const identity of families.web ?? []) {
    const shard = identity.replace(/^web-shard-/, '');
    add('web', identity, `web-test (${shard}/${webTotal})`, {
      kind: 'records',
      recordJob: 'web-test',
      recordProject: 'apps/web',
      recordShard: shard,
      recordStep: 'Run web tests',
    });
  }
  for (const identity of families.scripts ?? []) {
    const shard = identity.replace(/^test-scripts-/, '');
    add('scripts', identity, `test-scripts (${shard})`, {
      kind: 'script-records',
      recordShard: shard,
      recordStep: 'Run script tests',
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
    const rowParts = row.split('+');
    for (const part of rowParts) {
      coveredParts.add(part);
      add('cloud-agent', part, `cloud-agent-next (${row})`, {
        kind: 'cloud-agent-part',
        part,
        rowParts,
      });
    }
  }
  for (const part of families['cloud-agent'] ?? []) {
    if (!coveredParts.has(part)) {
      add('cloud-agent', part, `cloud-agent-next (${part})`, {
        kind: 'cloud-agent-part',
        part,
        rowParts: [part],
      });
    }
  }
  for (const identity of families.workspaces ?? []) {
    const [name, suite] = identity.split('#');
    add('workspaces', identity, suite ? `test (${name} ${suite})` : `test (${name})`, {
      kind: 'workspace',
      steps: workspaceSteps(identity),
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
        recordStep: 'Test',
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
  const matches = (job.steps ?? []).filter(s => s.name === name);
  if (matches.length === 0) return 'absent';
  if (matches.length > 1) return 'duplicate';
  const step = matches[0];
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

const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
const ANSI_RE = new RegExp(
  `${ESC}(?:\\[[0-?]*[ -/]*[@-~]|\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\))`,
  'g'
);
const CA_LINE_RE =
  /^(?:\d{4}-\d{2}-\d{2}T[\d:.]+Z )?Cloud Agent logical part ([A-Za-z0-9_-]+): (passed|failed \(exit \d+\)|cancelled \([^)]*\))\s*$/;

export function parseCloudAgentTerminalLines(text) {
  const parts = new Map();
  for (const line of String(text ?? '').split('\n')) {
    const match = CA_LINE_RE.exec(line.replace(ANSI_RE, '').replace(/\r$/, ''));
    if (!match) continue;
    const list = parts.get(match[1]) ?? [];
    list.push(
      match[2] === 'passed' ? 'passed' : match[2].startsWith('failed') ? 'failed' : 'cancelled'
    );
    parts.set(match[1], list);
  }
  return parts;
}

function recordAttemptAllowed(record, candidate, job) {
  if (String(record.runAttempt) === candidate.runAttempt) return true;
  const attempt = Number(record.runAttempt);
  const current = Number(candidate.runAttempt);
  const startedMs = job?.started_at ? Date.parse(job.started_at) : Number.NaN;
  const attemptStartedMs = candidate.runStartedAt ? Date.parse(candidate.runStartedAt) : Number.NaN;
  return (
    Number.isFinite(startedMs) &&
    Number.isFinite(attemptStartedMs) &&
    startedMs < attemptStartedMs &&
    Number.isInteger(attempt) &&
    attempt >= 1 &&
    attempt <= current
  );
}

function recordProblems(records, candidate, expectation, job) {
  const problems = [];
  for (const record of records) {
    if (record.repo !== candidate.repo) problems.push('record-repo-mismatch');
    if (candidate.workflow && record.workflow !== candidate.workflow)
      problems.push('record-workflow-mismatch');
    if (record.testedSha !== candidate.headSha) problems.push('record-sha-mismatch');
    if (record.tree !== candidate.tree) problems.push('record-tree-mismatch');
    if (String(record.runId) !== candidate.runId) problems.push('record-run-mismatch');
    if (!recordAttemptAllowed(record, candidate, job)) problems.push('record-attempt-mismatch');
    if (expectation.recordJob && record.job !== expectation.recordJob)
      problems.push('record-job-mismatch');
    if (expectation.recordProject && record.project !== expectation.recordProject)
      problems.push('record-project-mismatch');
    if (expectation.recordShard != null && String(record.shard) !== String(expectation.recordShard))
      problems.push('record-shard-mismatch');
  }
  return [...new Set(problems)];
}

function duplicateFrameCommands(text) {
  const counts = new Map();
  for (const line of String(text ?? '').split('\n')) {
    const markerIndex = line.indexOf(EXECUTION_RECORD_MARKER);
    if (markerIndex === -1) continue;
    let parsed = null;
    try {
      parsed = JSON.parse(line.slice(markerIndex + EXECUTION_RECORD_MARKER.length).trim());
    } catch {
      continue;
    }
    if (
      parsed?.schema !== EXECUTION_RECORD_BATCH_SCHEMA &&
      parsed?.schema !== EXECUTION_RECORD_TRAILER_SCHEMA
    ) {
      continue;
    }
    if (typeof parsed.command !== 'string') continue;
    const key = `${parsed.schema}\x00${parsed.command}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts.entries()].filter(([, count]) => count > 1).map(([key]) => key);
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
  const provenance = recordProblems(matching, candidate, expectation, job);
  if (provenance.length > 0) return { state: 'inconclusive', reason: provenance.join(',') };
  if (duplicateFrameCommands(log.text).length > 0)
    return { state: 'inconclusive', reason: 'record-duplicate-frame' };
  if (matching.some(r => !Number.isInteger(r.attempt) || r.attempt < 1 || r.attempt > 2))
    return { state: 'inconclusive', reason: 'record-attempt-invalid' };
  if (new Set(matching.map(r => String(r.runAttempt))).size > 1)
    return { state: 'inconclusive', reason: 'record-run-attempt-mixed' };
  const byKey = new Map();
  for (const record of matching) {
    const key = `${record.file ?? record.commandId}\x00${record.variant}`;
    const list = byKey.get(key) ?? [];
    list.push(record);
    byKey.set(key, list);
  }
  const finalRecords = [];
  const recovered = [];
  let sawFailed = false;
  let sawUnprovenRecovery = false;
  for (const recordsForKey of byKey.values()) {
    const maxAttempt = Math.max(...recordsForKey.map(r => r.attempt ?? 1));
    const finals = recordsForKey.filter(r => (r.attempt ?? 1) === maxAttempt);
    finalRecords.push(...finals);
    const failed = recordsForKey.filter(r => r.status === 'failed');
    if (failed.length > 0) {
      const maxFailedAttempt = Math.max(...failed.map(r => r.attempt ?? 1));
      const recoveredOk =
        maxAttempt > maxFailedAttempt &&
        finals.every(r => r.status === 'passed' && r.recovery === 'recovered');
      if (!recoveredOk) sawFailed = true;
      else recovered.push(recordsForKey[0].file ?? recordsForKey[0].commandId);
    } else if (recordsForKey.some(r => r.recovery && r.recovery !== 'none')) {
      sawUnprovenRecovery = true;
    }
  }
  if (sawFailed) return { state: 'failed', reason: 'record-failed' };
  if (sawUnprovenRecovery) return { state: 'unproven', reason: 'record-recovery-unproven' };
  if (!decoded.complete) return { state: 'unproven', reason: 'records-incomplete' };
  if (log.truncated) return { state: 'unproven', reason: 'log-truncated' };
  if (matching.length === 0) return { state: 'unproven', reason: 'records-empty' };
  if (expectation.kind === 'script-records') {
    const expected = scriptCommands[expectation.recordShard];
    if (!expected) return { state: 'unproven', reason: 'script-commands-unknown' };
    const seen = finalRecords.map(r => r.commandId);
    if (finalRecords.some(r => r.status !== 'passed'))
      return { state: 'unproven', reason: 'script-record-not-passed' };
    const missing = expected.filter(name => !seen.includes(name));
    const extra = seen.filter(name => !expected.includes(name));
    if (new Set(seen).size !== seen.length)
      return { state: 'unproven', reason: 'script-record-duplicate' };
    if (missing.length > 0)
      return { state: 'unproven', reason: `script-commands-missing:${missing[0]}` };
    if (extra.length > 0) return { state: 'unproven', reason: `script-commands-extra:${extra[0]}` };
    return { state: 'proven', reason: 'script-records', recovered };
  }
  if (finalRecords.some(r => r.status !== 'passed' && r.status !== 'skipped'))
    return { state: 'unproven', reason: 'record-not-passed' };
  if (!finalRecords.some(r => r.status === 'passed'))
    return { state: 'unproven', reason: 'records-no-executed-assertions' };
  if (finalRecords.some(r => !r.file)) return { state: 'unproven', reason: 'record-no-file' };
  return { state: 'proven', reason: 'execution-records', recovered };
}

function evaluateCloudAgentPart(expectation, log) {
  if (!log) return { state: 'inconclusive', reason: 'log-not-fetched' };
  if (!log.available) return { state: 'inconclusive', reason: `log-unavailable:${log.reason}` };
  const parts = parseCloudAgentTerminalLines(log.text);
  const rowParts = expectation.rowParts ?? [expectation.part];
  const outside = [...parts.entries()].filter(([part]) => !rowParts.includes(part));
  const lines = parts.get(expectation.part) ?? [];
  if (lines.includes('failed')) return { state: 'failed', reason: 'part-failed' };
  if (outside.some(([, states]) => states.includes('failed')))
    return { state: 'failed', reason: 'part-outside-row-failed' };
  if (lines.includes('cancelled')) return { state: 'inconclusive', reason: 'part-cancelled' };
  if (log.truncated) return { state: 'unproven', reason: 'log-truncated' };
  if (outside.length > 0) return { state: 'unproven', reason: 'part-outside-row' };
  if (lines.length === 1 && lines[0] === 'passed')
    return { state: 'proven', reason: 'part-terminal-line' };
  if (lines.length === 0) return { state: 'unproven', reason: 'part-terminal-line-missing' };
  return { state: 'unproven', reason: 'part-terminal-line-duplicate' };
}

function evaluateWithJob(expectation, job, { logs, candidate, scriptCommands }) {
  const log = logs[String(job.id)];
  if ((expectation.kind === 'records' || expectation.kind === 'script-records') && log?.available) {
    const evaluated = evaluateRecords(expectation, job, log, candidate, scriptCommands);
    if (evaluated.state === 'failed' || evaluated.state === 'inconclusive') return evaluated;
  }
  if (expectation.kind === 'cloud-agent-part' && log?.available) {
    const evaluated = evaluateCloudAgentPart(expectation, log);
    if (evaluated.state === 'failed') return evaluated;
  }
  const requiredSteps = [
    ...(expectation.kind === 'steps' || expectation.kind === 'workspace'
      ? expectation.steps
      : expectation.kind === 'alternatives'
        ? expectation.alternatives
        : []),
    ...(expectation.recordStep ? [expectation.recordStep] : []),
  ];
  if (requiredSteps.some(name => stepState(job, name) === 'failure'))
    return { state: 'failed', reason: 'step-failed' };
  if (failedExecutionStep(job)) return { state: 'failed', reason: 'step-failed' };
  if (job.status !== 'completed') return { state: 'inconclusive', reason: 'job-not-completed' };
  const conclusion = job.conclusion ?? 'unknown';
  if (conclusion === 'skipped' || conclusion === 'neutral')
    return { state: 'missing', reason: `job-${conclusion}` };
  if (conclusion === 'failure') {
    if (hasSetupFailureOnly(job)) return { state: 'inconclusive', reason: 'setup-failure' };
    if (
      expectation.kind === 'job' ||
      expectation.kind === 'workspace' ||
      expectation.kind === 'records' ||
      expectation.kind === 'script-records' ||
      expectation.kind === 'cloud-agent-part'
    )
      return { state: 'failed', reason: 'job-failed' };
    return { state: 'inconclusive', reason: 'job-failed-before-execution' };
  }
  if (conclusion !== 'success')
    return { state: 'inconclusive', reason: `job-conclusion-${conclusion}` };
  switch (expectation.kind) {
    case 'job':
      return { state: 'proven', reason: 'job-success' };
    case 'steps': {
      if (expectation.steps.length === 0) return { state: 'unproven', reason: 'no-step-evidence' };
      for (const name of expectation.steps) {
        if (stepState(job, name) !== 'success')
          return { state: 'unproven', reason: `step-not-run:${name}` };
      }
      return { state: 'proven', reason: 'step-success' };
    }
    case 'alternatives': {
      const successes = expectation.alternatives.filter(
        name => stepState(job, name) === 'success'
      ).length;
      if (successes !== 1) return { state: 'unproven', reason: `alternative-count:${successes}` };
      return { state: 'proven', reason: 'alternative-step-success' };
    }
    case 'workspace': {
      for (const name of expectation.steps) {
        if (stepState(job, name) !== 'success')
          return { state: 'unproven', reason: `command-step-not-run:${name}` };
      }
      return { state: 'proven', reason: 'command-step' };
    }
    case 'cloud-agent-part':
      return evaluateCloudAgentPart(expectation, log);
    case 'records':
    case 'script-records': {
      if (expectation.recordStep && stepState(job, expectation.recordStep) !== 'success')
        return { state: 'unproven', reason: `record-step-not-run:${expectation.recordStep}` };
      return evaluateRecords(expectation, job, log, candidate, scriptCommands);
    }
    default:
      return { state: 'unproven', reason: 'unknown-evidence-kind' };
  }
}

function inventoryProblemsOf(obs) {
  const problems = [];
  const families = obs.inventory.families ?? {};
  let identityTotal = 0;
  for (const [family, identities] of Object.entries(families)) {
    identityTotal += identities.length;
    if (!KNOWN_FAMILIES.has(family)) problems.push(`unknown-family:${family}`);
    const seen = new Set();
    for (const identity of identities) {
      if (seen.has(identity)) problems.push(`duplicate-identity:${family}:${identity}`);
      seen.add(identity);
    }
  }
  if (obs.inventory.total !== undefined && obs.inventory.total !== identityTotal) {
    problems.push('inventory-total-mismatch');
  }
  const familyParts = new Set(families['cloud-agent'] ?? []);
  if (familyParts.size > 0) {
    for (const row of obs.inventory.cloudAgentRows ?? []) {
      for (const part of row.split('+')) {
        if (!familyParts.has(part)) problems.push(`cloud-agent-row-unknown-part:${part}`);
      }
    }
  }
  let missing = obs.missingObligations;
  if (missing === undefined) {
    try {
      missing = missingObligations(obs.inventory);
    } catch {
      missing = ['obligations-unavailable'];
    }
  }
  for (const entry of missing) problems.push(`missing-obligation:${entry}`);
  return problems;
}

function classifyLooseJob(job, globalProblems) {
  const conclusion = job.conclusion ?? 'unknown';
  if (job.status === 'completed' && conclusion === 'failure') {
    globalProblems.push({ name: job.name, state: 'failed', reason: 'job-failed' });
  } else if (job.status !== 'completed' || (conclusion !== 'success' && conclusion !== 'skipped')) {
    globalProblems.push({
      name: job.name,
      state: 'inconclusive',
      reason: `job-${job.status === 'completed' ? conclusion : 'not-completed'}`,
    });
  }
}

export function reconcileFullRun(rawObservation) {
  const parsed = observationSchema.safeParse(rawObservation);
  if (!parsed.success) {
    return finish({
      verdict: 'inconclusive',
      mode: 'enforce',
      candidate: null,
      digest: null,
      results: [],
      unexpected: [],
      duplicates: [],
      globalProblems: [],
      provenanceProblems: [],
      inventoryProblems: [],
      notConfigured: [],
      reasons: ['invalid-observation'],
    });
  }
  const obs = parsed.data;
  const { candidate, inventory } = obs;
  const qualifiers = {
    ciQualifier: obs.ciQualifier,
    mobileQualifier: obs.mobileQualifier,
    extensionQualifier: obs.extensionQualifier,
    firewallConfigured: obs.firewallConfigured ?? true,
  };
  const expectations = expectedJobs(inventory, qualifiers);
  const notConfigured =
    obs.firewallConfigured === false &&
    (inventory.families.dedicated ?? []).includes('vercel-firewall-rules')
      ? ['dedicated:vercel-firewall-rules (firewall-policy-variable-unset)']
      : [];
  const expectedKeys = new Map();
  for (const expectation of expectations) {
    expectedKeys.set(jobKey(expectation.qualifier, expectation.jobName), expectation);
  }
  const expectedBaseNames = new Set(expectations.map(e => e.jobName));
  const candidatesByKey = new Map();
  const changesJobs = [];
  const unexpected = [];
  const duplicates = [];
  const globalProblems = [];
  const provenanceProblems = [];
  const reasons = [...obs.apiProblems];
  const seenIds = new Set();
  for (const job of obs.jobs) {
    if (seenIds.has(job.id)) duplicates.push(`job-id:${job.id}`);
    seenIds.add(job.id);
    if (
      String(job.run_id) !== candidate.runId ||
      String(job.run_attempt) !== candidate.runAttempt ||
      job.head_sha !== candidate.headSha
    ) {
      provenanceProblems.push(`job-provenance:${job.name}`);
      continue;
    }
    if (
      obs.firewallConfigured === false &&
      (job.name === 'vercel-firewall-rules' ||
        job.name === 'vercel-firewall-rules / verify' ||
        (obs.ciQualifier &&
          (job.name === `${obs.ciQualifier} / vercel-firewall-rules / verify` ||
            job.name === `${obs.ciQualifier} / vercel-firewall-rules`)))
    ) {
      const bareCaller =
        job.name === 'vercel-firewall-rules' ||
        (obs.ciQualifier && job.name === `${obs.ciQualifier} / vercel-firewall-rules`);
      if (bareCaller && job.status === 'completed' && job.conclusion === 'skipped') {
        continue;
      }
      unexpected.push({ name: job.name, reason: 'firewall-ran-while-unconfigured' });
      continue;
    }
    if (
      (job.name === 'full-tests' || job.name === 'deploy-gate') &&
      Object.hasOwn(EXCLUDED_JOBS, job.name)
    ) {
      continue;
    }
    if (
      isMigrationJobName(job.name, obs.ciQualifier) &&
      Object.hasOwn(EXCLUDED_JOBS, 'uts-migrations')
    ) {
      if (job.status === 'in_progress') {
        globalProblems.push({
          name: job.name,
          state: 'inconclusive',
          reason: 'migration-running-before-verdict',
        });
      } else if (job.status === 'completed') {
        if (job.conclusion === 'success') {
          unexpected.push({ name: job.name, reason: 'production-migration-ran' });
        } else if (job.conclusion !== 'skipped') {
          classifyLooseJob(job, globalProblems);
        }
      }
      continue;
    }
    const { name, qualifier } = parseJobName(job.name, obs.ciQualifier);
    if (
      job.name === 'vercel-firewall-rules' &&
      job.status === 'completed' &&
      job.conclusion === 'success'
    ) {
      unexpected.push({ name: job.name, reason: 'firewall-caller-without-verify-child' });
      continue;
    }
    const controlQualifier =
      name === 'mobile-changes' || name === 'mobile-test-result'
        ? (obs.mobileQualifier ?? '')
        : name === 'e2e-chrome'
          ? (obs.extensionQualifier ?? '')
          : (obs.ciQualifier ?? '');
    if (CONTROL_JOBS.has(name) && qualifier === controlQualifier) {
      if (name === 'changes') changesJobs.push(job);
      classifyLooseJob(job, globalProblems);
      continue;
    }
    const key = jobKey(qualifier, name);
    if (!expectedKeys.has(key)) {
      const reason = name.startsWith('test (kilo-extension ')
        ? 'extension-workspace-row-owned-by-extension-workflow'
        : expectedBaseNames.has(name)
          ? 'qualifier-family-mismatch'
          : 'no-inventory-identity';
      unexpected.push({ name: job.name, reason });
      classifyLooseJob(job, globalProblems);
      continue;
    }
    const list = candidatesByKey.get(key) ?? [];
    if (list.length > 0) duplicates.push(job.name);
    list.push(job);
    candidatesByKey.set(key, list);
  }
  const context = { logs: obs.logs, candidate, scriptCommands: obs.scriptCommands };
  const results = expectations.map(expectation => {
    const label = `${expectation.family}:${expectation.identity}`;
    const candidates =
      candidatesByKey.get(jobKey(expectation.qualifier, expectation.jobName)) ?? [];
    if (candidates.length === 0)
      return { label, ...expectation, state: 'missing', reason: 'job-absent' };
    let worst = null;
    for (const job of candidates) {
      const evaluated = evaluateWithJob(expectation, job, context);
      if (worst === null || STATE_RANK[evaluated.state] > STATE_RANK[worst.state])
        worst = evaluated;
    }
    return { label, ...expectation, ...worst };
  });
  const ownership = [];
  const extensionVerify = results.some(r => r.label === 'extension:verify');
  const extensionWorkspace = (inventory.families.workspaces ?? []).some(id =>
    id.startsWith('kilo-extension#')
  );
  if (extensionVerify && extensionWorkspace) ownership.push('duplicate-extension-owner');
  const inventoryProblems = inventoryProblemsOf(obs);
  if (obs.mode === 'enforce') {
    const selectionProven =
      changesJobs.length === 1 && stepState(changesJobs[0], FULL_SELECTION_STEP) === 'success';
    if (!selectionProven) inventoryProblems.push('full-selection-unproven');
  }
  const hasProvenanceFailure =
    provenanceProblems.length > 0 ||
    results.some(
      r =>
        r.state === 'inconclusive' &&
        /record-(repo|workflow|sha|tree|run|attempt|job|project|shard)-mismatch/.test(r.reason)
    );
  const hasFailure =
    results.some(r => r.state === 'failed') || globalProblems.some(p => p.state === 'failed');
  const hasInconclusive =
    results.some(r => r.state === 'inconclusive') ||
    globalProblems.some(p => p.state === 'inconclusive') ||
    reasons.length > 0;
  const hasCoverage =
    results.some(r => r.state === 'missing' || r.state === 'unproven') ||
    unexpected.length > 0 ||
    duplicates.length > 0 ||
    ownership.length > 0 ||
    inventoryProblems.length > 0;
  let verdict;
  if (hasProvenanceFailure) verdict = 'inconclusive';
  else if (hasFailure) verdict = 'red';
  else if (hasInconclusive) verdict = 'inconclusive';
  else if (hasCoverage || results.length === 0) verdict = 'incomplete';
  else verdict = 'complete-green';
  return finish({
    verdict,
    mode: obs.mode,
    candidate,
    digest: inventoryDigest(inventory),
    results,
    unexpected,
    duplicates,
    globalProblems,
    provenanceProblems,
    inventoryProblems,
    notConfigured,
    reasons: [...reasons, ...ownership],
  });
}

const cutItem = value => String(value).slice(0, MAX_SAMPLE_ITEM_CHARS);
function sample(list) {
  return {
    items: list.slice(0, MAX_SAMPLE).map(cutItem),
    overflow: Math.max(0, list.length - MAX_SAMPLE),
  };
}
function finish({
  verdict,
  mode,
  candidate,
  digest,
  results,
  unexpected,
  duplicates,
  globalProblems,
  provenanceProblems,
  inventoryProblems,
  notConfigured = [],
  reasons,
}) {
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
  const globalLabels = globalProblems.map(p => `${p.name} (${p.state}:${p.reason})`).sort();
  const recoveredLabels = results
    .flatMap(r => (r.recovered ?? []).map(file => `${r.label}:${file}`))
    .sort();
  return {
    schema: FULL_VERDICT_SCHEMA,
    mode,
    verdict,
    candidate,
    inventoryDigest: digest,
    inventoryProblems: inventoryProblems.slice(0, MAX_SAMPLE).map(cutItem),
    provenanceProblems: provenanceProblems.slice(0, MAX_SAMPLE).map(cutItem),
    recovered: recoveredLabels.slice(0, MAX_SAMPLE).map(cutItem),
    notConfigured: notConfigured.slice(0, MAX_SAMPLE).map(cutItem),
    totals: {
      expected: results.length,
      proven: proven.length,
      failed: failed.length,
      unproven: unproven.length,
      missing: missing.length,
      inconclusive: inconclusive.length,
      unexpected: unexpectedLabels.length,
      duplicate: duplicates.length,
      globalFailed: globalProblems.filter(p => p.state === 'failed').length,
      globalInconclusive: globalProblems.filter(p => p.state === 'inconclusive').length,
      inventoryProblems: inventoryProblems.length,
      provenanceProblems: provenanceProblems.length,
      recovered: recoveredLabels.length,
      notConfigured: notConfigured.length,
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
      globalProblems: sample(globalLabels),
    },
    reasons: [...new Set(reasons)].slice(0, MAX_SAMPLE),
    results,
  };
}

export function formatVerdictRecord(verdict) {
  const { results: _results, ...bounded } = verdict;
  const json = JSON.stringify(bounded)
    .replaceAll('##[', '\\u0023#[')
    .replaceAll('"::', '"\\u003a:');
  return `full-verdict ${json}`;
}

export function diagnosticCode(error) {
  if (error && typeof error.code === 'string' && /^[a-z-]+$/.test(error.code)) return error.code;
  const message = String(error?.message ?? '');
  if (/firewall-configured/.test(message)) return 'firewall-flag';
  if (/checkout|does not match|tree/.test(message)) return 'checkout-mismatch';
  if (/required|missing value|unknown argument|jobs array/.test(message))
    return 'invalid-arguments';
  if (/push to main|head branch|run event/.test(message)) return 'run-not-main-push';
  if (/replay|live|enforce|mode|environment/.test(message)) return 'mode-mismatch';
  if (/GitHub API|job log|fetch/.test(message)) return 'api-error';
  if (/ENOENT|no such file|not a directory/.test(message)) return 'input-unreadable';
  return 'internal-error';
}

export function verdictExitCode(verdict, { replayExitZeroOnGreen = false } = {}) {
  if (!verdict || verdict.verdict !== 'complete-green') return 1;
  if (verdict.mode === 'enforce') return 0;
  return replayExitZeroOnGreen ? 0 : 1;
}
function escapeCell(value) {
  return String(value)
    .replace(/\r/g, ' ')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\|/g, '\\|')
    .replace(/`/g, '&#96;')
    .replace(/\n/g, ' ');
}
export function formatVerdictSummary(verdict) {
  const lines = [
    '## Full verdict',
    '',
    `Verdict: \`${escapeCell(verdict.verdict)}\` (mode: ${escapeCell(verdict.mode ?? 'enforce')})`,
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
  if (verdict.samples.globalProblems)
    list('Other failed or interrupted jobs', verdict.samples.globalProblems);
  if ((verdict.recovered ?? []).length > 0)
    list('Recovered after retry', sample(verdict.recovered));
  if ((verdict.inventoryProblems ?? []).length > 0) {
    list('Inventory problems', sample(verdict.inventoryProblems));
  }
  if ((verdict.samples.duplicate?.items ?? []).length > 0) {
    list('Duplicate jobs', verdict.samples.duplicate);
  }
  if ((verdict.reasons ?? []).length > 0) list('Reasons', sample(verdict.reasons));
  if ((verdict.provenanceProblems ?? []).length > 0) {
    list('Provenance problems', sample(verdict.provenanceProblems));
  }
  if ((verdict.notConfigured ?? []).length > 0) {
    list('Not configured', sample(verdict.notConfigured));
  }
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
  name: z.string().min(1).optional(),
  event: z.string().min(1).optional(),
  head_branch: z.string().min(1).nullable().optional(),
  run_started_at: z.string().min(1).optional(),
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
  let response = first;
  for (let hop = 0; response.status >= 300 && response.status < 400; hop += 1) {
    if (hop >= 3) throw new Error('job log redirect chain too long');
    const location = response.headers.get('location');
    if (!location) throw new Error('job log redirect without location');
    const target = new URL(location);
    if (target.protocol !== 'https:') throw new Error('job log redirect must use https');
    if (
      !/(^|\.)actions\.githubusercontent\.com$/.test(target.hostname) &&
      !/(^|\.)blob\.core\.windows\.net$/.test(target.hostname)
    ) {
      throw new Error('job log redirect host not allowed');
    }
    response = await fetchImpl(target.href, {
      redirect: 'manual',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  }
  if (response !== first) {
    if (!response.ok) throw new Error(`job log download ${response.status}`);
    const { text, truncated } = await readBoundedBody(response, maxBytes);
    return { available: true, text, truncated };
  }
  if (!first.ok) throw new Error(`job log request ${first.status}`);
  const { text, truncated } = await readBoundedBody(first, maxBytes);
  return { available: true, text, truncated };
}

export function recordBearingJobNames(inventory, qualifiers = {}) {
  return new Set(
    expectedJobs(inventory, qualifiers)
      .filter(
        e => e.kind === 'records' || e.kind === 'script-records' || e.kind === 'cloud-agent-part'
      )
      .map(e => jobKey(e.qualifier, e.jobName))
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
  mode = 'enforce',
  firewallConfigured,
  ciQualifier = null,
  mobileQualifier = null,
  extensionQualifier = null,
  missingObligations: givenMissingObligations,
  jobs: givenJobs,
  run: givenRun,
  logs: givenLogs,
}) {
  const run = givenRun ?? (await fetchRunAttempt({ repo, runId, runAttempt, token, fetchImpl }));
  if (mode === 'enforce' && !givenRun) {
    if (run.event !== 'push' || run.head_branch !== 'main') {
      throw new Error(
        `run event ${run.event ?? 'unknown'} on ${run.head_branch ?? 'unknown'} is not a push to main`
      );
    }
  }
  const jobs = givenJobs ?? (await fetchAttemptJobs({ repo, runId, runAttempt, token, fetchImpl }));
  const logs = givenLogs ?? {};
  if (!givenLogs) {
    const bearing = recordBearingJobNames(inventory, {
      ciQualifier,
      mobileQualifier,
      extensionQualifier,
      firewallConfigured: firewallConfigured ?? true,
    });
    const targets = jobs.filter(job => {
      const { name, qualifier } = parseJobName(job.name, ciQualifier);
      return (
        bearing.has(jobKey(qualifier, name)) &&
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
      workflow: run.name,
      runId: String(runId),
      runAttempt: String(runAttempt),
      runStartedAt: run.run_started_at,
      headSha: run.head_sha,
      tree,
    },
    mode,
    ...(firewallConfigured !== undefined ? { firewallConfigured } : {}),
    ciQualifier,
    mobileQualifier,
    extensionQualifier,
    ...(givenMissingObligations !== undefined
      ? { missingObligations: givenMissingObligations }
      : {}),
    inventory,
    jobs,
    logs,
    scriptCommands,
  };
}

function gitRevParse(rev, cwd) {
  return execFileSync('git', ['rev-parse', rev], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
    timeout: 10_000,
  }).trim();
}

export function assertCheckoutMatches({
  headSha,
  tree,
  trustTree = false,
  strictHead = false,
  cwd = process.cwd(),
}) {
  let head = null;
  try {
    head = gitRevParse('HEAD', cwd);
  } catch {
    head = null;
  }
  if (strictHead && head !== headSha) {
    throw new Error(`checkout HEAD (${head ?? 'unreadable'}) does not match run head ${headSha}`);
  }
  if (head !== null && !trustTree) {
    let actualTree = null;
    try {
      actualTree = gitRevParse('HEAD^{tree}', cwd);
    } catch {
      actualTree = null;
    }
    if (actualTree !== tree) {
      throw new Error(`checkout tree ${actualTree ?? 'unreadable'} does not match --tree ${tree}`);
    }
    if (head === headSha) return;
  }
  let candidateTree = null;
  try {
    candidateTree = gitRevParse(`${headSha}^{tree}`, cwd);
  } catch {
    candidateTree = null;
  }
  if (candidateTree !== null) {
    if (candidateTree !== tree) {
      throw new Error(`candidate tree ${candidateTree} does not match --tree ${tree}`);
    }
    return;
  }
  if (trustTree) return;
  throw new Error(
    `checkout HEAD (${head ?? 'unreadable'}) is not the run head ${headSha} and its tree cannot be verified locally; pass --trust-tree=true only for offline replay`
  );
}

export const FULL_VERDICT_CLI_USAGE = `Usage: node scripts/ci/full-verdict.mjs --run-id <id> --attempt <n> --tree <sha> --mode enforce --firewall-configured <true|false> --mobile-qualifier 'mobile-full' --extension-qualifier 'extension-full' [--ci-qualifier <name>] [--repo <owner/name>] [--summary-file <path>] [--verdict-file <path>]
Offline replay: --mode replay --jobs-file <path> --run-file <path> --logs-dir <dir> [--script-commands-file <path>] [--trust-tree=true] [--replay-exit-zero-on-green]
Environment: GH_TOKEN or GITHUB_TOKEN for live reads; in live enforce mode the repository, run, attempt and SHA must equal GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT and GITHUB_SHA when set.
Prints one bounded full-verdict-v1 record and appends the job summary to GITHUB_STEP_SUMMARY.
Exit status: 0 only for a live enforce complete-green (replay also needs --replay-exit-zero-on-green); any other verdict or any error exits 1 after printing the record.`;

const BOOLEAN_FLAGS = new Set(['replay-exit-zero-on-green']);
function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) throw new Error(`unknown argument: ${arg}`);
    const eq = arg.indexOf('=');
    const key = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    if (BOOLEAN_FLAGS.has(key) && eq === -1) {
      args[key] = 'true';
      continue;
    }
    const inline = eq === -1 ? undefined : arg.slice(eq + 1);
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
  if (argv.length === 1 && argv[0] === '--help') {
    stdout.write(`${FULL_VERDICT_CLI_USAGE}\n`);
    return null;
  }
  const args = parseArgs(argv);
  let verdict;
  try {
    verdict = await computeVerdict(args, env);
  } catch (error) {
    verdict = reconcileFullRun({});
    verdict.mode = ['enforce', 'replay'].includes(args.mode) ? args.mode : 'enforce';
    verdict.reasons = [`error:${diagnosticCode(error)}`];
    console.error(`full-verdict: diagnostic=${diagnosticCode(error)}`);
  }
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

async function computeVerdict(args, env) {
  const repo = args.repo ?? 'Kilo-Org/cloud';
  const runId = args['run-id'] ?? env.GITHUB_RUN_ID;
  const runAttempt = args.attempt ?? env.GITHUB_RUN_ATTEMPT ?? '1';
  if (!runId) throw new Error('--run-id is required');
  if (!args.tree) throw new Error('--tree is required');
  const mode = args.mode ?? 'enforce';
  if (mode !== 'enforce' && mode !== 'replay') throw new Error(`--mode ${mode} is invalid`);
  const firewallRaw = args['firewall-configured'];
  if (firewallRaw !== undefined && firewallRaw !== 'true' && firewallRaw !== 'false') {
    throw Object.assign(new Error('--firewall-configured must be true or false'), {
      code: 'firewall-flag',
    });
  }
  if (mode === 'enforce' && firewallRaw === undefined) {
    throw Object.assign(new Error('--firewall-configured is required in enforce mode'), {
      code: 'firewall-flag',
    });
  }
  const firewallConfigured = firewallRaw === undefined ? undefined : firewallRaw === 'true';
  const replayInputs = [
    'jobs-file',
    'run-file',
    'logs-dir',
    'script-commands-file',
    'head-sha',
  ].filter(key => args[key] !== undefined);
  if (mode === 'enforce' && replayInputs.length > 0) {
    throw Object.assign(
      new Error(`replay inputs are not allowed in enforce mode: ${replayInputs.join(', ')}`),
      { code: 'mode-mismatch' }
    );
  }
  if (mode === 'replay' && !args['jobs-file']) {
    throw Object.assign(new Error('replay mode requires --jobs-file'), { code: 'mode-mismatch' });
  }
  if (!args['jobs-file'] && (args['trust-tree'] !== undefined || args['script-commands-file'])) {
    throw Object.assign(
      new Error('--trust-tree and --script-commands-file require --jobs-file with --mode replay'),
      { code: 'mode-mismatch' }
    );
  }
  if (args['trust-tree'] !== undefined && mode !== 'replay') {
    throw Object.assign(new Error('--trust-tree requires --mode replay'), {
      code: 'mode-mismatch',
    });
  }
  if (args['replay-exit-zero-on-green'] !== undefined && mode !== 'replay') {
    throw Object.assign(new Error('--replay-exit-zero-on-green requires --mode replay'), {
      code: 'mode-mismatch',
    });
  }
  if (mode === 'enforce') {
    const expectedEnv = [
      [repo, env.GITHUB_REPOSITORY, 'repository'],
      [String(runId), env.GITHUB_RUN_ID, 'run id'],
      [String(runAttempt), env.GITHUB_RUN_ATTEMPT, 'run attempt'],
    ];
    for (const [value, envValue, label] of expectedEnv) {
      if (envValue && value !== envValue) {
        throw Object.assign(new Error(`live ${label} does not match the Actions environment`), {
          code: 'environment-mismatch',
        });
      }
    }
  }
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
    if (!Array.isArray(jobs)) throw new Error('--jobs-file does not contain a jobs array');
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
  if (mode === 'enforce' && jobs) {
    if (run.event !== undefined && run.event !== 'push')
      throw new Error(`run event ${run.event} is not a push to main`);
    if (run.head_branch !== undefined && run.head_branch !== null && run.head_branch !== 'main')
      throw new Error(`run head branch ${run.head_branch} is not main`);
  }
  const headSha = jobs ? run.head_sha : null;
  if (headSha) {
    assertCheckoutMatches({
      headSha,
      tree: args.tree,
      trustTree: args['trust-tree'] === 'true',
      strictHead: !jobs,
    });
  }
  const observation = await collectObservation({
    repo,
    runId,
    runAttempt,
    token: env.GH_TOKEN ?? env.GITHUB_TOKEN ?? '',
    tree: args.tree,
    inventory,
    scriptCommands,
    mode,
    firewallConfigured,
    ciQualifier: args['ci-qualifier'] ?? null,
    mobileQualifier: args['mobile-qualifier'] ?? null,
    extensionQualifier: args['extension-qualifier'] ?? null,
    missingObligations: missingObligations(inventory),
    ...(jobs ? { jobs, run, logs } : {}),
  });
  if (!jobs) {
    if (env.GITHUB_SHA && observation.candidate.headSha !== env.GITHUB_SHA) {
      throw Object.assign(new Error('live run head does not match the Actions environment SHA'), {
        code: 'environment-mismatch',
      });
    }
    assertCheckoutMatches({
      headSha: observation.candidate.headSha,
      tree: args.tree,
      strictHead: true,
    });
  }
  return reconcileFullRun(observation);
}

if (isMainModule(import.meta.url, process.argv[1])) {
  try {
    const verdict = await runFullVerdictCli();
    if (verdict !== null) {
      if (process.env.GITHUB_STEP_SUMMARY) {
        const { appendFileSync } = await import('node:fs');
        appendFileSync(process.env.GITHUB_STEP_SUMMARY, formatVerdictSummary(verdict));
      }
      process.exitCode = verdictExitCode(verdict, {
        replayExitZeroOnGreen: process.argv.includes('--replay-exit-zero-on-green'),
      });
    }
  } catch (error) {
    console.error(`full-verdict: diagnostic=${diagnosticCode(error)}`);
    const fallback = reconcileFullRun({});
    console.log(formatVerdictRecord(fallback));
    if (process.env.GITHUB_STEP_SUMMARY) {
      const { appendFileSync } = await import('node:fs');
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, formatVerdictSummary(fallback));
    }
    process.exit(1);
  }
}
