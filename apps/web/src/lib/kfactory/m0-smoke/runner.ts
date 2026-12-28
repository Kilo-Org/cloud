import { SmokeHttpError, type SmokeRetryMetrics } from './client';
import { sanitizeEvidence, type SmokeRedactor } from './config';
import type {
  SmokeCasePhase,
  SmokeCaseResult,
  SmokeCleanupResource,
  SmokeConfigurationManifest,
  SmokeEvidence,
  SmokeManifest,
  SmokeOperatorFollowUp,
  SmokeResourceKind,
  SmokeScope,
  SmokeTaskManifest,
  SmokeWorkspaceKey,
  SmokeWorkspaceManifest,
} from './types';

export class SmokeAssertionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SmokeAssertionError';
  }
}

export class SmokeFlowAbort extends Error {
  readonly caseId: string;

  constructor(caseId: string) {
    super(`Smoke flow aborted at ${caseId}`);
    this.name = 'SmokeFlowAbort';
    this.caseId = caseId;
  }
}

export function assertSmoke(condition: unknown, message: string): asserts condition {
  if (!condition) throw new SmokeAssertionError(message);
}

export function assertSmokeEqual(actual: unknown, expected: unknown, message: string): void {
  if (!Object.is(actual, expected)) throw new SmokeAssertionError(message);
}

export function smokeErrorEvidence(error: unknown, redactor: SmokeRedactor): string {
  if (error instanceof SmokeAssertionError) return redactor(error.message);
  if (error instanceof SmokeFlowAbort) return `aborted at ${error.caseId}`;
  if (error instanceof SmokeHttpError) return `HTTP ${error.status} ${error.code}`;
  if (error instanceof Error) {
    return redactor(`${error.name}: ${error.message}`).slice(0, 500);
  }
  return 'unknown failure';
}

export function viewerPathForScope(scope: SmokeScope): string {
  return scope.kind === 'personal'
    ? '/kfactory'
    : `/organizations/${scope.organizationId}/kfactory`;
}

export type SmokeCaseMeta = {
  id: string;
  area: string;
  title: string;
  expected: string;
};

export type SmokeCaseResultInput<T> = {
  value: T;
  actual: string;
  details?: SmokeEvidence;
};

export type SmokeCaseRunResult<T> = { ok: true; value: T } | { ok: false };

export type SmokeRunner = {
  readonly phase: SmokeCasePhase;
  readonly manifest: SmokeManifest;
  readonly metrics: SmokeRetryMetrics;
  readonly reportDir: string;
  readonly redactor: SmokeRedactor;
  cases: SmokeCaseResult[];
  cleanup: SmokeCleanupResource[];
  operatorFollowUps: SmokeOperatorFollowUp[];
  operatorActions: string[];
  runCase<T>(meta: SmokeCaseMeta, fn: () => Promise<SmokeCaseResultInput<T>>): Promise<T>;
  runIndependentCase<T>(
    meta: SmokeCaseMeta,
    fn: () => Promise<SmokeCaseResultInput<T>>
  ): Promise<SmokeCaseRunResult<T>>;
  recordBlocked(meta: SmokeCaseMeta, reason: string): void;
  recordSkipped(meta: SmokeCaseMeta, reason: string): void;
  addCleanup(
    workspaceKey: SmokeWorkspaceKey,
    kind: SmokeResourceKind,
    id: string,
    label?: string
  ): void;
  addOperatorFollowUp(followUp: SmokeOperatorFollowUp): void;
  addOperatorAction(action: string): void;
  ensureWorkspace(workspaceKey: SmokeWorkspaceKey, scope: SmokeScope): SmokeWorkspaceManifest;
  upsertConfiguration(
    workspaceKey: SmokeWorkspaceKey,
    configuration: SmokeConfigurationManifest
  ): void;
  upsertTask(workspaceKey: SmokeWorkspaceKey, task: SmokeTaskManifest): void;
  recordDeniedTask(workspaceKey: SmokeWorkspaceKey, taskId: string): void;
  recordDeniedConfiguration(workspaceKey: SmokeWorkspaceKey, configurationId: string): void;
};

export function createSmokeRunner(options: {
  phase: SmokeCasePhase;
  manifest: SmokeManifest;
  reportDir: string;
  redactor: SmokeRedactor;
  metrics: SmokeRetryMetrics;
}): SmokeRunner {
  const { phase, manifest, reportDir, redactor, metrics } = options;
  const cases: SmokeCaseResult[] = [];
  const cleanup: SmokeCleanupResource[] = [];
  const operatorFollowUps: SmokeOperatorFollowUp[] = [];
  const operatorActions: string[] = [];
  const caseIds = new Set<string>();

  function registerCase(meta: SmokeCaseMeta) {
    if (caseIds.has(meta.id)) {
      throw new Error(`Duplicate smoke case id: ${meta.id}`);
    }
    caseIds.add(meta.id);
  }

  function pushResult(
    meta: SmokeCaseMeta,
    result: Omit<SmokeCaseResult, 'id' | 'phase' | 'area' | 'title' | 'expected'>
  ) {
    cases.push({
      id: meta.id,
      phase,
      area: meta.area,
      title: meta.title,
      expected: meta.expected,
      ...result,
    });
  }

  function successResult(
    meta: SmokeCaseMeta,
    input: SmokeCaseResultInput<unknown>,
    retries: number
  ) {
    pushResult(meta, {
      actual: redactor(input.actual),
      outcome: 'passed',
      retries,
      failureEvidence: null,
      details: input.details ? sanitizeEvidence(input.details, redactor) : null,
    });
  }

  function failureResult(meta: SmokeCaseMeta, error: unknown, retries: number) {
    const failureEvidence = smokeErrorEvidence(error, redactor);
    pushResult(meta, {
      actual: `failed: ${failureEvidence}`,
      outcome: 'failed',
      retries,
      failureEvidence,
      details: null,
    });
  }

  function ensureWorkspace(
    workspaceKey: SmokeWorkspaceKey,
    scope: SmokeScope
  ): SmokeWorkspaceManifest {
    const existing = manifest.workspaces[workspaceKey];
    if (existing) return existing;
    const created: SmokeWorkspaceManifest = {
      workspaceKey,
      scope,
      viewerPath: viewerPathForScope(scope),
      configurations: [],
      tasks: [],
      deniedTaskIds: [],
      deniedConfigurationIds: [],
    };
    manifest.workspaces[workspaceKey] = created;
    return created;
  }

  return {
    phase,
    manifest,
    metrics,
    reportDir,
    redactor,
    cases,
    cleanup,
    operatorFollowUps,
    operatorActions,
    async runCase<T>(meta: SmokeCaseMeta, fn: () => Promise<SmokeCaseResultInput<T>>): Promise<T> {
      registerCase(meta);
      const retriesBefore = metrics.retries;
      try {
        const input = await fn();
        successResult(meta, input, metrics.retries - retriesBefore);
        return input.value;
      } catch (error) {
        failureResult(meta, error, metrics.retries - retriesBefore);
        throw new SmokeFlowAbort(meta.id);
      }
    },
    async runIndependentCase<T>(
      meta: SmokeCaseMeta,
      fn: () => Promise<SmokeCaseResultInput<T>>
    ): Promise<SmokeCaseRunResult<T>> {
      registerCase(meta);
      const retriesBefore = metrics.retries;
      try {
        const input = await fn();
        successResult(meta, input, metrics.retries - retriesBefore);
        return { ok: true, value: input.value };
      } catch (error) {
        failureResult(meta, error, metrics.retries - retriesBefore);
        return { ok: false };
      }
    },
    recordBlocked(meta, reason) {
      registerCase(meta);
      pushResult(meta, {
        actual: `blocked: ${redactor(reason)}`,
        outcome: 'blocked',
        retries: 0,
        failureEvidence: redactor(reason),
        details: null,
      });
    },
    recordSkipped(meta, reason) {
      registerCase(meta);
      pushResult(meta, {
        actual: `skipped: ${redactor(reason)}`,
        outcome: 'skipped',
        retries: 0,
        failureEvidence: null,
        details: null,
      });
    },
    addCleanup(workspaceKey, kind, id, label) {
      cleanup.push({ workspaceKey, kind, id, label: label ?? null });
    },
    addOperatorFollowUp(followUp) {
      operatorFollowUps.push(followUp);
    },
    addOperatorAction(action) {
      operatorActions.push(redactor(action));
    },
    ensureWorkspace,
    upsertConfiguration(workspaceKey, configuration) {
      const workspace = manifest.workspaces[workspaceKey];
      if (!workspace) throw new Error(`Workspace ${workspaceKey} is not initialized`);
      const index = workspace.configurations.findIndex(item => item.id === configuration.id);
      if (index >= 0) workspace.configurations[index] = configuration;
      else workspace.configurations.push(configuration);
    },
    upsertTask(workspaceKey, task) {
      const workspace = manifest.workspaces[workspaceKey];
      if (!workspace) throw new Error(`Workspace ${workspaceKey} is not initialized`);
      const index = workspace.tasks.findIndex(item => item.id === task.id);
      if (index >= 0) workspace.tasks[index] = task;
      else workspace.tasks.push(task);
    },
    recordDeniedTask(workspaceKey, taskId) {
      const workspace = manifest.workspaces[workspaceKey];
      if (!workspace) throw new Error(`Workspace ${workspaceKey} is not initialized`);
      if (!workspace.deniedTaskIds.includes(taskId)) workspace.deniedTaskIds.push(taskId);
    },
    recordDeniedConfiguration(workspaceKey, configurationId) {
      const workspace = manifest.workspaces[workspaceKey];
      if (!workspace) throw new Error(`Workspace ${workspaceKey} is not initialized`);
      if (!workspace.deniedConfigurationIds.includes(configurationId)) {
        workspace.deniedConfigurationIds.push(configurationId);
      }
    },
  };
}
