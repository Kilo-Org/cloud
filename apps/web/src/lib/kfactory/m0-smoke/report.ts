import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  createRedactor,
  reportHostForEvidence,
  sanitizeEvidenceValue,
  type SmokeRedactor,
} from './config';
import type {
  SmokeCasePhase,
  SmokeCaseResult,
  SmokeCleanupResource,
  SmokeConfig,
  SmokeEvidence,
  SmokeEvidenceValue,
  SmokeManifest,
  SmokeOperatorFollowUp,
  SmokePhaseStatus,
  SmokeRunState,
} from './types';

export const SMOKE_STATE_FILE = 'state.json';
export const SMOKE_EVIDENCE_JSON_FILE = 'evidence.json';
export const SMOKE_EVIDENCE_MARKDOWN_FILE = 'evidence.md';
export const SMOKE_BROWSER_CASES_FILE = 'browser-cases.json';

export function createSmokeManifest(
  config: SmokeConfig,
  options: { runId?: string; now?: Date } = {}
): SmokeManifest {
  const now = options.now ?? new Date();
  return {
    version: 1,
    runId: options.runId ?? crypto.randomUUID(),
    createdAt: now.toISOString(),
    baseUrl: config.baseUrl,
    skillVersion: config.skillVersion,
    deploymentSha: config.deploymentSha,
    schemaMigrations: config.schemaMigrations,
    organizations: { x: config.organizationXId, y: config.organizationYId },
    workspaces: {},
  };
}

export function createSmokeState(phase: SmokeCasePhase, manifest: SmokeManifest): SmokeRunState {
  const timestamp = new Date().toISOString();
  return {
    version: 1,
    runId: manifest.runId,
    createdAt: manifest.createdAt,
    updatedAt: timestamp,
    phase,
    manifest,
    cases: [],
    cleanup: [],
    operatorActions: [],
    operatorFollowUps: [],
    phases: {},
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function loadSmokeState(reportDir: string): SmokeRunState | null {
  const file = path.join(reportDir, SMOKE_STATE_FILE);
  if (!existsSync(file)) return null;
  const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
  if (
    !isRecord(parsed) ||
    parsed.version !== 1 ||
    !isRecord(parsed.manifest) ||
    !Array.isArray(parsed.cases)
  ) {
    throw new Error(`Invalid ${SMOKE_STATE_FILE} in ${reportDir}`);
  }
  return parsed as SmokeRunState;
}

export function saveSmokeState(reportDir: string, state: SmokeRunState): void {
  mkdirSync(reportDir, { recursive: true });
  const updated: SmokeRunState = { ...state, updatedAt: new Date().toISOString() };
  writeFileSync(path.join(reportDir, SMOKE_STATE_FILE), `${JSON.stringify(updated, null, 2)}\n`);
}

function dedupeCleanup(resources: SmokeCleanupResource[]): SmokeCleanupResource[] {
  const seen = new Set<string>();
  const result: SmokeCleanupResource[] = [];
  for (const resource of resources) {
    const key = `${resource.workspaceKey}:${resource.kind}:${resource.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(resource);
  }
  return result;
}

function dedupeFollowUps(followUps: SmokeOperatorFollowUp[]): SmokeOperatorFollowUp[] {
  const seen = new Set<string>();
  const result: SmokeOperatorFollowUp[] = [];
  for (const followUp of followUps) {
    if (seen.has(followUp.id)) continue;
    seen.add(followUp.id);
    result.push(followUp);
  }
  return result;
}

export function mergePhaseRun(
  state: SmokeRunState,
  input: {
    phase: SmokeCasePhase;
    cases: SmokeCaseResult[];
    cleanup: SmokeCleanupResource[];
    operatorActions: string[];
    operatorFollowUps: SmokeOperatorFollowUp[];
  }
): SmokeRunState {
  const incomingIds = new Set(input.cases.map(item => item.id));
  const cases = [...state.cases.filter(item => !incomingIds.has(item.id)), ...input.cases];
  const phaseCases = cases.filter(item => item.phase === input.phase);
  const failed = phaseCases.some(item => item.outcome === 'failed');
  const blocked = phaseCases.some(item => item.outcome === 'blocked');
  const skipped = phaseCases.some(item => item.outcome === 'skipped');
  const outcome: SmokePhaseStatus['outcome'] = failed
    ? 'failed'
    : blocked
      ? 'blocked'
      : skipped || phaseCases.length === 0
        ? 'partial'
        : 'passed';
  return {
    ...state,
    phase: input.phase,
    cases,
    cleanup: dedupeCleanup([...state.cleanup, ...input.cleanup]),
    operatorActions: [...state.operatorActions, ...input.operatorActions],
    operatorFollowUps: dedupeFollowUps([...state.operatorFollowUps, ...input.operatorFollowUps]),
    phases: {
      ...state.phases,
      [input.phase]: { ranAt: new Date().toISOString(), outcome },
    },
    updatedAt: new Date().toISOString(),
  };
}

export function writeBrowserCases(reportDir: string, cases: SmokeCaseResult[]): void {
  mkdirSync(reportDir, { recursive: true });
  writeFileSync(
    path.join(reportDir, SMOKE_BROWSER_CASES_FILE),
    `${JSON.stringify(cases, null, 2)}\n`
  );
}

export function readBrowserCases(reportDir: string): SmokeCaseResult[] {
  const file = path.join(reportDir, SMOKE_BROWSER_CASES_FILE);
  if (!existsSync(file)) return [];
  const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
  if (!Array.isArray(parsed)) return [];
  return parsed as SmokeCaseResult[];
}

export function createConfigRedactor(config: SmokeConfig): SmokeRedactor {
  return createRedactor([
    ...Object.values(config.actors).map(actor => actor.token),
    config.freshActorTokenA,
  ]);
}

export function buildSmokeEvidence(
  state: SmokeRunState,
  options: { browserCases?: SmokeCaseResult[]; redactor?: SmokeRedactor } = {}
): SmokeEvidence {
  const redactor = options.redactor ?? createRedactor([]);
  const cases = [...state.cases, ...(options.browserCases ?? [])];
  const counts = {
    total: cases.length,
    passed: cases.filter(item => item.outcome === 'passed').length,
    failed: cases.filter(item => item.outcome === 'failed').length,
    blocked: cases.filter(item => item.outcome === 'blocked').length,
    skipped: cases.filter(item => item.outcome === 'skipped').length,
  };
  const workspaceSummaries: Record<string, SmokeEvidenceValue> = {};
  for (const [key, workspace] of Object.entries(state.manifest.workspaces)) {
    if (!workspace) continue;
    workspaceSummaries[key] = {
      viewerPath: workspace.viewerPath,
      configurations: workspace.configurations.length,
      tasks: workspace.tasks.length,
      documents: workspace.tasks.reduce((sum, task) => sum + task.documents.length, 0),
      handoffs: workspace.tasks.reduce((sum, task) => sum + task.handoffs.length, 0),
      messages: workspace.tasks.reduce((sum, task) => sum + task.messages.length, 0),
      deniedTasks: workspace.deniedTaskIds.length,
    };
  }
  const sanitizedCases: SmokeEvidenceValue[] = cases.map(item => ({
    id: redactor(item.id),
    phase: item.phase,
    area: redactor(item.area),
    title: redactor(item.title),
    expected: redactor(item.expected),
    actual: redactor(item.actual),
    outcome: item.outcome,
    retries: item.retries,
    failureEvidence: item.failureEvidence ? redactor(item.failureEvidence) : null,
    details: item.details ? sanitizeEvidenceValue(item.details, redactor) : null,
  }));
  return {
    runId: state.runId,
    createdAt: state.createdAt,
    updatedAt: state.updatedAt,
    target: reportHostForEvidence(state.manifest.baseUrl),
    versions: {
      deploymentSha: state.manifest.deploymentSha ?? 'unrecorded',
      schemaMigrations: state.manifest.schemaMigrations ?? 'unrecorded',
      skillVersion: state.manifest.skillVersion,
    },
    organizations: { x: state.manifest.organizations.x, y: state.manifest.organizations.y },
    counts,
    workspaceSummaries,
    phases: Object.fromEntries(
      Object.entries(state.phases).map(([phase, status]) => [
        phase,
        { ranAt: status?.ranAt ?? null, outcome: status?.outcome ?? null },
      ])
    ),
    cases: sanitizedCases,
    cleanup: {
      total: state.cleanup.length,
      resources: state.cleanup.map(resource => ({
        workspaceKey: resource.workspaceKey,
        kind: resource.kind,
        id: resource.id,
        label: resource.label ? redactor(resource.label) : null,
      })),
    },
    operatorActions: state.operatorActions.map(action => redactor(action)),
    operatorFollowUps: state.operatorFollowUps.map(followUp => ({
      id: followUp.id,
      description: redactor(followUp.description),
      verifyCommand: redactor(followUp.verifyCommand),
    })),
  };
}

function escapeMarkdownCell(value: string): string {
  return value.replaceAll('|', '\\|').replaceAll('\n', ' ').replace(/\s+/g, ' ').trim();
}

function truncateCell(value: string, maxLength = 220): string {
  return value.length <= maxLength ? value : `${value.slice(0, maxLength - 1)}…`;
}

function formatCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return escapeMarkdownCell(truncateCell(text));
}

export function renderSmokeEvidenceMarkdown(evidence: SmokeEvidence): string {
  const cases = Array.isArray(evidence.cases) ? evidence.cases : [];
  const counts = isRecord(evidence.counts) ? evidence.counts : {};
  const versions = isRecord(evidence.versions) ? evidence.versions : {};
  const lines: string[] = [];
  lines.push('# KFactory M0 smoke evidence', '');
  lines.push(`- Run: \`${formatCell(evidence.runId)}\``);
  lines.push(`- Target: \`${formatCell(evidence.target)}\``);
  lines.push(`- Deployment: \`${formatCell(versions.deploymentSha)}\``);
  lines.push(`- Schema migrations: \`${formatCell(versions.schemaMigrations)}\``);
  lines.push(`- Skill: \`${formatCell(versions.skillVersion)}\``);
  lines.push(
    `- Cases: ${formatCell(counts.total)} total, ${formatCell(counts.passed)} passed, ${formatCell(counts.failed)} failed, ${formatCell(counts.blocked)} blocked, ${formatCell(counts.skipped)} skipped`,
    ''
  );
  lines.push(
    '| ID | Phase | Area | Result | Retries | Expected | Actual |',
    '|:---|:---|:---|:---|:---|:---|:---|'
  );
  for (const entry of cases) {
    if (!isRecord(entry)) continue;
    lines.push(
      `| ${formatCell(entry.id)} | ${formatCell(entry.phase)} | ${formatCell(entry.area)} | ${formatCell(entry.outcome)} | ${formatCell(entry.retries)} | ${formatCell(entry.expected)} | ${formatCell(entry.actual)} |`
    );
  }
  lines.push('');
  const operatorActions = Array.isArray(evidence.operatorActions) ? evidence.operatorActions : [];
  if (operatorActions.length > 0) {
    lines.push('## Operator actions', '');
    for (const action of operatorActions) lines.push(`- ${formatCell(action)}`);
    lines.push('');
  }
  const followUps = Array.isArray(evidence.operatorFollowUps) ? evidence.operatorFollowUps : [];
  if (followUps.length > 0) {
    lines.push('## Operator follow-ups', '');
    for (const followUp of followUps) {
      if (!isRecord(followUp)) continue;
      lines.push(`- \`${formatCell(followUp.id)}\`: ${formatCell(followUp.description)}`);
      lines.push(`  - Verify: \`${formatCell(followUp.verifyCommand)}\``);
    }
    lines.push('');
  }
  const cleanup = isRecord(evidence.cleanup) ? evidence.cleanup : {};
  const resources = Array.isArray(cleanup.resources) ? cleanup.resources : [];
  lines.push('## Cleanup inventory', '');
  lines.push(`- Total disposable resources: ${formatCell(cleanup.total)}`);
  if (resources.length > 0) {
    lines.push('', '| Workspace | Kind | ID | Label |', '|:---|:---|:---|:---|');
    for (const resource of resources) {
      if (!isRecord(resource)) continue;
      lines.push(
        `| ${formatCell(resource.workspaceKey)} | ${formatCell(resource.kind)} | ${formatCell(resource.id)} | ${formatCell(resource.label)} |`
      );
    }
  }
  lines.push('');
  return lines.join('\n');
}

export function writeSmokeReport(
  reportDir: string,
  state: SmokeRunState,
  options: { browserCases?: SmokeCaseResult[]; redactor?: SmokeRedactor } = {}
): { jsonPath: string; markdownPath: string; evidence: SmokeEvidence } {
  mkdirSync(reportDir, { recursive: true });
  const evidence = buildSmokeEvidence(state, options);
  const jsonPath = path.join(reportDir, SMOKE_EVIDENCE_JSON_FILE);
  const markdownPath = path.join(reportDir, SMOKE_EVIDENCE_MARKDOWN_FILE);
  writeFileSync(jsonPath, `${JSON.stringify(evidence, null, 2)}\n`);
  writeFileSync(markdownPath, renderSmokeEvidenceMarkdown(evidence));
  return { jsonPath, markdownPath, evidence };
}
