import type {
  ConfigurationRevision,
  ConfigurationSummary,
  DocumentRead,
  DocumentRevisionRead,
  DocumentSummary,
  HandoffRead,
  HandoffSummary,
  JournalPage,
  MessageRead,
  MessageSummary,
  TaskRead,
  TaskTransitionsRead,
} from './api-types';
import { compareSmokeContent, type SmokeClient, type SmokeResponse } from './client';
import { assertSmoke } from './runner';
import type {
  SmokeConfigurationManifest,
  SmokeConfigurationRevisionManifest,
  SmokeDocumentManifest,
  SmokeDocumentRevisionManifest,
  SmokeHandoffManifest,
  SmokeHandoffRevisionManifest,
  SmokeJournalEntryManifest,
  SmokeMessageManifest,
  SmokeMilestoneManifest,
  SmokeTaskManifest,
  SmokeTransitionTargetManifest,
  SmokeUnitManifest,
  SmokeWaitingReasonManifest,
  SmokeWorkspaceKey,
} from './types';

export type SmokeTaskSnapshot = Omit<SmokeTaskManifest, 'workspaceKey' | 'label'>;

const MAX_PAGES = 50;

function taskMilestoneManifest(milestone: TaskRead['milestones'][number]): SmokeMilestoneManifest {
  return {
    id: milestone.id,
    plan: milestone.plan,
    exitCriteria: milestone.exitCriteria,
    outline: milestone.outline,
  };
}

function taskUnitManifest(unit: TaskRead['units'][number]): SmokeUnitManifest {
  return {
    id: unit.id,
    milestoneId: unit.milestoneId,
    description: unit.description,
    state: unit.state,
    version: unit.version,
    checklist: unit.checklist.map(item => ({ id: item.id, label: item.label, done: item.done })),
    conditions: unit.conditions.map(
      condition => `${condition.condition}:${condition.workItemId}:${condition.state}`
    ),
  };
}

function toDocumentRevisionManifest(revision: DocumentRevisionRead): SmokeDocumentRevisionManifest {
  return {
    revisionId: revision.id,
    version: revision.version,
    content: revision.content,
    role: revision.role,
    mediaType: revision.mediaType,
  };
}

function toHandoffRevisionManifest(
  revision: HandoffRead['currentRevision']
): SmokeHandoffRevisionManifest {
  return {
    revisionId: revision.id,
    version: revision.version,
    kind: revision.kind,
    summary: revision.summary,
    notes: revision.notes,
    outputPublicationIds: revision.outputPublicationIds,
  };
}

function waitingReasonManifest(
  reason: TaskTransitionsRead['task']['waitingReasons'][number]
): SmokeWaitingReasonManifest {
  return {
    kind: reason.kind,
    conditionId: reason.conditionId ?? null,
    status: reason.status ?? null,
    reason: reason.reason ?? null,
  };
}

function transitionTargetManifest(
  target: TaskTransitionsRead['task']
): SmokeTransitionTargetManifest {
  return {
    target:
      target.target.kind === 'unit'
        ? { kind: 'unit', unitId: target.target.unitId ?? '' }
        : { kind: 'task' },
    state: target.state,
    readyTransitions: [...target.readyTransitions],
    waitingReasons: target.waitingReasons.map(waitingReasonManifest),
  };
}

async function readTaskRevisions(
  client: SmokeClient,
  taskId: string,
  task: TaskRead
): Promise<Array<{ index: TaskRead['revisions'][number]; revision: TaskRead }>> {
  const sorted = [...task.revisions].sort((left, right) => left.version - right.version);
  const result: Array<{ index: TaskRead['revisions'][number]; revision: TaskRead }> = [];
  for (const index of sorted) {
    if (index.id === task.currentRevisionId) {
      result.push({ index, revision: task });
      continue;
    }
    const response = await client.request<TaskRead>(
      `/api/kfactory/tasks/${taskId}/revisions/${index.id}`
    );
    result.push({ index, revision: response.body });
  }
  return result;
}

async function captureDocuments(
  client: SmokeClient,
  taskId: string
): Promise<SmokeDocumentManifest[]> {
  const summaries: DocumentSummary[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const response: SmokeResponse<{
      documents: DocumentSummary[];
      nextCursor: string | null;
    }> = await client.request<{
      documents: DocumentSummary[];
      nextCursor: string | null;
    }>(`/api/kfactory/tasks/${taskId}/documents`, {
      query: { status: 'all', limit: 100, cursor },
    });
    summaries.push(...response.body.documents);
    cursor = response.body.nextCursor;
    if (!cursor) break;
  }
  summaries.sort((left, right) =>
    `${left.name}:${left.id}`.localeCompare(`${right.name}:${right.id}`)
  );
  const documents: SmokeDocumentManifest[] = [];
  for (const summary of summaries) {
    const detail = await client.request<DocumentRead>(
      `/api/kfactory/tasks/${taskId}/documents/${summary.id}`
    );
    const revisions = [...detail.body.revisions].sort(
      (left, right) => left.version - right.version
    );
    const revisionManifests: SmokeDocumentRevisionManifest[] = [];
    for (const revision of revisions) {
      const revisionRead = await client.request<DocumentRevisionRead>(
        `/api/kfactory/tasks/${taskId}/documents/${summary.id}/revisions/${revision.id}`
      );
      const manifest = toDocumentRevisionManifest(revisionRead.body);
      assertSmoke(
        detail.body.currentRevision.id === revision.id
          ? compareSmokeContent(detail.body.content, manifest.content).matched
          : true,
        'Document current content does not match its current revision bytes'
      );
      revisionManifests.push(manifest);
    }
    const currentRevisionId = detail.body.currentRevision.id;
    const current = revisionManifests.find(item => item.revisionId === currentRevisionId);
    assertSmoke(current !== undefined, 'Document current revision is missing from its index');
    const historical = revisionManifests
      .filter(item => item.revisionId !== currentRevisionId)
      .sort((left, right) => left.version - right.version);
    documents.push({
      id: detail.body.id,
      name: detail.body.name,
      scope: detail.body.scope,
      scopeId:
        detail.body.scope === 'unit'
          ? detail.body.unitId
          : detail.body.scope === 'milestone'
            ? (detail.body.milestoneId ?? null)
            : null,
      role: detail.body.currentRevision.role,
      mediaType: detail.body.currentRevision.mediaType,
      version: detail.body.version,
      retiredAt: detail.body.retiredAt,
      current,
      historical,
    });
  }
  return documents;
}

async function captureHandoffs(
  client: SmokeClient,
  taskId: string
): Promise<SmokeHandoffManifest[]> {
  const summaries: HandoffSummary[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const response: SmokeResponse<{
      handoffs: HandoffSummary[];
      nextCursor: string | null;
    }> = await client.request<{
      handoffs: HandoffSummary[];
      nextCursor: string | null;
    }>(`/api/kfactory/tasks/${taskId}/handoffs`, {
      query: { limit: 100, cursor },
    });
    summaries.push(...response.body.handoffs);
    cursor = response.body.nextCursor;
    if (!cursor) break;
  }
  summaries.sort((left, right) => left.id.localeCompare(right.id));
  const handoffs: SmokeHandoffManifest[] = [];
  for (const summary of summaries) {
    const detail = await client.request<HandoffRead>(
      `/api/kfactory/tasks/${taskId}/handoffs/${summary.id}`
    );
    const revisions = detail.body.revisions
      .map(item => item)
      .sort((left, right) => left.version - right.version);
    const historical: SmokeHandoffRevisionManifest[] = [];
    for (const revision of revisions) {
      if (revision.id === detail.body.currentRevision.id) continue;
      const revisionRead = await client.request<HandoffRead['currentRevision']>(
        `/api/kfactory/tasks/${taskId}/handoffs/${summary.id}/revisions/${revision.id}`
      );
      historical.push(toHandoffRevisionManifest(revisionRead.body));
    }
    handoffs.push({
      id: detail.body.id,
      unitId: detail.body.producerUnitId,
      version: detail.body.version,
      current: toHandoffRevisionManifest(detail.body.currentRevision),
      historical,
    });
  }
  return handoffs;
}

async function captureMessages(
  client: SmokeClient,
  taskId: string
): Promise<SmokeMessageManifest[]> {
  const summaries: MessageSummary[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const response: SmokeResponse<{
      messages: MessageSummary[];
      nextCursor: string | null;
    }> = await client.request<{
      messages: MessageSummary[];
      nextCursor: string | null;
    }>(`/api/kfactory/tasks/${taskId}/messages`, {
      query: { limit: 100, cursor },
    });
    summaries.push(...response.body.messages);
    cursor = response.body.nextCursor;
    if (!cursor) break;
  }
  const messages: SmokeMessageManifest[] = [];
  for (const summary of summaries) {
    const detail = await client.request<MessageRead>(
      `/api/kfactory/tasks/${taskId}/messages/${summary.id}`
    );
    messages.push({
      id: detail.body.id,
      kind: detail.body.kind,
      body: detail.body.body,
      replyToMessageId: detail.body.replyToMessageId,
      threadId: detail.body.threadId,
      sourceUnitId: detail.body.sourceUnitId,
      targetUnitId: detail.body.targetUnitId,
    });
  }
  return messages;
}

async function captureJournal(
  client: SmokeClient,
  taskId: string
): Promise<{ entries: SmokeJournalEntryManifest[]; nextCursor: string | null }> {
  const entries: SmokeJournalEntryManifest[] = [];
  let cursor: string | null = null;
  let lastNextCursor: string | null = null;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const response: SmokeResponse<JournalPage> = await client.request<JournalPage>(
      `/api/kfactory/tasks/${taskId}/journal`,
      {
        query: { limit: 100, cursor },
      }
    );
    for (const entry of response.body.entries) {
      entries.push({
        action: entry.action,
        actorKind: entry.actor.kind,
        actorUserId: entry.actor.userId ?? null,
        version: entry.version,
      });
    }
    cursor = response.body.nextCursor;
    lastNextCursor = cursor;
    if (!cursor) break;
  }
  return { entries, nextCursor: lastNextCursor };
}

function captureTransitions(
  task: TaskRead,
  transitions: TaskTransitionsRead
): SmokeTransitionTargetManifest[] {
  const targets: SmokeTransitionTargetManifest[] = [transitionTargetManifest(transitions.task)];
  for (const unit of task.units) {
    const match = transitions.units.find(
      item => item.target.kind === 'unit' && item.target.unitId === unit.id
    );
    if (match) targets.push(transitionTargetManifest(match));
  }
  return targets;
}

export async function captureTaskSnapshot(
  client: SmokeClient,
  taskId: string
): Promise<SmokeTaskSnapshot> {
  const taskResponse = await client.request<TaskRead>(`/api/kfactory/tasks/${taskId}`);
  const task = taskResponse.body;
  const revisionReads = await readTaskRevisions(client, taskId, task);
  const historical = revisionReads
    .filter(item => item.index.id !== task.currentRevisionId)
    .sort((left, right) => left.revision.version - right.revision.version)
    .map(item => ({
      revisionId: item.revision.currentRevisionId,
      version: item.revision.version,
      prompt: item.revision.prompt,
      state: item.revision.state,
      milestones: item.revision.milestones.map(taskMilestoneManifest),
      units: item.revision.units.map(taskUnitManifest),
    }));
  const documents = await captureDocuments(client, taskId);
  const handoffs = await captureHandoffs(client, taskId);
  const messages = await captureMessages(client, taskId);
  const transitionsResponse = await client.request<TaskTransitionsRead>(
    `/api/kfactory/tasks/${taskId}/transitions`
  );
  const journal = await captureJournal(client, taskId);
  return {
    id: task.id,
    version: task.version,
    currentRevisionId: task.currentRevisionId,
    currentPrompt: task.prompt,
    currentState: task.state,
    historical,
    milestones: task.milestones.map(taskMilestoneManifest),
    units: task.units.map(taskUnitManifest),
    documents,
    handoffs,
    messages,
    transitions: captureTransitions(task, transitionsResponse.body),
    journalEntries: journal.entries,
    journalNextCursor: journal.nextCursor,
  };
}

export function toTaskManifest(
  snapshot: SmokeTaskSnapshot,
  workspaceKey: SmokeWorkspaceKey,
  label: string
): SmokeTaskManifest {
  return { ...snapshot, workspaceKey, label };
}

export function stripTaskManifest(manifest: SmokeTaskManifest): SmokeTaskSnapshot {
  const { workspaceKey: _workspaceKey, label: _label, ...snapshot } = manifest;
  return snapshot;
}

function diffSmokeValues(expected: unknown, actual: unknown, path: string): string[] {
  if (typeof expected === 'string' && typeof actual === 'string') {
    if (compareSmokeContent(expected, actual).matched) return [];
    return [path];
  }
  if (
    expected === null ||
    actual === null ||
    typeof expected === 'number' ||
    typeof expected === 'boolean' ||
    typeof actual === 'number' ||
    typeof actual === 'boolean'
  ) {
    return Object.is(expected, actual) ? [] : [path];
  }
  if (Array.isArray(expected) && Array.isArray(actual)) {
    if (expected.length !== actual.length) return [`${path}.length`];
    return expected.flatMap((item, index) =>
      diffSmokeValues(item, actual[index], `${path}[${index}]`)
    );
  }
  if (
    typeof expected === 'object' &&
    expected !== null &&
    typeof actual === 'object' &&
    actual !== null
  ) {
    const expectedRecord = expected as Record<string, unknown>;
    const actualRecord = actual as Record<string, unknown>;
    const keys = [
      ...new Set([...Object.keys(expectedRecord), ...Object.keys(actualRecord)]),
    ].sort();
    return keys.flatMap(key =>
      diffSmokeValues(expectedRecord[key], actualRecord[key], path ? `${path}.${key}` : key)
    );
  }
  return Object.is(expected, actual) ? [] : [path];
}

export async function compareTaskManifest(
  client: SmokeClient,
  expected: SmokeTaskManifest
): Promise<string[]> {
  const actual = await captureTaskSnapshot(client, expected.id);
  return diffSmokeValues(stripTaskManifest(expected), actual, 'task');
}

function configurationRevisionManifest(
  revision: ConfigurationRevision
): SmokeConfigurationRevisionManifest {
  return {
    revisionId: revision.id,
    version: revision.version,
    prompt: revision.prompt,
    skills: revision.skills.map(skill => ({ name: skill.name, text: skill.text })),
    workflow: {
      decompositionStrategy: revision.workflow.decompositionStrategy,
      consumerChangePolicy: revision.workflow.consumerChangePolicy,
      documentRoles: [...revision.workflow.documentRoles],
      taskMachineVersion: revision.workflow.taskMachine.version,
      unitMachineVersion: revision.workflow.unitMachine.version,
    },
  };
}

export async function captureConfigurationManifest(
  client: SmokeClient,
  options: {
    configurationId: string;
    revisionIds: string[];
    workspaceKey: SmokeWorkspaceKey;
    label: string;
  }
): Promise<SmokeConfigurationManifest> {
  const revisions: ConfigurationRevision[] = [];
  for (const revisionId of options.revisionIds) {
    const response = await client.request<ConfigurationRevision>(
      `/api/kfactory/configurations/${options.configurationId}/revisions/${revisionId}`
    );
    assertSmoke(
      response.body.configurationId === options.configurationId,
      'Configuration revision belongs to another configuration'
    );
    revisions.push(response.body);
  }
  revisions.sort((left, right) => left.version - right.version);
  const current = revisions.at(-1);
  assertSmoke(current !== undefined, 'Configuration has no revisions');
  const historical = revisions.slice(0, -1).map(configurationRevisionManifest);
  return {
    id: options.configurationId,
    label: options.label,
    workspaceKey: options.workspaceKey,
    version: current.version,
    currentRevisionId: current.id,
    current: configurationRevisionManifest(current),
    historical,
  };
}

export async function compareConfigurationManifest(
  client: SmokeClient,
  expected: SmokeConfigurationManifest
): Promise<string[]> {
  const mismatches: string[] = [];
  const list = await client.request<{ configurations: ConfigurationSummary[] }>(
    '/api/kfactory/configurations'
  );
  const summary = list.body.configurations.find(item => item.id === expected.id);
  if (!summary) return ['configuration.missing'];
  if (summary.version !== expected.version) mismatches.push('configuration.version');
  if (summary.currentRevisionId !== expected.currentRevisionId) {
    mismatches.push('configuration.currentRevisionId');
  }
  const revisionIds = [
    ...expected.historical.map(item => item.revisionId),
    expected.currentRevisionId,
  ];
  for (const revisionId of revisionIds) {
    const response = await client.request<ConfigurationRevision>(
      `/api/kfactory/configurations/${expected.id}/revisions/${revisionId}`
    );
    const actual = configurationRevisionManifest(response.body);
    const expectedRevision =
      revisionId === expected.currentRevisionId
        ? expected.current
        : expected.historical.find(item => item.revisionId === revisionId);
    if (!expectedRevision) {
      mismatches.push(`revision.${revisionId}.missingExpected`);
      continue;
    }
    mismatches.push(
      ...diffSmokeValues(expectedRevision, actual, `revision.${response.body.version}`)
    );
  }
  return mismatches;
}
