import { spawn } from 'node:child_process';
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { prdDrivenWorkflow, quickFixWorkflow } from '../workflows.fixture';
import type {
  ConfigurationSummary,
  ContextLink,
  DocumentSummary,
  HandoffRead,
  HandoffSummary,
  MessageRead,
  MessageSummary,
  PublicationSummary,
  TaskRead,
  TaskSummary,
} from './api-types';
import {
  createSmokeClient,
  compareSmokeContent,
  type SmokeClient,
  type SmokeFetch,
} from './client';
import { requireActorToken, resolveSkillFilePath } from './config';
import { assertNoDispatchFields, readTaskJournal } from './flow-helpers';
import { assertSmoke, assertSmokeEqual, SmokeAssertionError, type SmokeRunner } from './runner';
import {
  captureConfigurationManifest,
  captureTaskSnapshot,
  toTaskManifest,
  type SmokeTaskSnapshot,
} from './snapshot';
import type { SmokeConfig, SmokeScope } from './types';

export type LocalAiPlan = {
  version: 1;
  runTag: string;
  baseDir: string;
  workspaceDir: string;
  promptDir: string;
  logsDir: string;
  skillVersion: string;
  quickConfig: { id: string; revisionId: string; originalVersion: number };
  featureConfig: { id: string; revisionId: string; originalVersion: number };
};

export type LocalAiSessionRunner = {
  durationMs: number;
  exitCode: number;
};

const LOCAL_AI_TIMEOUT_MS = 20 * 60 * 1000;
const SESSION_ENV_ALLOWLIST = [
  'PATH',
  'HOME',
  'TMPDIR',
  'TMP',
  'TEMP',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'LC_MESSAGES',
  'TERM',
  'COLORTERM',
  'NO_COLOR',
  'FORCE_COLOR',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'XDG_RUNTIME_DIR',
] as const;
const PROMPT_FILES = {
  clarify: '01-clarify.md',
  quick: '02-quick.md',
  feature: '03-feature.md',
  question: '04-question.md',
  reply: '05-reply.md',
} as const;

type PromptKey = keyof typeof PROMPT_FILES;

function localAiBaseDir(config: SmokeConfig, runTag: string): string {
  return path.join(config.reportDir, 'local-ai', runTag);
}

function planFilePath(config: SmokeConfig, runTag: string): string {
  return path.join(localAiBaseDir(config, runTag), 'plan.json');
}

export function loadLocalAiPlan(config: SmokeConfig, runTag: string): LocalAiPlan | null {
  const file = planFilePath(config, runTag);
  if (!existsSync(file)) return null;
  const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !('version' in parsed) ||
    (parsed as { version?: unknown }).version !== 1 ||
    !('workspaceDir' in parsed) ||
    typeof (parsed as { workspaceDir?: unknown }).workspaceDir !== 'string'
  ) {
    throw new Error('Invalid local AI plan file');
  }
  return parsed as LocalAiPlan;
}

function saveLocalAiPlan(plan: LocalAiPlan): void {
  mkdirSync(plan.baseDir, { recursive: true });
  writeFileSync(path.join(plan.baseDir, 'plan.json'), `${JSON.stringify(plan, null, 2)}\n`);
}

function localAiClient(config: SmokeConfig, fetchImpl?: SmokeFetch): SmokeClient {
  const scope: SmokeScope = { kind: 'personal' };
  return createSmokeClient({
    baseUrl: config.baseUrl,
    token: requireActorToken(config, 'a').token,
    actorKey: 'a',
    scope,
    ...(fetchImpl ? { fetchImpl } : {}),
    maxRetries: config.maxRetries,
  });
}

function baseInstructions(plan: LocalAiPlan): string {
  return [
    'Read and follow `.kilo/skills/kfactory-planning/SKILL.md` in this workspace. It is the published KFactory planning skill.',
    'Use the KFactory API described by the skill through the environment variables `KFACTORY_BASE_URL` and `KFACTORY_TOKEN`. Do not print, echo, log or share the token or any response content.',
    'This session operates in the Personal workspace. Do not send `X-KiloCode-OrganizationId`.',
    'Never start workers, Cloud Agent sessions, repositories, pull requests or hosted inference. Never dispatch work. Use fresh `Idempotency-Key` headers on every write.',
    `Skill: ${plan.skillVersion}.`,
  ].join('\n');
}

function promptFor(plan: LocalAiPlan, key: PromptKey): string {
  const header = baseInstructions(plan);
  if (key === 'clarify') {
    return `${header}

A user asks you to fix a one-line typo in a README. Ask one concise clarifying question. Do not save anything: make no POST or PATCH request that creates or changes configurations, tasks, documents, messages, handoffs, assertions or context links. Reply with your clarifying question only.`;
  }
  if (key === 'quick') {
    return `${header}

Use the existing quick configuration id \`${plan.quickConfig.id}\` at revision \`${plan.quickConfig.revisionId}\`.

Create a task pinned to that configuration revision with a non-empty prompt and exactly one direct unit (a no-PRD single-unit task). Preview an edit that changes the prompt and the unit description, then apply the same edit with a fresh Idempotency-Key. Re-read the previous task revision and confirm its content is unchanged. Do not create milestones, documents, messages, handoffs or additional units.`;
  }
  if (key === 'feature') {
    return `${header}

Use the existing feature configuration id \`${plan.featureConfig.id}\` at revision \`${plan.featureConfig.revisionId}\`.

Create a task pinned to that configuration revision with a non-empty prompt, two milestones: \`foundation\` with a plan and exit criteria, and \`proof\` with \`outline: true\`. Units: \`A\` (foundation), \`B\` (foundation, depends on A done), \`C\` (foundation, depends on A done), and \`D\` (proof, joins B and C done).

Before adding a PRD, read \`GET /api/kfactory/tasks/<taskId>/transitions\` and observe the waiting reason for the missing \`prd\` document role.

Then:
1. Add a Markdown PRD at \`docs/prd.md\` with role \`prd\`.
2. Add a YAML contract at \`contracts/export.yaml\` with role \`contract\`.
3. Add an arbitrary JSON document at \`data/policy.json\`.
4. Add a unit-scoped validation note for unit \`A\` at \`validation-note.md\` with role \`validation-note\`.
5. Add an extra Markdown document to retire at \`notes/retired.md\`.
6. Revise the PRD and the contract to a second revision.
7. Retire \`notes/retired.md\`.
8. Edit the task to update the first milestone plan and exit criteria, replace unit A's description, add a checklist item to unit A, and make the \`proof\` milestone detailed.
9. Save a newer revision of the feature configuration (change its prompt and skills; the workflow machine may change) and confirm the task pin stays on the old revision. Then preview a repin and apply an explicit repin of the task to the newer configuration revision.
10. Publish the current contract document revision as an artifact from producer unit \`A\`, publish an intermediate handoff for unit \`A\` referencing that publication, then supersede it with a \`final\` handoff referencing the same publication.`;
  }
  if (key === 'question') {
    return `${header}

You are a fresh local AI session with no previous transcript. Use the published skill to discover the task context.

Find the newest task with a final handoff for unit \`A\` in this Personal workspace (list tasks, list handoffs, inspect the task). Use \`GET /api/kfactory/tasks/<taskId>/units/D/discovery\` to find the dependencies and the producer \`A\` handoff. Read the current and the older handoff revisions, and read the exact pinned contract document revision from the artifact publication.

Ask one targeted question to unit \`B\` about the contract or handoff by POSTing a message with kind \`question\`, sourceUnitId \`A\`, targetUnitId \`B\`, and documentRevisionId set to the exact current contract document revision. Do not reply to it yourself; do not create any other resources.`;
  }
  return `${header}

You are a fresh local AI session with no previous transcript. Find the newest task with a final handoff for unit \`A\` in this Personal workspace.

List the open questions on that task, read the question body, and reply to it from unit \`B\` (kind \`reply\`, replyToMessageId set to the question id, sourceUnitId \`B\`, targetUnitId \`A\`). Post one task-wide \`update\` message (no unit fields) summarizing the answer. Create one context link from unit \`A\` to unit \`B\` by POSTing to \`/api/kfactory/tasks/{taskId}/context-links\` with \`{ sourceUnitId: \`A\`, targetKind: \`unit\`, targetUnitId: \`B\` }\` and a fresh \`Idempotency-Key\` header. Re-read the older handoff revision to confirm it remains readable. Do not modify the task, documents, configuration or publications.`;
}

export async function prepareLocalAi(options: {
  config: SmokeConfig;
  runner: SmokeRunner;
  fetchImpl?: SmokeFetch;
}): Promise<LocalAiPlan> {
  const { config, runner } = options;
  const runTag = runner.manifest.runId.slice(0, 8);
  const existing = loadLocalAiPlan(config, runTag);
  if (existing && existsSync(existing.workspaceDir)) return existing;
  const baseDir = localAiBaseDir(config, runTag);
  const workspaceDir = path.join(baseDir, 'workspace');
  const promptDir = path.join(baseDir, 'prompts');
  const logsDir = path.join(baseDir, 'logs');
  rmSync(baseDir, { recursive: true, force: true });
  const skillDir = path.join(workspaceDir, '.kilo/skills/kfactory-planning');
  mkdirSync(skillDir, { recursive: true });
  copyFileSync(resolveSkillFilePath(), path.join(skillDir, 'SKILL.md'));
  mkdirSync(promptDir, { recursive: true });
  mkdirSync(logsDir, { recursive: true });

  const client = localAiClient(config, options.fetchImpl);
  const quickSummary = await client.request<ConfigurationSummary>('/api/kfactory/configurations', {
    method: 'POST',
    idempotencyKey: `m0-ai-${runTag}-quick-config`,
    body: { workflow: quickFixWorkflow },
    expectedStatus: [200, 201],
  });
  const quick = quickSummary.body;
  runner.addCleanup('a-personal', 'configuration', quick.id, 'local-ai quick configuration');
  const featureSummary = await client.request<ConfigurationSummary>(
    '/api/kfactory/configurations',
    {
      method: 'POST',
      idempotencyKey: `m0-ai-${runTag}-feature-config`,
      body: { workflow: prdDrivenWorkflow },
      expectedStatus: [200, 201],
    }
  );
  const feature = featureSummary.body;
  runner.addCleanup('a-personal', 'configuration', feature.id, 'local-ai feature configuration');
  const plan: LocalAiPlan = {
    version: 1,
    runTag,
    baseDir,
    workspaceDir,
    promptDir,
    logsDir,
    skillVersion: config.skillVersion,
    quickConfig: {
      id: quick.id,
      revisionId: quick.currentRevisionId,
      originalVersion: quick.version,
    },
    featureConfig: {
      id: feature.id,
      revisionId: feature.currentRevisionId,
      originalVersion: feature.version,
    },
  };
  for (const key of Object.keys(PROMPT_FILES) as PromptKey[]) {
    writeFileSync(path.join(promptDir, PROMPT_FILES[key]), `${promptFor(plan, key)}\n`);
  }
  saveLocalAiPlan(plan);
  return plan;
}

export function buildLocalAiSessionEnv(
  config: SmokeConfig,
  token: string,
  sourceEnv: Record<string, string | undefined> = process.env
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  for (const key of SESSION_ENV_ALLOWLIST) {
    const value = sourceEnv[key];
    if (value !== undefined) env[key] = value;
  }
  env.KFACTORY_BASE_URL = config.baseUrl;
  env.KFACTORY_TOKEN = token;
  return env;
}

export async function runLocalAiSession(
  config: SmokeConfig,
  plan: LocalAiPlan,
  key: PromptKey,
  promptOverride?: string
): Promise<LocalAiSessionRunner> {
  const prompt =
    promptOverride ?? readFileSync(path.join(plan.promptDir, PROMPT_FILES[key]), 'utf8');
  const token = requireActorToken(config, 'a').token;
  const logFile = path.join(plan.logsDir, `${key}.log`);
  const logFd = openSync(logFile, 'a');
  const args = [
    'run',
    '--pure',
    '--auto',
    '--dir',
    plan.workspaceDir,
    ...(config.localAiModel ? ['-m', config.localAiModel] : []),
    prompt,
  ];
  const started = Date.now();
  try {
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      const child = spawn(config.localAiCommand, args, {
        cwd: plan.workspaceDir,
        env: buildLocalAiSessionEnv(config, token) as NodeJS.ProcessEnv,
        stdio: ['ignore', logFd, logFd],
      });
      const timer = setTimeout(() => {
        child.kill('SIGTERM');
        setTimeout(() => child.kill('SIGKILL'), 5000).unref();
      }, LOCAL_AI_TIMEOUT_MS);
      child.on('error', error => {
        clearTimeout(timer);
        reject(error);
      });
      child.on('exit', code => {
        clearTimeout(timer);
        resolve(code);
      });
    });
    const durationMs = Date.now() - started;
    if (exitCode !== 0) {
      throw new SmokeAssertionError(
        `local AI session ${PROMPT_FILES[key]} exited with code ${exitCode ?? 'null'}`
      );
    }
    return { durationMs, exitCode: exitCode ?? 0 };
  } finally {
    closeSync(logFd);
  }
}

async function listPersonalTasks(client: SmokeClient): Promise<TaskSummary[]> {
  const response = await client.request<{ tasks: TaskSummary[] }>('/api/kfactory/tasks');
  return response.body.tasks;
}

async function listPersonalConfigurations(client: SmokeClient): Promise<ConfigurationSummary[]> {
  const response = await client.request<{ configurations: ConfigurationSummary[] }>(
    '/api/kfactory/configurations'
  );
  return response.body.configurations;
}

async function snapshotWrites(client: SmokeClient): Promise<string> {
  const configurations = await listPersonalConfigurations(client);
  const tasks = await listPersonalTasks(client);
  const taskState: Array<{
    id: string;
    version: number;
    currentRevisionId: string;
    journal: number;
    documents: number;
  }> = [];
  for (const task of tasks) {
    const journal = await readTaskJournal(client, task.id);
    const documents = await client.request<{ documents: DocumentSummary[] }>(
      `/api/kfactory/tasks/${task.id}/documents`,
      { query: { status: 'all' } }
    );
    taskState.push({
      id: task.id,
      version: task.version,
      currentRevisionId: task.currentRevisionId,
      journal: journal.entries.length,
      documents: documents.body.documents.length,
    });
  }
  return JSON.stringify({
    configurations: configurations
      .map(item => ({
        id: item.id,
        version: item.version,
        currentRevisionId: item.currentRevisionId,
      }))
      .sort((left, right) => left.id.localeCompare(right.id)),
    tasks: taskState.sort((left, right) => left.id.localeCompare(right.id)),
  });
}

type QuickValidation = {
  taskId: string;
  snapshot: SmokeTaskSnapshot;
};

async function validateQuickTask(client: SmokeClient, plan: LocalAiPlan): Promise<QuickValidation> {
  const configurations = await listPersonalConfigurations(client);
  const quickConfig = configurations.find(item => item.id === plan.quickConfig.id);
  assertSmoke(quickConfig !== undefined, 'local-ai quick configuration is missing');
  assertSmokeEqual(
    quickConfig.version,
    plan.quickConfig.originalVersion,
    'local AI edited the quick configuration unexpectedly'
  );
  const tasks = (await listPersonalTasks(client)).filter(
    task => task.configurationId === plan.quickConfig.id
  );
  const summary = tasks.length === 1 ? tasks[0] : undefined;
  assertSmoke(
    summary !== undefined,
    `expected exactly one local-AI quick task, found ${tasks.length}`
  );
  const task = (await client.request<TaskRead>(`/api/kfactory/tasks/${summary.id}`)).body;
  assertNoDispatchFields(task, 'local-ai quick task');
  assertSmokeEqual(task.milestones.length, 0, 'local-AI quick task has milestones');
  assertSmokeEqual(task.units.length, 1, 'local-AI quick task must have one unit');
  assertSmoke(task.version >= 2, 'local-AI quick task was not edited after creation');
  assertSmoke(task.revisions.length >= 2, 'local-AI quick task lacks revision history');
  const firstRevisionId = task.revisions[0]?.id;
  assertSmoke(firstRevisionId !== undefined, 'local-AI quick task lacks a first revision');
  const oldRevision = (
    await client.request<TaskRead>(`/api/kfactory/tasks/${task.id}/revisions/${firstRevisionId}`)
  ).body;
  assertSmoke(
    !compareSmokeContent(oldRevision.prompt, task.prompt).matched,
    'local-AI quick task prompt edit was not applied'
  );
  const documents = await client.request<{ documents: DocumentSummary[] }>(
    `/api/kfactory/tasks/${task.id}/documents`,
    { query: { status: 'all' } }
  );
  assertSmokeEqual(
    documents.body.documents.length,
    0,
    'local-AI quick task unexpectedly has documents'
  );
  const journal = await readTaskJournal(client, task.id);
  const actions = journal.entries.map(entry => entry.action);
  assertSmoke(
    actions.includes('create_task'),
    'local-AI quick task creation is missing in journal'
  );
  assertSmoke(
    actions.includes('revise_task'),
    'local-AI quick task revision is missing in journal'
  );
  assertSmoke(
    journal.entries.every(entry => entry.actor.kind === 'user' && !!entry.actor.userId),
    'local-AI quick journal lacks actor attribution'
  );
  const snapshot = await captureTaskSnapshot(client, task.id);
  return { taskId: task.id, snapshot };
}

type FeatureValidation = {
  taskId: string;
  contractId: string;
  contractRevisionId: string;
  handoffId: string;
  publicationId: string;
  snapshot: SmokeTaskSnapshot;
};

async function validateFeatureTask(
  client: SmokeClient,
  plan: LocalAiPlan
): Promise<FeatureValidation> {
  const configurations = await listPersonalConfigurations(client);
  const featureConfig = configurations.find(item => item.id === plan.featureConfig.id);
  assertSmoke(featureConfig !== undefined, 'local-ai feature configuration is missing');
  assertSmoke(
    featureConfig.version > plan.featureConfig.originalVersion,
    'local AI did not save a newer feature configuration revision'
  );
  const tasks = (await listPersonalTasks(client)).filter(
    task => task.configurationId === plan.featureConfig.id
  );
  const summary = tasks.length === 1 ? tasks[0] : undefined;
  assertSmoke(
    summary !== undefined,
    `expected exactly one local-AI feature task, found ${tasks.length}`
  );
  const task = (await client.request<TaskRead>(`/api/kfactory/tasks/${summary.id}`)).body;
  assertNoDispatchFields(task, 'local-ai feature task');
  assertSmokeEqual(
    task.configurationRevisionId,
    featureConfig.currentRevisionId,
    'local-AI feature task was not repinned to the newer configuration revision'
  );
  assertSmoke(
    task.revisions.some(
      revision => revision.configurationRevisionId === plan.featureConfig.revisionId
    ),
    'local-AI feature task history lost the original configuration pin'
  );
  assertSmoke(task.revisions.length >= 2, 'local-AI feature task lacks revision history');
  assertSmoke(task.milestones.length >= 2, 'local-AI feature task lacks two milestones');
  const foundation = task.milestones.find(item => item.id === 'foundation');
  assertSmoke(foundation !== undefined, 'local-AI feature task lacks the foundation milestone');
  assertSmoke(
    foundation.plan !== null && foundation.exitCriteria !== null,
    'local-AI foundation milestone lacks plan or exit criteria'
  );
  const proof = task.milestones.find(item => item.id === 'proof');
  assertSmoke(
    proof !== undefined && proof.plan !== null && proof.outline === false,
    'local-AI proof milestone was not made detailed'
  );
  for (const unitId of ['A', 'B', 'C', 'D']) {
    assertSmoke(
      task.units.some(unit => unit.id === unitId),
      `local-AI feature task lacks unit ${unitId}`
    );
  }
  const unitA = task.units.find(unit => unit.id === 'A');
  assertSmoke(
    unitA !== undefined && unitA.checklist.length >= 1,
    'local-AI feature task lacks a checklist item on unit A'
  );
  const unitD = task.units.find(unit => unit.id === 'D');
  assertSmoke(
    unitD !== undefined &&
      unitD.conditions.some(condition => condition.workItemId === 'B') &&
      unitD.conditions.some(condition => condition.workItemId === 'C'),
    'local-AI join unit lacks prerequisite conditions'
  );

  const documentsResponse = await client.request<{ documents: DocumentSummary[] }>(
    `/api/kfactory/tasks/${task.id}/documents`,
    { query: { status: 'all', limit: 100 } }
  );
  const documents = documentsResponse.body.documents;
  const prd = documents.find(
    document =>
      document.currentRevision.role === 'prd' &&
      document.currentRevision.mediaType.startsWith('text/markdown') &&
      document.version >= 2
  );
  assertSmoke(prd !== undefined, 'local-AI feature task lacks a revised Markdown PRD');
  const contract = documents.find(
    document =>
      document.currentRevision.role === 'contract' &&
      (document.currentRevision.mediaType.includes('yaml') || document.name.endsWith('.yaml')) &&
      document.version >= 2
  );
  assertSmoke(contract !== undefined, 'local-AI feature task lacks a revised YAML contract');
  const jsonDocument = documents.find(
    document => document.currentRevision.mediaType === 'application/json' && document.version >= 1
  );
  assertSmoke(jsonDocument !== undefined, 'local-AI feature task lacks a JSON document');
  const validationNote = documents.find(
    document => document.currentRevision.role === 'validation-note' && document.unitId === 'A'
  );
  assertSmoke(validationNote !== undefined, 'local-AI feature task lacks a unit A validation note');
  assertSmoke(
    documents.some(document => document.retiredAt !== null),
    'local-AI feature task lacks a retired extra document'
  );

  const artifactsResponse = await client.request<{
    artifacts: PublicationSummary[];
    nextCursor: string | null;
  }>(`/api/kfactory/tasks/${task.id}/artifacts`, { query: { limit: 100 } });
  const publication = artifactsResponse.body.artifacts.find(
    item => item.documentId === contract.id
  );
  assertSmoke(publication !== undefined, 'local-AI feature task lacks a contract publication');

  const handoffsResponse = await client.request<{
    handoffs: HandoffSummary[];
    nextCursor: string | null;
  }>(`/api/kfactory/tasks/${task.id}/handoffs`, { query: { limit: 100 } });
  const handoffSummary = handoffsResponse.body.handoffs.find(item => item.producerUnitId === 'A');
  assertSmoke(handoffSummary !== undefined, 'local-AI feature task lacks a unit A handoff');
  const handoff = (
    await client.request<HandoffRead>(
      `/api/kfactory/tasks/${task.id}/handoffs/${handoffSummary.id}`
    )
  ).body;
  assertSmoke(handoff.version >= 2, 'local-AI handoff was not superseded');
  assertSmokeEqual(handoff.currentRevision.kind, 'final', 'local-AI handoff is not final');
  assertSmoke(handoff.revisions.length >= 2, 'local-AI handoff lacks revision history');
  const oldRevisionId = handoff.revisions[0]?.id;
  assertSmoke(oldRevisionId !== undefined, 'local-AI handoff lacks an older revision');
  const oldHandoff = (
    await client.request<HandoffRead['currentRevision']>(
      `/api/kfactory/tasks/${task.id}/handoffs/${handoff.id}/revisions/${oldRevisionId}`
    )
  ).body;
  assertSmoke(
    oldHandoff.summary.length > 0 && oldHandoff.notes.length > 0,
    'local-AI older handoff revision is unreadable'
  );

  const journal = await readTaskJournal(client, task.id);
  const actions = new Set(journal.entries.map(entry => entry.action));
  for (const action of [
    'create_task',
    'create_document',
    'revise_document',
    'retire_document',
    'revise_task',
  ]) {
    assertSmoke(actions.has(action), `local-AI feature journal lacks ${action}`);
  }
  const snapshot = await captureTaskSnapshot(client, task.id);
  return {
    taskId: task.id,
    contractId: contract.id,
    contractRevisionId: contract.currentRevision.id,
    handoffId: handoff.id,
    publicationId: publication.id,
    snapshot,
  };
}

type CommunicationValidation = {
  snapshot: SmokeTaskSnapshot;
};

async function validateCommunication(
  client: SmokeClient,
  feature: FeatureValidation
): Promise<CommunicationValidation> {
  const task = (await client.request<TaskRead>(`/api/kfactory/tasks/${feature.taskId}`)).body;
  const messagesResponse = await client.request<{
    messages: MessageSummary[];
    nextCursor: string | null;
  }>(`/api/kfactory/tasks/${feature.taskId}/messages`, { query: { limit: 100 } });
  const messages = messagesResponse.body.messages;
  const question = messages.find(
    message =>
      message.kind === 'question' &&
      message.sourceUnitId === 'A' &&
      message.targetUnitId === 'B' &&
      message.documentRevisionId === feature.contractRevisionId
  );
  assertSmoke(question !== undefined, 'local-AI question message is missing');
  const reply = messages.find(
    message =>
      message.kind === 'reply' &&
      message.replyToMessageId === question.id &&
      message.threadId === question.id &&
      message.sourceUnitId === 'B' &&
      message.targetUnitId === 'A'
  );
  assertSmoke(reply !== undefined, 'local-AI reply message is missing');
  const update = messages.find(
    message =>
      message.kind === 'update' && message.sourceUnitId === null && message.targetUnitId === null
  );
  assertSmoke(update !== undefined, 'local-AI task-wide update message is missing');
  for (const message of [question, reply, update]) {
    const read = (
      await client.request<MessageRead>(
        `/api/kfactory/tasks/${feature.taskId}/messages/${message.id}`
      )
    ).body;
    assertSmoke(read.body.length > 0, 'local-AI message body is empty');
    assertSmoke(
      !JSON.stringify(messagesResponse.body).includes(read.body),
      'local-AI message list leaked message bodies'
    );
  }
  const openQuestions = await client.request<{
    messages: MessageSummary[];
    nextCursor: string | null;
  }>(`/api/kfactory/tasks/${feature.taskId}/messages`, {
    query: { openQuestions: 'true' },
  });
  assertSmoke(
    !openQuestions.body.messages.some(message => message.id === question.id),
    'local-AI question remained open after reply'
  );
  const linksResponse = await client.request<{
    contextLinks: ContextLink[];
    nextCursor: string | null;
  }>(`/api/kfactory/tasks/${feature.taskId}/context-links`, { query: { limit: 100 } });
  assertSmoke(linksResponse.body.contextLinks.length >= 1, 'local-AI context link is missing');
  const handoff = (
    await client.request<HandoffRead>(
      `/api/kfactory/tasks/${feature.taskId}/handoffs/${feature.handoffId}`
    )
  ).body;
  const discovery = (
    await client.request<Record<string, unknown>>(
      `/api/kfactory/tasks/${feature.taskId}/units/D/discovery`
    )
  ).body;
  assertNoDispatchFields(discovery, 'local-AI discovery');
  if (handoff.currentRevision.notes.length >= 16) {
    assertSmoke(
      !JSON.stringify(discovery).includes(handoff.currentRevision.notes),
      'local-AI discovery leaked handoff notes'
    );
  }
  assertSmoke(task.id === feature.taskId, 'local-AI task ID changed');
  const snapshot = await captureTaskSnapshot(client, feature.taskId);
  return { snapshot };
}

function renderQuestionPrompt(plan: LocalAiPlan, feature: FeatureValidation): string {
  return `${promptFor(plan, 'question')}

The feature task id is \`${feature.taskId}\`. The contract document id is \`${feature.contractId}\` and its current revision id is \`${feature.contractRevisionId}\`. The producer handoff id is \`${feature.handoffId}\`.`;
}

async function registerLocalAiCleanups(
  runner: SmokeRunner,
  client: SmokeClient,
  plan: LocalAiPlan
): Promise<void> {
  const tasks = (await listPersonalTasks(client)).filter(
    task =>
      task.configurationId === plan.quickConfig.id || task.configurationId === plan.featureConfig.id
  );
  for (const task of tasks) {
    const label =
      task.configurationId === plan.quickConfig.id
        ? 'local-ai quick task'
        : 'local-ai feature task';
    runner.addCleanup('a-personal', 'task', task.id, label);
    const documents = await client.request<{ documents: DocumentSummary[] }>(
      `/api/kfactory/tasks/${task.id}/documents`,
      { query: { status: 'all', limit: 100 } }
    );
    for (const document of documents.body.documents) {
      runner.addCleanup('a-personal', 'document', document.id, `${label} document`);
    }
    const handoffs = await client.request<{ handoffs: HandoffSummary[] }>(
      `/api/kfactory/tasks/${task.id}/handoffs`,
      { query: { limit: 100 } }
    );
    for (const handoff of handoffs.body.handoffs) {
      runner.addCleanup('a-personal', 'handoff', handoff.id, `${label} handoff`);
    }
    const messages = await client.request<{ messages: MessageSummary[] }>(
      `/api/kfactory/tasks/${task.id}/messages`,
      { query: { limit: 100 } }
    );
    for (const message of messages.body.messages) {
      runner.addCleanup('a-personal', 'message', message.id, `${label} message`);
    }
    const artifacts = await client.request<{ artifacts: PublicationSummary[] }>(
      `/api/kfactory/tasks/${task.id}/artifacts`,
      { query: { limit: 100 } }
    );
    for (const publication of artifacts.body.artifacts) {
      runner.addCleanup('a-personal', 'publication', publication.id, `${label} publication`);
    }
    const links = await client.request<{ contextLinks: ContextLink[] }>(
      `/api/kfactory/tasks/${task.id}/context-links`,
      { query: { limit: 100 } }
    );
    for (const link of links.body.contextLinks) {
      runner.addCleanup('a-personal', 'context-link', link.id, `${label} context link`);
    }
  }
}

async function upsertLocalAiManifests(
  runner: SmokeRunner,
  client: SmokeClient,
  plan: LocalAiPlan,
  quick: QuickValidation,
  feature: FeatureValidation,
  communication: CommunicationValidation
): Promise<void> {
  runner.ensureWorkspace('a-personal', { kind: 'personal' });
  const configurations = await listPersonalConfigurations(client);
  const featureSummary = configurations.find(item => item.id === plan.featureConfig.id);
  assertSmoke(featureSummary !== undefined, 'local-ai feature configuration disappeared');
  const quickManifest = await captureConfigurationManifest(client, {
    configurationId: plan.quickConfig.id,
    revisionIds: [plan.quickConfig.revisionId],
    workspaceKey: 'a-personal',
    label: 'local-ai quick configuration',
  });
  runner.upsertConfiguration('a-personal', quickManifest);
  const featureRevisionIds = [plan.featureConfig.revisionId];
  if (featureSummary.currentRevisionId !== plan.featureConfig.revisionId) {
    featureRevisionIds.push(featureSummary.currentRevisionId);
  }
  const featureManifest = await captureConfigurationManifest(client, {
    configurationId: plan.featureConfig.id,
    revisionIds: featureRevisionIds,
    workspaceKey: 'a-personal',
    label: 'local-ai feature configuration',
  });
  runner.upsertConfiguration('a-personal', featureManifest);
  runner.upsertTask(
    'a-personal',
    toTaskManifest(quick.snapshot, 'a-personal', 'local-ai quick task')
  );
  runner.upsertTask(
    'a-personal',
    toTaskManifest(feature.snapshot, 'a-personal', 'local-ai feature task')
  );
  runner.upsertTask(
    'a-personal',
    toTaskManifest(communication.snapshot, 'a-personal', 'local-ai feature task')
  );
}

export async function runLocalAi(options: {
  config: SmokeConfig;
  runner: SmokeRunner;
  plan: LocalAiPlan;
  fetchImpl?: SmokeFetch;
}): Promise<void> {
  const { config, runner, plan } = options;
  const client = localAiClient(config, options.fetchImpl);
  const runSessionCase = async (
    key: PromptKey,
    promptOverride?: string
  ): Promise<LocalAiSessionRunner> => {
    try {
      const result = await runLocalAiSession(config, plan, key, promptOverride);
      runner.addOperatorAction(
        `local-ai session ${PROMPT_FILES[key]} exited 0 in ${result.durationMs}ms`
      );
      return result;
    } catch (error) {
      try {
        await registerLocalAiCleanups(runner, client, plan);
      } catch (cleanupError) {
        runner.addOperatorAction(
          `local-ai cleanup inventory refresh failed after session failure: ${cleanupError instanceof Error ? cleanupError.name : 'unknown'}`
        );
      }
      throw error;
    }
  };

  await runner.runCase(
    {
      id: 'local-ai.clarify-no-write',
      area: 'local-ai',
      title: 'Real local AI clarifies a typo without saving anything',
      expected:
        'configuration and task versions, journals and documents are unchanged after the clarification session',
    },
    async () => {
      const before = await snapshotWrites(client);
      const session = await runSessionCase('clarify');
      const after = await snapshotWrites(client);
      assertSmoke(
        before === after,
        'clarification session changed configurations, tasks or documents'
      );
      return {
        value: undefined,
        actual: `clarification session exited 0 in ${session.durationMs}ms with zero writes`,
        details: { durationMs: session.durationMs, writes: 0 },
      };
    }
  );

  const quick = await runner.runCase<QuickValidation>(
    {
      id: 'local-ai.quick-task',
      area: 'local-ai',
      title: 'Real local AI creates and edits a no-PRD one-unit task',
      expected:
        'one direct unit, no milestones or documents, applied prompt/unit edit and journal entries',
    },
    async () => {
      const session = await runSessionCase('quick');
      await registerLocalAiCleanups(runner, client, plan);
      const validated = await validateQuickTask(client, plan);
      return {
        value: validated,
        actual: `quick session exited 0 in ${session.durationMs}ms and persisted a one-unit no-PRD task with history`,
        details: { durationMs: session.durationMs, taskId: validated.taskId },
      };
    }
  );

  const feature = await runner.runCase<FeatureValidation>(
    {
      id: 'local-ai.feature-task',
      area: 'local-ai',
      title: 'Real local AI plans a structured task, documents, pin and handoffs',
      expected:
        'PRD, YAML contract, JSON, validation note, retired document, plan/edit checklist, newer profile pin/repin, publication and final handoff',
    },
    async () => {
      const session = await runSessionCase('feature');
      await registerLocalAiCleanups(runner, client, plan);
      const validated = await validateFeatureTask(client, plan);
      return {
        value: validated,
        actual: `feature session exited 0 in ${session.durationMs}ms and persisted the full structured planning state`,
        details: { durationMs: session.durationMs, taskId: validated.taskId },
      };
    }
  );

  await runner.runCase(
    {
      id: 'local-ai.communicate-question',
      area: 'local-ai',
      title: 'Fresh local AI session discovers the handoff and asks a pinned question',
      expected:
        'one question from unit A to unit B with the exact contract revision and readable body',
    },
    async () => {
      const prompt = renderQuestionPrompt(plan, feature);
      const session = await runSessionCase('question', prompt);
      await registerLocalAiCleanups(runner, client, plan);
      const messages = await client.request<{ messages: MessageSummary[] }>(
        `/api/kfactory/tasks/${feature.taskId}/messages`,
        { query: { limit: 100 } }
      );
      const question = messages.body.messages.find(
        message =>
          message.kind === 'question' && message.documentRevisionId === feature.contractRevisionId
      );
      assertSmoke(question !== undefined, 'question session did not post the pinned question');
      return {
        value: undefined,
        actual: `question session exited 0 in ${session.durationMs}ms and posted the pinned question`,
        details: { durationMs: session.durationMs, messageId: question.id },
      };
    }
  );

  const communication = await runner.runCase<CommunicationValidation>(
    {
      id: 'local-ai.communicate-reply',
      area: 'local-ai',
      title:
        'Fresh local AI session replies, clarifies and links context without mutating task state',
      expected:
        'reply resolves open question, task-wide update posted, context link created and old handoff stays readable',
    },
    async () => {
      const session = await runSessionCase('reply');
      await registerLocalAiCleanups(runner, client, plan);
      const validated = await validateCommunication(client, feature);
      return {
        value: validated,
        actual: `reply session exited 0 in ${session.durationMs}ms; reply, update, context link and old handoff verified`,
        details: { durationMs: session.durationMs, messages: 3 },
      };
    }
  );

  await runner.runCase(
    {
      id: 'local-ai.manifest',
      area: 'local-ai',
      title: 'Add local-AI tasks and configurations to the viewer and verify manifest',
      expected:
        'local-AI quick/feature configurations and tasks captured for fresh-session and hard-reloaded viewer checks',
    },
    async () => {
      await registerLocalAiCleanups(runner, client, plan);
      await upsertLocalAiManifests(runner, client, plan, quick, feature, communication);
      return {
        value: undefined,
        actual: 'local-AI configurations and tasks added to the manifest',
        details: { tasks: 2, configurations: 2 },
      };
    }
  );
}

export async function verifyLocalAi(options: {
  config: SmokeConfig;
  runner: SmokeRunner;
  plan: LocalAiPlan;
  fetchImpl?: SmokeFetch;
}): Promise<void> {
  const { config, runner, plan } = options;
  const client = localAiClient(config, options.fetchImpl);
  try {
    await registerLocalAiCleanups(runner, client, plan);
  } catch (error) {
    runner.addOperatorAction(
      `local-ai cleanup inventory refresh failed before verification: ${error instanceof Error ? error.name : 'unknown'}`
    );
  }
  const quick = await runner.runCase<QuickValidation>(
    {
      id: 'local-ai.verify-quick',
      area: 'local-ai',
      title: 'Verify local AI quick task persistence and history',
      expected: 'one-unit no-PRD task with applied edit and journal entries in the deployed API',
    },
    async () => {
      const validated = await validateQuickTask(client, plan);
      return {
        value: validated,
        actual: 'local-AI quick task verified in the deployed API',
        details: { taskId: validated.taskId },
      };
    }
  );
  const feature = await runner.runCase<FeatureValidation>(
    {
      id: 'local-ai.verify-feature',
      area: 'local-ai',
      title: 'Verify local AI structured task, documents, profile pin and handoffs',
      expected:
        'complete feature planning state with revisions, retired document, repin, publication and handoff revisions',
    },
    async () => {
      const validated = await validateFeatureTask(client, plan);
      return {
        value: validated,
        actual: 'local-AI feature task verified in the deployed API',
        details: { taskId: validated.taskId },
      };
    }
  );
  const communication = await runner.runCase<CommunicationValidation>(
    {
      id: 'local-ai.verify-communication',
      area: 'local-ai',
      title: 'Verify local AI question, reply, update, context link and old handoff readback',
      expected:
        'answered question, task-wide update, context link and readable old handoff with no content leaks',
    },
    async () => {
      const validated = await validateCommunication(client, feature);
      return {
        value: validated,
        actual: 'local-AI communication state verified in the deployed API',
        details: { messages: 3 },
      };
    }
  );
  await runner.runCase(
    {
      id: 'local-ai.verify-manifest',
      area: 'local-ai',
      title: 'Refresh manifest with verified local-AI resources',
      expected:
        'local-AI tasks and configuration revisions available to the fresh-session and viewer checks',
    },
    async () => {
      await registerLocalAiCleanups(runner, client, plan);
      await upsertLocalAiManifests(runner, client, plan, quick, feature, communication);
      return {
        value: undefined,
        actual: 'local-AI verification manifest updated',
        details: { tasks: 2, configurations: 2 },
      };
    }
  );
}

export const LOCAL_AI_PROMPT_FILES = PROMPT_FILES;
