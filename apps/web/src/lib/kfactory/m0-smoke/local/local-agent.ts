import { assertSmoke, assertSmokeEqual } from '../runner';
import { prdDrivenWorkflow, quickFixWorkflow } from '../../workflows.fixture';
import type {
  ConfigurationRevision,
  ConfigurationSummary,
  ConsumersResult,
  ConsumptionSummary,
  DiscoveryRead,
  DocumentRead,
  DocumentSummary,
  HandoffRead,
  HandoffSummary,
  JournalEntry,
  JournalPage,
  MessageRead,
  MessageSummary,
  PublicationSummary,
  TaskRead,
  TaskSummary,
  TaskTransitionsRead,
} from '../api-types';
import { assertNoDispatchFields } from '../flow-helpers';
import type { SmokeClient } from '../client';
import { personalScope, type LocalFlowContext } from './local-context';
import { localKey, orgScope, recordCaseCheckpoint, smokeClientFor } from './local-helpers';
import {
  assertAgentScopeHeaders,
  assertFreshHome,
  assertSessionCompleted,
  hasRequest,
  isPreviewRequest,
  isWriteRequest,
  runKiloAgentSession,
  type AgentScope,
  type AgentSessionResult,
} from './local-agent-session';

type AgentConfigRef = { id: string; revisionId: string; version: number };

export type AgentTaskSnapshot = {
  taskId: string;
  taskVersion: number;
  currentRevisionId: string;
  configurationId: string;
  configurationRevisionId: string;
  configVersion: number;
  configCurrentRevisionId: string;
  unitDescriptions: Record<string, string>;
  documents: Record<string, { version: number; currentRevisionId: string }>;
  publicationIds: string[];
  handoffIds: Record<string, string>;
  messageIds: string[];
  messageBodies: Record<string, string>;
  journalEntries: number;
  downloads: Record<string, string>;
};

export type AgentScopeState = {
  scope: AgentScope;
  orgId: string | null;
  quickConfig: AgentConfigRef;
  featureConfig: AgentConfigRef;
  taskIdsBefore: string[];
  aClarify?: AgentSessionResult;
  aCreate?: AgentSessionResult;
  aTaskId?: string;
  bSession?: AgentSessionResult;
  bSession2?: AgentSessionResult;
  bTaskId?: string;
  cConfigPinnedRevisionId?: string;
  cConfigCurrentRevisionId?: string;
  bDocuments?: {
    prdDocId: string;
    contractDocId: string;
    jsonDocId: string;
    validationDocId: string;
  };
  c1?: AgentSessionResult;
  cQuestionId?: string;
  cReplyId?: string;
  messageIdsBeforeC1?: string[];
  messageIdsBeforeC2?: string[];
  c2?: AgentSessionResult;
  cUpdateMessageId?: string;
  snapshot?: AgentTaskSnapshot;
  postRestartSnapshot?: AgentTaskSnapshot;
  c3?: AgentSessionResult;
  c3QuestionId?: string;
  sessionIds: string[];
};

export type LocalAgentState = {
  skillLoad?: AgentSessionResult;
  scopes: Record<AgentScope, AgentScopeState>;
};

function clientFor(ctx: LocalFlowContext, scope: AgentScope, label: string): SmokeClient {
  const smokeScope = scope === 'personal' ? personalScope : orgScope(ctx, 'x');
  return smokeClientFor(ctx, ctx.tokens.a.token, smokeScope, `agent-${label}`);
}

function orgIdFor(ctx: LocalFlowContext, scope: AgentScope): string | null {
  return scope === 'personal' ? null : ctx.identities.identities.organizations.x.id;
}

async function createAgentConfiguration(
  ctx: LocalFlowContext,
  scope: AgentScope,
  workflow: unknown,
  label: string
): Promise<AgentConfigRef> {
  const client = clientFor(ctx, scope, `config-${label}`);
  const created = await client.request<ConfigurationSummary>('/api/kfactory/configurations', {
    method: 'POST',
    idempotencyKey: localKey(`agent-config-${label}-${scope}`),
    body: { workflow },
    expectedStatus: 201,
  });
  return {
    id: created.body.id,
    revisionId: created.body.currentRevisionId,
    version: created.body.version,
  };
}

export async function prepareAgentConfigs(ctx: LocalFlowContext): Promise<LocalAgentState> {
  const scopes = {} as Record<AgentScope, AgentScopeState>;
  for (const scope of ['personal', 'x'] as const) {
    const quickConfig = await createAgentConfiguration(ctx, scope, quickFixWorkflow, 'quick');
    const featureConfig = await createAgentConfiguration(ctx, scope, prdDrivenWorkflow, 'feature');
    const client = clientFor(ctx, scope, 'initial');
    const tasks = await client.request<{ tasks: TaskSummary[] }>('/api/kfactory/tasks');
    scopes[scope] = {
      scope,
      orgId: orgIdFor(ctx, scope),
      quickConfig,
      featureConfig,
      taskIdsBefore: tasks.body.tasks.map(item => item.id),
      sessionIds: [],
    };
  }
  return { scopes };
}

async function listTaskIds(ctx: LocalFlowContext, scope: AgentScope): Promise<string[]> {
  const client = clientFor(ctx, scope, 'task-list');
  const tasks = await client.request<{ tasks: TaskSummary[] }>('/api/kfactory/tasks');
  return tasks.body.tasks.map(item => item.id);
}

async function listConfigurationIds(ctx: LocalFlowContext, scope: AgentScope): Promise<string[]> {
  const client = clientFor(ctx, scope, 'config-list');
  const configurations = await client.request<{ configurations: ConfigurationSummary[] }>(
    '/api/kfactory/configurations'
  );
  return configurations.body.configurations.map(item => item.id);
}

function findNewTaskIds(before: string[], after: string[]): string[] {
  const known = new Set(before);
  return after.filter(id => !known.has(id));
}

async function findNewTaskIdByPrompt(
  ctx: LocalFlowContext,
  scope: AgentScope,
  before: string[],
  after: string[],
  pattern: RegExp,
  exclude: Array<string | undefined>,
  label: string
): Promise<string> {
  const excluded = new Set(exclude.filter((id): id is string => typeof id === 'string'));
  const candidates = findNewTaskIds(before, after).filter(id => !excluded.has(id));
  const matches: string[] = [];
  for (const candidate of candidates) {
    const task = await getTask(ctx, scope, candidate);
    if (pattern.test(task.prompt)) matches.push(candidate);
  }
  assertSmokeEqual(matches.length, 1, `${label}: expected exactly one matching new task`);
  return matches[0] ?? '';
}

function scenarioPromptContext(config: AgentConfigRef): string {
  return `Use configuration ${config.id} at revision ${config.revisionId}.`;
}

const SCENARIO_A_CLARIFY_PROMPT = (config: AgentConfigRef): string =>
  [
    `Task context: ${scenarioPromptContext(config)} This is a quick-fix single_unit configuration.`,
    'The owner wants to plan a one-line README typo fix.',
    'This is a clarification-only turn. Ask concise clarifying questions needed before anything is created.',
    'Do NOT call any KFactory write endpoint: no POST, PATCH, PUT or DELETE to /api/kfactory. Do not create or update a task, configuration, document, message, checklist, assertion, handoff or profile publication. You may use read requests if needed.',
    'Reply with your clarifying questions and do not create anything.',
  ].join('\n');

const SCENARIO_A_CONFIRM_PROMPT = (config: AgentConfigRef): string =>
  [
    `Task context: ${scenarioPromptContext(config)} This is a quick-fix single_unit configuration.`,
    'The owner answered your clarification: fix exactly one documented one-line typo in README.md; there is no behavior change and no planning document is needed. Use the existing quick-fix configuration.',
    'The owner explicitly confirms creation now. Create one task pinned to configuration ' +
      `${config.id} at revision ${config.revisionId} with prompt "Fix one-line README typo" and exactly one unit whose id is "typo-fix".`,
    'Do not create a PRD, milestones, additional units, documents, messages, assertions or handoffs.',
    'Then preview and apply exactly one edit to the task that clarifies the typo-fix unit description while keeping the same single unit and no milestones or documents. Preview first, then apply the edit after the preview.',
    'Finish by reporting the task ID, task version, current revision ID and the applied change. Do not perform any delivery or execution work.',
  ].join('\n');

const SCENARIO_B_PLAN_PROMPT = (config: AgentConfigRef): string =>
  [
    `Task context: ${scenarioPromptContext(config)} This prd-driven configuration uses milestone_groups, consumerChangePolicy revalidate and document roles prd, contract and validation-note.`,
    'The owner explicitly confirms proceeding now without further clarification and authorizes the planning writes below in this session.',
    'Plan a notification preferences feature with email and in-app notifications:',
    '1. Create one task pinned to configuration ' +
      `${config.id} at revision ${config.revisionId} with prompt "Notification preferences with email and in-app channels".`,
    '2. Create two milestones with ids "foundation" and "rollout". Foundation must be detailed: outline false, a concrete plan and concrete exitCriteria. Rollout must stay outline-only: outline true with no plan and no exitCriteria.',
    '3. Create four units with ids "A", "B", "C" and "D": A defines the notification preferences API contract; B implements the backend; C implements the frontend; D performs integration verification. Add explicit work_item_state conditions: B waits for A done, C waits for A done, and D joins both B done and C done. Give every unit at least one checklist item. Keep stable unit ids.',
    '4. Create the initial documents: Markdown PRD at prd.md with role prd and mediaType text/markdown; YAML contract at contracts/notifications-api.yaml with role contract and mediaType application/yaml; JSON defaults at config/notification-defaults.json with mediaType application/json; Markdown validation document at validation/integration.md with role validation-note, unitId D and mediaType text/markdown. Content must describe email and in-app notification preferences.',
    'Do not publish artifacts or handoffs, revise documents, change configuration defaults or repin in this turn. Keep the task pinned to the original configuration revision. Never claim execution, deployment or delivery.',
    'At the end report the task ID, task version, document IDs and current revision IDs, and the milestones/units created.',
  ].join('\n');

const SCENARIO_B_FINISH_PROMPT = (config: AgentConfigRef, taskId: string): string =>
  [
    `Continuation of the structured notification preferences plan. The intended task ID is ${taskId} in this active workspace; the planning configuration is ${config.id} at revision ${config.revisionId}.`,
    'A previous planning session created the task, milestones and initial documents. This fresh session has no transcript and must recover current state from the API. The owner explicitly confirms proceeding with the remaining writes in this session.',
    '1. Read the task and its documents. Publish the contract document current revision as an artifact from producer unit A, explicitly accept that publication, and record consumption pins for consumer units B and C.',
    '2. Revise the Markdown PRD with a new immutable revision that records accepted decisions and an unresolved rollout question. Revise the validation document once with updated verification notes. Revise the contract document with a new immutable revision that adds schemaVersion and optional quietHours. Publish that newer contract revision as a second artifact and explicitly accept it. While B and C are still pinned to the earlier publication, acknowledge each affected consumer against the newer publication (POST consumption acknowledge with the newer publication id and the consumer pin version), then update B and C consumption pins to the newer accepted publication. Acknowledgments against an already-current pin return already_current and create no receipt. Keep all earlier document revisions readable.',
    "3. Publish handoffs: an intermediate handoff for each of A, B and C, and a final handoff for D. Include the contract publication ids in A's handoff outputs.",
    '4. Change configuration defaults: PATCH configuration ' +
      `${config.id} with expectedVersion 1 to a new prompt and one skill describing notification preference planning defaults. Then explicitly repin task ${taskId} to the new configuration revision: preview the repin first, then apply the PATCH task edit with the new configurationRevisionId. Preserve stable unit ids and history.`,
    'Do not fire unit transitions or create manual assertions. Never claim execution, deployment or delivery. At the end report the pinned and current configuration revisions, publication IDs and acceptance/consumption receipts, revised document IDs and revision IDs, handoff IDs and task versions.',
  ].join('\n');

const SCENARIO_C_RECOVERY_PROMPT = (
  ctx: LocalFlowContext,
  scope: AgentScope,
  taskId: string
): string => {
  const scopeInfo =
    scope === 'personal' ? 'Personal workspace' : `organization X (${orgIdFor(ctx, scope)})`;
  return [
    'Fresh-session recovery. This is a brand-new agent process with no previous conversation transcript and no prior plan or responses.',
    `The intended workspace is ${scopeInfo}. The intended task ID is ${taskId}.`,
    'Recover the correct task by reading persisted KFactory API state. Read the task, its revision index, live transitions readiness, documents, messages, context links and handoff discovery.',
    "Read both the task's pinned configuration revision and the configuration's current revision through their exact configuration revision routes, compare them and report the difference.",
    'Discover persisted handoffs and contract outputs through discovery and exact revision reads.',
    'Explain the persisted task state, pinned and current configuration revisions, blockers/waiting reasons, accepted contract state and open questions.',
    'Ask ONE targeted question about rollout readiness or the next decision: create a question message with POST /api/kfactory/tasks/{taskId}/messages using kind "question", linking the most relevant exact documentRevisionId and source/target unit IDs where useful.',
    'This recovery turn is otherwise read-only: do not edit the task, documents, configuration, handoffs, assertions, transitions or pins and do not repin anything.',
    'Finish with a concise explanation of persisted state and blockers, the revisions compared, discovered handoffs/contracts and your question.',
  ].join('\n');
};

const SCENARIO_C_REPLY_EDIT_PROMPT = (
  ctx: LocalFlowContext,
  scope: AgentScope,
  taskId: string
): string => {
  const scopeInfo =
    scope === 'personal' ? 'Personal workspace' : `organization X (${orgIdFor(ctx, scope)})`;
  return [
    'Fresh-session recovery with a reply. This is a brand-new agent process with no previous conversation transcript.',
    `The intended workspace is ${scopeInfo}. The intended task ID is ${taskId}.`,
    'Recover the task and read its open question thread and the new reply from the persisted messages API. List messages, then fetch the exact question and reply messages by their IDs (GET /api/kfactory/tasks/{taskId}/messages/{messageId}) before editing.',
    "Apply exactly one task edit: update unit D's description to record the confirmed integration verification decision from the reply (use POST task preview first, then PATCH the task with expectedVersion and stable ids).",
    'Then post one task-wide update message (kind "update") summarizing the applied change and the decision.',
    'Do not ask another question. Do not change configuration, documents, handoffs, assertions or transitions. Report what you read, the applied task version and the update message ID.',
  ].join('\n');
};

const SCENARIO_C_RESTART_PROMPT = (
  ctx: LocalFlowContext,
  scope: AgentScope,
  taskId: string
): string => {
  const scopeInfo =
    scope === 'personal' ? 'Personal workspace' : `organization X (${orgIdFor(ctx, scope)})`;
  return [
    'Fresh-session recovery after a local application restart. This is a brand-new agent process with no previous conversation transcript.',
    `The intended workspace is ${scopeInfo}. The intended task ID is ${taskId}.`,
    'Recover the task by ID from persisted API state. Read the task, its revision index, transitions readiness, documents, messages and replies, and handoff discovery.',
    "Read both the task's pinned configuration revision and the configuration's current revision through their exact revision routes and report them.",
    'Verify and explain the persisted state and blockers after the restart, including handoffs and contract outputs discovered from persisted state.',
    'Ask ONE targeted question about rollout readiness or the next decision by creating a question message with an exact linked documentRevisionId.',
    'Do not make any other writes and do not edit tasks, documents, configuration, handoffs, assertions, transitions or pins.',
  ].join('\n');
};

async function getTask(
  ctx: LocalFlowContext,
  scope: AgentScope,
  taskId: string
): Promise<TaskRead> {
  const response = await clientFor(ctx, scope, 'task-read').request<TaskRead>(
    `/api/kfactory/tasks/${taskId}`
  );
  return response.body;
}

async function getTransitions(
  ctx: LocalFlowContext,
  scope: AgentScope,
  taskId: string
): Promise<TaskTransitionsRead> {
  return (
    await clientFor(ctx, scope, 'transitions').request<TaskTransitionsRead>(
      `/api/kfactory/tasks/${taskId}/transitions`
    )
  ).body;
}

async function listDocuments(
  ctx: LocalFlowContext,
  scope: AgentScope,
  taskId: string
): Promise<DocumentSummary[]> {
  return (
    await clientFor(ctx, scope, 'docs').request<{ documents: DocumentSummary[] }>(
      `/api/kfactory/tasks/${taskId}/documents`
    )
  ).body.documents;
}

async function readDocument(
  ctx: LocalFlowContext,
  scope: AgentScope,
  taskId: string,
  documentId: string
): Promise<DocumentRead> {
  return (
    await clientFor(ctx, scope, 'doc-read').request<DocumentRead>(
      `/api/kfactory/tasks/${taskId}/documents/${documentId}`
    )
  ).body;
}

async function listPublications(
  ctx: LocalFlowContext,
  scope: AgentScope,
  taskId: string
): Promise<PublicationSummary[]> {
  return (
    await clientFor(ctx, scope, 'publications').request<{ artifacts: PublicationSummary[] }>(
      `/api/kfactory/tasks/${taskId}/artifacts`
    )
  ).body.artifacts;
}

async function listConsumptions(
  ctx: LocalFlowContext,
  scope: AgentScope,
  taskId: string,
  current: boolean
): Promise<ConsumptionSummary[]> {
  return (
    await clientFor(ctx, scope, 'consumptions').request<{
      consumptions: ConsumptionSummary[];
      nextCursor: string | null;
    }>(`/api/kfactory/tasks/${taskId}/consumptions`, { query: { current: String(current) } })
  ).body.consumptions;
}

async function listHandoffs(
  ctx: LocalFlowContext,
  scope: AgentScope,
  taskId: string
): Promise<HandoffSummary[]> {
  return (
    await clientFor(ctx, scope, 'handoffs').request<{ handoffs: HandoffSummary[] }>(
      `/api/kfactory/tasks/${taskId}/handoffs`
    )
  ).body.handoffs;
}

async function readHandoff(
  ctx: LocalFlowContext,
  scope: AgentScope,
  taskId: string,
  handoffId: string
): Promise<HandoffRead> {
  return (
    await clientFor(ctx, scope, 'handoff-read').request<HandoffRead>(
      `/api/kfactory/tasks/${taskId}/handoffs/${handoffId}`
    )
  ).body;
}

async function listMessages(
  ctx: LocalFlowContext,
  scope: AgentScope,
  taskId: string,
  query?: Record<string, string>
): Promise<MessageSummary[]> {
  return (
    await clientFor(ctx, scope, 'messages').request<{ messages: MessageSummary[] }>(
      `/api/kfactory/tasks/${taskId}/messages`,
      { query: { limit: '100', ...(query ?? {}) } }
    )
  ).body.messages;
}

async function readMessage(
  ctx: LocalFlowContext,
  scope: AgentScope,
  taskId: string,
  messageId: string
): Promise<MessageRead> {
  return (
    await clientFor(ctx, scope, 'message-read').request<MessageRead>(
      `/api/kfactory/tasks/${taskId}/messages/${messageId}`
    )
  ).body;
}

async function readJournalEntries(
  ctx: LocalFlowContext,
  scope: AgentScope,
  taskId: string
): Promise<JournalEntry[]> {
  const entries: JournalEntry[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 50; page += 1) {
    const query: Record<string, string> = { limit: '100' };
    if (cursor) query.cursor = cursor;
    const response = await clientFor(ctx, scope, 'journal').request<JournalPage>(
      `/api/kfactory/tasks/${taskId}/journal`,
      { query }
    );
    entries.push(...response.body.entries);
    const nextCursor: string | null = response.body.nextCursor ?? null;
    if (!nextCursor) break;
    cursor = nextCursor;
  }
  return entries;
}

async function readConfigSummary(
  ctx: LocalFlowContext,
  scope: AgentScope,
  configurationId: string
): Promise<ConfigurationSummary> {
  return (
    await clientFor(ctx, scope, 'config-summary').request<ConfigurationSummary>(
      `/api/kfactory/configurations/${configurationId}`
    )
  ).body;
}

async function readConfigRevision(
  ctx: LocalFlowContext,
  scope: AgentScope,
  configurationId: string,
  revisionId: string
): Promise<ConfigurationRevision> {
  return (
    await clientFor(ctx, scope, 'config-revision').request<ConfigurationRevision>(
      `/api/kfactory/configurations/${configurationId}/revisions/${revisionId}`
    )
  ).body;
}

async function downloadDocumentText(
  ctx: LocalFlowContext,
  scope: AgentScope,
  taskId: string,
  documentId: string,
  revisionId: string
): Promise<string> {
  const response = await ctx.identities.kfactoryRequest(ctx.tokens.a.token, {
    path: `/api/kfactory/tasks/${taskId}/documents/${documentId}/revisions/${revisionId}/download`,
    organizationId: orgIdFor(ctx, scope),
  });
  assertSmokeEqual(response.status, 200, `download failed for document ${documentId}`);
  return response.text;
}

async function captureTaskSnapshot(
  ctx: LocalFlowContext,
  scope: AgentScope,
  taskId: string
): Promise<AgentTaskSnapshot> {
  const task = await getTask(ctx, scope, taskId);
  const config = await readConfigSummary(ctx, scope, task.configurationId);
  const documents = await listDocuments(ctx, scope, taskId);
  const docMap: AgentTaskSnapshot['documents'] = {};
  const downloads: Record<string, string> = {};
  for (const document of documents) {
    docMap[document.id] = {
      version: document.version,
      currentRevisionId: document.currentRevision.id,
    };
    downloads[document.id] = await downloadDocumentText(
      ctx,
      scope,
      taskId,
      document.id,
      document.currentRevision.id
    );
  }
  const publications = await listPublications(ctx, scope, taskId);
  const handoffs = await listHandoffs(ctx, scope, taskId);
  const handoffMap: Record<string, string> = {};
  for (const handoff of handoffs) {
    handoffMap[handoff.producerUnitId] = handoff.id;
  }
  const messages = await listMessages(ctx, scope, taskId);
  const messageBodies: Record<string, string> = {};
  for (const message of messages) {
    messageBodies[message.id] = (await readMessage(ctx, scope, taskId, message.id)).body;
  }
  const journal = await readJournalEntries(ctx, scope, taskId);
  return {
    taskId,
    taskVersion: task.version,
    currentRevisionId: task.currentRevisionId,
    configurationId: task.configurationId,
    configurationRevisionId: task.configurationRevisionId,
    configVersion: config.version,
    configCurrentRevisionId: config.currentRevisionId,
    unitDescriptions: Object.fromEntries(task.units.map(unit => [unit.id, unit.description])),
    documents: docMap,
    publicationIds: publications.map(item => item.id).sort(),
    handoffIds: handoffMap,
    messageIds: messages.map(item => item.id).sort(),
    messageBodies,
    journalEntries: journal.length,
    downloads,
  };
}

function assertSnapshotsEqual(
  before: AgentTaskSnapshot,
  after: AgentTaskSnapshot,
  label: string
): void {
  assertSmokeEqual(after.taskVersion, before.taskVersion, `${label}: task version changed`);
  assertSmokeEqual(
    after.currentRevisionId,
    before.currentRevisionId,
    `${label}: current revision changed`
  );
  assertSmokeEqual(
    after.configurationRevisionId,
    before.configurationRevisionId,
    `${label}: configuration pin changed`
  );
  assertSmokeEqual(after.configVersion, before.configVersion, `${label}: config version changed`);
  assertSmokeEqual(
    after.configCurrentRevisionId,
    before.configCurrentRevisionId,
    `${label}: config current revision changed`
  );
  assertSmokeEqual(
    JSON.stringify(after.unitDescriptions),
    JSON.stringify(before.unitDescriptions),
    `${label}: unit descriptions changed`
  );
  assertSmokeEqual(
    JSON.stringify(after.documents),
    JSON.stringify(before.documents),
    `${label}: document revisions changed`
  );
  assertSmokeEqual(
    after.publicationIds.join(','),
    before.publicationIds.join(','),
    `${label}: publications changed`
  );
  assertSmokeEqual(
    JSON.stringify(after.handoffIds),
    JSON.stringify(before.handoffIds),
    `${label}: handoffs changed`
  );
  assertSmokeEqual(
    after.messageIds.join(','),
    before.messageIds.join(','),
    `${label}: messages changed`
  );
  assertSmokeEqual(after.journalEntries, before.journalEntries, `${label}: journal size changed`);
  for (const [documentId, content] of Object.entries(before.downloads)) {
    assertSmokeEqual(after.downloads[documentId], content, `${label}: downloaded bytes changed`);
  }
}

function assertExplanation(output: string, label: string): void {
  assertSmoke(output.trim().length > 80, `${label}: explanation is too short`);
  const keywords = [
    'state',
    'version',
    'revision',
    'wait',
    'block',
    'question',
    'depend',
    'join',
    'drift',
    'pinned',
    'config',
  ];
  const matched = keywords.filter(keyword => output.toLowerCase().includes(keyword));
  assertSmoke(matched.length >= 3, `${label}: explanation missing persisted state terms`);
}

export async function runLocalAgentInitialFlow(
  ctx: LocalFlowContext,
  state: LocalAgentState,
  scopes: AgentScope[] = ['personal', 'x']
): Promise<void> {
  const { runner } = ctx;

  await runner.runIndependentCase(
    {
      id: 'agent.skill.load',
      area: 'agent',
      title:
        'Load the installed published kfactory-planning@2 skill in an isolated local CLI workspace',
      expected:
        'a real local Kilo CLI session in a workspace containing only the published skill reports the skill name and version without calling the API',
    },
    async () => {
      const session = await runKiloAgentSession(ctx, {
        name: 'skill-load',
        scope: 'personal',
        identityKey: 'a',
        prompt:
          'Skill loading check: load the kfactory-planning skill using your skill tool and report its exact skill name and version plus the workspace scope and organization-header rules. Do not call the KFactory API and do not write any files.',
      });
      state.skillLoad = session;
      assertSessionCompleted(session, 'skill load session');
      assertFreshHome(session, 'skill load session');
      assertSmoke(
        /kfactory-planning/i.test(session.output) &&
          /(^|[^0-9])2([^0-9]|$)|@2/i.test(session.output),
        'skill load session did not report kfactory-planning version 2'
      );
      assertSmokeEqual(
        session.requests.length,
        0,
        'skill load session unexpectedly called the API'
      );
      return {
        value: undefined,
        actual: `real CLI session loaded kfactory-planning@2 in isolated skill-only workspace; session=${session.sessionId ?? 'unknown'}`,
        details: { log: session.logPath, sessionDurationMs: session.durationMs },
      };
    }
  );
  await recordCaseCheckpoint(ctx, 'agent.skill.load', '01-skill-load');

  for (const scope of scopes) {
    const scopeState = state.scopes[scope];
    const orgId = orgIdFor(ctx, scope);
    const scopeLabel = scope === 'personal' ? 'Personal' : 'organization X';

    const clarifySession = await runKiloAgentSession(ctx, {
      name: `scenario-a-clarify-${scope}`,
      scope,
      identityKey: 'a',
      prompt: SCENARIO_A_CLARIFY_PROMPT(scopeState.quickConfig),
    });
    scopeState.aClarify = clarifySession;
    if (clarifySession.sessionId) scopeState.sessionIds.push(clarifySession.sessionId);
    await runner.runIndependentCase(
      {
        id: `agent.${scope}.scenario-a.clarify`,
        area: 'agent',
        title: `Scenario A (${scopeLabel}): ask clarifying questions without KFactory writes`,
        expected:
          'the real local agent asks a relevant README typo clarification, makes no write requests, leaves tasks/configurations unchanged and keeps its workspace skill-only',
      },
      async () => {
        assertSessionCompleted(clarifySession, 'scenario A clarify');
        assertFreshHome(clarifySession, 'scenario A clarify');
        assertAgentScopeHeaders(clarifySession, orgId, 'scenario A clarify');
        assertSmoke(
          !hasRequest(clarifySession, request => isWriteRequest(request)),
          'scenario A clarify made a write request'
        );
        assertSmoke(
          /readme|typo/i.test(clarifySession.output) && clarifySession.output.includes('?'),
          'scenario A clarify did not ask a relevant clarifying question'
        );
        const tasksAfter = await listTaskIds(ctx, scope);
        assertSmokeEqual(
          tasksAfter.join(','),
          scopeState.taskIdsBefore.join(','),
          'scenario A clarify created or changed tasks'
        );
        const configIds = await listConfigurationIds(ctx, scope);
        assertSmoke(
          configIds.includes(scopeState.quickConfig.id) &&
            configIds.includes(scopeState.featureConfig.id),
          'scenario A clarify changed configurations'
        );
        return {
          value: undefined,
          actual: `real CLI clarification asked questions; 0 write requests; tasks/configurations unchanged; requests=${clarifySession.requests.length}`,
          details: {
            log: clarifySession.logPath,
            requests: clarifySession.requests.map(item => `${item.method} ${item.path}`),
          },
        };
      }
    );
    if (scope === 'personal') {
      await recordCaseCheckpoint(
        ctx,
        `agent.${scope}.scenario-a.clarify`,
        '02-clarification-no-writes'
      );
    }

    const createSession = await runKiloAgentSession(ctx, {
      name: `scenario-a-create-edit-${scope}`,
      scope,
      identityKey: 'a',
      prompt: SCENARIO_A_CONFIRM_PROMPT(scopeState.quickConfig),
    });
    scopeState.aCreate = createSession;
    if (createSession.sessionId) scopeState.sessionIds.push(createSession.sessionId);
    await runner.runIndependentCase(
      {
        id: `agent.${scope}.scenario-a.create-edit`,
        area: 'agent',
        title: `Scenario A (${scopeLabel}): confirmed single-unit task creation, preview/apply edit and readback`,
        expected:
          'the real agent creates one quick-fix task without PRD or milestones, previews and applies one edit, and independent API readback confirms persisted history and attribution',
      },
      async () => {
        assertSessionCompleted(createSession, 'scenario A create/edit');
        assertFreshHome(createSession, 'scenario A create/edit');
        assertAgentScopeHeaders(createSession, orgId, 'scenario A create/edit');
        const tasksAfter = await listTaskIds(ctx, scope);
        const taskId = await findNewTaskIdByPrompt(
          ctx,
          scope,
          scopeState.taskIdsBefore,
          tasksAfter,
          /readme|typo/i,
          [],
          'scenario A'
        );
        scopeState.aTaskId = taskId;
        const task = await getTask(ctx, scope, taskId);
        assertNoDispatchFields(task, 'agent scenario A task');
        assertSmoke(/readme|typo/i.test(task.prompt), 'scenario A task prompt is unrelated');
        assertSmokeEqual(
          task.configurationId,
          scopeState.quickConfig.id,
          'scenario A task used wrong configuration'
        );
        assertSmokeEqual(
          task.configurationRevisionId,
          scopeState.quickConfig.revisionId,
          'scenario A task used wrong configuration revision'
        );
        assertSmokeEqual(task.milestones.length, 0, 'scenario A created milestones');
        assertSmokeEqual(task.units.length, 1, 'scenario A did not keep one unit');
        assertSmokeEqual(task.units[0]?.id, 'typo-fix', 'scenario A unit ID mismatch');
        assertSmoke(
          /readme|typo/i.test(task.units[0]?.description ?? ''),
          'scenario A unit description is unrelated'
        );
        const documents = await listDocuments(ctx, scope, taskId);
        assertSmokeEqual(documents.length, 0, 'scenario A created PRD or documents');
        assertSmoke(task.version >= 2, 'scenario A task edit was not applied');
        assertSmoke(task.revisions.length >= 2, 'scenario A task revisions missing');
        const initialRevision = task.revisions.reduce((earliest, current) =>
          current.version < earliest.version ? current : earliest
        );
        const initialTask = (
          await clientFor(ctx, scope, 'a-initial-revision').request<TaskRead>(
            `/api/kfactory/tasks/${taskId}/revisions/${initialRevision.id}`
          )
        ).body;
        const initialDescription =
          initialTask.units.find(unit => unit.id === 'typo-fix')?.description ?? '';
        const finalDescription = task.units.find(unit => unit.id === 'typo-fix')?.description ?? '';
        assertSmoke(
          initialDescription !== finalDescription,
          'scenario A initial and edited unit descriptions are identical'
        );
        assertSmoke(
          hasRequest(
            createSession,
            request => isPreviewRequest(request) && request.path.includes('/tasks/')
          ),
          'scenario A did not preview the task edit'
        );
        assertSmoke(
          hasRequest(
            createSession,
            request =>
              request.method === 'PATCH' && request.path === `/api/kfactory/tasks/${taskId}`
          ),
          'scenario A did not apply the task edit with PATCH'
        );
        assertSmoke(
          !hasRequest(
            createSession,
            request => request.method === 'POST' && request.path === '/api/kfactory/configurations'
          ),
          'scenario A created an unexpected configuration'
        );
        assertSmoke(
          !hasRequest(
            createSession,
            request => request.method === 'POST' && request.path.includes('/documents')
          ),
          'scenario A created an unexpected document'
        );
        const journal = await readJournalEntries(ctx, scope, taskId);
        assertSmoke(
          journal.some(entry => entry.action === 'create_task'),
          'scenario A journal lacks create_task'
        );
        assertSmoke(
          journal.some(entry => entry.action === 'revise_task'),
          'scenario A journal lacks revise_task'
        );
        assertSmoke(
          journal.every(
            entry =>
              entry.actor.kind === 'user' && entry.actor.userId === ctx.identities.identities.a.id
          ),
          'scenario A journal attribution does not match the acting owner'
        );
        return {
          value: undefined,
          actual: `one-unit task ${taskId} v${task.version} created without milestones/documents; preview+PATCH applied; history preserved; journal attributed`,
          details: {
            log: createSession.logPath,
            taskVersion: task.version,
            revisions: task.revisions.length,
            requests: createSession.requests.map(item => `${item.method} ${item.path}`),
          },
        };
      }
    );
    if (scope === 'personal') {
      await recordCaseCheckpoint(
        ctx,
        `agent.${scope}.scenario-a.create-edit`,
        '03-quick-task-edit'
      );
    }

    const bSession = await runKiloAgentSession(ctx, {
      name: `scenario-b-structured-${scope}`,
      scope,
      identityKey: 'a',
      prompt: SCENARIO_B_PLAN_PROMPT(scopeState.featureConfig),
      timeoutMs: 420_000,
    });
    scopeState.bSession = bSession;
    if (bSession.sessionId) scopeState.sessionIds.push(bSession.sessionId);
    if (scope === 'personal') {
      await ctx.checkpoint?.('04-structured-feature-planning');
    } else {
      await ctx.checkpoint?.('11-org-scoped-agent');
    }
    const taskIdsAfterB = await listTaskIds(ctx, scope);
    let bTaskLookupError: string | null = null;
    try {
      scopeState.bTaskId = await findNewTaskIdByPrompt(
        ctx,
        scope,
        scopeState.taskIdsBefore,
        taskIdsAfterB,
        /notification|email|in-app/i,
        [scopeState.aTaskId],
        'scenario B'
      );
    } catch (error) {
      scopeState.bTaskId = undefined;
      bTaskLookupError = error instanceof Error ? error.message : String(error);
    }
    if (scopeState.bTaskId) {
      const bSession2 = await runKiloAgentSession(ctx, {
        name: `scenario-b-documents-repin-${scope}`,
        scope,
        identityKey: 'a',
        prompt: SCENARIO_B_FINISH_PROMPT(scopeState.featureConfig, scopeState.bTaskId),
        timeoutMs: 600_000,
      });
      scopeState.bSession2 = bSession2;
      if (bSession2.sessionId) scopeState.sessionIds.push(bSession2.sessionId);
    }

    await runner.runIndependentCase(
      {
        id: `agent.${scope}.scenario-b.structure`,
        area: 'agent',
        title: `Scenario B (${scopeLabel}): structured notification feature plan with milestones, dependencies, checklists and waiting reasons`,
        expected:
          'real agent creates detailed Foundation and outline-only Rollout milestones, units A-D with B/C waiting on A and D joining B/C, checklists and server-reported waiting reasons',
      },
      async () => {
        assertSessionCompleted(bSession, 'scenario B');
        assertFreshHome(bSession, 'scenario B');
        assertAgentScopeHeaders(bSession, orgId, 'scenario B');
        assertSmoke(
          scopeState.bTaskId !== undefined,
          bTaskLookupError ?? 'scenario B did not create exactly one task'
        );
        const taskId = scopeState.bTaskId ?? '';
        const task = await getTask(ctx, scope, taskId);
        assertNoDispatchFields(task, 'agent scenario B task');
        assertSmoke(
          /notification|email|in-app/i.test(task.prompt),
          'scenario B task prompt is unrelated'
        );
        const foundation = task.milestones.find(milestone => milestone.id === 'foundation');
        const rollout = task.milestones.find(milestone => milestone.id === 'rollout');
        assertSmoke(foundation !== undefined, 'scenario B lacks Foundation milestone');
        assertSmoke(rollout !== undefined, 'scenario B lacks Rollout milestone');
        assertSmokeEqual(foundation?.outline, false, 'Foundation milestone must be detailed');
        assertSmoke(
          !!foundation?.plan && foundation.plan.trim().length > 10,
          'Foundation milestone lacks detail plan'
        );
        assertSmoke(
          !!foundation?.exitCriteria && foundation.exitCriteria.trim().length > 10,
          'Foundation milestone lacks exit criteria'
        );
        assertSmokeEqual(rollout?.outline, true, 'Rollout milestone must remain outline-only');
        assertSmokeEqual(rollout?.plan, null, 'Rollout milestone outline gained a plan');
        assertSmokeEqual(
          rollout?.exitCriteria,
          null,
          'Rollout milestone outline gained exit criteria'
        );
        for (const unitId of ['A', 'B', 'C', 'D']) {
          const unit = task.units.find(item => item.id === unitId);
          assertSmoke(unit !== undefined, `scenario B lacks unit ${unitId}`);
          assertSmoke(
            (unit?.checklist.length ?? 0) >= 1,
            `scenario B unit ${unitId} lacks checklist items`
          );
        }
        const unitB = task.units.find(unit => unit.id === 'B');
        const unitC = task.units.find(unit => unit.id === 'C');
        const unitD = task.units.find(unit => unit.id === 'D');
        assertSmoke(
          unitB?.conditions.some(
            condition =>
              condition.condition === 'builtin:work_item_state' &&
              condition.workItemId === 'A' &&
              condition.state === 'done'
          ) === true,
          'unit B does not wait for unit A done'
        );
        assertSmoke(
          unitC?.conditions.some(
            condition =>
              condition.condition === 'builtin:work_item_state' &&
              condition.workItemId === 'A' &&
              condition.state === 'done'
          ) === true,
          'unit C does not wait for unit A done'
        );
        assertSmoke(
          unitD?.conditions.some(
            condition =>
              condition.condition === 'builtin:work_item_state' &&
              condition.workItemId === 'B' &&
              condition.state === 'done'
          ) === true &&
            unitD.conditions.some(
              condition =>
                condition.condition === 'builtin:work_item_state' &&
                condition.workItemId === 'C' &&
                condition.state === 'done'
            ) === true,
          'unit D is not a join of B and C'
        );
        assertSmoke(task.graph.roots.includes('A'), 'scenario B graph root A missing');
        assertSmoke(
          (task.graph.children.A ?? []).includes('B') &&
            (task.graph.children.A ?? []).includes('C'),
          'scenario B graph does not branch A to B and C'
        );
        assertSmoke(task.graph.joins.includes('D'), 'scenario B graph join D missing');
        const transitions = await getTransitions(ctx, scope, taskId);
        for (const [unitId, expectedPrereq] of [
          ['B', 'A'],
          ['C', 'A'],
        ] as const) {
          const unit = transitions.units.find(item => item.target.unitId === unitId);
          assertSmoke(
            unit?.dependencyWaitingReasons.some(item => item.workItemId === expectedPrereq) ===
              true,
            `unit ${unitId} does not report dependency waiting on ${expectedPrereq}`
          );
          assertSmoke(
            (unit?.waitingReasons.length ?? 0) >= 1,
            `unit ${unitId} does not report waiting reasons`
          );
        }
        const unitDTransition = transitions.units.find(item => item.target.unitId === 'D');
        assertSmoke(
          unitDTransition?.dependencyWaitingReasons.some(item => item.workItemId === 'B') ===
            true &&
            unitDTransition.dependencyWaitingReasons.some(item => item.workItemId === 'C') === true,
          'unit D waiting reasons do not include both B and C'
        );
        assertSmoke(
          (unitDTransition?.waitingReasons.length ?? 0) >= 1,
          'unit D does not report waiting reasons'
        );
        assertNoDispatchFields(transitions, 'agent scenario B transitions');
        return {
          value: undefined,
          actual: `task ${taskId} has detailed Foundation and outline Rollout, units A-D with branch/join dependencies, checklists and waiting reasons`,
          details: { log: bSession.logPath, taskVersion: task.version },
        };
      }
    );
    if (scope === 'personal') {
      await recordCaseCheckpoint(
        ctx,
        `agent.${scope}.scenario-b.structure`,
        '05-milestones-dependencies'
      );
    }

    await runner.runIndependentCase(
      {
        id: `agent.${scope}.scenario-b.documents-handoffs`,
        area: 'agent',
        title: `Scenario B (${scopeLabel}): documents, contract publication, consumptions, handoffs and revisions`,
        expected:
          'real agent creates Markdown PRD, YAML contract, JSON defaults and validation documents, revises them, publishes and accepts superseding contracts, pins B/C consumptions, and publishes handoffs',
      },
      async () => {
        assertSmoke(
          scopeState.bTaskId !== undefined,
          bTaskLookupError ?? 'scenario B task missing'
        );
        assertSmoke(scopeState.bSession2 !== undefined, 'scenario B continuation session missing');
        assertSessionCompleted(scopeState.bSession2, 'scenario B continuation');
        assertFreshHome(scopeState.bSession2, 'scenario B continuation');
        assertAgentScopeHeaders(scopeState.bSession2, orgId, 'scenario B continuation');
        const taskId = scopeState.bTaskId ?? '';
        const documents = await listDocuments(ctx, scope, taskId);
        const prd = documents.find(
          document =>
            document.currentRevision.role === 'prd' &&
            document.currentRevision.mediaType === 'text/markdown'
        );
        const contract = documents.find(
          document =>
            document.currentRevision.role === 'contract' &&
            document.currentRevision.mediaType === 'application/yaml'
        );
        const jsonDoc = documents.find(
          document => document.currentRevision.mediaType === 'application/json'
        );
        const validation = documents.find(
          document =>
            document.currentRevision.role === 'validation-note' &&
            document.currentRevision.mediaType === 'text/markdown'
        );
        assertSmoke(prd !== undefined, 'scenario B lacks Markdown PRD');
        assertSmoke(contract !== undefined, 'scenario B lacks YAML contract');
        assertSmoke(jsonDoc !== undefined, 'scenario B lacks JSON document');
        assertSmoke(validation !== undefined, 'scenario B lacks validation document');
        scopeState.bDocuments = {
          prdDocId: prd?.id ?? '',
          contractDocId: contract?.id ?? '',
          jsonDocId: jsonDoc?.id ?? '',
          validationDocId: validation?.id ?? '',
        };
        const prdRead = await readDocument(ctx, scope, taskId, prd?.id ?? '');
        const contractRead = await readDocument(ctx, scope, taskId, contract?.id ?? '');
        const jsonRead = await readDocument(ctx, scope, taskId, jsonDoc?.id ?? '');
        const validationRead = await readDocument(ctx, scope, taskId, validation?.id ?? '');
        assertSmoke(/notification|email|in-app/i.test(prdRead.content), 'PRD content is unrelated');
        assertSmoke(
          /contract|notification|email/i.test(contractRead.content),
          'contract content is unrelated'
        );
        assertSmoke(
          contractRead.content.includes(':') || contractRead.content.includes('\n'),
          'contract is not YAML-like'
        );
        let parsedJson: unknown = null;
        try {
          parsedJson = JSON.parse(jsonRead.content);
        } catch {
          parsedJson = null;
        }
        assertSmoke(parsedJson !== null, 'JSON document is not valid JSON');
        assertSmoke(
          /verification|integration|validation/i.test(validationRead.content),
          'validation document content is unrelated'
        );
        assertSmoke(prdRead.revisions.length >= 2, 'PRD was not revised');
        assertSmoke(contractRead.revisions.length >= 2, 'contract was not revised');
        assertSmoke(validationRead.revisions.length >= 2, 'validation document was not revised');
        const prdOldRevision = [...prdRead.revisions].sort((a, b) => a.version - b.version)[0];
        const prdOld = await clientFor(ctx, scope, 'prd-old').request<{ content: string }>(
          `/api/kfactory/tasks/${taskId}/documents/${prdRead.id}/revisions/${prdOldRevision?.id ?? ''}`
        );
        assertSmokeEqual(
          prdOld.body.content,
          await downloadDocumentText(ctx, scope, taskId, prdRead.id, prdOldRevision?.id ?? ''),
          'historical PRD revision readback differs from download'
        );
        assertSmoke(
          prdOld.body.content !== prdRead.content,
          'PRD old revision content was rewritten'
        );

        const publications = await listPublications(ctx, scope, taskId);
        const contractPublications = publications
          .filter(item => item.documentId === contractRead.id)
          .sort((a, b) => a.version - b.version);
        assertSmoke(
          contractPublications.length >= 2,
          'scenario B did not publish at least two contract publication revisions'
        );
        const latestPublication = contractPublications[contractPublications.length - 1];
        const earlierPublication = contractPublications[0];
        assertSmoke(
          latestPublication?.acceptance.accepted === true,
          'latest contract publication was not accepted'
        );
        assertSmokeEqual(
          latestPublication?.supersedesPublicationId,
          earlierPublication?.id,
          'newer contract publication does not supersede the earlier publication'
        );
        const currentConsumptions = await listConsumptions(ctx, scope, taskId, true);
        for (const consumerUnitId of ['B', 'C']) {
          const consumption = currentConsumptions.find(
            item => item.consumerUnitId === consumerUnitId
          );
          assertSmoke(
            consumption !== undefined,
            `missing current consumption for unit ${consumerUnitId}`
          );
          assertSmokeEqual(
            consumption?.publicationId,
            latestPublication?.id,
            `consumer ${consumerUnitId} is not pinned to the latest accepted publication`
          );
        }
        const consumersResult = (
          await clientFor(ctx, scope, 'consumers').request<ConsumersResult>(
            `/api/kfactory/tasks/${taskId}/artifacts/${latestPublication?.id ?? ''}/consumers`
          )
        ).body;
        for (const consumerUnitId of ['B', 'C']) {
          const consumer = consumersResult.consumers.find(
            item => item.consumerUnitId === consumerUnitId
          );
          assertSmoke(consumer !== undefined, `missing consumer drift entry for ${consumerUnitId}`);
          assertSmokeEqual(
            consumer?.relation,
            'current',
            `consumer ${consumerUnitId} is not current on the latest publication`
          );
        }
        const consumptionHistory = await listConsumptions(ctx, scope, taskId, false);
        assertSmoke(
          consumptionHistory.filter(item => item.consumerUnitId === 'B').length >= 2,
          'consumer B consumption history does not preserve superseded pins'
        );
        assertSmoke(
          consumptionHistory.filter(item => item.consumerUnitId === 'C').length >= 2,
          'consumer C consumption history does not preserve superseded pins'
        );
        const taskJournal = await readJournalEntries(ctx, scope, taskId);
        for (const consumerUnitId of ['B', 'C']) {
          const firstPin = consumptionHistory
            .filter(item => item.consumerUnitId === consumerUnitId)
            .sort((a, b) => a.version - b.version)[0];
          assertSmoke(firstPin !== undefined, `missing historical pin for ${consumerUnitId}`);
          assertSmoke(
            taskJournal.some(
              entry =>
                entry.action === 'acknowledge_consumption' &&
                entry.target === `artifact_consumption:${firstPin?.id}`
            ),
            `consumer ${consumerUnitId} acknowledgment journal entry missing`
          );
        }
        const handoffs = await listHandoffs(ctx, scope, taskId);
        for (const unitId of ['A', 'B', 'C', 'D']) {
          const unitHandoffs = handoffs.filter(item => item.producerUnitId === unitId);
          assertSmoke(unitHandoffs.length >= 1, `scenario B lacks handoff for unit ${unitId}`);
        }
        const finalHandoff = handoffs.find(
          item => item.producerUnitId === 'D' && item.currentRevision.kind === 'final'
        );
        assertSmoke(finalHandoff !== undefined, 'scenario B lacks final handoff for D');
        const aHandoff = handoffs.find(item => item.producerUnitId === 'A');
        assertSmoke(aHandoff !== undefined, 'scenario B lacks A handoff');
        const aHandoffRead = await readHandoff(ctx, scope, taskId, aHandoff?.id ?? '');
        assertSmoke(
          aHandoffRead.currentRevision.outputPublicationIds.some(id =>
            contractPublications.some(publication => publication.id === id)
          ),
          'A handoff does not include a contract publication output'
        );
        const handoffHistory = handoffs.filter(
          item => item.producerUnitId === 'B' || item.producerUnitId === 'C'
        );
        assertSmoke(
          handoffHistory.every(item => item.currentRevision.kind === 'intermediate'),
          'B/C handoff kind is not intermediate'
        );
        const discovery = (
          await clientFor(ctx, scope, 'discovery').request<DiscoveryRead>(
            `/api/kfactory/tasks/${taskId}/units/D/discovery`
          )
        ).body;
        assertSmokeEqual(
          discovery.dependencies
            .map(item => item.unitId)
            .sort()
            .join(','),
          'B,C',
          'D discovery dependencies mismatch'
        );
        assertSmoke(
          discovery.dependencies.every(item => item.handoff !== null),
          'D discovery does not surface prerequisite handoffs'
        );
        assertNoDispatchFields(discovery, 'agent scenario B discovery');
        return {
          value: undefined,
          actual: `PRD/contract/JSON/validation documents revised; ${contractPublications.length} contract publications accepted; B/C pinned to latest and acknowledged; A-D handoffs and D discovery verified`,
          details: {
            documents: documents.length,
            publications: contractPublications.length,
            handoffs: handoffs.length,
            consumptions: currentConsumptions.length,
          },
        };
      }
    );
    if (scope === 'personal') {
      await recordCaseCheckpoint(
        ctx,
        `agent.${scope}.scenario-b.documents-handoffs`,
        '06-documents-contract-handoffs'
      );
    }

    await runner.runIndependentCase(
      {
        id: `agent.${scope}.scenario-b.config-repin`,
        area: 'agent',
        title: `Scenario B (${scopeLabel}): change configuration defaults and explicitly repin the task`,
        expected:
          'real agent saves a new configuration revision with changed prompt/skill defaults, previews and applies an explicit task repin, and old task/config revisions remain preserved',
      },
      async () => {
        assertSmoke(
          scopeState.bTaskId !== undefined,
          bTaskLookupError ?? 'scenario B task missing'
        );
        assertSmoke(scopeState.bSession2 !== undefined, 'scenario B continuation session missing');
        assertSessionCompleted(scopeState.bSession2, 'scenario B continuation');
        assertAgentScopeHeaders(scopeState.bSession2, orgId, 'scenario B continuation');
        const taskId = scopeState.bTaskId ?? '';
        const task = await getTask(ctx, scope, taskId);
        const config = await readConfigSummary(ctx, scope, scopeState.featureConfig.id);
        assertSmoke(config.version >= 2, 'agent did not change configuration defaults');
        assertSmokeEqual(
          task.configurationRevisionId,
          config.currentRevisionId,
          'agent did not repin the task to the new configuration revision'
        );
        const originalRevision = await readConfigRevision(
          ctx,
          scope,
          scopeState.featureConfig.id,
          scopeState.featureConfig.revisionId
        );
        const latestRevision = await readConfigRevision(
          ctx,
          scope,
          scopeState.featureConfig.id,
          config.currentRevisionId
        );
        assertSmoke(
          originalRevision.prompt !== latestRevision.prompt,
          'configuration prompt defaults did not change'
        );
        assertSmoke(
          JSON.stringify(originalRevision.skills) !== JSON.stringify(latestRevision.skills),
          'configuration skill defaults did not change'
        );
        const configJournal = await clientFor(ctx, scope, 'config-journal').request<{
          entries: Array<{ configurationId: string; action: string }>;
          nextCursor: string | null;
        }>(`/api/kfactory/configurations/${scopeState.featureConfig.id}/journal`, {
          query: { limit: '100' },
        });
        assertSmoke(
          configJournal.body.entries.some(
            entry =>
              entry.configurationId === scopeState.featureConfig.id &&
              entry.action === 'revise_configuration'
          ),
          'configuration journal does not record the new revision'
        );
        const taskRevisions = [...task.revisions].sort((a, b) => a.version - b.version);
        assertSmoke(
          taskRevisions.some(
            revision => revision.configurationRevisionId === scopeState.featureConfig.revisionId
          ),
          'task history lost the original configuration pin'
        );
        assertSmoke(
          taskRevisions.some(
            revision => revision.configurationRevisionId === config.currentRevisionId
          ),
          'task history lacks the explicit repin'
        );
        assertSmoke(task.version >= 2, 'task repin did not advance task version');
        assertSmoke(
          hasRequest(
            scopeState.bSession2,
            request => isPreviewRequest(request) && request.path.includes(`/tasks/${taskId}`)
          ),
          'agent did not preview the repin'
        );
        assertSmoke(
          hasRequest(
            scopeState.bSession2,
            request =>
              request.method === 'PATCH' && request.path === `/api/kfactory/tasks/${taskId}`
          ),
          'agent did not apply the repin PATCH'
        );
        const oldTaskRevision = await clientFor(ctx, scope, 'old-task-pin').request<TaskRead>(
          `/api/kfactory/tasks/${taskId}/revisions/${taskRevisions[0]?.id ?? ''}`
        );
        assertSmokeEqual(
          oldTaskRevision.body.configurationRevisionId,
          scopeState.featureConfig.revisionId,
          'historical task revision pin was rewritten'
        );
        return {
          value: undefined,
          actual: `configuration changed to revision v${config.version}; task explicitly repinned to ${config.currentRevisionId}; historical pin and config revision preserved`,
          details: {
            configVersion: config.version,
            taskVersion: task.version,
            taskRevisions: taskRevisions.length,
          },
        };
      }
    );
    if (scope === 'personal') {
      await recordCaseCheckpoint(ctx, `agent.${scope}.scenario-b.config-repin`, '07-config-repin');
    }
    if (bTaskLookupError || !scopeState.bTaskId) {
      continue;
    }

    const currentConfig = await readConfigSummary(ctx, scope, scopeState.featureConfig.id);
    const currentRevision = await readConfigRevision(
      ctx,
      scope,
      scopeState.featureConfig.id,
      currentConfig.currentRevisionId
    );
    const nextConfig = await clientFor(ctx, scope, 'config-vnext').request<ConfigurationSummary>(
      `/api/kfactory/configurations/${scopeState.featureConfig.id}`,
      {
        method: 'PATCH',
        idempotencyKey: localKey(`agent-config-vnext-${scope}`),
        body: {
          expectedVersion: currentConfig.version,
          prompt: `${currentRevision.prompt}\nOwner follow-up revision ${currentConfig.version + 1}: keep provider changes backward compatible and revalidate consumers before rollout.`,
        },
        expectedStatus: 200,
      }
    );
    const bTask = await getTask(ctx, scope, scopeState.bTaskId ?? '');
    scopeState.cConfigPinnedRevisionId = bTask.configurationRevisionId;
    scopeState.cConfigCurrentRevisionId = nextConfig.body.currentRevisionId;
    assertSmoke(
      scopeState.cConfigPinnedRevisionId !== scopeState.cConfigCurrentRevisionId,
      'fresh-session recovery setup lacks distinct pinned and current configuration revisions'
    );

    scopeState.messageIdsBeforeC1 = (await listMessages(ctx, scope, bTask.id)).map(item => item.id);
    const c1Session = await runKiloAgentSession(ctx, {
      name: `scenario-c-recovery-question-${scope}`,
      scope,
      identityKey: 'a',
      prompt: SCENARIO_C_RECOVERY_PROMPT(ctx, scope, bTask.id),
    });
    scopeState.c1 = c1Session;
    if (c1Session.sessionId) scopeState.sessionIds.push(c1Session.sessionId);
    await runner.runIndependentCase(
      {
        id: `agent.${scope}.scenario-c.fresh-recovery`,
        area: 'agent',
        title: `Scenario C (${scopeLabel}): fresh-session recovery by task ID reads persisted state, revisions and handoffs and asks a targeted question`,
        expected:
          'a new isolated agent process with a new device credential recovers the task by ID, reads pinned and current config revisions, transitions, handoffs/outputs, asks one linked question and makes no other writes',
      },
      async () => {
        assertSessionCompleted(c1Session, 'scenario C recovery');
        assertFreshHome(c1Session, 'scenario C recovery');
        assertAgentScopeHeaders(c1Session, orgId, 'scenario C recovery');
        assertSmoke(
          hasRequest(
            c1Session,
            request =>
              request.method === 'GET' && request.path === `/api/kfactory/tasks/${bTask.id}`
          ),
          'fresh recovery did not read the task by ID'
        );
        assertSmoke(
          hasRequest(
            c1Session,
            request =>
              request.method === 'GET' &&
              request.path === `/api/kfactory/tasks/${bTask.id}/transitions`
          ),
          'fresh recovery did not read live transitions'
        );
        assertSmoke(
          hasRequest(
            c1Session,
            request =>
              request.method === 'GET' &&
              request.path ===
                `/api/kfactory/configurations/${bTask.configurationId}/revisions/${scopeState.cConfigPinnedRevisionId}`
          ),
          'fresh recovery did not read the pinned configuration revision'
        );
        assertSmoke(
          hasRequest(
            c1Session,
            request =>
              request.method === 'GET' &&
              request.path ===
                `/api/kfactory/configurations/${bTask.configurationId}/revisions/${scopeState.cConfigCurrentRevisionId}`
          ),
          'fresh recovery did not read the current configuration revision'
        );
        assertSmoke(
          hasRequest(
            c1Session,
            request =>
              request.method === 'GET' &&
              (request.path.includes('/handoffs') ||
                /\/units\/[^/]+\/discovery$/.test(request.path))
          ),
          'fresh recovery did not discover handoffs or outputs'
        );
        assertSmoke(
          hasRequest(
            c1Session,
            request => request.method === 'GET' && request.path.includes('/messages')
          ),
          'fresh recovery did not read messages'
        );
        const unexpectedWrites = c1Session.requests.filter(
          request =>
            isWriteRequest(request) &&
            !(
              request.method === 'POST' &&
              request.path === `/api/kfactory/tasks/${bTask.id}/messages`
            )
        );
        assertSmokeEqual(
          unexpectedWrites.length,
          0,
          'fresh recovery made writes outside a question message'
        );
        const messages = await listMessages(ctx, scope, bTask.id);
        const knownMessages = new Set(scopeState.messageIdsBeforeC1 ?? []);
        const newMessages = messages.filter(item => !knownMessages.has(item.id));
        const question = newMessages.find(item => item.kind === 'question');
        assertSmoke(question !== undefined, 'fresh recovery did not create a new question');
        assertSmokeEqual(question?.kind, 'question', 'fresh recovery message is not a question');
        assertSmoke(
          question?.documentRevisionId !== null && question?.documentRevisionId !== undefined,
          'fresh recovery question is not linked to an exact document revision'
        );
        const questionRead = await readMessage(ctx, scope, bTask.id, question?.id ?? '');
        assertSmoke(questionRead.body.trim().length > 10, 'fresh recovery question body is empty');
        scopeState.cQuestionId = question?.id;
        const taskAfter = await getTask(ctx, scope, bTask.id);
        assertSmokeEqual(
          taskAfter.version,
          bTask.version,
          'fresh recovery changed the task version'
        );
        assertSmokeEqual(
          taskAfter.configurationRevisionId,
          bTask.configurationRevisionId,
          'fresh recovery changed the task pin'
        );
        assertExplanation(c1Session.output, 'fresh recovery');
        const otherScope: AgentScope = scope === 'personal' ? 'x' : 'personal';
        const crossScope = await ctx.identities.kfactoryRequest(ctx.tokens.a.token, {
          path: `/api/kfactory/tasks/${bTask.id}`,
          organizationId: orgIdFor(ctx, otherScope),
        });
        assertSmokeEqual(crossScope.status, 404, 'recovered task leaked into another workspace');
        return {
          value: undefined,
          actual: `fresh process recovered task ${bTask.id}, read pinned v${scopeState.cConfigPinnedRevisionId?.slice(0, 8)} and current v${scopeState.cConfigCurrentRevisionId?.slice(0, 8)}, discovered handoffs, asked question ${question?.id}`,
          details: {
            log: c1Session.logPath,
            questionId: question?.id,
            requests: c1Session.requests.map(item => `${item.method} ${item.path}`),
          },
        };
      }
    );
    if (scope === 'personal') {
      await recordCaseCheckpoint(
        ctx,
        `agent.${scope}.scenario-c.fresh-recovery`,
        '08-fresh-session-recovery'
      );
    }

    const replyToken = scope === 'personal' ? ctx.tokens.a.token : ctx.tokens.b.token;
    const questionForReply = await readMessage(ctx, scope, bTask.id, scopeState.cQuestionId ?? '');
    const replyResponse = await ctx.identities.kfactoryRequest(replyToken, {
      method: 'POST',
      path: `/api/kfactory/tasks/${bTask.id}/messages`,
      organizationId: orgId,
      idempotencyKey: localKey(`agent-c-reply-${scope}`),
      body: {
        kind: 'reply',
        replyToMessageId: scopeState.cQuestionId,
        ...(questionForReply.documentRevisionId
          ? { documentRevisionId: questionForReply.documentRevisionId }
          : {}),
        body: `Confirmed for ${scopeLabel} local E2E: use the accepted contract and proceed with the rollout decision; update the integration verification unit description accordingly.`,
      },
    });
    assertSmokeEqual(replyResponse.status, 201, 'failed to post fresh-session question reply');
    const replyBody = replyResponse.json as {
      id?: string;
      threadId?: string;
      kind?: string;
    } | null;
    assertSmokeEqual(replyBody?.kind, 'reply', 'reply message kind mismatch');
    scopeState.cReplyId = replyBody?.id;
    const replyRead = await readMessage(ctx, scope, bTask.id, replyBody?.id ?? '');
    assertSmokeEqual(
      replyRead.replyToMessageId,
      scopeState.cQuestionId,
      'reply is not threaded to the fresh-session question'
    );
    if (scope === 'x') {
      assertSmokeEqual(
        replyRead.actor.userId,
        ctx.identities.identities.b.id,
        'organization X reply lacks teammate attribution'
      );
    }

    const beforeEditTask = await getTask(ctx, scope, bTask.id);
    const unitDBeforeEdit = beforeEditTask.units.find(unit => unit.id === 'D')?.description ?? '';
    scopeState.messageIdsBeforeC2 = (await listMessages(ctx, scope, bTask.id)).map(item => item.id);
    const c2Session = await runKiloAgentSession(ctx, {
      name: `scenario-c-reply-edit-${scope}`,
      scope,
      identityKey: 'a',
      prompt: SCENARIO_C_REPLY_EDIT_PROMPT(ctx, scope, bTask.id),
    });
    scopeState.c2 = c2Session;
    if (c2Session.sessionId) scopeState.sessionIds.push(c2Session.sessionId);
    await runner.runIndependentCase(
      {
        id: `agent.${scope}.scenario-c.reply-edit-update`,
        area: 'agent',
        title: `Scenario C (${scopeLabel}): fresh process processes the reply, previews/applies an edit and posts a task-wide update`,
        expected:
          'a second fresh process with a new credential reads the threaded reply, updates unit D via preview and PATCH, posts a task-wide update and preserves historical revisions and attribution',
      },
      async () => {
        assertSessionCompleted(c2Session, 'scenario C reply edit');
        assertFreshHome(c2Session, 'scenario C reply edit');
        assertAgentScopeHeaders(c2Session, orgId, 'scenario C reply edit');
        assertSmoke(
          hasRequest(
            c2Session,
            request => request.method === 'GET' && request.path.includes('/messages')
          ),
          'fresh reply processing did not read messages'
        );
        assertSmoke(
          hasRequest(
            c2Session,
            request =>
              isPreviewRequest(request) &&
              request.path === `/api/kfactory/tasks/${bTask.id}/preview`
          ),
          'fresh reply processing did not preview the task edit'
        );
        assertSmoke(
          hasRequest(
            c2Session,
            request =>
              request.method === 'PATCH' && request.path === `/api/kfactory/tasks/${bTask.id}`
          ),
          'fresh reply processing did not apply the task edit'
        );
        assertSmoke(
          hasRequest(
            c2Session,
            request =>
              request.method === 'POST' &&
              request.path === `/api/kfactory/tasks/${bTask.id}/messages`
          ),
          'fresh reply processing did not post a message'
        );
        const taskAfter = await getTask(ctx, scope, bTask.id);
        assertSmoke(
          taskAfter.version > beforeEditTask.version,
          'reply processing did not advance the task version'
        );
        const unitDAfter = taskAfter.units.find(unit => unit.id === 'D')?.description ?? '';
        assertSmoke(unitDAfter !== unitDBeforeEdit, 'reply processing did not edit unit D');
        assertSmoke(
          /confirm|decision|contract|integration|verification/i.test(unitDAfter),
          'unit D edit does not reflect the reply decision'
        );
        const oldTaskRevision = await clientFor(ctx, scope, 'old-task-edit').request<TaskRead>(
          `/api/kfactory/tasks/${bTask.id}/revisions/${beforeEditTask.currentRevisionId}`
        );
        assertSmokeEqual(
          oldTaskRevision.body.units.find(unit => unit.id === 'D')?.description,
          unitDBeforeEdit,
          'historical unit D description was rewritten'
        );
        assertSmoke(
          hasRequest(
            c2Session,
            request =>
              request.method === 'GET' &&
              request.path === `/api/kfactory/tasks/${bTask.id}/messages/${scopeState.cReplyId}`
          ),
          'fresh reply processing did not read the reply message by id'
        );
        const messages = await listMessages(ctx, scope, bTask.id);
        const knownMessages = new Set(scopeState.messageIdsBeforeC2 ?? []);
        assertSmokeEqual(
          messages.filter(item => !knownMessages.has(item.id) && item.kind === 'question').length,
          0,
          'fresh reply processing created an unexpected question'
        );
        const updateMessage = messages.find(
          item =>
            !knownMessages.has(item.id) && item.kind === 'update' && item.replyToMessageId === null
        );
        assertSmoke(
          updateMessage !== undefined,
          'fresh reply processing did not post a task-wide update'
        );
        const updateRead = await readMessage(ctx, scope, bTask.id, updateMessage?.id ?? '');
        assertSmoke(updateRead.body.trim().length > 10, 'task-wide update body is empty');
        assertSmokeEqual(
          updateRead.actor.userId,
          ctx.identities.identities.a.id,
          'task-wide update attribution mismatch'
        );
        scopeState.cUpdateMessageId = updateMessage?.id;
        const journal = await readJournalEntries(ctx, scope, bTask.id);
        assertSmoke(
          journal.filter(entry => entry.action === 'revise_task').length >= 2,
          'journal lacks fresh reply revise_task entries'
        );
        assertSmoke(
          journal.some(entry => entry.action === 'create_message' || entry.action === 'message'),
          'journal lacks message entries for update'
        );
        assertSmoke(
          journal
            .filter(entry => entry.action === 'revise_task')
            .every(entry => entry.actor.userId === ctx.identities.identities.a.id),
          'fresh-session edits lack owner attribution'
        );
        return {
          value: undefined,
          actual: `fresh process read reply ${scopeState.cReplyId}, edited unit D to task v${taskAfter.version}, posted update ${updateMessage?.id}; old revision preserved`,
          details: { log: c2Session.logPath, taskVersion: taskAfter.version },
        };
      }
    );
    if (scope === 'personal') {
      await recordCaseCheckpoint(
        ctx,
        `agent.${scope}.scenario-c.reply-edit-update`,
        '09-question-reply-update',
        '[verify] independent KFactory API readback with a separate owner credential verified the persisted edit, version, message, journal and historical revision'
      );
      await ctx.checkpoint?.('09b-independent-api-verification');
    }

    const snapshotBase = await captureTaskSnapshot(ctx, scope, bTask.id);
    scopeState.snapshot = snapshotBase;
  }
}

export async function recordRestartPersistenceCase(
  ctx: LocalFlowContext,
  state: LocalAgentState,
  scopes: AgentScope[] = ['personal', 'x']
): Promise<void> {
  await ctx.runner.runIndependentCase(
    {
      id: 'local.infra.restart-persistence',
      area: 'infrastructure',
      title:
        'Persist local application, database and Blob substitute data across application and storage restarts',
      expected:
        'after restarting the storage substitute and application container, persisted agent tasks, documents, Blob downloads, pins, handoffs, messages and journal match pre-restart snapshots',
    },
    async () => {
      const comparisons: string[] = [];
      for (const scope of scopes) {
        const scopeState = state.scopes[scope];
        if (scopeState.bTaskId === undefined) continue;
        assertSmoke(scopeState.snapshot !== undefined, `missing pre-restart snapshot for ${scope}`);
        const after = await captureTaskSnapshot(ctx, scope, scopeState.bTaskId ?? '');
        scopeState.postRestartSnapshot = after;
        assertSnapshotsEqual(scopeState.snapshot, after, `restart persistence ${scope}`);
        comparisons.push(
          `${scope}=v${after.taskVersion}/${after.documents ? Object.keys(after.documents).length : 0} docs`
        );
      }
      const sentinels = ctx.sentinels;
      assertSmoke(sentinels !== undefined, 'sentinels missing for restart verification');
      for (const workspace of ['personal', 'x', 'y'] as const) {
        const sentinel = sentinels[workspace];
        const response = await ctx.identities.kfactoryRequest(ctx.tokens.a.token, {
          path: `/api/kfactory/tasks/${sentinel.taskId}/documents/${sentinel.documentId}/revisions/${sentinel.documentRevisionId}/download`,
          organizationId:
            workspace === 'personal' ? null : ctx.identities.identities.organizations[workspace].id,
        });
        assertSmokeEqual(
          response.status,
          200,
          `${workspace} sentinel document download failed after restart`
        );
        assertSmokeEqual(
          response.text,
          sentinel.documentContent,
          `${workspace} sentinel content changed after restart`
        );
      }
      const blob = await ctx.env.blobStats<{ count: number }>();
      assertSmoke(blob.count > 0, 'Blob substitute lost all objects across restart');
      return {
        value: undefined,
        actual: `restart preserved snapshots (${comparisons.join(', ')}) and ${blob.count} Blob objects`,
        details: { blobObjects: blob.count, comparisons },
      };
    }
  );
}

export async function runLocalAgentRestartRecovery(
  ctx: LocalFlowContext,
  state: LocalAgentState,
  scopes: AgentScope[] = ['personal', 'x']
): Promise<void> {
  for (const scope of scopes) {
    if (state.scopes[scope].bTaskId === undefined) continue;
    const scopeState = state.scopes[scope];
    const orgId = orgIdFor(ctx, scope);
    const scopeLabel = scope === 'personal' ? 'Personal' : 'organization X';
    const taskId = scopeState.bTaskId ?? '';
    const taskBefore = await getTask(ctx, scope, taskId);
    const c3Session = await runKiloAgentSession(ctx, {
      name: `scenario-c-restart-recovery-${scope}`,
      scope,
      identityKey: 'a',
      prompt: SCENARIO_C_RESTART_PROMPT(ctx, scope, taskId),
    });
    scopeState.c3 = c3Session;
    if (c3Session.sessionId) scopeState.sessionIds.push(c3Session.sessionId);
    await ctx.runner.runIndependentCase(
      {
        id: `agent.${scope}.scenario-c.restart-recovery`,
        area: 'agent',
        title: `Scenario C (${scopeLabel}): repeat fresh recovery after application and storage restart`,
        expected:
          'a new isolated agent process with a new credential recovers persisted state after restart, reads pinned/current revisions and handoffs, asks one targeted question and independent snapshots remain unchanged',
      },
      async () => {
        assertSessionCompleted(c3Session, 'scenario C restart recovery');
        assertFreshHome(c3Session, 'scenario C restart recovery');
        assertAgentScopeHeaders(c3Session, orgId, 'scenario C restart recovery');
        assertSmoke(
          !scopeState.sessionIds.slice(0, -1).includes(c3Session.sessionId ?? ''),
          'restart recovery reused an earlier device session credential'
        );
        assertSmoke(
          scopeState.snapshot !== undefined && scopeState.postRestartSnapshot !== undefined,
          'restart snapshots missing'
        );
        assertSnapshotsEqual(
          scopeState.snapshot,
          scopeState.postRestartSnapshot ?? scopeState.snapshot,
          'post-restart independent snapshot'
        );
        assertSmoke(
          hasRequest(
            c3Session,
            request => request.method === 'GET' && request.path === `/api/kfactory/tasks/${taskId}`
          ),
          'restart recovery did not read the task'
        );
        assertSmoke(
          hasRequest(
            c3Session,
            request =>
              request.method === 'GET' &&
              request.path === `/api/kfactory/tasks/${taskId}/transitions`
          ),
          'restart recovery did not read transitions'
        );
        assertSmoke(
          hasRequest(
            c3Session,
            request =>
              request.method === 'GET' &&
              request.path ===
                `/api/kfactory/configurations/${taskBefore.configurationId}/revisions/${scopeState.cConfigPinnedRevisionId}`
          ),
          'restart recovery did not read the pinned configuration revision'
        );
        assertSmoke(
          hasRequest(
            c3Session,
            request =>
              request.method === 'GET' &&
              request.path ===
                `/api/kfactory/configurations/${taskBefore.configurationId}/revisions/${scopeState.cConfigCurrentRevisionId}`
          ),
          'restart recovery did not read the current configuration revision'
        );
        assertSmoke(
          hasRequest(
            c3Session,
            request =>
              request.method === 'GET' &&
              (request.path.includes('/handoffs') ||
                /\/units\/[^/]+\/discovery$/.test(request.path))
          ),
          'restart recovery did not discover handoffs or outputs'
        );
        const unexpectedWrites = c3Session.requests.filter(
          request =>
            isWriteRequest(request) &&
            !(
              request.method === 'POST' && request.path === `/api/kfactory/tasks/${taskId}/messages`
            )
        );
        assertSmokeEqual(
          unexpectedWrites.length,
          0,
          'restart recovery made writes outside a targeted question'
        );
        const messages = await listMessages(ctx, scope, taskId);
        const knownMessages = new Set(scopeState.snapshot?.messageIds ?? []);
        const question = messages.find(
          item => item.kind === 'question' && !knownMessages.has(item.id)
        );
        assertSmoke(question !== undefined, 'restart recovery did not create an open question');
        assertSmoke(
          question?.documentRevisionId !== null && question?.documentRevisionId !== undefined,
          'restart recovery question lacks exact document revision link'
        );
        scopeState.c3QuestionId = question?.id;
        const taskAfter = await getTask(ctx, scope, taskId);
        assertSmokeEqual(
          taskAfter.version,
          taskBefore.version,
          'restart recovery changed the task'
        );
        assertSmokeEqual(
          taskAfter.configurationRevisionId,
          taskBefore.configurationRevisionId,
          'restart recovery changed the task pin'
        );
        assertExplanation(c3Session.output, 'restart recovery');
        const otherScope: AgentScope = scope === 'personal' ? 'x' : 'personal';
        const crossScope = await ctx.identities.kfactoryRequest(ctx.tokens.a.token, {
          path: `/api/kfactory/tasks/${taskId}`,
          organizationId: orgIdFor(ctx, otherScope),
        });
        assertSmokeEqual(
          crossScope.status,
          404,
          'restart recovery task leaked into another workspace'
        );
        return {
          value: undefined,
          actual: `fresh post-restart process recovered task ${taskId} v${taskAfter.version}, preserved snapshots/downloads, read pinned/current revisions and handoffs, asked question ${question?.id}`,
          details: {
            log: c3Session.logPath,
            questionId: question?.id,
            sessionId: c3Session.sessionId,
          },
        };
      }
    );
    if (scope === 'personal') {
      await recordCaseCheckpoint(
        ctx,
        `agent.${scope}.scenario-c.restart-recovery`,
        '10-restart-recovery'
      );
    }
  }
}

export function agentTaskIds(state: LocalAgentState): {
  personal: string | null;
  x: string | null;
} {
  return {
    personal: state.scopes.personal.bTaskId ?? null,
    x: state.scopes.x.bTaskId ?? null,
  };
}
