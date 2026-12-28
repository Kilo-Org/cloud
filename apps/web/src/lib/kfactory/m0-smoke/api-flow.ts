import { randomUUID } from 'node:crypto';
import {
  maximumSafeParallelWorkflow,
  prdDrivenWorkflow,
  quickFixWorkflow,
} from '../workflows.fixture';
import type {
  AcceptanceDecision,
  AssertionResult,
  ConfigurationJournalEntry,
  ConfigurationRevision,
  ConfigurationSummary,
  ConsumptionSummary,
  ConsumersResult,
  ContextLink,
  DiscoveryRead,
  DocumentRead,
  DocumentRevisionRead,
  DocumentSummary,
  HandoffRead,
  HandoffSummary,
  MessageRead,
  MessageSummary,
  ProfileBinding,
  PublicationDetail,
  PublicationResult,
  PublicationSummary,
  TaskPreview,
  TaskRead,
  TaskSummary,
  TaskTransitionsRead,
  TransitionResult,
} from './api-types';
import {
  compareSmokeContent,
  createSmokeClient,
  smokeIdempotencyKey,
  type SmokeClient,
  type SmokeFetch,
  type SmokeResponse,
} from './client';
import { requireActorToken } from './config';
import {
  assertNoDispatchFields,
  countActions,
  expectEmptyDenied,
  expectErrorCode,
  expectNotFoundWithoutContent,
  readConfigurationJournal,
  readTaskJournal,
  type JsonErrorBody,
} from './flow-helpers';
import { assertSmoke, assertSmokeEqual, type SmokeRunner } from './runner';
import { captureConfigurationManifest, captureTaskSnapshot, toTaskManifest } from './snapshot';
import type { SmokeConfig, SmokeScope, SmokeWorkspaceKey } from './types';

export type ApiSmokeOptions = {
  config: SmokeConfig;
  runner: SmokeRunner;
  fetchImpl?: SmokeFetch;
  requireVersionMetadata?: boolean;
};

type TrackedConfiguration = {
  id: string;
  label: string;
  workspaceKey: SmokeWorkspaceKey;
  client: SmokeClient;
  revisionIds: string[];
};

type TrackedTask = {
  id: string;
  label: string;
  workspaceKey: SmokeWorkspaceKey;
  client: SmokeClient;
};

type FireTransitionInput = {
  target: { kind: 'task' } | { kind: 'unit'; unitId: string };
  transitionId: string;
  expectedVersion: number;
  expectedUnitVersion?: number;
};

export async function runApiSmoke(options: ApiSmokeOptions): Promise<void> {
  const { config, runner } = options;
  const runTag = runner.manifest.runId.slice(0, 8);
  const requireVersionMetadata = options.requireVersionMetadata ?? true;
  const metrics = runner.metrics;

  const tokenA = requireActorToken(config, 'a').token;
  const tokenB = requireActorToken(config, 'b').token;
  const tokenUngranted = requireActorToken(config, 'ungranted').token;

  const scopePersonal: SmokeScope = { kind: 'personal' };
  const scopeX: SmokeScope = { kind: 'organization', organizationId: config.organizationXId };
  const scopeY: SmokeScope = { kind: 'organization', organizationId: config.organizationYId };

  function makeClient(
    actorKey: 'a' | 'b' | 'ungranted',
    token: string,
    scope: SmokeScope
  ): SmokeClient {
    return createSmokeClient({
      baseUrl: config.baseUrl,
      token,
      actorKey,
      scope,
      fetchImpl: options.fetchImpl,
      maxRetries: config.maxRetries,
      metrics,
    });
  }

  const aPersonal = makeClient('a', tokenA, scopePersonal);
  const aX = makeClient('a', tokenA, scopeX);
  const aY = makeClient('a', tokenA, scopeY);
  const bPersonal = makeClient('b', tokenB, scopePersonal);
  const bX = makeClient('b', tokenB, scopeX);
  const bY = makeClient('b', tokenB, scopeY);
  const ungrantedPersonal = makeClient('ungranted', tokenUngranted, scopePersonal);
  const ungrantedX = makeClient('ungranted', tokenUngranted, scopeX);
  const probe = makeClient('a', tokenA, scopePersonal);
  const scopedClients: Array<{ client: SmokeClient; kind: 'personal' | 'organization' }> = [
    { client: aPersonal, kind: 'personal' },
    { client: aX, kind: 'organization' },
    { client: aY, kind: 'organization' },
    { client: bPersonal, kind: 'personal' },
    { client: bX, kind: 'organization' },
    { client: bY, kind: 'organization' },
    { client: ungrantedPersonal, kind: 'personal' },
    { client: ungrantedX, kind: 'organization' },
  ];

  const trackedConfigurations: TrackedConfiguration[] = [];
  const trackedTasks: TrackedTask[] = [];

  const marker = (name: string) => `M0SMOKE_${runTag}_${name}`;
  const newKey = (name: string) => smokeIdempotencyKey(`m0-${runTag}-${name}`);

  runner.ensureWorkspace('a-personal', scopePersonal);
  runner.ensureWorkspace('a-x', scopeX);
  runner.ensureWorkspace('a-y', scopeY);
  runner.ensureWorkspace('b-personal', scopePersonal);
  runner.ensureWorkspace('b-x', scopeX);

  function trackConfig(
    workspaceKey: SmokeWorkspaceKey,
    client: SmokeClient,
    id: string,
    label: string,
    revisionIds: string[]
  ): TrackedConfiguration {
    const entry: TrackedConfiguration = { id, label, workspaceKey, client, revisionIds };
    trackedConfigurations.push(entry);
    runner.addCleanup(workspaceKey, 'configuration', id, label);
    return entry;
  }

  function trackTask(
    workspaceKey: SmokeWorkspaceKey,
    client: SmokeClient,
    id: string,
    label: string
  ): TrackedTask {
    const entry: TrackedTask = { id, label, workspaceKey, client };
    trackedTasks.push(entry);
    runner.addCleanup(workspaceKey, 'task', id, label);
    return entry;
  }

  async function postIdempotent<T>(
    client: SmokeClient,
    path: string,
    idempotencyKey: string,
    body: unknown,
    expectedStatus = 201
  ): Promise<T> {
    const response = await client.request<T>(path, {
      method: 'POST',
      idempotencyKey,
      body,
      expectedStatus,
    });
    return response.body;
  }

  async function patchIdempotent<T>(
    client: SmokeClient,
    path: string,
    idempotencyKey: string,
    body: unknown,
    expectedStatus = 200
  ): Promise<T> {
    const response = await client.request<T>(path, {
      method: 'PATCH',
      idempotencyKey,
      body,
      expectedStatus,
    });
    return response.body;
  }

  async function getTask(client: SmokeClient, taskId: string): Promise<TaskRead> {
    const response = await client.request<TaskRead>(`/api/kfactory/tasks/${taskId}`);
    return response.body;
  }

  async function getTransitions(client: SmokeClient, taskId: string): Promise<TaskTransitionsRead> {
    const response = await client.request<TaskTransitionsRead>(
      `/api/kfactory/tasks/${taskId}/transitions`
    );
    return response.body;
  }

  async function fireTransition(
    client: SmokeClient,
    taskId: string,
    input: FireTransitionInput
  ): Promise<TransitionResult> {
    const response = await client.request<TransitionResult>(
      `/api/kfactory/tasks/${taskId}/transitions`,
      {
        method: 'POST',
        idempotencyKey: newKey(`transition-${input.transitionId}-${input.target.kind}`),
        body: input,
        expectedStatus: 200,
      }
    );
    return response.body;
  }

  function unitTransition(transitions: TaskTransitionsRead, unitId: string) {
    const unit = transitions.units.find(
      item => item.target.kind === 'unit' && item.target.unitId === unitId
    );
    assertSmoke(unit !== undefined, `Missing transition read for unit ${unitId}`);
    return unit;
  }

  async function previewTask(
    client: SmokeClient,
    taskId: string,
    body: unknown,
    expectedStatus = 200
  ): Promise<TaskPreview> {
    const response = await client.request<TaskPreview>(`/api/kfactory/tasks/${taskId}/preview`, {
      method: 'POST',
      body,
      expectedStatus,
    });
    return response.body;
  }

  async function applyTaskEdit(
    client: SmokeClient,
    taskId: string,
    idempotencyKey: string,
    body: unknown
  ): Promise<TaskSummary> {
    return patchIdempotent<TaskSummary>(
      client,
      `/api/kfactory/tasks/${taskId}`,
      idempotencyKey,
      body
    );
  }

  async function readDocumentRevision(
    client: SmokeClient,
    taskId: string,
    documentId: string,
    revisionId: string
  ): Promise<DocumentRevisionRead> {
    const response = await client.request<DocumentRevisionRead>(
      `/api/kfactory/tasks/${taskId}/documents/${documentId}/revisions/${revisionId}`
    );
    return response.body;
  }

  async function downloadDocument(
    client: SmokeClient,
    taskId: string,
    documentId: string,
    revisionId: string
  ): Promise<SmokeResponse<Buffer>> {
    return client.request<Buffer>(
      `/api/kfactory/tasks/${taskId}/documents/${documentId}/revisions/${revisionId}/download`,
      { responseType: 'bytes' }
    );
  }

  async function createDocument(
    client: SmokeClient,
    taskId: string,
    body: Record<string, unknown>,
    expectedStatus = 201
  ): Promise<DocumentSummary> {
    const created = await postIdempotent<DocumentSummary>(
      client,
      `/api/kfactory/tasks/${taskId}/documents`,
      newKey('document-create'),
      body,
      expectedStatus
    );
    return created;
  }

  await runner.runCase(
    {
      id: 'api.preflight.versions',
      area: 'preflight',
      title: 'Record deployment, schema and skill versions',
      expected: 'deployment SHA, migration ledger count and published skill version are recorded',
    },
    async () => {
      assertSmoke(
        config.skillVersion === `kfactory-planning@${config.skillVersionNumber}`,
        'published skill version is malformed'
      );
      assertSmoke(config.skillVersionNumber >= 2, 'published skill must be versioned');
      if (requireVersionMetadata) {
        assertSmoke(
          config.deploymentSha !== null,
          'KFACTORY_M0_DEPLOYMENT_SHA is required for the proof'
        );
        assertSmoke(
          config.schemaMigrations !== null,
          'KFACTORY_M0_SCHEMA_MIGRATIONS is required for the proof'
        );
      }
      const deployment = config.deploymentSha ?? 'unrecorded';
      const schema = config.schemaMigrations ?? 'unrecorded';
      return {
        value: undefined,
        actual: `deployment=${deployment} schemaMigrations=${String(schema)} skill=${config.skillVersion}`,
        details: {
          deploymentSha: config.deploymentSha,
          schemaMigrations: config.schemaMigrations,
          skillVersion: config.skillVersion,
        },
      };
    }
  );

  await runner.runCase(
    {
      id: 'api.access.ungranted-denied',
      area: 'access',
      title: 'Deny an ungranted organization member across Personal and organization scopes',
      expected: 'every list and write probe returns empty private 404 without creating records',
    },
    async () => {
      for (const [label, client] of [
        ['personal', ungrantedPersonal],
        ['organization', ungrantedX],
      ] as const) {
        await expectEmptyDenied(
          client.request<string>('/api/kfactory/configurations', {
            expectedStatus: 404,
            responseType: 'text',
          })
        );
        await expectEmptyDenied(
          client.request<string>('/api/kfactory/tasks', {
            expectedStatus: 404,
            responseType: 'text',
          })
        );
        await expectEmptyDenied(
          client.request<string>('/api/kfactory/configurations', {
            method: 'POST',
            idempotencyKey: newKey(`ungranted-${label}-config`),
            body: {},
            expectedStatus: 404,
            responseType: 'text',
          })
        );
        await expectEmptyDenied(
          client.request<string>('/api/kfactory/tasks', {
            method: 'POST',
            idempotencyKey: newKey(`ungranted-${label}-task`),
            body: {},
            expectedStatus: 404,
            responseType: 'text',
          })
        );
      }
      return {
        value: undefined,
        actual: 'ungranted Personal and organization member probes all returned empty private 404',
      };
    }
  );

  await runner.runCase(
    {
      id: 'api.access.header-validation',
      area: 'access',
      title:
        'Reject malformed, non-canonical, duplicate and foreign scope headers without Personal fallback',
      expected:
        'invalid headers return empty private 404; omitted header selects Personal; valid header selects X',
    },
    async () => {
      const invalidHeaders: Array<[string, string]> = [
        ['malformed', 'not-a-uuid'],
        ['uppercase', config.organizationXId.toUpperCase()],
        ['duplicate', `${config.organizationXId},${config.organizationYId}`],
        ['foreign', randomUUID()],
      ];
      for (const [_label, value] of invalidHeaders) {
        await expectEmptyDenied(
          probe.requestRaw<string>('/api/kfactory/configurations', {
            method: 'GET',
            headers: { 'X-KiloCode-OrganizationId': value },
            expectedStatus: 404,
            responseType: 'text',
          })
        );
      }
      const personalList = await probe.requestRaw<{ configurations: ConfigurationSummary[] }>(
        '/api/kfactory/configurations',
        { headers: {}, expectedStatus: 200 }
      );
      assertSmokeEqual(
        personalList.body.configurations.length,
        0,
        'Personal workspace must be empty before setup'
      );
      assertNoDispatchFields(personalList.body, 'configuration list');
      const orgList = await probe.requestRaw<{ configurations: ConfigurationSummary[] }>(
        '/api/kfactory/configurations',
        {
          headers: { 'X-KiloCode-OrganizationId': config.organizationXId },
          expectedStatus: 200,
        }
      );
      assertSmokeEqual(
        orgList.body.configurations.length,
        0,
        'organization workspace must be empty before setup'
      );
      return {
        value: undefined,
        actual:
          'invalid scope headers denied with empty private 404; Personal and X admitted empty before setup',
      };
    }
  );

  type ConfigEntry = {
    id: string;
    revisions: ConfigurationRevision[];
  };

  type PersonalConfigs = {
    quick: ConfigEntry;
    feature: ConfigEntry;
    parallel: ConfigEntry;
  };

  const personalConfigs = await runner.runCase<PersonalConfigs>(
    {
      id: 'api.config.create-and-revisions',
      area: 'configuration',
      title: 'Create configurations and keep immutable prompt/skill/workflow revisions',
      expected:
        'create/replay/conflict semantics, version-guarded revision history and distinct workflow defaults',
    },
    async () => {
      const quickCreateKey = newKey('config-quick');
      const quickSummary = await postIdempotent<ConfigurationSummary>(
        aPersonal,
        '/api/kfactory/configurations',
        quickCreateKey,
        { workflow: quickFixWorkflow },
        201
      );
      const quickTracked = trackConfig(
        'a-personal',
        aPersonal,
        quickSummary.id,
        'quick configuration',
        [quickSummary.currentRevisionId]
      );
      const quickReplay = await postIdempotent<ConfigurationSummary>(
        aPersonal,
        '/api/kfactory/configurations',
        quickCreateKey,
        { workflow: quickFixWorkflow },
        200
      );
      assertSmokeEqual(
        quickReplay.id,
        quickSummary.id,
        'idempotent configuration replay created another configuration'
      );
      await expectErrorCode(
        aPersonal.request<JsonErrorBody>('/api/kfactory/configurations', {
          method: 'POST',
          idempotencyKey: quickCreateKey,
          body: { workflow: prdDrivenWorkflow },
          expectedStatus: 409,
        }),
        409,
        'idempotency_conflict'
      );
      const quickV1 = (
        await aPersonal.request<ConfigurationRevision>(
          `/api/kfactory/configurations/${quickSummary.id}/revisions/${quickSummary.currentRevisionId}`
        )
      ).body;
      assertSmoke(quickV1.prompt.length > 0, 'starter configuration prompt is empty');
      assertSmokeEqual(quickV1.skills.length, 0, 'starter configuration skills are not empty');
      assertSmokeEqual(
        quickV1.workflow.decompositionStrategy,
        quickFixWorkflow.decompositionStrategy,
        'quick workflow decomposition differs'
      );
      assertSmokeEqual(
        quickV1.workflow.unitMachine.version,
        quickFixWorkflow.unitMachine.version,
        'quick workflow machine differs'
      );
      assertNoDispatchFields(quickSummary, 'configuration summary');

      const quickV2Prompt = `${marker('QUICK_PROMPT_V2')} Orchestrator prompt for quick planning.`;
      const quickV2Skill = {
        name: 'planning-notes',
        text: `${marker('QUICK_SKILL_V2')}: keep exactly one direct unit and no PRD.`,
      };
      const quickReviseKey = newKey('config-quick-v2');
      const quickV2Body = { expectedVersion: 1, prompt: quickV2Prompt, skills: [quickV2Skill] };
      const quickV2Summary = await patchIdempotent<ConfigurationSummary>(
        aPersonal,
        `/api/kfactory/configurations/${quickSummary.id}`,
        quickReviseKey,
        quickV2Body,
        200
      );
      assertSmokeEqual(
        quickV2Summary.version,
        2,
        'quick configuration did not advance to version 2'
      );
      quickTracked.revisionIds.push(quickV2Summary.currentRevisionId);
      const quickV2 = (
        await aPersonal.request<ConfigurationRevision>(
          `/api/kfactory/configurations/${quickSummary.id}/revisions/${quickV2Summary.currentRevisionId}`
        )
      ).body;
      assertSmoke(
        compareSmokeContent(quickV2Prompt, quickV2.prompt).matched,
        'quick prompt revision is not byte-identical'
      );
      assertSmokeEqual(quickV2.skills.length, 1, 'quick configuration skills were not replaced');
      assertSmoke(
        compareSmokeContent(quickV2Skill.text, quickV2.skills[0]?.text ?? '').matched,
        'quick skill revision is not byte-identical'
      );
      const quickV1Again = (
        await aPersonal.request<ConfigurationRevision>(
          `/api/kfactory/configurations/${quickSummary.id}/revisions/${quickV1.id}`
        )
      ).body;
      assertSmoke(
        compareSmokeContent(quickV1.prompt, quickV1Again.prompt).matched,
        'quick revision 1 prompt changed'
      );
      assertSmokeEqual(quickV1Again.skills.length, 0, 'quick revision 1 skills changed');
      await expectErrorCode(
        aPersonal.request<JsonErrorBody>(`/api/kfactory/configurations/${quickSummary.id}`, {
          method: 'PATCH',
          idempotencyKey: newKey('config-quick-stale'),
          body: { expectedVersion: 1, prompt: 'stale configuration edit' },
          expectedStatus: 409,
        }),
        409,
        'stale_version'
      );
      const quickReplayV2 = await patchIdempotent<ConfigurationSummary>(
        aPersonal,
        `/api/kfactory/configurations/${quickSummary.id}`,
        quickReviseKey,
        quickV2Body,
        200
      );
      assertSmokeEqual(
        quickReplayV2.currentRevisionId,
        quickV2Summary.currentRevisionId,
        'configuration edit replay changed the revision'
      );
      await expectErrorCode(
        aPersonal.request<JsonErrorBody>(`/api/kfactory/configurations/${quickSummary.id}`, {
          method: 'PATCH',
          idempotencyKey: quickReviseKey,
          body: { expectedVersion: 1, prompt: 'different configuration edit' },
          expectedStatus: 409,
        }),
        409,
        'idempotency_conflict'
      );

      const featureSummary = await postIdempotent<ConfigurationSummary>(
        aPersonal,
        '/api/kfactory/configurations',
        newKey('config-feature'),
        { workflow: prdDrivenWorkflow },
        201
      );
      const featureTracked = trackConfig(
        'a-personal',
        aPersonal,
        featureSummary.id,
        'feature configuration',
        [featureSummary.currentRevisionId]
      );
      const featureV1 = (
        await aPersonal.request<ConfigurationRevision>(
          `/api/kfactory/configurations/${featureSummary.id}/revisions/${featureSummary.currentRevisionId}`
        )
      ).body;
      assertSmokeEqual(
        featureV1.workflow.decompositionStrategy,
        prdDrivenWorkflow.decompositionStrategy,
        'feature workflow strategy differs'
      );
      assertSmokeEqual(
        featureV1.workflow.documentRoles.join(','),
        prdDrivenWorkflow.documentRoles.join(','),
        'feature workflow roles differ'
      );
      assertSmoke(
        featureV1.workflow.decompositionStrategy !== quickV1.workflow.decompositionStrategy,
        'quick and feature workflow defaults do not differ'
      );
      const featureV2Prompt = `${marker('FEATURE_PROMPT_V2')} Orchestrator prompt for PRD-driven planning.`;
      const featureV2Skill = {
        name: 'prd-review',
        text: `${marker('FEATURE_SKILL_V2')}: require a PRD document role.`,
      };
      const featureV2Summary = await patchIdempotent<ConfigurationSummary>(
        aPersonal,
        `/api/kfactory/configurations/${featureSummary.id}`,
        newKey('config-feature-v2'),
        { expectedVersion: 1, prompt: featureV2Prompt, skills: [featureV2Skill] },
        200
      );
      assertSmokeEqual(featureV2Summary.version, 2, 'feature configuration did not advance');
      featureTracked.revisionIds.push(featureV2Summary.currentRevisionId);
      const featureV2 = (
        await aPersonal.request<ConfigurationRevision>(
          `/api/kfactory/configurations/${featureSummary.id}/revisions/${featureV2Summary.currentRevisionId}`
        )
      ).body;
      assertSmoke(
        compareSmokeContent(featureV2Prompt, featureV2.prompt).matched,
        'feature prompt revision is not byte-identical'
      );
      const featureV1Again = (
        await aPersonal.request<ConfigurationRevision>(
          `/api/kfactory/configurations/${featureSummary.id}/revisions/${featureV1.id}`
        )
      ).body;
      assertSmoke(
        compareSmokeContent(featureV1.prompt, featureV1Again.prompt).matched,
        'feature revision 1 prompt changed'
      );
      assertSmokeEqual(
        featureV2.workflow.decompositionStrategy,
        prdDrivenWorkflow.decompositionStrategy,
        'feature workflow defaults changed after prompt edit'
      );

      const parallelSummary = await postIdempotent<ConfigurationSummary>(
        aPersonal,
        '/api/kfactory/configurations',
        newKey('config-parallel'),
        { workflow: maximumSafeParallelWorkflow },
        201
      );
      trackConfig('a-personal', aPersonal, parallelSummary.id, 'parallel configuration', [
        parallelSummary.currentRevisionId,
      ]);
      const parallelV1 = (
        await aPersonal.request<ConfigurationRevision>(
          `/api/kfactory/configurations/${parallelSummary.id}/revisions/${parallelSummary.currentRevisionId}`
        )
      ).body;
      assertSmokeEqual(
        parallelV1.workflow.consumerChangePolicy,
        maximumSafeParallelWorkflow.consumerChangePolicy,
        'parallel configuration policy differs'
      );
      assertSmoke(
        parallelV1.workflow.documentRoles.includes('contract') &&
          parallelV1.workflow.documentRoles.includes('validation-note'),
        'parallel configuration roles differ'
      );

      return {
        value: {
          quick: { id: quickSummary.id, revisions: [quickV1, quickV2] },
          feature: { id: featureSummary.id, revisions: [featureV1, featureV2] },
          parallel: { id: parallelSummary.id, revisions: [parallelV1] },
        },
        actual:
          'quick, feature and parallel configurations created; revisions byte-identical; workflow defaults distinct',
        details: { quickRevisions: 2, featureRevisions: 2, parallelRevisions: 1 },
      };
    }
  );

  const orgConfigs = await runner.runCase<{ quick: ConfigEntry; feature: ConfigEntry }>(
    {
      id: 'api.config.org-configs',
      area: 'configuration',
      title: 'Create organization workspace configurations',
      expected: 'Quick and Feature configurations created in org X with immutable first revisions',
    },
    async () => {
      const xQuickSummary = await postIdempotent<ConfigurationSummary>(
        aX,
        '/api/kfactory/configurations',
        newKey('config-x-quick'),
        { workflow: quickFixWorkflow },
        201
      );
      runner.addCleanup('a-x', 'configuration', xQuickSummary.id, 'org quick configuration');
      const xQuickV1 = (
        await aX.request<ConfigurationRevision>(
          `/api/kfactory/configurations/${xQuickSummary.id}/revisions/${xQuickSummary.currentRevisionId}`
        )
      ).body;
      const xFeatureSummary = await postIdempotent<ConfigurationSummary>(
        aX,
        '/api/kfactory/configurations',
        newKey('config-x-feature'),
        { workflow: prdDrivenWorkflow },
        201
      );
      runner.addCleanup('a-x', 'configuration', xFeatureSummary.id, 'org feature configuration');
      const xFeatureV1 = (
        await aX.request<ConfigurationRevision>(
          `/api/kfactory/configurations/${xFeatureSummary.id}/revisions/${xFeatureSummary.currentRevisionId}`
        )
      ).body;
      assertSmokeEqual(
        xQuickV1.workflow.decompositionStrategy,
        quickFixWorkflow.decompositionStrategy,
        'organization quick workflow differs'
      );
      assertSmokeEqual(
        xFeatureV1.workflow.decompositionStrategy,
        prdDrivenWorkflow.decompositionStrategy,
        'organization feature workflow differs'
      );
      return {
        value: {
          quick: { id: xQuickSummary.id, revisions: [xQuickV1] },
          feature: { id: xFeatureSummary.id, revisions: [xFeatureV1] },
        },
        actual: 'organization Quick and Feature configurations created and read back',
        details: { configurations: 2 },
      };
    }
  );

  type ProfileState = {
    quickProfileId: string;
    featureProfileId: string;
    quickV3Revision: ConfigurationRevision;
    featureV2Publication: PublicationResult;
    quickV2Publication: PublicationResult;
    quickV3Publication: PublicationResult;
    featureBindingConnected: boolean;
  };

  await runner.runCase<ProfileState>(
    {
      id: 'api.profile.bind-publish',
      area: 'profile',
      title:
        'Create and connect dedicated Personal profiles, publish, replay and republish explicitly',
      expected:
        'Personal-only binding; publish confirms managed items and replays without duplicates; saving without publish does not publish; org bind/publish refused',
    },
    async () => {
      await expectErrorCode(
        aPersonal.request<JsonErrorBody>(
          `/api/kfactory/configurations/${personalConfigs.quick.id}/publish`,
          {
            method: 'POST',
            idempotencyKey: newKey('publish-unbound'),
            body: { revisionId: personalConfigs.quick.revisions[1]?.id ?? '' },
            expectedStatus: 409,
          }
        ),
        409,
        'profile_not_bound'
      );

      const orgBindKey = newKey('org-bind');
      const orgBindBody = { create: { name: `Org bind ${runTag}` } };
      for (let attempt = 0; attempt < 2; attempt += 1) {
        await expectErrorCode(
          aX.request<JsonErrorBody>(`/api/kfactory/configurations/${orgConfigs.quick.id}/profile`, {
            method: 'POST',
            idempotencyKey: orgBindKey,
            body: orgBindBody,
            expectedStatus: 409,
          }),
          409,
          'profile_personal_only'
        );
      }
      await expectErrorCode(
        aX.request<JsonErrorBody>(`/api/kfactory/configurations/${orgConfigs.quick.id}/publish`, {
          method: 'POST',
          idempotencyKey: newKey('org-publish'),
          body: { revisionId: orgConfigs.quick.revisions[0]?.id ?? '' },
          expectedStatus: 409,
        }),
        409,
        'profile_personal_only'
      );
      const xConfigRead = (
        await aX.request<Record<string, unknown>>(
          `/api/kfactory/configurations/${orgConfigs.quick.id}`
        )
      ).body;
      assertSmoke(
        !JSON.stringify(xConfigRead).toLowerCase().includes('profile'),
        'organization configuration read exposed profile metadata'
      );

      const bindName = `KFactory M0 smoke ${runTag}`;
      const quickBindKey = newKey('bind-quick');
      const quickBindBody = { create: { name: bindName } };
      const quickBinding = await postIdempotent<ProfileBinding>(
        aPersonal,
        `/api/kfactory/configurations/${personalConfigs.quick.id}/profile`,
        quickBindKey,
        quickBindBody,
        201
      );
      assertSmokeEqual(
        quickBinding.configurationId,
        personalConfigs.quick.id,
        'profile binding belongs to another configuration'
      );
      assertSmokeEqual(quickBinding.status, 'connected', 'quick profile is not connected');
      assertSmoke(quickBinding.profile.created, 'created profile binding did not report creation');
      assertSmokeEqual(quickBinding.profile.name, bindName, 'created profile name mismatch');
      runner.addCleanup(
        'a-personal',
        'profile',
        quickBinding.profile.id,
        'quick dedicated profile'
      );
      const quickBindingReplay = await postIdempotent<ProfileBinding>(
        aPersonal,
        `/api/kfactory/configurations/${personalConfigs.quick.id}/profile`,
        quickBindKey,
        quickBindBody,
        200
      );
      assertSmokeEqual(
        quickBindingReplay.profile.id,
        quickBinding.profile.id,
        'bind replay returned another profile'
      );
      await expectErrorCode(
        aPersonal.request<JsonErrorBody>(
          `/api/kfactory/configurations/${personalConfigs.quick.id}/profile`,
          {
            method: 'POST',
            idempotencyKey: newKey('bind-quick-again'),
            body: { create: { name: `${bindName} two` } },
            expectedStatus: 409,
          }
        ),
        409,
        'configuration_already_bound'
      );

      let featureBinding: ProfileBinding;
      let featureBindingConnected = false;
      if (config.connectProfileId) {
        const connectKey = newKey('bind-feature-connect');
        const connectBody = { connect: { profileId: config.connectProfileId } };
        featureBinding = await postIdempotent<ProfileBinding>(
          aPersonal,
          `/api/kfactory/configurations/${personalConfigs.feature.id}/profile`,
          connectKey,
          connectBody,
          201
        );
        assertSmokeEqual(
          featureBinding.profile.id,
          config.connectProfileId,
          'connected profile ID mismatch'
        );
        assertSmokeEqual(featureBinding.status, 'connected', 'feature profile is not connected');
        assertSmoke(!featureBinding.profile.created, 'connect binding reported profile creation');
        runner.addCleanup(
          'a-personal',
          'profile',
          featureBinding.profile.id,
          'feature dedicated connected profile'
        );
        const connectReplay = await postIdempotent<ProfileBinding>(
          aPersonal,
          `/api/kfactory/configurations/${personalConfigs.feature.id}/profile`,
          connectKey,
          connectBody,
          200
        );
        assertSmokeEqual(
          connectReplay.profile.id,
          featureBinding.profile.id,
          'connect replay returned another profile'
        );
        featureBindingConnected = true;
      } else {
        runner.recordBlocked(
          {
            id: 'api.profile.personal-connect',
            area: 'profile',
            title: 'Connect an existing dedicated personal profile',
            expected: 'existing dedicated personal profile connected and replay-stable',
          },
          'KFACTORY_M0_CONNECT_PROFILE_ID was not provided'
        );
        featureBinding = await postIdempotent<ProfileBinding>(
          aPersonal,
          `/api/kfactory/configurations/${personalConfigs.feature.id}/profile`,
          newKey('bind-feature-create'),
          { create: { name: `KFactory M0 feature ${runTag}` } },
          201
        );
        runner.addCleanup(
          'a-personal',
          'profile',
          featureBinding.profile.id,
          'feature dedicated profile'
        );
      }
      assertSmoke(
        featureBinding.profile.id !== quickBinding.profile.id,
        'quick and feature configurations share a profile'
      );

      const quickV2Revision = personalConfigs.quick.revisions[1];
      assertSmoke(quickV2Revision !== undefined, 'quick configuration lacks revision 2');
      const quickV2PubKey = newKey('publish-quick-v2');
      const quickV2PubBody = { revisionId: quickV2Revision.id };
      const quickV2Publication = await postIdempotent<PublicationResult>(
        aPersonal,
        `/api/kfactory/configurations/${personalConfigs.quick.id}/publish`,
        quickV2PubKey,
        quickV2PubBody,
        200
      );
      assertSmokeEqual(
        quickV2Publication.status,
        'confirmed',
        'quick revision 2 publication was not confirmed'
      );
      assertSmokeEqual(
        quickV2Publication.revisionId,
        quickV2Revision.id,
        'published revision mismatch'
      );
      assertSmokeEqual(
        quickV2Publication.profileId,
        quickBinding.profile.id,
        'published profile mismatch'
      );
      assertSmokeEqual(
        quickV2Publication.confirmedRevisionId,
        quickV2Revision.id,
        'confirmed revision mismatch'
      );
      assertSmokeEqual(quickV2Publication.issues.length, 0, 'confirmed publication has issues');
      const itemIds = (publication: PublicationResult) =>
        publication.items.map(item => `${item.kind}:${item.name}`);
      assertSmoke(
        itemIds(quickV2Publication).includes('instruction:factory-prompt'),
        'publication missing factory-prompt instruction'
      );
      assertSmoke(
        itemIds(quickV2Publication).includes('skill:planning-notes'),
        'publication missing planning-notes skill'
      );
      assertSmoke(
        !JSON.stringify(quickV2Publication).includes(marker('QUICK_PROMPT_V2')),
        'publication result leaked prompt text'
      );
      assertSmoke(
        !JSON.stringify(quickV2Publication).includes(marker('QUICK_SKILL_V2')),
        'publication result leaked skill text'
      );
      const quickV2PubReplay = await postIdempotent<PublicationResult>(
        aPersonal,
        `/api/kfactory/configurations/${personalConfigs.quick.id}/publish`,
        quickV2PubKey,
        quickV2PubBody,
        200
      );
      assertSmokeEqual(
        quickV2PubReplay.confirmedRevisionId,
        quickV2Revision.id,
        'publish replay changed confirmation'
      );
      assertSmokeEqual(
        quickV2PubReplay.items.length,
        quickV2Publication.items.length,
        'publish replay duplicated managed items'
      );

      const quickV3Prompt = `${marker('QUICK_PROMPT_V3')} Revised quick orchestrator prompt after explicit republish.`;
      const quickV3Skill = {
        name: 'planning-notes-v2',
        text: `${marker('QUICK_SKILL_V3')}: keep one direct unit and verify the header.`,
      };
      const quickV3Summary = await patchIdempotent<ConfigurationSummary>(
        aPersonal,
        `/api/kfactory/configurations/${personalConfigs.quick.id}`,
        newKey('config-quick-v3'),
        { expectedVersion: 2, prompt: quickV3Prompt, skills: [quickV3Skill] },
        200
      );
      assertSmokeEqual(
        quickV3Summary.version,
        3,
        'quick configuration did not advance to version 3'
      );
      const quickV3Revision = (
        await aPersonal.request<ConfigurationRevision>(
          `/api/kfactory/configurations/${personalConfigs.quick.id}/revisions/${quickV3Summary.currentRevisionId}`
        )
      ).body;
      personalConfigs.quick.revisions.push(quickV3Revision);
      const journalAfterSave = await readConfigurationJournal(aPersonal, personalConfigs.quick.id);
      assertSmokeEqual(
        countActions(
          journalAfterSave.entries,
          entry => entry.action === 'publish_configuration_profile'
        ),
        1,
        'saving a configuration without publishing added a publication journal entry'
      );
      const quickV3PubKey = newKey('publish-quick-v3');
      const quickV3PubBody = { revisionId: quickV3Revision.id };
      const quickV3Publication = await postIdempotent<PublicationResult>(
        aPersonal,
        `/api/kfactory/configurations/${personalConfigs.quick.id}/publish`,
        quickV3PubKey,
        quickV3PubBody,
        200
      );
      assertSmokeEqual(
        quickV3Publication.status,
        'confirmed',
        'quick revision 3 publication was not confirmed'
      );
      assertSmokeEqual(
        quickV3Publication.confirmedRevisionId,
        quickV3Revision.id,
        'quick revision 3 confirmation mismatch'
      );
      assertSmoke(
        itemIds(quickV3Publication).includes('skill:planning-notes-v2'),
        'updated publication missing new skill'
      );
      assertSmoke(
        !itemIds(quickV3Publication).includes('skill:planning-notes'),
        'updated publication retained removed skill'
      );
      assertSmokeEqual(
        quickV3Publication.profileId,
        quickBinding.profile.id,
        'republished revision changed the bound profile'
      );
      const quickV3PubReplay = await postIdempotent<PublicationResult>(
        aPersonal,
        `/api/kfactory/configurations/${personalConfigs.quick.id}/publish`,
        quickV3PubKey,
        quickV3PubBody,
        200
      );
      assertSmokeEqual(
        quickV3PubReplay.confirmedRevisionId,
        quickV3Revision.id,
        'republish replay changed confirmation'
      );
      assertSmokeEqual(
        quickV3PubReplay.items.length,
        quickV3Publication.items.length,
        'republish replay duplicated managed items'
      );

      const featureV2Revision = personalConfigs.feature.revisions[1];
      assertSmoke(featureV2Revision !== undefined, 'feature configuration lacks revision 2');
      const featureV2Publication = await postIdempotent<PublicationResult>(
        aPersonal,
        `/api/kfactory/configurations/${personalConfigs.feature.id}/publish`,
        newKey('publish-feature-v2'),
        { revisionId: featureV2Revision.id },
        200
      );
      assertSmokeEqual(
        featureV2Publication.status,
        'confirmed',
        'feature revision 2 publication was not confirmed'
      );
      assertSmokeEqual(
        featureV2Publication.profileId,
        featureBinding.profile.id,
        'feature publication targeted another profile'
      );
      assertSmoke(
        itemIds(featureV2Publication).includes('skill:prd-review'),
        'feature publication missing prd-review skill'
      );
      assertSmoke(
        itemIds(featureV2Publication).includes('instruction:factory-prompt'),
        'feature publication missing factory-prompt instruction'
      );

      return {
        value: {
          quickProfileId: quickBinding.profile.id,
          featureProfileId: featureBinding.profile.id,
          quickV3Revision,
          featureV2Publication,
          quickV2Publication,
          quickV3Publication,
          featureBindingConnected,
        },
        actual:
          'created and connected profiles; confirmed publications replayed without duplicates; save alone did not publish; org bind/publish refused',
        details: {
          quickProfileCreated: true,
          featureProfileConnected: featureBindingConnected,
          quickPublishConfirmed: quickV2Publication.status,
          quickRepublishConfirmed: quickV3Publication.status,
          featurePublishConfirmed: featureV2Publication.status,
        },
      };
    }
  );

  await runner.runCase(
    {
      id: 'api.config.journal',
      area: 'configuration',
      title: 'Read configuration journals with pagination, attribution and redaction',
      expected:
        'create/revise/bind/publish entries match accepted actions, replays add none, no text leaks, cursors are scoped',
    },
    async () => {
      const quickJournal = await readConfigurationJournal(aPersonal, personalConfigs.quick.id, 3);
      assertSmoke(
        quickJournal.pages >= 2,
        'configuration journal did not paginate with a small page size'
      );
      const entries = quickJournal.entries;
      assertSmokeEqual(
        countActions(entries, entry => entry.action === 'create_configuration'),
        1,
        'unexpected create_configuration journal entries'
      );
      assertSmokeEqual(
        countActions(entries, entry => entry.action === 'revise_configuration'),
        2,
        'unexpected revise_configuration journal entries'
      );
      assertSmokeEqual(
        countActions(entries, entry => entry.action === 'create_configuration_profile'),
        1,
        'unexpected profile bind journal entries'
      );
      assertSmokeEqual(
        countActions(entries, entry => entry.action === 'publish_configuration_profile'),
        2,
        'unexpected publish journal entries'
      );
      assertSmoke(
        entries.every(entry => entry.actor.kind === 'user' && !!entry.actor.userId),
        'configuration journal entry lacks real actor attribution'
      );
      const journalJson = JSON.stringify(entries);
      for (const name of [
        'QUICK_PROMPT_V2',
        'QUICK_SKILL_V2',
        'QUICK_PROMPT_V3',
        'QUICK_SKILL_V3',
      ]) {
        assertSmoke(
          !journalJson.includes(marker(name)),
          'configuration journal leaked configuration text'
        );
      }
      await expectErrorCode(
        aPersonal.request<JsonErrorBody>(
          `/api/kfactory/configurations/${personalConfigs.quick.id}/journal`,
          { query: { cursor: 'not-a-cursor' }, expectedStatus: 400 }
        ),
        400,
        'invalid_cursor'
      );
      const featureFirstPage = await aPersonal.request<{
        entries: ConfigurationJournalEntry[];
        nextCursor: string | null;
      }>(`/api/kfactory/configurations/${personalConfigs.feature.id}/journal`, {
        query: { limit: 1 },
      });
      assertSmoke(
        featureFirstPage.body.nextCursor !== null,
        'feature configuration journal lacks a next cursor'
      );
      await expectErrorCode(
        aPersonal.request<JsonErrorBody>(
          `/api/kfactory/configurations/${personalConfigs.quick.id}/journal`,
          { query: { cursor: featureFirstPage.body.nextCursor ?? '' }, expectedStatus: 400 }
        ),
        400,
        'invalid_cursor'
      );
      return {
        value: undefined,
        actual:
          'configuration journal has attributed metadata-only entries; pagination works; foreign cursors rejected',
        details: { pages: quickJournal.pages, entries: entries.length },
      };
    }
  );

  await runner.runCase(
    {
      id: 'api.config.org-isolation',
      area: 'configuration',
      title: 'Isolate configuration lists and reads across Personal, org X and org Y',
      expected:
        'each scope lists only its own configurations; cross-scope and foreign reads return non-disclosing 404',
    },
    async () => {
      const aXList = (
        await aX.request<{ configurations: ConfigurationSummary[] }>('/api/kfactory/configurations')
      ).body.configurations;
      const aPersonalList = (
        await aPersonal.request<{ configurations: ConfigurationSummary[] }>(
          '/api/kfactory/configurations'
        )
      ).body.configurations;
      const xIds = new Set(aXList.map(item => item.id));
      const personalIds = new Set(aPersonalList.map(item => item.id));
      assertSmoke(
        xIds.has(orgConfigs.quick.id) && xIds.has(orgConfigs.feature.id),
        'organization configuration list is missing X configurations'
      );
      assertSmoke(
        !xIds.has(personalConfigs.quick.id) &&
          !xIds.has(personalConfigs.feature.id) &&
          !xIds.has(personalConfigs.parallel.id),
        'organization configuration list exposed Personal configurations'
      );
      assertSmoke(
        personalIds.has(personalConfigs.quick.id) &&
          personalIds.has(personalConfigs.feature.id) &&
          personalIds.has(personalConfigs.parallel.id),
        'Personal configuration list is missing Personal configurations'
      );
      assertSmoke(
        !personalIds.has(orgConfigs.quick.id) && !personalIds.has(orgConfigs.feature.id),
        'Personal configuration list exposed organization configurations'
      );
      assertNoDispatchFields(aXList, 'organization configuration list');
      await expectErrorCode(
        aX.request<JsonErrorBody>(`/api/kfactory/configurations/${personalConfigs.quick.id}`, {
          expectedStatus: 404,
        }),
        404,
        'not_found'
      );
      const bXRead = await bX.request<ConfigurationSummary>(
        `/api/kfactory/configurations/${orgConfigs.feature.id}`,
        { expectedStatus: 200 }
      );
      assertSmokeEqual(
        bXRead.body.id,
        orgConfigs.feature.id,
        'organization member could not read X configuration'
      );
      await expectErrorCode(
        bPersonal.request<JsonErrorBody>(`/api/kfactory/configurations/${orgConfigs.feature.id}`, {
          expectedStatus: 404,
        }),
        404,
        'not_found'
      );
      await expectEmptyDenied(
        bY.request<string>(`/api/kfactory/configurations/${orgConfigs.feature.id}`, {
          expectedStatus: 404,
          responseType: 'text',
        })
      );
      await expectErrorCode(
        aY.request<JsonErrorBody>(`/api/kfactory/configurations/${orgConfigs.feature.id}`, {
          expectedStatus: 404,
        }),
        404,
        'not_found'
      );
      await expectErrorCode(
        probe.requestRaw<JsonErrorBody>(
          `/api/kfactory/configurations/${personalConfigs.quick.id}`,
          {
            headers: { 'X-KiloCode-OrganizationId': config.organizationXId },
            expectedStatus: 404,
          }
        ),
        404,
        'not_found'
      );
      return {
        value: undefined,
        actual:
          'Personal/X lists isolated; B can read X; B Personal/Y, A Y and mismatched header reads denied without fallback',
      };
    }
  );

  type QuickState = { taskId: string; v1RevisionId: string; v1Prompt: string };

  const quickTask = await runner.runCase<QuickState>(
    {
      id: 'api.quick.create-preview-apply',
      area: 'quick',
      title:
        'Create a no-PRD single-unit task, preview an edit without mutation, apply and keep history',
      expected:
        'single direct unit, no milestones/documents, non-mutating preview, one journal effect, byte-identical old revision',
    },
    async () => {
      const quickCurrentRevision = personalConfigs.quick.revisions.at(-1);
      assertSmoke(quickCurrentRevision !== undefined, 'quick configuration lacks a revision');
      const quickPromptV1 = `${marker('QUICK_TASK_PROMPT_V1')} Fix the export header.`;
      const quickDescV1 = `${marker('QUICK_TASK_DESC_V1')} Correct the export header and add a regression check.`;
      const summary = await postIdempotent<TaskSummary>(
        aPersonal,
        '/api/kfactory/tasks',
        newKey('task-quick-create'),
        {
          configurationId: personalConfigs.quick.id,
          configurationRevisionId: quickCurrentRevision.id,
          prompt: quickPromptV1,
          units: [{ id: 'fix', description: quickDescV1 }],
        },
        201
      );
      trackTask('a-personal', aPersonal, summary.id, 'quick task');
      const task = await getTask(aPersonal, summary.id);
      assertSmokeEqual(task.version, 1, 'new quick task did not start at version 1');
      assertSmokeEqual(
        task.state,
        quickFixWorkflow.taskMachine.initial,
        'quick task state mismatch'
      );
      assertSmoke(
        compareSmokeContent(quickPromptV1, task.prompt).matched,
        'quick task prompt is not byte-identical'
      );
      assertSmokeEqual(task.milestones.length, 0, 'quick task unexpectedly has milestones');
      assertSmokeEqual(task.units.length, 1, 'quick task must have one direct unit');
      assertSmokeEqual(task.units[0]?.id, 'fix', 'quick task unit ID mismatch');
      assertSmokeEqual(
        task.units[0]?.state,
        quickFixWorkflow.unitMachine.initial,
        'quick task unit state mismatch'
      );
      assertSmokeEqual(
        task.units[0]?.description,
        quickDescV1,
        'quick task unit description mismatch'
      );
      assertSmokeEqual(task.graph.roots.join(','), 'fix', 'quick task graph roots mismatch');
      assertSmokeEqual(task.graph.ready.join(','), 'fix', 'quick task graph ready mismatch');
      assertNoDispatchFields(task, 'quick task read');
      const emptyDocuments = (
        await aPersonal.request<{ documents: DocumentSummary[] }>(
          `/api/kfactory/tasks/${summary.id}/documents`
        )
      ).body.documents;
      assertSmokeEqual(emptyDocuments.length, 0, 'quick task unexpectedly has documents');
      const transitionsBefore = await getTransitions(aPersonal, summary.id);
      assertSmokeEqual(
        transitionsBefore.task.state,
        quickFixWorkflow.taskMachine.initial,
        'quick transitions task state mismatch'
      );
      assertSmoke(
        transitionsBefore.task.commandEdges.includes('complete'),
        'quick task lacks the manual command edge'
      );
      assertNoDispatchFields(transitionsBefore, 'quick transitions read');
      const journalBefore = await readTaskJournal(aPersonal, summary.id);
      assertSmokeEqual(journalBefore.entries.length, 1, 'new quick task journal is not minimal');
      assertSmokeEqual(
        journalBefore.entries[0]?.action,
        'create_task',
        'quick task creation journal action mismatch'
      );
      assertSmoke(
        !JSON.stringify(journalBefore.entries).includes(marker('QUICK_TASK_PROMPT_V1')),
        'quick task journal leaked prompt text'
      );

      const quickPromptV2 = `${marker('QUICK_TASK_PROMPT_V2')} Fix the export header and verify it.`;
      const quickDescV2 = `${marker('QUICK_TASK_DESC_V2')} Update the header helper and verify.`;
      const editBody = {
        expectedVersion: 1,
        prompt: quickPromptV2,
        units: [
          {
            id: 'fix',
            description: quickDescV2,
            checklist: [
              {
                id: 'chk-header',
                label: `${marker('QUICK_CHECKLIST')} Verify header`,
                done: false,
              },
            ],
          },
        ],
      };
      const preview = await previewTask(aPersonal, summary.id, editBody, 200);
      assertSmoke(preview.changed, 'quick preview reported no change');
      assertSmokeEqual(preview.proposedVersion, 2, 'quick preview proposed version mismatch');
      assertSmoke(
        preview.changes.some(change => change.kind === 'prompt'),
        'quick preview missed the prompt change'
      );
      assertSmoke(
        preview.changes.some(change => change.kind === 'unit' && change.id === 'fix'),
        'quick preview missed the unit change'
      );
      assertSmoke(
        !JSON.stringify(preview).includes(marker('QUICK_TASK_PROMPT_V2')),
        'quick preview response leaked prompt text'
      );
      const afterPreview = await getTask(aPersonal, summary.id);
      assertSmokeEqual(afterPreview.version, 1, 'quick preview mutated the task');
      assertSmoke(
        compareSmokeContent(quickPromptV1, afterPreview.prompt).matched,
        'quick preview changed the prompt'
      );
      assertSmokeEqual(
        afterPreview.units[0]?.checklist.length,
        0,
        'quick preview changed the checklist'
      );
      const journalAfterPreview = await readTaskJournal(aPersonal, summary.id);
      assertSmokeEqual(
        journalAfterPreview.entries.length,
        journalBefore.entries.length,
        'quick preview appended a journal entry'
      );

      const applyKey = newKey('task-quick-apply');
      const applied = await applyTaskEdit(aPersonal, summary.id, applyKey, editBody);
      assertSmokeEqual(applied.version, 2, 'quick task edit did not advance to version 2');
      assertSmoke(
        applied.currentRevisionId !== summary.currentRevisionId,
        'quick edit reused a revision'
      );
      const edited = await getTask(aPersonal, summary.id);
      assertSmokeEqual(edited.version, 2, 'quick task read version mismatch');
      assertSmoke(
        compareSmokeContent(quickPromptV2, edited.prompt).matched,
        'quick edited prompt is not byte-identical'
      );
      assertSmokeEqual(
        edited.units[0]?.description,
        quickDescV2,
        'quick unit edit was not applied'
      );
      assertSmokeEqual(
        edited.units[0]?.checklist.length,
        1,
        'quick checklist edit was not applied'
      );
      assertSmokeEqual(
        edited.units[0]?.checklist[0]?.label,
        `${marker('QUICK_CHECKLIST')} Verify header`,
        'quick checklist label mismatch'
      );
      assertSmokeEqual(
        edited.units[0]?.state,
        quickFixWorkflow.unitMachine.initial,
        'quick edit changed unit state'
      );

      const oldRevision = (
        await aPersonal.request<TaskRead>(
          `/api/kfactory/tasks/${summary.id}/revisions/${summary.currentRevisionId}`
        )
      ).body;
      assertSmokeEqual(oldRevision.version, 1, 'quick old revision version mismatch');
      assertSmoke(
        compareSmokeContent(quickPromptV1, oldRevision.prompt).matched,
        'quick old revision prompt changed'
      );
      assertSmokeEqual(
        oldRevision.units[0]?.description,
        quickDescV1,
        'quick old revision unit description changed'
      );
      assertSmokeEqual(
        oldRevision.units[0]?.checklist.length,
        0,
        'quick old revision checklist changed'
      );

      const replay = await applyTaskEdit(aPersonal, summary.id, applyKey, editBody);
      assertSmokeEqual(replay.version, 2, 'quick edit replay changed the version');
      assertSmokeEqual(
        replay.currentRevisionId,
        applied.currentRevisionId,
        'quick edit replay changed the revision'
      );
      await expectErrorCode(
        aPersonal.request<JsonErrorBody>(`/api/kfactory/tasks/${summary.id}`, {
          method: 'PATCH',
          idempotencyKey: applyKey,
          body: { expectedVersion: 1, prompt: `${marker('QUICK_CONFLICT')} conflict` },
          expectedStatus: 409,
        }),
        409,
        'idempotency_conflict'
      );
      await expectErrorCode(
        aPersonal.request<JsonErrorBody>(`/api/kfactory/tasks/${summary.id}`, {
          method: 'PATCH',
          idempotencyKey: newKey('task-quick-stale'),
          body: { expectedVersion: 1, prompt: `${marker('QUICK_STALE')} stale` },
          expectedStatus: 409,
        }),
        409,
        'stale_version'
      );
      await expectErrorCode(
        aPersonal.request<JsonErrorBody>(`/api/kfactory/tasks/${summary.id}/preview`, {
          method: 'POST',
          body: { expectedVersion: 1, prompt: `${marker('QUICK_STALE_PREVIEW')} stale` },
          expectedStatus: 409,
        }),
        409,
        'stale_version'
      );
      const journalAfter = await readTaskJournal(aPersonal, summary.id, 1);
      assertSmoke(journalAfter.pages >= 2, 'quick task journal did not paginate');
      assertSmokeEqual(
        countActions(journalAfter.entries, entry => entry.action === 'create_task'),
        1,
        'quick task journal create count mismatch'
      );
      assertSmokeEqual(
        countActions(journalAfter.entries, entry => entry.action === 'revise_task'),
        1,
        'quick task journal revise count mismatch after replay'
      );
      const journalText = JSON.stringify(journalAfter.entries);
      for (const name of [
        'QUICK_TASK_PROMPT_V1',
        'QUICK_TASK_DESC_V1',
        'QUICK_TASK_PROMPT_V2',
        'QUICK_TASK_DESC_V2',
        'QUICK_CHECKLIST',
        'QUICK_CONFLICT',
        'QUICK_STALE',
      ]) {
        assertSmoke(
          !journalText.includes(marker(name)),
          'quick task journal leaked prompt or checklist text'
        );
      }
      await expectErrorCode(
        aPersonal.request<JsonErrorBody>(`/api/kfactory/tasks/${summary.id}/journal`, {
          query: { cursor: 'not-a-cursor' },
          expectedStatus: 400,
        }),
        400,
        'invalid_cursor'
      );
      return {
        value: {
          taskId: summary.id,
          v1RevisionId: summary.currentRevisionId,
          v1Prompt: quickPromptV1,
        },
        actual:
          'quick task has one unit and no milestones/docs; preview non-mutating; edit applied; old revision and journal identity verified',
        details: {
          units: 1,
          milestones: 0,
          documents: 0,
          journalEntries: journalAfter.entries.length,
        },
      };
    }
  );

  type FeatureState = {
    taskId: string;
    taskVersion: number;
    v1RevisionId: string;
    v2RevisionId: string;
    v3RevisionId: string;
    prdId: string;
    prdRevisionV1Id: string;
    prdCurrentRevisionId: string;
    contractId: string;
    contractRevisionV1Id: string;
    contractCurrentRevisionId: string;
    jsonId: string;
    extraId: string;
    publicationId: string;
    publicationVersion: number;
    handoffId: string;
    handoffV1RevisionId: string;
    questionId: string;
    contextLinkId: string;
    featureConfigV3RevisionId: string;
  };

  let featureState: FeatureState | undefined;
  function requireFeatureState(): FeatureState {
    assertSmoke(featureState !== undefined, 'feature flow state is unavailable');
    return featureState;
  }

  await runner.runCase<FeatureState>(
    {
      id: 'api.feature.create-milestones-documents',
      area: 'feature',
      title:
        'Create a structured PRD task, wait for PRD, add/revise/retire documents and download exact revision bytes',
      expected:
        'milestone/unit graph and waiting reasons, document scopes/roles/revisions/retirement and byte-exact download headers',
    },
    async () => {
      const featureRevision = personalConfigs.feature.revisions[1];
      assertSmoke(featureRevision !== undefined, 'feature configuration lacks revision 2');
      const featurePrompt = `${marker('FEATURE_TASK_PROMPT')} Plan the export service.`;
      const taskSummary = await postIdempotent<TaskSummary>(
        aPersonal,
        '/api/kfactory/tasks',
        newKey('task-feature-create'),
        {
          configurationId: personalConfigs.feature.id,
          configurationRevisionId: featureRevision.id,
          prompt: featurePrompt,
          milestones: [
            {
              id: 'foundation',
              plan: 'Design the export API and persistence.',
              exitCriteria: 'Contract accepted and units A/B/C complete.',
            },
            { id: 'proof', outline: true },
          ],
          units: [
            {
              id: 'A',
              milestoneId: 'foundation',
              description: 'Write the PRD and export contract.',
            },
            {
              id: 'B',
              milestoneId: 'foundation',
              description: 'Implement the service branch.',
              conditions: [
                { condition: 'builtin:work_item_state', workItemId: 'A', state: 'done' },
              ],
            },
            {
              id: 'C',
              milestoneId: 'foundation',
              description: 'Implement the client branch.',
              conditions: [
                { condition: 'builtin:work_item_state', workItemId: 'A', state: 'done' },
              ],
            },
            {
              id: 'D',
              milestoneId: 'proof',
              description: 'Join both branches.',
              conditions: [
                { condition: 'builtin:work_item_state', workItemId: 'B', state: 'done' },
                { condition: 'builtin:work_item_state', workItemId: 'C', state: 'done' },
              ],
            },
          ],
        },
        201
      );
      trackTask('a-personal', aPersonal, taskSummary.id, 'feature task');
      const task = await getTask(aPersonal, taskSummary.id);
      assertSmokeEqual(task.version, 1, 'feature task did not start at version 1');
      assertSmokeEqual(task.milestones.length, 2, 'feature task milestone count mismatch');
      assertSmoke(task.milestones[0]?.outline === false, 'first milestone is not detailed');
      assertSmoke(task.milestones[1]?.outline === true, 'second milestone is not outlined');
      assertSmokeEqual(task.milestones[1]?.plan, null, 'outline milestone unexpectedly has a plan');
      assertSmokeEqual(task.units.length, 4, 'feature task unit count mismatch');
      assertSmokeEqual(task.graph.roots.join(','), 'A', 'feature task graph roots mismatch');
      assertSmokeEqual(
        task.graph.children.A?.sort().join(','),
        'B,C',
        'feature graph children mismatch'
      );
      assertSmokeEqual(task.graph.joins.join(','), 'D', 'feature graph joins mismatch');
      assertSmokeEqual(task.graph.ready.join(','), 'A', 'feature graph ready mismatch');
      assertSmokeEqual(
        task.units.find(unit => unit.id === 'D')?.milestoneId,
        'proof',
        'join unit milestone membership mismatch'
      );
      assertNoDispatchFields(task, 'feature task read');
      const initialTransitions = await getTransitions(aPersonal, taskSummary.id);
      assertSmokeEqual(initialTransitions.task.state, 'open', 'feature task state mismatch');
      assertSmoke(
        initialTransitions.task.waitingReasons.some(
          reason =>
            reason.conditionId === 'prd-present' && reason.reason === 'document_role_missing'
        ),
        'task did not wait for the PRD role before it was supplied'
      );
      assertSmoke(
        unitTransition(initialTransitions, 'A').waitingReasons.some(
          reason =>
            reason.conditionId === 'prd-present' && reason.reason === 'document_role_missing'
        ),
        'unit A did not wait for the PRD role before it was supplied'
      );
      assertSmoke(
        unitTransition(initialTransitions, 'D').readyTransitions.length === 0,
        'join unit unexpectedly ready before prerequisites'
      );
      assertNoDispatchFields(initialTransitions, 'feature transitions read');
      const emptyDocuments = (
        await aPersonal.request<{ documents: DocumentSummary[] }>(
          `/api/kfactory/tasks/${taskSummary.id}/documents`
        )
      ).body;
      assertSmokeEqual(emptyDocuments.documents.length, 0, 'feature task started with documents');

      const prdContentV1 = `# Export PRD\n\n${marker('PRD_V1')}\n`;
      const prd = await createDocument(aPersonal, taskSummary.id, {
        name: 'docs/prd.md',
        role: 'prd',
        mediaType: 'text/markdown',
        content: prdContentV1,
      });
      runner.addCleanup('a-personal', 'document', prd.id, 'PRD document');
      assertSmokeEqual(prd.version, 1, 'new PRD document version mismatch');
      assertSmokeEqual(prd.currentRevision.role, 'prd', 'PRD role mismatch');
      assertSmokeEqual(prd.currentRevision.mediaType, 'text/markdown', 'PRD media type mismatch');
      const prdDetail = (
        await aPersonal.request<DocumentRead>(
          `/api/kfactory/tasks/${taskSummary.id}/documents/${prd.id}`
        )
      ).body;
      assertSmoke(
        compareSmokeContent(prdContentV1, prdDetail.content).matched,
        'PRD document read is not byte-identical'
      );
      assertSmokeEqual(prdDetail.revisions.length, 1, 'new PRD document revision index mismatch');
      const afterPrdTransitions = await getTransitions(aPersonal, taskSummary.id);
      assertSmokeEqual(
        afterPrdTransitions.task.readyTransitions.join(','),
        'plan',
        'task did not become plan-ready after PRD'
      );
      assertSmokeEqual(
        unitTransition(afterPrdTransitions, 'A').readyTransitions.join(','),
        'submit-plan',
        'unit A did not become plan-submittable after PRD'
      );
      assertSmokeEqual(
        unitTransition(afterPrdTransitions, 'B').readyTransitions.length,
        0,
        'dependent unit unexpectedly ready before prerequisite'
      );

      const contractContentV1 = `contract: export\n${marker('CONTRACT_V1')}\n`;
      const contract = await createDocument(aPersonal, taskSummary.id, {
        name: 'contracts/export.yaml',
        role: 'contract',
        mediaType: 'application/yaml',
        content: contractContentV1,
      });
      runner.addCleanup('a-personal', 'document', contract.id, 'contract document');
      const jsonContentV1 = `{"marker":"${marker('JSON_V1')}","retry":false}\n`;
      const jsonDoc = await createDocument(aPersonal, taskSummary.id, {
        name: 'data/policy.json',
        mediaType: 'application/json',
        content: jsonContentV1,
      });
      runner.addCleanup('a-personal', 'document', jsonDoc.id, 'JSON document');
      const noteContentV1 = `${marker('VALIDATION_NOTE_V1')}\n`;
      const noteDoc = await createDocument(aPersonal, taskSummary.id, {
        name: 'validation-note.md',
        unitId: 'A',
        role: 'validation-note',
        mediaType: 'text/markdown',
        content: noteContentV1,
      });
      runner.addCleanup('a-personal', 'document', noteDoc.id, 'validation note');
      const retiredContent = `${marker('RETIRED_V1')}\n`;
      const extraDoc = await createDocument(aPersonal, taskSummary.id, {
        name: 'notes/retired.md',
        mediaType: 'text/markdown',
        content: retiredContent,
      });
      runner.addCleanup('a-personal', 'document', extraDoc.id, 'retired extra document');

      const roleFiltered = (
        await aPersonal.request<{ documents: DocumentSummary[] }>(
          `/api/kfactory/tasks/${taskSummary.id}/documents`,
          { query: { role: 'prd' } }
        )
      ).body.documents;
      assertSmokeEqual(roleFiltered.length, 1, 'document role filter mismatch');
      assertSmokeEqual(roleFiltered[0]?.id, prd.id, 'document role filter returned wrong document');
      const unitFiltered = (
        await aPersonal.request<{ documents: DocumentSummary[] }>(
          `/api/kfactory/tasks/${taskSummary.id}/documents`,
          { query: { unitId: 'A' } }
        )
      ).body.documents;
      assertSmokeEqual(unitFiltered.length, 1, 'document unit filter mismatch');
      assertSmokeEqual(
        unitFiltered[0]?.id,
        noteDoc.id,
        'document unit filter returned wrong document'
      );
      const docPageOne = await aPersonal.request<{
        documents: DocumentSummary[];
        nextCursor: string | null;
      }>(`/api/kfactory/tasks/${taskSummary.id}/documents`, { query: { limit: 1 } });
      assertSmokeEqual(docPageOne.body.documents.length, 1, 'document paging first page mismatch');
      assertSmoke(docPageOne.body.nextCursor !== null, 'document paging lacks next cursor');
      const docPageTwo = await aPersonal.request<{
        documents: DocumentSummary[];
        nextCursor: string | null;
      }>(`/api/kfactory/tasks/${taskSummary.id}/documents`, {
        query: { limit: 1, cursor: docPageOne.body.nextCursor ?? '' },
      });
      assertSmokeEqual(docPageTwo.body.documents.length, 1, 'document paging second page mismatch');
      assertSmoke(
        docPageTwo.body.documents[0]?.id !== docPageOne.body.documents[0]?.id,
        'document paging repeated the first document'
      );
      await expectErrorCode(
        aPersonal.request<JsonErrorBody>(`/api/kfactory/tasks/${taskSummary.id}/documents`, {
          query: { cursor: 'not-a-cursor' },
          expectedStatus: 400,
        }),
        400,
        'invalid_cursor'
      );
      await expectErrorCode(
        aPersonal.request<JsonErrorBody>(`/api/kfactory/tasks/${taskSummary.id}/documents`, {
          query: { role: 'prd', cursor: docPageOne.body.nextCursor ?? '' },
          expectedStatus: 400,
        }),
        400,
        'invalid_cursor'
      );

      const prdDownload = await downloadDocument(
        aPersonal,
        taskSummary.id,
        prd.id,
        prd.currentRevision.id
      );
      assertSmoke(
        compareSmokeContent(prdContentV1, prdDownload.body).matched,
        'PRD download bytes differ from the saved revision'
      );
      assertSmoke(
        (prdDownload.headers.get('cache-control') ?? '').includes('no-store'),
        'download lacks no-store cache control'
      );
      assertSmoke(
        (prdDownload.headers.get('content-disposition') ?? '').includes(
          'attachment; filename="prd.md"'
        ),
        'download lacks attachment disposition'
      );
      assertSmoke(
        (prdDownload.headers.get('content-type') ?? '').startsWith('text/markdown'),
        'download media type mismatch'
      );
      assertSmokeEqual(
        prdDownload.headers.get('x-content-type-options'),
        'nosniff',
        'download missing nosniff header'
      );
      const headDownload = await aPersonal.request<string>(
        `/api/kfactory/tasks/${taskSummary.id}/documents/${prd.id}/revisions/${prd.currentRevision.id}/download`,
        { method: 'HEAD', responseType: 'empty', expectedStatus: 200 }
      );
      assertSmoke(
        (headDownload.headers.get('content-disposition') ?? '').includes('attachment'),
        'HEAD download lacks attachment disposition'
      );

      const prdContentV2 = `# Export PRD\n\n${marker('PRD_V1')}\n- ${marker('PRD_V2')}\n`;
      const prdV2 = await patchIdempotent<DocumentSummary>(
        aPersonal,
        `/api/kfactory/tasks/${taskSummary.id}/documents/${prd.id}`,
        newKey('doc-prd-revise'),
        { expectedVersion: 1, content: prdContentV2 },
        200
      );
      assertSmokeEqual(prdV2.version, 2, 'PRD did not advance to version 2');
      const prdOld = await readDocumentRevision(
        aPersonal,
        taskSummary.id,
        prd.id,
        prd.currentRevision.id
      );
      assertSmoke(
        compareSmokeContent(prdContentV1, prdOld.content).matched,
        'PRD old revision bytes changed'
      );
      const prdNew = await readDocumentRevision(
        aPersonal,
        taskSummary.id,
        prd.id,
        prdV2.currentRevision.id
      );
      assertSmoke(
        compareSmokeContent(prdContentV2, prdNew.content).matched,
        'PRD new revision bytes differ'
      );
      await expectErrorCode(
        aPersonal.request<JsonErrorBody>(
          `/api/kfactory/tasks/${taskSummary.id}/documents/${prd.id}`,
          {
            method: 'PATCH',
            idempotencyKey: newKey('doc-prd-stale'),
            body: { expectedVersion: 1, content: 'stale document revision' },
            expectedStatus: 409,
          }
        ),
        409,
        'stale_version'
      );

      const contractContentV2 = `contract: export\n${marker('CONTRACT_V1')}\n- ${marker('CONTRACT_V2')}\n`;
      const contractV2 = await patchIdempotent<DocumentSummary>(
        aPersonal,
        `/api/kfactory/tasks/${taskSummary.id}/documents/${contract.id}`,
        newKey('doc-contract-revise'),
        { expectedVersion: 1, content: contractContentV2 },
        200
      );
      assertSmokeEqual(contractV2.version, 2, 'contract did not advance to version 2');
      const jsonContentV2 = `{"marker":"${marker('JSON_V1')}","revised":"${marker('JSON_V2')}"}\n`;
      const jsonV2 = await patchIdempotent<DocumentSummary>(
        aPersonal,
        `/api/kfactory/tasks/${taskSummary.id}/documents/${jsonDoc.id}`,
        newKey('doc-json-revise'),
        { expectedVersion: 1, content: jsonContentV2 },
        200
      );
      assertSmokeEqual(jsonV2.version, 2, 'JSON document did not advance to version 2');
      const noteContentV2 = `${marker('VALIDATION_NOTE_V1')}\n- ${marker('VALIDATION_NOTE_V2')}\n`;
      const noteV2 = await patchIdempotent<DocumentSummary>(
        aPersonal,
        `/api/kfactory/tasks/${taskSummary.id}/documents/${noteDoc.id}`,
        newKey('doc-note-revise'),
        { expectedVersion: 1, content: noteContentV2 },
        200
      );
      assertSmokeEqual(noteV2.version, 2, 'validation note did not advance to version 2');
      const contractOld = await readDocumentRevision(
        aPersonal,
        taskSummary.id,
        contract.id,
        contract.currentRevision.id
      );
      assertSmoke(
        compareSmokeContent(contractContentV1, contractOld.content).matched,
        'contract old revision bytes changed'
      );
      const jsonOld = await readDocumentRevision(
        aPersonal,
        taskSummary.id,
        jsonDoc.id,
        jsonDoc.currentRevision.id
      );
      assertSmoke(
        compareSmokeContent(jsonContentV1, jsonOld.content).matched,
        'JSON old revision bytes changed'
      );
      const noteOld = await readDocumentRevision(
        aPersonal,
        taskSummary.id,
        noteDoc.id,
        noteDoc.currentRevision.id
      );
      assertSmoke(
        compareSmokeContent(noteContentV1, noteOld.content).matched,
        'validation note old revision bytes changed'
      );

      const retired = await postIdempotent<DocumentSummary>(
        aPersonal,
        `/api/kfactory/tasks/${taskSummary.id}/documents/${extraDoc.id}/retire`,
        newKey('doc-extra-retire'),
        { expectedVersion: 1 },
        200
      );
      assertSmoke(retired.retiredAt !== null, 'retired document lacks retiredAt');
      const defaultList = (
        await aPersonal.request<{ documents: DocumentSummary[] }>(
          `/api/kfactory/tasks/${taskSummary.id}/documents`
        )
      ).body.documents;
      assertSmoke(
        !defaultList.some(doc => doc.id === extraDoc.id),
        'default document list included a retired document'
      );
      const retiredList = (
        await aPersonal.request<{ documents: DocumentSummary[] }>(
          `/api/kfactory/tasks/${taskSummary.id}/documents`,
          { query: { status: 'retired' } }
        )
      ).body.documents;
      assertSmoke(
        retiredList.some(doc => doc.id === extraDoc.id),
        'retired status filter missed the retired document'
      );
      const allList = (
        await aPersonal.request<{ documents: DocumentSummary[] }>(
          `/api/kfactory/tasks/${taskSummary.id}/documents`,
          { query: { status: 'all' } }
        )
      ).body.documents;
      assertSmokeEqual(allList.length, 5, 'status=all document list mismatch');
      const retiredDetail = (
        await aPersonal.request<DocumentRead>(
          `/api/kfactory/tasks/${taskSummary.id}/documents/${extraDoc.id}`
        )
      ).body;
      assertSmoke(
        compareSmokeContent(retiredContent, retiredDetail.content).matched,
        'retired document revision bytes changed'
      );
      const retiredDownload = await downloadDocument(
        aPersonal,
        taskSummary.id,
        extraDoc.id,
        retiredDetail.currentRevision.id
      );
      assertSmoke(
        compareSmokeContent(retiredContent, retiredDownload.body).matched,
        'retired document download bytes changed'
      );
      await expectErrorCode(
        aPersonal.request<JsonErrorBody>(
          `/api/kfactory/tasks/${taskSummary.id}/documents/${extraDoc.id}`,
          {
            method: 'PATCH',
            idempotencyKey: newKey('doc-retired-revise'),
            body: { expectedVersion: 2, content: 'revise retired doc' },
            expectedStatus: 409,
          }
        ),
        409,
        'document_retired'
      );
      await expectErrorCode(
        aPersonal.request<JsonErrorBody>(
          `/api/kfactory/tasks/${taskSummary.id}/documents/${extraDoc.id}/retire`,
          {
            method: 'POST',
            idempotencyKey: newKey('doc-retired-retire'),
            body: { expectedVersion: 2 },
            expectedStatus: 409,
          }
        ),
        409,
        'document_retired'
      );

      const state: FeatureState = {
        taskId: taskSummary.id,
        taskVersion: 1,
        v1RevisionId: taskSummary.currentRevisionId,
        v2RevisionId: '',
        v3RevisionId: '',
        prdId: prd.id,
        prdRevisionV1Id: prd.currentRevision.id,
        prdCurrentRevisionId: prdV2.currentRevision.id,
        contractId: contract.id,
        contractRevisionV1Id: contract.currentRevision.id,
        contractCurrentRevisionId: contractV2.currentRevision.id,
        jsonId: jsonDoc.id,
        extraId: extraDoc.id,
        publicationId: '',
        publicationVersion: 0,
        handoffId: '',
        handoffV1RevisionId: '',
        questionId: '',
        contextLinkId: '',
        featureConfigV3RevisionId: '',
      };
      featureState = state;
      return {
        value: state,
        actual:
          'structured task waits for PRD role; five documents created, revised and filtered; retired document retained; downloads byte-exact with required headers',
        details: { documents: 5, activeDocuments: 4, retiredDocuments: 1 },
      };
    }
  );

  await runner.runCase(
    {
      id: 'api.feature.plan-edit-and-pin',
      area: 'feature',
      title:
        'Edit plans, exit criteria, instructions and checklist; keep the pin fixed then preview and repin',
      expected:
        'non-mutating preview, immutable old revision, newer profile revision and machine change, explicit preview/repin with old pin preserved',
    },
    async () => {
      const feature = requireFeatureState();
      const foundationPlanV2 = `${marker('FOUNDATION_PLAN_V2')} Design the export API, persistence and idempotency.`;
      const foundationExitV2 = `${marker('FOUNDATION_EXIT_V2')} Contract accepted and units A/B/C complete.`;
      const proofPlanV2 = `${marker('PROOF_PLAN_V2')} Validate both branches together against the contract.`;
      const proofExitV2 = `${marker('PROOF_EXIT_V2')} Join D complete with a validation note.`;
      const unitADescV2 = `${marker('UNIT_A_V2')} Write the PRD, export contract and validation note.`;
      const unitDDescV2 = `${marker('UNIT_D_V2')} Join both consumer branches and validate.`;
      const checklistLabel = `${marker('CHECK_A1')} Contract drafted`;
      const editBody = {
        expectedVersion: 1,
        milestones: [
          { id: 'foundation', plan: foundationPlanV2, exitCriteria: foundationExitV2 },
          { id: 'proof', plan: proofPlanV2, exitCriteria: proofExitV2 },
        ],
        units: [
          {
            id: 'A',
            milestoneId: 'foundation',
            description: unitADescV2,
            checklist: [{ id: 'chk-a1', label: checklistLabel, done: false }],
          },
          {
            id: 'B',
            milestoneId: 'foundation',
            description: 'Implement the service branch.',
            conditions: [{ condition: 'builtin:work_item_state', workItemId: 'A', state: 'done' }],
          },
          {
            id: 'C',
            milestoneId: 'foundation',
            description: 'Implement the client branch.',
            conditions: [{ condition: 'builtin:work_item_state', workItemId: 'A', state: 'done' }],
          },
          {
            id: 'D',
            milestoneId: 'proof',
            description: unitDDescV2,
            conditions: [
              { condition: 'builtin:work_item_state', workItemId: 'B', state: 'done' },
              { condition: 'builtin:work_item_state', workItemId: 'C', state: 'done' },
            ],
          },
        ],
      };
      const journalBefore = await readTaskJournal(aPersonal, feature.taskId);
      const preview = await previewTask(aPersonal, feature.taskId, editBody, 200);
      assertSmoke(preview.changed, 'feature plan preview reported no change');
      assertSmokeEqual(preview.proposedVersion, 2, 'feature plan preview version mismatch');
      assertSmoke(
        preview.changes.some(change => change.kind === 'milestone' && change.id === 'proof'),
        'feature plan preview missed the proof milestone change'
      );
      assertSmoke(
        preview.changes.some(change => change.kind === 'unit' && change.id === 'A'),
        'feature plan preview missed unit A'
      );
      const beforeApply = await getTask(aPersonal, feature.taskId);
      assertSmokeEqual(beforeApply.version, 1, 'feature plan preview mutated the task');
      assertSmoke(
        beforeApply.milestones[1]?.outline === true,
        'feature plan preview changed milestones'
      );
      assertSmokeEqual(
        beforeApply.units.find(unit => unit.id === 'A')?.checklist.length,
        0,
        'feature plan preview changed the checklist'
      );
      const journalAfterPreview = await readTaskJournal(aPersonal, feature.taskId);
      assertSmokeEqual(
        journalAfterPreview.entries.length,
        journalBefore.entries.length,
        'feature plan preview appended a journal entry'
      );
      const applied = await applyTaskEdit(
        aPersonal,
        feature.taskId,
        newKey('task-feature-plan-edit'),
        editBody
      );
      assertSmokeEqual(applied.version, 2, 'feature plan edit did not advance to version 2');
      feature.taskVersion = 2;
      feature.v2RevisionId = applied.currentRevisionId;
      const updated = await getTask(aPersonal, feature.taskId);
      assertSmokeEqual(
        updated.milestones[0]?.plan,
        foundationPlanV2,
        'foundation plan edit missing'
      );
      assertSmokeEqual(
        updated.milestones[0]?.exitCriteria,
        foundationExitV2,
        'foundation exit criteria edit missing'
      );
      assertSmoke(beforeApply.milestones[1]?.outline === true, 'proof milestone was not outlined');
      assertSmoke(updated.milestones[1]?.outline === false, 'proof milestone was not detailed');
      assertSmokeEqual(updated.milestones[1]?.plan, proofPlanV2, 'proof plan edit missing');
      assertSmokeEqual(updated.milestones[1]?.exitCriteria, proofExitV2, 'proof exit edit missing');
      assertSmokeEqual(
        updated.units.find(unit => unit.id === 'A')?.description,
        unitADescV2,
        'unit A instruction edit missing'
      );
      assertSmokeEqual(
        updated.units.find(unit => unit.id === 'D')?.description,
        unitDDescV2,
        'unit D instruction edit missing'
      );
      assertSmokeEqual(
        updated.units.find(unit => unit.id === 'A')?.checklist[0]?.label,
        checklistLabel,
        'unit A checklist edit missing'
      );
      assertSmokeEqual(updated.graph.joins.join(','), 'D', 'feature graph join changed after edit');
      assertSmokeEqual(
        updated.graph.roots.join(','),
        'A',
        'feature graph roots changed after edit'
      );
      const oldRevision = (
        await aPersonal.request<TaskRead>(
          `/api/kfactory/tasks/${feature.taskId}/revisions/${feature.v1RevisionId}`
        )
      ).body;
      assertSmokeEqual(
        oldRevision.milestones[1]?.outline,
        true,
        'old task revision outline changed'
      );
      assertSmokeEqual(oldRevision.milestones[1]?.plan, null, 'old task revision plan changed');
      assertSmokeEqual(
        oldRevision.units.find(unit => unit.id === 'A')?.checklist.length,
        0,
        'old task revision checklist changed'
      );

      const featureWorkflowV3 = {
        ...prdDrivenWorkflow,
        unitMachine: { ...prdDrivenWorkflow.unitMachine, version: 2 },
      };
      const featurePromptV3 = `${marker('FEATURE_PROMPT_V3')} Orchestrator prompt with the changed unit machine.`;
      const featureSkillV3 = {
        name: 'prd-review-v2',
        text: `${marker('FEATURE_SKILL_V3')}: require the PRD role and update the plan.`,
      };
      const featureV3Summary = await patchIdempotent<ConfigurationSummary>(
        aPersonal,
        `/api/kfactory/configurations/${personalConfigs.feature.id}`,
        newKey('config-feature-v3'),
        {
          expectedVersion: 2,
          prompt: featurePromptV3,
          skills: [featureSkillV3],
          workflow: featureWorkflowV3,
        },
        200
      );
      assertSmokeEqual(featureV3Summary.version, 3, 'feature configuration did not advance to v3');
      const featureV3Revision = (
        await aPersonal.request<ConfigurationRevision>(
          `/api/kfactory/configurations/${personalConfigs.feature.id}/revisions/${featureV3Summary.currentRevisionId}`
        )
      ).body;
      assertSmokeEqual(
        featureV3Revision.workflow.unitMachine.version,
        2,
        'feature configuration machine version did not change'
      );
      personalConfigs.feature.revisions.push(featureV3Revision);
      feature.featureConfigV3RevisionId = featureV3Revision.id;
      const featureConfigV2RevisionId = personalConfigs.feature.revisions[1]?.id ?? '';

      const pinned = await getTask(aPersonal, feature.taskId);
      assertSmokeEqual(
        pinned.configurationRevisionId,
        featureConfigV2RevisionId,
        'saving a newer profile silently moved the task pin'
      );
      assertSmokeEqual(pinned.machineVersion, 1, 'saving a newer profile changed the task machine');
      assertSmokeEqual(pinned.version, 2, 'saving a newer profile changed the task version');

      const repinBody = {
        expectedVersion: 2,
        configurationId: personalConfigs.feature.id,
        configurationRevisionId: featureV3Revision.id,
      };
      const repinPreview = await previewTask(aPersonal, feature.taskId, repinBody, 200);
      assertSmoke(repinPreview.changed, 'repin preview reported no change');
      assertSmokeEqual(repinPreview.proposedVersion, 3, 'repin preview version mismatch');
      assertSmoke(
        repinPreview.changes.some(change => change.kind === 'configuration_pin'),
        'repin preview missed the configuration pin change'
      );
      const stillPinned = await getTask(aPersonal, feature.taskId);
      assertSmokeEqual(stillPinned.version, 2, 'repin preview mutated the task');
      assertSmokeEqual(
        stillPinned.configurationRevisionId,
        featureConfigV2RevisionId,
        'repin preview changed the pin'
      );
      const repinned = await applyTaskEdit(
        aPersonal,
        feature.taskId,
        newKey('task-feature-repin'),
        repinBody
      );
      assertSmokeEqual(repinned.version, 3, 'repin did not advance the task to version 3');
      feature.taskVersion = 3;
      feature.v3RevisionId = repinned.currentRevisionId;
      const repinnedTask = await getTask(aPersonal, feature.taskId);
      assertSmokeEqual(
        repinnedTask.configurationRevisionId,
        featureV3Revision.id,
        'repin did not move the task pin'
      );
      assertSmokeEqual(
        repinnedTask.machineVersion,
        2,
        'repin did not move the task machine version'
      );
      assertSmoke(
        repinnedTask.units.every(unit => unit.machineVersion === 2),
        'repin did not move unit machine versions'
      );
      const oldTaskRevision = (
        await aPersonal.request<TaskRead>(
          `/api/kfactory/tasks/${feature.taskId}/revisions/${feature.v2RevisionId}`
        )
      ).body;
      assertSmokeEqual(
        oldTaskRevision.configurationRevisionId,
        featureConfigV2RevisionId,
        'old task revision pin changed after repin'
      );
      assertSmokeEqual(oldTaskRevision.machineVersion, 1, 'old task revision machine changed');

      const journal = await readTaskJournal(aPersonal, feature.taskId);
      assertSmokeEqual(
        countActions(journal.entries, entry => entry.action === 'create_task'),
        1,
        'feature task create journal count mismatch'
      );
      assertSmokeEqual(
        countActions(journal.entries, entry => entry.action === 'revise_task'),
        2,
        'feature task revise journal count mismatch'
      );
      assertSmokeEqual(
        countActions(journal.entries, entry => entry.action === 'create_document'),
        5,
        'feature task create_document journal count mismatch'
      );
      assertSmokeEqual(
        countActions(journal.entries, entry => entry.action === 'revise_document'),
        4,
        'feature task revise_document journal count mismatch'
      );
      assertSmokeEqual(
        countActions(journal.entries, entry => entry.action === 'retire_document'),
        1,
        'feature task retire_document journal count mismatch'
      );
      assertSmoke(
        journal.entries.every(entry => entry.actor.kind === 'user' && !!entry.actor.userId),
        'feature task journal lacks actor attribution'
      );
      const journalText = JSON.stringify(journal.entries);
      for (const name of [
        'FOUNDATION_PLAN_V2',
        'PROOF_PLAN_V2',
        'UNIT_A_V2',
        'UNIT_D_V2',
        'CHECK_A1',
        'PRD_V1',
        'PRD_V2',
        'CONTRACT_V1',
        'CONTRACT_V2',
        'FEATURE_TASK_PROMPT',
        'FEATURE_PROMPT_V3',
      ]) {
        assertSmoke(
          !journalText.includes(marker(name)),
          'feature journal leaked task or document text'
        );
      }
      return {
        value: undefined,
        actual:
          'plan, exit criteria, instructions and checklist edited; newer profile/machine saved; pin stayed fixed until explicit preview/repin; history and journal redaction verified',
        details: { taskVersions: 3, documents: 5, journalEntries: journal.entries.length },
      };
    }
  );

  await runner.runCase(
    {
      id: 'api.feature.branch-communicate',
      area: 'feature',
      title:
        'Publish a contract, exchange messages, context links and handoffs, and advance producer readiness',
      expected:
        'acceptance and waiting reasons, pinned message/reply/open questions, no content leaks, context links do not schedule, handoff revisions stay readable',
    },
    async () => {
      const feature = requireFeatureState();
      const currentTask = await getTask(aPersonal, feature.taskId);
      const unitA = currentTask.units.find(unit => unit.id === 'A');
      assertSmoke(unitA !== undefined, 'feature task lacks unit A');
      const planned = await fireTransition(aPersonal, feature.taskId, {
        target: { kind: 'task' },
        transitionId: 'plan',
        expectedVersion: feature.taskVersion,
      });
      assertSmoke(planned.fired, 'plan transition did not fire');
      feature.taskVersion = planned.taskVersion;
      const submitted = await fireTransition(aPersonal, feature.taskId, {
        target: { kind: 'unit', unitId: 'A' },
        transitionId: 'submit-plan',
        expectedVersion: feature.taskVersion,
        expectedUnitVersion: unitA.version,
      });
      assertSmoke(submitted.fired, 'submit-plan transition did not fire');
      feature.taskVersion = submitted.taskVersion;

      const waiting = await getTransitions(aPersonal, feature.taskId);
      const waitingA = unitTransition(waiting, 'A');
      assertSmoke(
        waitingA.waitingReasons.some(reason => reason.conditionId === 'contract-accepted'),
        'unit A did not wait for contract acceptance'
      );
      assertSmoke(
        waitingA.waitingReasons.some(reason => reason.conditionId === 'handoff-ready'),
        'unit A did not wait for the handoff'
      );

      const publication = await postIdempotent<PublicationSummary>(
        aPersonal,
        `/api/kfactory/tasks/${feature.taskId}/artifacts`,
        newKey('publish-feature-contract'),
        {
          producerUnitId: 'A',
          documentRevisionId: feature.contractCurrentRevisionId,
        },
        201
      );
      assertSmokeEqual(publication.version, 1, 'first contract publication version mismatch');
      assertSmokeEqual(
        publication.acceptance.status,
        'pending',
        'new contract publication is not pending'
      );
      assertSmoke(!publication.acceptance.accepted, 'new contract publication is already accepted');
      runner.addCleanup(
        'a-personal',
        'publication',
        publication.id,
        'feature contract publication'
      );
      feature.publicationId = publication.id;
      feature.publicationVersion = publication.version;
      await expectErrorCode(
        aPersonal.request<JsonErrorBody>(`/api/kfactory/tasks/${feature.taskId}/artifacts`, {
          method: 'POST',
          idempotencyKey: newKey('publish-wrong-producer'),
          body: { producerUnitId: 'B', documentRevisionId: feature.contractCurrentRevisionId },
          expectedStatus: 409,
        }),
        409,
        'wrong_producer'
      );

      const afterSubmitTask = await getTask(aPersonal, feature.taskId);
      const checklistA = afterSubmitTask.units.find(unit => unit.id === 'A')?.checklist[0];
      assertSmoke(checklistA !== undefined, 'unit A checklist item is missing');
      const checklistLabelToToggle = checklistA.label;
      const unitsForChecklist = afterSubmitTask.units.map(unit => ({
        id: unit.id,
        milestoneId: unit.milestoneId,
        description: unit.description,
        ...(unit.conditions.length > 0
          ? {
              conditions: unit.conditions.map(condition => ({
                condition: condition.condition,
                workItemId: condition.workItemId,
                state: condition.state,
              })),
            }
          : {}),
        ...(unit.id === 'A'
          ? {
              checklist: [{ id: 'chk-a1', label: checklistLabelToToggle, done: true }],
            }
          : {}),
      }));
      const checklistApplied = await applyTaskEdit(
        aPersonal,
        feature.taskId,
        newKey('task-feature-checklist'),
        { expectedVersion: feature.taskVersion, units: unitsForChecklist }
      );
      feature.taskVersion = checklistApplied.version;
      const afterChecklist = await getTask(aPersonal, feature.taskId);
      assertSmokeEqual(
        afterChecklist.units.find(unit => unit.id === 'A')?.checklist[0]?.done,
        true,
        'checklist item was not checked'
      );
      assertSmoke(
        afterChecklist.units.find(unit => unit.id === 'A')?.checklist[0]?.completedBy !== null,
        'checked checklist item lacks completion attribution'
      );

      const questionBody = `${marker('FEATURE_QUESTION')} Which retention window applies?`;
      const question = await postIdempotent<MessageSummary>(
        aPersonal,
        `/api/kfactory/tasks/${feature.taskId}/messages`,
        newKey('feature-question'),
        {
          kind: 'question',
          body: questionBody,
          sourceUnitId: 'A',
          targetUnitId: 'B',
          documentRevisionId: feature.prdCurrentRevisionId,
        },
        201
      );
      runner.addCleanup('a-personal', 'message', question.id, 'feature question message');
      assertSmokeEqual(question.kind, 'question', 'message kind mismatch');
      assertSmokeEqual(question.threadId, question.id, 'question thread ID mismatch');
      assertSmokeEqual(question.replyToMessageId, null, 'question unexpectedly has a reply target');
      assertSmokeEqual(
        question.documentId,
        feature.prdId,
        'question document attribution mismatch'
      );
      assertSmokeEqual(
        question.documentRevisionId,
        feature.prdCurrentRevisionId,
        'question document revision attribution mismatch'
      );
      feature.questionId = question.id;
      const openQuestions = (
        await aPersonal.request<{ messages: MessageSummary[]; nextCursor: string | null }>(
          `/api/kfactory/tasks/${feature.taskId}/messages`,
          { query: { openQuestions: 'true' } }
        )
      ).body.messages;
      assertSmokeEqual(openQuestions.length, 1, 'open question view mismatch');
      assertSmokeEqual(
        openQuestions[0]?.id,
        question.id,
        'open question view returned wrong message'
      );
      const readQuestion = (
        await aPersonal.request<MessageRead>(
          `/api/kfactory/tasks/${feature.taskId}/messages/${question.id}`
        )
      ).body;
      assertSmoke(
        compareSmokeContent(questionBody, readQuestion.body).matched,
        'question body read is not byte-identical'
      );
      const replyBody = `${marker('FEATURE_REPLY')} Use PRD revision 2.`;
      const reply = await postIdempotent<MessageSummary>(
        aPersonal,
        `/api/kfactory/tasks/${feature.taskId}/messages`,
        newKey('feature-reply'),
        {
          kind: 'reply',
          body: replyBody,
          replyToMessageId: question.id,
          sourceUnitId: 'B',
          targetUnitId: 'A',
          documentRevisionId: feature.prdCurrentRevisionId,
        },
        201
      );
      runner.addCleanup('a-personal', 'message', reply.id, 'feature reply message');
      assertSmokeEqual(reply.kind, 'reply', 'reply kind mismatch');
      assertSmokeEqual(reply.threadId, question.id, 'reply thread mismatch');
      assertSmokeEqual(reply.replyToMessageId, question.id, 'reply target mismatch');
      const openAfterReply = (
        await aPersonal.request<{ messages: MessageSummary[]; nextCursor: string | null }>(
          `/api/kfactory/tasks/${feature.taskId}/messages`,
          { query: { openQuestions: 'true' } }
        )
      ).body.messages;
      assertSmokeEqual(openAfterReply.length, 0, 'open question view did not clear after reply');
      const updateBody = `${marker('FEATURE_UPDATE')} Task-wide clarification.`;
      const updateMessage = await postIdempotent<MessageSummary>(
        aPersonal,
        `/api/kfactory/tasks/${feature.taskId}/messages`,
        newKey('feature-update'),
        { kind: 'update', body: updateBody },
        201
      );
      runner.addCleanup('a-personal', 'message', updateMessage.id, 'feature update message');
      assertSmokeEqual(updateMessage.sourceUnitId, null, 'task-wide message has a source unit');
      assertSmokeEqual(updateMessage.targetUnitId, null, 'task-wide message has a target unit');
      const messagePages: MessageSummary[] = [];
      let messageCursor: string | null = null;
      let messagePageCount = 0;
      for (let page = 0; page < 10; page += 1) {
        const response: SmokeResponse<{
          messages: MessageSummary[];
          nextCursor: string | null;
        }> = await aPersonal.request<{
          messages: MessageSummary[];
          nextCursor: string | null;
        }>(`/api/kfactory/tasks/${feature.taskId}/messages`, {
          query: { limit: 1, cursor: messageCursor },
        });
        messagePageCount += 1;
        messagePages.push(...response.body.messages);
        messageCursor = response.body.nextCursor;
        if (!messageCursor) break;
      }
      assertSmoke(messagePageCount >= 3, 'message cursor paging did not advance per message');
      assertSmokeEqual(messagePages.length, 3, 'message cursor paging count mismatch');
      const summaryJson = JSON.stringify(messagePages);
      for (const name of ['FEATURE_QUESTION', 'FEATURE_REPLY', 'FEATURE_UPDATE']) {
        assertSmoke(!summaryJson.includes(marker(name)), 'message summaries leaked message bodies');
      }
      const firstPage = await aPersonal.request<{
        messages: MessageSummary[];
        nextCursor: string | null;
      }>(`/api/kfactory/tasks/${feature.taskId}/messages`, { query: { limit: 1 } });
      assertSmoke(firstPage.body.nextCursor !== null, 'message paging lacks a cursor');
      await expectErrorCode(
        aPersonal.request<JsonErrorBody>(`/api/kfactory/tasks/${feature.taskId}/messages`, {
          query: { cursor: 'not-a-cursor' },
          expectedStatus: 400,
        }),
        400,
        'invalid_cursor'
      );
      for (const [messageId, expectedBody] of [
        [question.id, questionBody],
        [reply.id, replyBody],
        [updateMessage.id, updateBody],
      ] as const) {
        const read = (
          await aPersonal.request<MessageRead>(
            `/api/kfactory/tasks/${feature.taskId}/messages/${messageId}`
          )
        ).body;
        assertSmoke(
          compareSmokeContent(expectedBody, read.body).matched,
          'message body read is not byte-identical'
        );
      }

      const pendingAfterMessages = (
        await aPersonal.request<PublicationDetail>(
          `/api/kfactory/tasks/${feature.taskId}/artifacts/${feature.publicationId}`
        )
      ).body;
      assertSmoke(
        pendingAfterMessages.acceptance.status === 'pending' &&
          !pendingAfterMessages.acceptance.accepted,
        'messages or checked boxes accepted the contract'
      );
      assertSmokeEqual(
        pendingAfterMessages.acceptanceHistory.length,
        0,
        'acceptance history changed before explicit acceptance'
      );

      const accepted = await postIdempotent<AcceptanceDecision>(
        aPersonal,
        `/api/kfactory/tasks/${feature.taskId}/artifacts/${feature.publicationId}/accept`,
        newKey('accept-feature-contract'),
        { expectedVersion: 0 },
        200
      );
      assertSmoke(accepted.acceptance.accepted, 'explicit acceptance did not accept the contract');
      assertSmokeEqual(accepted.acceptance.status, 'accepted', 'acceptance status mismatch');
      assertSmokeEqual(accepted.acceptance.version, 1, 'acceptance version mismatch');
      assertSmokeEqual(accepted.receipt.action, 'accept', 'acceptance receipt action mismatch');
      await expectErrorCode(
        aPersonal.request<JsonErrorBody>(
          `/api/kfactory/tasks/${feature.taskId}/artifacts/${feature.publicationId}/accept`,
          {
            method: 'POST',
            idempotencyKey: newKey('accept-feature-contract-stale'),
            body: { expectedVersion: 0 },
            expectedStatus: 409,
          }
        ),
        409,
        'stale_acceptance'
      );
      const afterAccept = await getTransitions(aPersonal, feature.taskId);
      const afterAcceptA = unitTransition(afterAccept, 'A');
      assertSmoke(
        !afterAcceptA.waitingReasons.some(reason => reason.conditionId === 'contract-accepted'),
        'contract-accepted condition remained unsatisfied after acceptance'
      );
      assertSmoke(
        afterAcceptA.waitingReasons.some(reason => reason.conditionId === 'handoff-ready'),
        'unit A did not wait for the handoff after acceptance'
      );

      const handoffSummary = `${marker('HANDOFF_V1_SUMMARY')} Contract revision 2 published.`;
      const handoffNotes = `${marker('HANDOFF_V1_NOTES')} Decision: pin contract revision 2.`;
      const handoff = await postIdempotent<HandoffSummary>(
        aPersonal,
        `/api/kfactory/tasks/${feature.taskId}/handoffs`,
        newKey('handoff-feature-v1'),
        {
          unitId: 'A',
          expectedVersion: 0,
          kind: 'intermediate',
          summary: handoffSummary,
          notes: handoffNotes,
          outputPublicationIds: [feature.publicationId],
          implementationRefs: [{ kind: 'branch', value: `m0/smoke-${runTag}` }],
        },
        201
      );
      runner.addCleanup('a-personal', 'handoff', handoff.id, 'feature handoff');
      assertSmokeEqual(handoff.version, 1, 'first handoff version mismatch');
      assertSmoke(
        !JSON.stringify(handoff).includes(marker('HANDOFF_V1_NOTES')),
        'handoff summary response leaked notes'
      );
      feature.handoffId = handoff.id;
      feature.handoffV1RevisionId = handoff.currentRevision.id;
      const discovery = (
        await aPersonal.request<DiscoveryRead>(
          `/api/kfactory/tasks/${feature.taskId}/units/D/discovery`
        )
      ).body;
      assertSmokeEqual(
        discovery.dependencies.map(item => item.unitId).join(','),
        'B,C',
        'discovery dependency list mismatch'
      );
      assertSmokeEqual(
        discovery.unitResults.find(item => item.unitId === 'A')?.handoff?.currentRevision.version,
        1,
        'discovery missed the unit A handoff'
      );
      assertSmoke(
        !JSON.stringify(discovery).includes(marker('HANDOFF_V1_NOTES')),
        'discovery leaked handoff notes'
      );
      assertNoDispatchFields(discovery, 'unit discovery');

      const transitionsBeforeValidate = await getTransitions(aPersonal, feature.taskId);
      const readyA = unitTransition(transitionsBeforeValidate, 'A');
      assertSmoke(
        readyA.readyTransitions.includes('validate'),
        'unit A did not become validate-ready after acceptance and handoff'
      );
      const validated = await fireTransition(aPersonal, feature.taskId, {
        target: { kind: 'unit', unitId: 'A' },
        transitionId: 'validate',
        expectedVersion: feature.taskVersion,
        expectedUnitVersion: readyA.version,
      });
      assertSmoke(validated.fired, 'validate transition did not fire');
      feature.taskVersion = validated.taskVersion;
      const validatedVersion = validated.unitVersion ?? 0;
      const finished = await fireTransition(aPersonal, feature.taskId, {
        target: { kind: 'unit', unitId: 'A' },
        transitionId: 'finish',
        expectedVersion: feature.taskVersion,
        expectedUnitVersion: validatedVersion,
      });
      assertSmoke(finished.fired, 'finish transition did not fire');
      feature.taskVersion = finished.taskVersion;

      const afterProducer = await getTransitions(aPersonal, feature.taskId);
      assertSmoke(
        afterProducer.readyUnits.includes('B') && afterProducer.readyUnits.includes('C'),
        'consumer units did not become ready after the producer finished'
      );
      assertSmokeEqual(
        unitTransition(afterProducer, 'B').readyTransitions.join(','),
        'submit-plan',
        'unit B ready transition mismatch'
      );
      assertSmokeEqual(
        unitTransition(afterProducer, 'D').readyTransitions.length,
        0,
        'join unit unexpectedly ready before consumers finished'
      );
      assertSmoke(
        (unitTransition(afterProducer, 'D').dependencyWaitingReasons.length ?? 0) >= 1,
        'join unit lacks dependency waiting reasons'
      );
      const transitionsBeforeSupersede = await getTransitions(aPersonal, feature.taskId);

      const finalHandoff = await postIdempotent<HandoffSummary>(
        aPersonal,
        `/api/kfactory/tasks/${feature.taskId}/handoffs`,
        newKey('handoff-feature-v2'),
        {
          unitId: 'A',
          expectedVersion: 1,
          kind: 'final',
          summary: `${marker('HANDOFF_V2_SUMMARY')} Final handoff.`,
          notes: `${marker('HANDOFF_V2_NOTES')} Final handoff notes.`,
          outputPublicationIds: [feature.publicationId],
          implementationRefs: [{ kind: 'ref', value: 'planning-only' }],
        },
        201
      );
      assertSmokeEqual(finalHandoff.id, feature.handoffId, 'superseding handoff created a new ID');
      assertSmokeEqual(finalHandoff.version, 2, 'superseding handoff version mismatch');
      assertSmokeEqual(
        finalHandoff.currentRevision.kind,
        'final',
        'superseding handoff kind mismatch'
      );
      const oldHandoffRevision = (
        await aPersonal.request<HandoffRead['currentRevision']>(
          `/api/kfactory/tasks/${feature.taskId}/handoffs/${feature.handoffId}/revisions/${feature.handoffV1RevisionId}`
        )
      ).body;
      assertSmoke(
        compareSmokeContent(handoffNotes, oldHandoffRevision.notes).matched,
        'old handoff revision notes changed'
      );
      const currentHandoff = (
        await aPersonal.request<HandoffRead>(
          `/api/kfactory/tasks/${feature.taskId}/handoffs/${feature.handoffId}`
        )
      ).body;
      assertSmoke(
        currentHandoff.currentRevision.notes.includes(marker('HANDOFF_V2_NOTES')),
        'current handoff revision notes missing'
      );
      assertSmokeEqual(
        currentHandoff.currentRevision.outputPublicationIds.join(','),
        feature.publicationId,
        'current handoff output references mismatch'
      );
      const discoveryAfterSupersede = (
        await aPersonal.request<DiscoveryRead>(
          `/api/kfactory/tasks/${feature.taskId}/units/D/discovery`
        )
      ).body;
      assertSmokeEqual(
        discoveryAfterSupersede.unitResults.find(item => item.unitId === 'A')?.handoff
          ?.currentRevision.version,
        2,
        'discovery did not surface the superseding handoff'
      );
      assertSmoke(
        !JSON.stringify(discoveryAfterSupersede).includes(marker('HANDOFF_V2_NOTES')),
        'discovery leaked superseding handoff notes'
      );

      const contextLinkAB = await postIdempotent<ContextLink>(
        aPersonal,
        `/api/kfactory/tasks/${feature.taskId}/context-links`,
        newKey('context-a-b'),
        { sourceUnitId: 'A', targetKind: 'unit', targetUnitId: 'B' },
        201
      );
      runner.addCleanup('a-personal', 'context-link', contextLinkAB.id, 'context link A->B');
      feature.contextLinkId = contextLinkAB.id;
      const contextLinkBA = await postIdempotent<ContextLink>(
        aPersonal,
        `/api/kfactory/tasks/${feature.taskId}/context-links`,
        newKey('context-b-a'),
        { sourceUnitId: 'B', targetKind: 'unit', targetUnitId: 'A' },
        201
      );
      runner.addCleanup('a-personal', 'context-link', contextLinkBA.id, 'context link B->A');
      const contextLinkArtifact = await postIdempotent<ContextLink>(
        aPersonal,
        `/api/kfactory/tasks/${feature.taskId}/context-links`,
        newKey('context-b-artifact'),
        {
          sourceUnitId: 'B',
          targetKind: 'artifact',
          targetPublicationId: feature.publicationId,
        },
        201
      );
      runner.addCleanup(
        'a-personal',
        'context-link',
        contextLinkArtifact.id,
        'context link B->artifact'
      );
      assertSmokeEqual(contextLinkAB.sourceUnitId, 'A', 'context link source mismatch');
      assertSmokeEqual(contextLinkAB.targetUnitId, 'B', 'context link target mismatch');
      assertSmokeEqual(
        contextLinkArtifact.targetPublicationId,
        feature.publicationId,
        'artifact context link target mismatch'
      );
      await expectErrorCode(
        aPersonal.request<JsonErrorBody>(`/api/kfactory/tasks/${feature.taskId}/context-links`, {
          method: 'POST',
          idempotencyKey: newKey('context-duplicate'),
          body: { sourceUnitId: 'A', targetKind: 'unit', targetUnitId: 'B' },
          expectedStatus: 409,
        }),
        409,
        'link_conflict'
      );
      await expectErrorCode(
        aPersonal.request<JsonErrorBody>(`/api/kfactory/tasks/${feature.taskId}/context-links`, {
          method: 'POST',
          idempotencyKey: newKey('context-self'),
          body: { sourceUnitId: 'A', targetKind: 'unit', targetUnitId: 'A' },
          expectedStatus: 400,
        }),
        400,
        'invalid_request'
      );
      const contextLinks = (
        await aPersonal.request<{ contextLinks: ContextLink[]; nextCursor: string | null }>(
          `/api/kfactory/tasks/${feature.taskId}/context-links`,
          { query: { sourceUnitId: 'A' } }
        )
      ).body.contextLinks;
      assertSmokeEqual(contextLinks.length, 1, 'context link filter mismatch');
      assertSmokeEqual(
        contextLinks[0]?.id,
        contextLinkAB.id,
        'context link filter returned wrong link'
      );
      const singleLink = (
        await aPersonal.request<ContextLink>(
          `/api/kfactory/tasks/${feature.taskId}/context-links/${contextLinkAB.id}`
        )
      ).body;
      assertSmokeEqual(singleLink.id, contextLinkAB.id, 'context link read mismatch');
      const transitionsAfterLinks = await getTransitions(aPersonal, feature.taskId);
      assertSmokeEqual(
        transitionsAfterLinks.version,
        transitionsBeforeSupersede.version,
        'context links changed task machine state'
      );
      assertSmokeEqual(
        transitionsAfterLinks.task.state,
        transitionsBeforeSupersede.task.state,
        'context links changed task state'
      );
      assertSmokeEqual(
        transitionsAfterLinks.readyUnits.sort().join(','),
        transitionsBeforeSupersede.readyUnits.sort().join(','),
        'context links changed ready units'
      );
      const finalRead = await getTask(aPersonal, feature.taskId);
      assertSmokeEqual(finalRead.version, feature.taskVersion, 'feature task version drifted');
      assertNoDispatchFields(finalRead, 'feature task read');

      return {
        value: undefined,
        actual:
          'contract publication accepted explicitly; messages/replies/open questions and context links non-scheduling; producer finished; handoff v1/v2 and discovery verified; consumers B/C ready, join waiting',
        details: { messages: 3, contextLinks: 3, handoffRevisions: 2 },
      };
    }
  );

  type ParallelState = {
    taskId: string;
    taskVersion: number;
    contractId: string;
    contractV1RevisionId: string;
    contractV2RevisionId: string;
    publicationV1Id: string;
    publicationV2Id: string;
    handoffId: string;
    handoffV1RevisionId: string;
    simulationV1: { contractPublicationId: string; environment: string; build: string };
    simulationV2: { contractPublicationId: string; environment: string; build: string };
  };
  let parallelState: ParallelState | undefined;
  function requireParallelState(): ParallelState {
    assertSmoke(parallelState !== undefined, 'parallel flow state is unavailable');
    return parallelState;
  }

  await runner.runCase(
    {
      id: 'api.parallel.publish-accept-pin',
      area: 'simulation',
      title:
        'Publish a contract, accept/withdraw/re-accept it explicitly and pin consumers with receipts',
      expected:
        'publication pending, acceptance state machine and receipts, consumer pin versions and stale/attempt refusals, messages or checkboxes do not accept',
    },
    async () => {
      const parallelRevision = personalConfigs.parallel.revisions[0];
      assertSmoke(parallelRevision !== undefined, 'parallel configuration lacks revision 1');
      const taskSummary = await postIdempotent<TaskSummary>(
        aPersonal,
        '/api/kfactory/tasks',
        newKey('task-parallel-create'),
        {
          configurationId: personalConfigs.parallel.id,
          configurationRevisionId: parallelRevision.id,
          prompt: `${marker('PARALLEL_TASK_PROMPT')} Deliver the shared API change in parallel.`,
          units: [
            { id: 'P', description: 'Produce the contract and implementation plan.' },
            {
              id: 'B',
              description: 'Consume the contract on the service branch.',
              checklist: [
                { id: 'chk-b', label: `${marker('CHECK_B')} Service branch ready`, done: false },
              ],
            },
            { id: 'C', description: 'Consume the contract on the client branch.' },
            {
              id: 'D',
              description: 'Join both consumer branches.',
              conditions: [
                { condition: 'builtin:work_item_state', workItemId: 'B', state: 'done' },
                { condition: 'builtin:work_item_state', workItemId: 'C', state: 'done' },
              ],
            },
          ],
        },
        201
      );
      trackTask('a-personal', aPersonal, taskSummary.id, 'parallel task');
      const contractContentV1 = `contract: parallel\n${marker('PARALLEL_CONTRACT_V1')}\n`;
      const contract = await createDocument(aPersonal, taskSummary.id, {
        name: 'contract.md',
        role: 'contract',
        mediaType: 'text/markdown',
        content: contractContentV1,
      });
      runner.addCleanup('a-personal', 'document', contract.id, 'parallel contract document');
      const publication = await postIdempotent<PublicationSummary>(
        aPersonal,
        `/api/kfactory/tasks/${taskSummary.id}/artifacts`,
        newKey('publish-parallel-v1'),
        { producerUnitId: 'P', documentRevisionId: contract.currentRevision.id },
        201
      );
      assertSmokeEqual(publication.version, 1, 'parallel first publication version mismatch');
      assertSmokeEqual(
        publication.acceptance.status,
        'pending',
        'parallel publication not pending'
      );
      assertSmoke(!publication.acceptance.accepted, 'parallel publication already accepted');
      runner.addCleanup(
        'a-personal',
        'publication',
        publication.id,
        'parallel contract publication v1'
      );

      const updateMessage = await postIdempotent<MessageSummary>(
        aPersonal,
        `/api/kfactory/tasks/${taskSummary.id}/messages`,
        newKey('parallel-update'),
        { kind: 'update', body: `${marker('PARALLEL_UPDATE')} Contract v1 awaiting acceptance.` },
        201
      );
      runner.addCleanup('a-personal', 'message', updateMessage.id, 'parallel update message');
      const taskForChecklist = await getTask(aPersonal, taskSummary.id);
      const unitsForChecklist = taskForChecklist.units.map(unit => ({
        id: unit.id,
        milestoneId: unit.milestoneId,
        description: unit.description,
        ...(unit.conditions.length > 0
          ? {
              conditions: unit.conditions.map(condition => ({
                condition: condition.condition,
                workItemId: condition.workItemId,
                state: condition.state,
              })),
            }
          : {}),
        ...(unit.id === 'B'
          ? {
              checklist: [
                { id: 'chk-b', label: `${marker('CHECK_B')} Service branch ready`, done: true },
              ],
            }
          : {}),
      }));
      const checklistEdit = await applyTaskEdit(
        aPersonal,
        taskSummary.id,
        newKey('parallel-checklist'),
        { expectedVersion: 1, units: unitsForChecklist }
      );
      assertSmokeEqual(checklistEdit.version, 2, 'parallel checklist edit version mismatch');
      const pendingDetail = (
        await aPersonal.request<PublicationDetail>(
          `/api/kfactory/tasks/${taskSummary.id}/artifacts/${publication.id}`
        )
      ).body;
      assertSmoke(
        pendingDetail.acceptance.status === 'pending' && !pendingDetail.acceptance.accepted,
        'messages or checkboxes accepted the contract'
      );
      const beforeAccept = await getTransitions(aPersonal, taskSummary.id);
      assertSmoke(
        !beforeAccept.task.readyTransitions.includes('activate'),
        'task activated before explicit acceptance'
      );

      const accepted = await postIdempotent<AcceptanceDecision>(
        aPersonal,
        `/api/kfactory/tasks/${taskSummary.id}/artifacts/${publication.id}/accept`,
        newKey('parallel-accept-v1'),
        { expectedVersion: 0 },
        200
      );
      assertSmokeEqual(
        accepted.acceptance.status,
        'accepted',
        'parallel acceptance status mismatch'
      );
      assertSmokeEqual(accepted.acceptance.version, 1, 'parallel acceptance version mismatch');
      const afterAccept = await getTransitions(aPersonal, taskSummary.id);
      assertSmoke(
        afterAccept.task.readyTransitions.includes('activate'),
        'task did not activate readiness after explicit acceptance'
      );
      const withdrawn = await postIdempotent<AcceptanceDecision>(
        aPersonal,
        `/api/kfactory/tasks/${taskSummary.id}/artifacts/${publication.id}/withdraw`,
        newKey('parallel-withdraw-v1'),
        { expectedVersion: 1 },
        200
      );
      assertSmokeEqual(withdrawn.acceptance.status, 'withdrawn', 'withdraw status mismatch');
      assertSmoke(!withdrawn.acceptance.accepted, 'withdrawn acceptance still accepted');
      assertSmokeEqual(withdrawn.receipt.action, 'withdraw', 'withdraw receipt action mismatch');
      const afterWithdraw = await getTransitions(aPersonal, taskSummary.id);
      assertSmoke(
        !afterWithdraw.task.readyTransitions.includes('activate'),
        'task remained ready after acceptance withdrawal'
      );
      const reaccepted = await postIdempotent<AcceptanceDecision>(
        aPersonal,
        `/api/kfactory/tasks/${taskSummary.id}/artifacts/${publication.id}/accept`,
        newKey('parallel-reaccept-v1'),
        { expectedVersion: 2 },
        200
      );
      assertSmokeEqual(reaccepted.acceptance.version, 3, 're-acceptance version mismatch');
      assertSmoke(reaccepted.acceptance.accepted, 're-acceptance did not accept');
      const detailAfter = (
        await aPersonal.request<PublicationDetail>(
          `/api/kfactory/tasks/${taskSummary.id}/artifacts/${publication.id}`
        )
      ).body;
      assertSmokeEqual(
        detailAfter.acceptanceHistory.length,
        3,
        'acceptance history did not retain accept/withdraw/accept receipts'
      );
      assertSmokeEqual(
        detailAfter.acceptanceHistory.map(receipt => receipt.action).join(','),
        'accept,withdraw,accept',
        'acceptance history actions mismatch'
      );

      const consumptionIds: Record<string, string> = {};
      for (const consumerUnitId of ['B', 'C']) {
        const consumption = await postIdempotent<ConsumptionSummary>(
          aPersonal,
          `/api/kfactory/tasks/${taskSummary.id}/artifacts/${publication.id}/consumers`,
          newKey(`parallel-pin-${consumerUnitId}-v1`),
          { consumerUnitId, expectedConsumptionVersion: 0 },
          201
        );
        assertSmokeEqual(consumption.version, 1, 'first consumer pin version mismatch');
        assertSmokeEqual(
          consumption.publicationId,
          publication.id,
          'consumer pin publication mismatch'
        );
        assertSmokeEqual(consumption.attemptId, null, 'consumer pin unexpectedly has an attempt');
        consumptionIds[consumerUnitId] = consumption.id;
        runner.addCleanup(
          'a-personal',
          'other',
          consumption.id,
          `consumption receipt ${consumerUnitId} v1`
        );
      }
      await expectErrorCode(
        aPersonal.request<JsonErrorBody>(
          `/api/kfactory/tasks/${taskSummary.id}/artifacts/${publication.id}/consumers`,
          {
            method: 'POST',
            idempotencyKey: newKey('parallel-pin-stale'),
            body: { consumerUnitId: 'B', expectedConsumptionVersion: 0 },
            expectedStatus: 409,
          }
        ),
        409,
        'stale_version'
      );
      await expectErrorCode(
        aPersonal.request<JsonErrorBody>(
          `/api/kfactory/tasks/${taskSummary.id}/artifacts/${publication.id}/consumers`,
          {
            method: 'POST',
            idempotencyKey: newKey('parallel-pin-attempt'),
            body: {
              consumerUnitId: 'B',
              expectedConsumptionVersion: 1,
              attemptId: randomUUID(),
            },
            expectedStatus: 409,
          }
        ),
        409,
        'unverified_attempt'
      );
      const currentConsumptions = (
        await aPersonal.request<{ consumptions: ConsumptionSummary[]; nextCursor: string | null }>(
          `/api/kfactory/tasks/${taskSummary.id}/consumptions`,
          { query: { current: 'true' } }
        )
      ).body.consumptions;
      assertSmokeEqual(currentConsumptions.length, 2, 'current consumption list mismatch');
      assertSmoke(
        currentConsumptions.every(
          item => item.publicationId === publication.id && item.current && item.version === 1
        ),
        'current consumption receipts mismatch'
      );
      const singleConsumption = (
        await aPersonal.request<ConsumptionSummary>(
          `/api/kfactory/tasks/${taskSummary.id}/consumptions/${consumptionIds.B}`
        )
      ).body;
      assertSmokeEqual(singleConsumption.id, consumptionIds.B, 'consumption read ID mismatch');
      assertSmoke(singleConsumption.current, 'current consumption receipt read is not current');

      const handoff = await postIdempotent<HandoffSummary>(
        aPersonal,
        `/api/kfactory/tasks/${taskSummary.id}/handoffs`,
        newKey('handoff-parallel-v1'),
        {
          unitId: 'P',
          expectedVersion: 0,
          kind: 'intermediate',
          summary: `${marker('PARALLEL_HANDOFF_V1_SUMMARY')} Contract v1 published.`,
          notes: `${marker('PARALLEL_HANDOFF_V1_NOTES')} Consumers pin revision 1.`,
          outputPublicationIds: [publication.id],
          implementationRefs: [{ kind: 'ref', value: 'planning-only' }],
        },
        201
      );
      assertSmokeEqual(handoff.version, 1, 'parallel handoff v1 version mismatch');
      runner.addCleanup('a-personal', 'handoff', handoff.id, 'parallel handoff');
      const state: ParallelState = {
        taskId: taskSummary.id,
        taskVersion: 2,
        contractId: contract.id,
        contractV1RevisionId: contract.currentRevision.id,
        contractV2RevisionId: '',
        publicationV1Id: publication.id,
        publicationV2Id: '',
        handoffId: handoff.id,
        handoffV1RevisionId: handoff.currentRevision.id,
        simulationV1: {
          contractPublicationId: publication.id,
          environment: 'staging-sim',
          build: `sim-v1-${runTag}`,
        },
        simulationV2: {
          contractPublicationId: '',
          environment: 'staging-sim',
          build: `sim-v2-${runTag}`,
        },
      };
      parallelState = state;
      return {
        value: undefined,
        actual:
          'publication pending until explicit accept; accept/withdraw/re-accept receipts and transition readiness verified; two consumer pins recorded with stale and attempt refusals; handoff v1 published',
        details: { acceptanceHistory: 3, consumerPins: 2, publications: 1 },
      };
    }
  );

  await runner.runCase(
    {
      id: 'api.parallel.simulate-drift-join',
      area: 'simulation',
      title:
        'Simulate deployment assertions, withdrawal, contract drift, revalidation, join and final handoff',
      expected:
        'manual assertions gate validation, withdrawal closes the edge, changed contracts flag both consumers, stale simulation cannot satisfy the new contract, repin and matching builds unlock the join',
    },
    async () => {
      const parallel = requireParallelState();
      const initialTask = await getTask(aPersonal, parallel.taskId);
      const unitVersion = (task: TaskRead, unitId: string): number => {
        const unit = task.units.find(item => item.id === unitId);
        assertSmoke(unit !== undefined, `missing unit ${unitId}`);
        return unit.version;
      };
      const beforeActivate = await getTransitions(aPersonal, parallel.taskId);
      assertSmoke(
        beforeActivate.task.readyTransitions.includes('activate'),
        'activate transition is not ready after contract acceptance'
      );
      const activated = await fireTransition(aPersonal, parallel.taskId, {
        target: { kind: 'task' },
        transitionId: 'activate',
        expectedVersion: parallel.taskVersion,
      });
      assertSmoke(activated.fired, 'activate transition did not fire');
      assertSmokeEqual(activated.state, 'active', 'task did not become active');
      parallel.taskVersion = activated.taskVersion;

      const startedB = await fireTransition(aPersonal, parallel.taskId, {
        target: { kind: 'unit', unitId: 'B' },
        transitionId: 'start-consumer',
        expectedVersion: parallel.taskVersion,
        expectedUnitVersion: unitVersion(initialTask, 'B'),
      });
      assertSmoke(startedB.fired, 'start-consumer B did not fire');
      parallel.taskVersion = startedB.taskVersion;
      const startedC = await fireTransition(aPersonal, parallel.taskId, {
        target: { kind: 'unit', unitId: 'C' },
        transitionId: 'start-consumer',
        expectedVersion: parallel.taskVersion,
        expectedUnitVersion: unitVersion(initialTask, 'C'),
      });
      assertSmoke(startedC.fired, 'start-consumer C did not fire');
      parallel.taskVersion = startedC.taskVersion;
      const producerPending = await getTask(aPersonal, parallel.taskId);
      assertSmokeEqual(
        producerPending.units.find(unit => unit.id === 'P')?.state,
        'planned',
        'producer unit was already advanced'
      );

      const beforeAssertions = await getTransitions(aPersonal, parallel.taskId);
      for (const unitId of ['B', 'C']) {
        const unit = unitTransition(beforeAssertions, unitId);
        assertSmoke(
          unit.waitingReasons.some(
            reason =>
              reason.conditionId === 'deployment-asserted' &&
              reason.reason === 'manual_assertion_unsatisfied'
          ),
          'consumer did not wait for the manual deployment assertion'
        );
      }
      const assertUnit = async (
        targetUnitId: string,
        expectedVersion: number,
        expectedAssertionVersion: number,
        simulation: { contractPublicationId: string; environment: string; build: string },
        asserted = true
      ): Promise<AssertionResult> => {
        const result = await postIdempotent<AssertionResult>(
          aPersonal,
          `/api/kfactory/tasks/${parallel.taskId}/assertions`,
          newKey(`parallel-assert-${targetUnitId}-${expectedAssertionVersion}`),
          {
            target: { kind: 'unit', unitId: targetUnitId },
            conditionId: 'deployment-asserted',
            asserted,
            expectedVersion,
            expectedAssertionVersion,
            ...(asserted ? { simulation } : {}),
          },
          201
        );
        runner.addCleanup('a-personal', 'assertion', result.id, `assertion ${targetUnitId}`);
        return result;
      };
      const assertB1 = await assertUnit('B', parallel.taskVersion, 0, parallel.simulationV1);
      assertSmokeEqual(assertB1.version, 1, 'assertion B version mismatch');
      assertSmoke(assertB1.asserted, 'assertion B was not asserted');
      assertSmokeEqual(
        assertB1.simulation?.contractPublicationId,
        parallel.publicationV1Id,
        'assertion B simulation binding mismatch'
      );
      assertSmokeEqual(
        assertB1.simulation?.environment,
        parallel.simulationV1.environment,
        'assertion B simulation environment mismatch'
      );
      await assertUnit('C', parallel.taskVersion, 0, parallel.simulationV1);
      const afterAssertions = await getTransitions(aPersonal, parallel.taskId);
      assertSmokeEqual(
        unitTransition(afterAssertions, 'B').readyTransitions.join(','),
        'start-validation',
        'unit B did not become validation-ready'
      );
      assertSmokeEqual(
        unitTransition(afterAssertions, 'C').readyTransitions.join(','),
        'start-validation',
        'unit C did not become validation-ready'
      );
      const readAgain = await getTransitions(aPersonal, parallel.taskId);
      assertSmokeEqual(
        readAgain.version,
        afterAssertions.version,
        'transition reads mutated task machine state'
      );

      const withdrawnB = await assertUnit(
        'B',
        parallel.taskVersion,
        1,
        parallel.simulationV1,
        false
      );
      assertSmokeEqual(withdrawnB.asserted, false, 'withdraw assertion did not withdraw');
      assertSmokeEqual(withdrawnB.version, 2, 'withdrawal assertion version mismatch');
      const afterWithdrawal = await getTransitions(aPersonal, parallel.taskId);
      assertSmokeEqual(
        unitTransition(afterWithdrawal, 'B').readyTransitions.length,
        0,
        'withdrawn assertion left unit B ready'
      );
      assertSmoke(
        unitTransition(afterWithdrawal, 'B').waitingReasons.some(
          reason =>
            reason.conditionId === 'deployment-asserted' &&
            reason.reason === 'manual_assertion_withdrawn'
        ),
        'withdrawn assertion waiting reason missing'
      );
      assertSmokeEqual(
        unitTransition(afterWithdrawal, 'C').readyTransitions.join(','),
        'start-validation',
        'withdrawing B affected C readiness'
      );
      await assertUnit('B', parallel.taskVersion, 2, parallel.simulationV1);
      assertSmokeEqual(
        unitTransition(await getTransitions(aPersonal, parallel.taskId), 'B').readyTransitions.join(
          ','
        ),
        'start-validation',
        're-asserted unit B did not become validation-ready'
      );

      const contractContentV2 = `contract: parallel\n${marker('PARALLEL_CONTRACT_V1')}\n- ${marker('PARALLEL_CONTRACT_V2')}\n`;
      const contractV2 = await patchIdempotent<DocumentSummary>(
        aPersonal,
        `/api/kfactory/tasks/${parallel.taskId}/documents/${parallel.contractId}`,
        newKey('parallel-contract-v2'),
        { expectedVersion: 1, content: contractContentV2 },
        200
      );
      assertSmokeEqual(contractV2.version, 2, 'parallel contract did not advance to v2');
      parallel.contractV2RevisionId = contractV2.currentRevision.id;
      const publicationV2 = await postIdempotent<PublicationSummary>(
        aPersonal,
        `/api/kfactory/tasks/${parallel.taskId}/artifacts`,
        newKey('publish-parallel-v2'),
        { producerUnitId: 'P', documentRevisionId: contractV2.currentRevision.id },
        201
      );
      assertSmokeEqual(publicationV2.version, 2, 'parallel publication v2 version mismatch');
      assertSmokeEqual(
        publicationV2.supersedesPublicationId,
        parallel.publicationV1Id,
        'publication v2 did not supersede v1'
      );
      assertSmokeEqual(publicationV2.acceptance.status, 'pending', 'publication v2 is not pending');
      runner.addCleanup(
        'a-personal',
        'publication',
        publicationV2.id,
        'parallel contract publication v2'
      );
      parallel.publicationV2Id = publicationV2.id;
      parallel.simulationV2 = { ...parallel.simulationV2, contractPublicationId: publicationV2.id };

      const affected = (
        await aPersonal.request<ConsumersResult>(
          `/api/kfactory/tasks/${parallel.taskId}/artifacts/${publicationV2.id}/consumers`,
          { query: { affected: 'true' } }
        )
      ).body;
      assertSmokeEqual(affected.affectedCount, 2, 'affected consumer count mismatch');
      assertSmokeEqual(affected.policy, 'revalidate', 'consumer policy mismatch');
      assertSmoke(
        affected.consumers.every(
          consumer =>
            consumer.affected &&
            consumer.relation === 'affected' &&
            consumer.requiredAction === 'revalidate' &&
            consumer.pinned.publicationVersion === 1 &&
            consumer.target.publicationVersion === 2
        ),
        'affected consumer drift details mismatch'
      );
      const pinsBeforeRepin = (
        await aPersonal.request<{ consumptions: ConsumptionSummary[]; nextCursor: string | null }>(
          `/api/kfactory/tasks/${parallel.taskId}/consumptions`,
          { query: { current: 'true' } }
        )
      ).body.consumptions;
      assertSmoke(
        pinsBeforeRepin.length === 2 &&
          pinsBeforeRepin.every(
            item => item.publicationId === parallel.publicationV1Id && item.current
          ),
        'publishing a newer contract automatically repinned consumers'
      );

      const acceptedV2 = await postIdempotent<AcceptanceDecision>(
        aPersonal,
        `/api/kfactory/tasks/${parallel.taskId}/artifacts/${publicationV2.id}/accept`,
        newKey('parallel-accept-v2'),
        { expectedVersion: 0 },
        200
      );
      assertSmoke(acceptedV2.acceptance.accepted, 'publication v2 was not accepted');
      const staleTransitions = await getTransitions(aPersonal, parallel.taskId);
      for (const unitId of ['B', 'C']) {
        const unit = unitTransition(staleTransitions, unitId);
        assertSmokeEqual(unit.readyTransitions.length, 0, 'stale unit remained validation-ready');
        assertSmoke(
          unit.waitingReasons.some(
            reason =>
              reason.conditionId === 'deployment-asserted' &&
              reason.reason === 'simulation_contract_superseded'
          ),
          'stale simulation waiting reason missing'
        );
        assertSmoke(
          unit.waitingReasons.some(
            reason => reason.kind === 'drift' && reason.reason === 'consumer_revalidation_required'
          ),
          'consumer drift waiting reason missing'
        );
        assertSmoke(
          unit.drift.some(
            drift =>
              drift.blocking &&
              drift.requiredAction === 'revalidate' &&
              drift.pinnedPublicationVersion === 1 &&
              drift.latestPublicationVersion === 2
          ),
          'consumer drift item mismatch'
        );
        assertSmokeEqual(
          unit.assertions[0]?.simulation?.environment,
          parallel.simulationV1.environment,
          'old simulation evidence was lost'
        );
      }
      const staleAdvance = await fireTransition(aPersonal, parallel.taskId, {
        target: { kind: 'unit', unitId: 'B' },
        transitionId: 'start-validation',
        expectedVersion: parallel.taskVersion,
        expectedUnitVersion: 2,
      });
      assertSmoke(!staleAdvance.fired, 'stale simulation advanced unit B');
      assertSmokeEqual(staleAdvance.state, 'implementing', 'stale advance changed unit B state');

      for (const consumerUnitId of ['B', 'C']) {
        const repin = await postIdempotent<ConsumptionSummary>(
          aPersonal,
          `/api/kfactory/tasks/${parallel.taskId}/artifacts/${publicationV2.id}/consumers`,
          newKey(`parallel-repin-${consumerUnitId}-v2`),
          { consumerUnitId, expectedConsumptionVersion: 1 },
          201
        );
        assertSmokeEqual(repin.version, 2, 'repin version mismatch');
        assertSmokeEqual(repin.publicationId, publicationV2.id, 'repin publication mismatch');
        runner.addCleanup(
          'a-personal',
          'other',
          repin.id,
          `consumption receipt ${consumerUnitId} v2`
        );
      }
      const reconciled = await getTransitions(aPersonal, parallel.taskId);
      for (const unitId of ['B', 'C']) {
        const unit = unitTransition(reconciled, unitId);
        assertSmokeEqual(unit.drift.length, 0, 'drift remained after repin');
        assertSmokeEqual(unit.readyTransitions.length, 0, 'unit ready before re-assertion');
        assertSmoke(
          unit.waitingReasons.some(
            reason =>
              reason.conditionId === 'deployment-asserted' &&
              reason.reason === 'simulation_contract_superseded'
          ),
          'stale simulation waiting reason cleared before re-assertion'
        );
      }
      const historyB = (
        await aPersonal.request<{ consumptions: ConsumptionSummary[]; nextCursor: string | null }>(
          `/api/kfactory/tasks/${parallel.taskId}/consumptions`,
          { query: { consumerUnitId: 'B', current: 'false' } }
        )
      ).body.consumptions;
      assertSmokeEqual(historyB.length, 2, 'superseded consumption history mismatch');
      assertSmokeEqual(
        historyB
          .map(item => item.version)
          .sort()
          .join(','),
        '1,2',
        'consumption history versions mismatch'
      );
      const currentB = (
        await aPersonal.request<{ consumptions: ConsumptionSummary[]; nextCursor: string | null }>(
          `/api/kfactory/tasks/${parallel.taskId}/consumptions`,
          { query: { consumerUnitId: 'B', current: 'true' } }
        )
      ).body.consumptions;
      assertSmokeEqual(currentB.length, 1, 'current consumer receipt count mismatch');
      assertSmokeEqual(currentB[0]?.publicationVersion, 2, 'current consumer receipt pin mismatch');

      const finalHandoff = await postIdempotent<HandoffSummary>(
        aPersonal,
        `/api/kfactory/tasks/${parallel.taskId}/handoffs`,
        newKey('handoff-parallel-v2'),
        {
          unitId: 'P',
          expectedVersion: 1,
          kind: 'final',
          summary: `${marker('PARALLEL_HANDOFF_V2_SUMMARY')} Contract v2 published.`,
          notes: `${marker('PARALLEL_HANDOFF_V2_NOTES')} Consumers must revalidate revision 2.`,
          outputPublicationIds: [publicationV2.id],
          implementationRefs: [{ kind: 'ref', value: 'planning-only' }],
        },
        201
      );
      assertSmokeEqual(finalHandoff.version, 2, 'parallel handoff v2 version mismatch');
      assertSmokeEqual(finalHandoff.id, parallel.handoffId, 'parallel handoff ID changed');
      const discovery = (
        await aPersonal.request<DiscoveryRead>(
          `/api/kfactory/tasks/${parallel.taskId}/units/D/discovery`
        )
      ).body;
      assertSmokeEqual(
        discovery.dependencies.map(item => item.unitId).join(','),
        'B,C',
        'parallel discovery dependencies mismatch'
      );
      const producerResult = discovery.unitResults.find(item => item.unitId === 'P');
      assertSmokeEqual(
        producerResult?.handoff?.currentRevision.version,
        2,
        'parallel discovery did not surface handoff v2'
      );
      assertSmoke(
        producerResult?.outputs.some(output => output.id === publicationV2.id) ?? false,
        'parallel discovery outputs missing publication v2'
      );
      assertSmoke(
        !JSON.stringify(discovery).includes(marker('PARALLEL_HANDOFF_V2_NOTES')),
        'parallel discovery leaked handoff notes'
      );
      const oldHandoff = (
        await aPersonal.request<HandoffRead['currentRevision']>(
          `/api/kfactory/tasks/${parallel.taskId}/handoffs/${parallel.handoffId}/revisions/${parallel.handoffV1RevisionId}`
        )
      ).body;
      assertSmoke(
        oldHandoff.notes.includes(marker('PARALLEL_HANDOFF_V1_NOTES')),
        'parallel old handoff revision notes changed'
      );
      const oldContractRevision = await readDocumentRevision(
        aPersonal,
        parallel.taskId,
        parallel.contractId,
        parallel.contractV1RevisionId
      );
      assertSmoke(
        oldContractRevision.content.includes(marker('PARALLEL_CONTRACT_V1')) &&
          !oldContractRevision.content.includes(marker('PARALLEL_CONTRACT_V2')),
        'parallel old contract revision changed'
      );

      await assertUnit('B', parallel.taskVersion, 3, parallel.simulationV2);
      await assertUnit('C', parallel.taskVersion, 1, parallel.simulationV2);
      const afterReassert = await getTransitions(aPersonal, parallel.taskId);
      assertSmokeEqual(
        unitTransition(afterReassert, 'B').readyTransitions.join(','),
        'start-validation',
        'unit B not ready after matching simulated build'
      );
      assertSmokeEqual(
        unitTransition(afterReassert, 'C').readyTransitions.join(','),
        'start-validation',
        'unit C not ready after matching simulated build'
      );

      const advance = async (
        target: { kind: 'task' } | { kind: 'unit'; unitId: string },
        transitionId: string,
        expectedUnitVersion?: number
      ) => {
        const result = await fireTransition(aPersonal, parallel.taskId, {
          target,
          transitionId,
          expectedVersion: parallel.taskVersion,
          ...(expectedUnitVersion !== undefined ? { expectedUnitVersion } : {}),
        });
        assertSmoke(result.fired, `transition ${transitionId} did not fire`);
        parallel.taskVersion = result.taskVersion;
        return result;
      };
      const validateB = await advance({ kind: 'unit', unitId: 'B' }, 'start-validation', 2);
      const validateC = await advance({ kind: 'unit', unitId: 'C' }, 'start-validation', 2);
      assertSmokeEqual(validateB.state, 'validating', 'unit B did not enter validating');
      assertSmokeEqual(validateC.state, 'validating', 'unit C did not enter validating');
      const validationNote = await createDocument(aPersonal, parallel.taskId, {
        name: 'validation-note.md',
        role: 'validation-note',
        mediaType: 'text/markdown',
        content: `${marker('PARALLEL_VALIDATION_NOTE')}\n`,
      });
      runner.addCleanup('a-personal', 'document', validationNote.id, 'parallel validation note');
      assertSmokeEqual(
        validationNote.currentRevision.role,
        'validation-note',
        'parallel validation note role mismatch'
      );
      const completeB = await advance({ kind: 'unit', unitId: 'B' }, 'complete', 3);
      assertSmokeEqual(completeB.state, 'done', 'unit B did not complete');
      const afterB = await getTransitions(aPersonal, parallel.taskId);
      assertSmokeEqual(
        unitTransition(afterB, 'D').readyTransitions.length,
        0,
        'join unit became ready before both consumers finished'
      );
      assertSmoke(
        unitTransition(afterB, 'D').dependencyWaitingReasons.length >= 1,
        'join unit missing dependency waiting reason'
      );
      await advance({ kind: 'unit', unitId: 'C' }, 'complete', 3);
      const afterBoth = await getTransitions(aPersonal, parallel.taskId);
      assertSmokeEqual(
        unitTransition(afterBoth, 'D').readyTransitions.join(','),
        'start-consumer',
        'join unit not ready after both consumers finished'
      );
      assertSmoke(afterBoth.readyUnits.includes('D'), 'readyUnits missing join unit');

      await advance({ kind: 'unit', unitId: 'D' }, 'start-consumer', 1);
      await assertUnit('D', parallel.taskVersion, 0, parallel.simulationV2);
      await advance({ kind: 'unit', unitId: 'D' }, 'start-validation', 2);
      await advance({ kind: 'unit', unitId: 'D' }, 'complete', 3);
      await advance({ kind: 'unit', unitId: 'P' }, 'start-consumer', 1);
      await assertUnit('P', parallel.taskVersion, 0, parallel.simulationV2);
      await advance({ kind: 'unit', unitId: 'P' }, 'start-validation', 2);
      await advance({ kind: 'unit', unitId: 'P' }, 'complete', 3);
      const completed = await advance({ kind: 'task' }, 'complete');
      assertSmokeEqual(completed.state, 'done', 'parallel task did not complete');
      const finalTask = await getTask(aPersonal, parallel.taskId);
      assertSmokeEqual(finalTask.state, 'done', 'parallel task read state mismatch');
      assertSmokeEqual(finalTask.version, parallel.taskVersion, 'parallel task version mismatch');
      const finalTransitions = await getTransitions(aPersonal, parallel.taskId);
      assertSmoke(finalTransitions.task.terminal, 'parallel task transitions not terminal');
      assertSmokeEqual(
        finalTransitions.task.readyTransitions.length,
        0,
        'terminal task still has ready transitions'
      );
      assertNoDispatchFields(finalTask, 'parallel completed task read');
      return {
        value: undefined,
        actual:
          'assertions simulated and withdrawn, contract v2 flagged both consumers, stale simulation blocked, revalidation and matching builds completed the join and final handoff without dispatch',
        details: { publications: 2, assertions: 5, handoffs: 2, finalState: finalTask.state },
      };
    }
  );

  type OrgState = {
    aUserId: string;
    bUserId: string;
    xFeatureTaskId: string;
    xFeatureTaskVersion: number;
    xFeaturePrdId: string;
    xFeaturePrdCurrentRevisionId: string;
    xFeatureContractId: string;
    xFeatureContractCurrentRevisionId: string;
    xFeaturePublicationId: string;
    xFeatureHandoffId: string;
    xFeatureQuestionId: string;
    xFeatureContextLinkId: string;
    xFeatureMessageIds: string[];
    xQuickTaskId: string;
    xQuickTaskVersion: number;
    xQuickTaskV1RevisionId: string;
    xQuickTaskPromptV2: string;
    xQuickTaskMessageAId: string;
    xQuickTaskMessageBId: string;
    yConfigId: string;
    yTaskId: string;
    bPersonalConfigId: string;
    bPersonalTaskId: string;
  };
  let orgState: OrgState | undefined;
  function requireOrgState(): OrgState {
    assertSmoke(orgState !== undefined, 'organization flow state is unavailable');
    return orgState;
  }

  await runner.runCase(
    {
      id: 'api.org.x-feature-task',
      area: 'organization',
      title: 'Run the structured planning matrix in org X with A and B attribution',
      expected:
        'B revises PRD/plan/contract and accepts with real actor attribution; messages, links and handoff work in org X without dispatch',
    },
    async () => {
      const xRevision = orgConfigs.feature.revisions[0];
      assertSmoke(xRevision !== undefined, 'org feature configuration lacks revision 1');
      const taskSummary = await postIdempotent<TaskSummary>(
        aX,
        '/api/kfactory/tasks',
        newKey('x-feature-task-create'),
        {
          configurationId: orgConfigs.feature.id,
          configurationRevisionId: xRevision.id,
          prompt: `${marker('X_FEATURE_PROMPT')} Plan the org export flow.`,
          milestones: [
            {
              id: 'foundation',
              plan: `${marker('X_FOUNDATION_PLAN')} org foundation plan.`,
              exitCriteria: `${marker('X_FOUNDATION_EXIT')} org foundation exit.`,
            },
            { id: 'proof', outline: true },
          ],
          units: [
            { id: 'A', milestoneId: 'foundation', description: 'Write the org PRD and contract.' },
            {
              id: 'B',
              milestoneId: 'foundation',
              description: 'Implement the org service branch.',
              conditions: [
                { condition: 'builtin:work_item_state', workItemId: 'A', state: 'done' },
              ],
            },
            {
              id: 'C',
              milestoneId: 'foundation',
              description: 'Implement the org client branch.',
              conditions: [
                { condition: 'builtin:work_item_state', workItemId: 'A', state: 'done' },
              ],
            },
            {
              id: 'D',
              milestoneId: 'proof',
              description: 'Join both org branches.',
              conditions: [
                { condition: 'builtin:work_item_state', workItemId: 'B', state: 'done' },
                { condition: 'builtin:work_item_state', workItemId: 'C', state: 'done' },
              ],
            },
          ],
        },
        201
      );
      trackTask('a-x', aX, taskSummary.id, 'x feature task');
      const task = await getTask(aX, taskSummary.id);
      assertSmokeEqual(task.milestones.length, 2, 'org feature milestone count mismatch');
      assertSmokeEqual(task.graph.joins.join(','), 'D', 'org feature joins mismatch');
      const prd = await createDocument(aX, taskSummary.id, {
        name: 'docs/prd.md',
        role: 'prd',
        mediaType: 'text/markdown',
        content: `# Org PRD\n\n${marker('X_PRD_V1')}\n`,
      });
      runner.addCleanup('a-x', 'document', prd.id, 'x feature PRD');
      const prdV2 = await patchIdempotent<DocumentSummary>(
        bX,
        `/api/kfactory/tasks/${taskSummary.id}/documents/${prd.id}`,
        newKey('x-prd-revise-b'),
        {
          expectedVersion: 1,
          content: `# Org PRD\n\n${marker('X_PRD_V1')}\n- ${marker('X_PRD_V2')}\n`,
        },
        200
      );
      assertSmokeEqual(prdV2.version, 2, 'org PRD revision by B did not advance');
      const contract = await createDocument(aX, taskSummary.id, {
        name: 'contracts/org.yaml',
        role: 'contract',
        mediaType: 'application/yaml',
        content: `contract: org\n${marker('X_CONTRACT_V1')}\n`,
      });
      runner.addCleanup('a-x', 'document', contract.id, 'x feature contract');
      const contractV2 = await patchIdempotent<DocumentSummary>(
        bX,
        `/api/kfactory/tasks/${taskSummary.id}/documents/${contract.id}`,
        newKey('x-contract-revise-b'),
        {
          expectedVersion: 1,
          content: `contract: org\n${marker('X_CONTRACT_V1')}\n- ${marker('X_CONTRACT_V2')}\n`,
        },
        200
      );
      assertSmokeEqual(contractV2.version, 2, 'org contract revision by B did not advance');
      const noteDoc = await createDocument(aX, taskSummary.id, {
        name: 'validation-note.md',
        unitId: 'A',
        role: 'validation-note',
        mediaType: 'text/markdown',
        content: `${marker('X_VALIDATION_NOTE')}\n`,
      });
      runner.addCleanup('a-x', 'document', noteDoc.id, 'x feature validation note');
      const extraDoc = await createDocument(aX, taskSummary.id, {
        name: 'notes/retired.md',
        mediaType: 'text/markdown',
        content: `${marker('X_RETIRED')}\n`,
      });
      const retired = await postIdempotent<DocumentSummary>(
        bX,
        `/api/kfactory/tasks/${taskSummary.id}/documents/${extraDoc.id}/retire`,
        newKey('x-retire-b'),
        { expectedVersion: 1 },
        200
      );
      assertSmoke(retired.retiredAt !== null, 'org retired document lacks retiredAt');

      const planEditBody = {
        expectedVersion: 1,
        milestones: [
          {
            id: 'foundation',
            plan: `${marker('X_FOUNDATION_PLAN_V2')} org foundation plan revised by B.`,
            exitCriteria: `${marker('X_FOUNDATION_EXIT_V2')} org foundation exit revised by B.`,
          },
          {
            id: 'proof',
            plan: `${marker('X_PROOF_PLAN')} org proof plan.`,
            exitCriteria: `${marker('X_PROOF_EXIT')} org proof exit.`,
          },
        ],
        units: [
          {
            id: 'A',
            milestoneId: 'foundation',
            description: `${marker('X_UNIT_A_V2')} Write the org PRD and contract.`,
            checklist: [
              { id: 'chk-a', label: `${marker('X_CHECK_A')} Org contract drafted`, done: false },
            ],
          },
          {
            id: 'B',
            milestoneId: 'foundation',
            description: 'Implement the org service branch.',
            conditions: [{ condition: 'builtin:work_item_state', workItemId: 'A', state: 'done' }],
          },
          {
            id: 'C',
            milestoneId: 'foundation',
            description: 'Implement the org client branch.',
            conditions: [{ condition: 'builtin:work_item_state', workItemId: 'A', state: 'done' }],
          },
          {
            id: 'D',
            milestoneId: 'proof',
            description: 'Join both org branches.',
            conditions: [
              { condition: 'builtin:work_item_state', workItemId: 'B', state: 'done' },
              { condition: 'builtin:work_item_state', workItemId: 'C', state: 'done' },
            ],
          },
        ],
      };
      const planEdit = await applyTaskEdit(
        bX,
        taskSummary.id,
        newKey('x-plan-edit-b'),
        planEditBody
      );
      assertSmokeEqual(planEdit.version, 2, 'org plan edit by B version mismatch');
      let taskVersion = 2;
      const journalAfterEdits = await readTaskJournal(aX, taskSummary.id);
      const createEntry = journalAfterEdits.entries.find(entry => entry.action === 'create_task');
      const reviseEntry = journalAfterEdits.entries.find(entry => entry.action === 'revise_task');
      const docReviseEntries = journalAfterEdits.entries.filter(
        entry => entry.action === 'revise_document'
      );
      assertSmoke(
        createEntry?.actor.userId !== null && createEntry?.actor.userId !== undefined,
        'org task create journal lacks actor'
      );
      assertSmoke(
        reviseEntry?.actor.userId !== null && reviseEntry?.actor.userId !== undefined,
        'org task revise journal lacks actor'
      );
      assertSmoke(
        createEntry.actor.userId !== reviseEntry.actor.userId,
        'org task create and revise share an actor'
      );
      assertSmoke(
        docReviseEntries.length === 2 &&
          docReviseEntries.every(entry => entry.actor.userId === reviseEntry.actor.userId),
        'org document revisions were not attributed to B'
      );
      const aUserId = createEntry.actor.userId ?? '';
      const bUserId = reviseEntry.actor.userId ?? '';

      const planned = await fireTransition(aX, taskSummary.id, {
        target: { kind: 'task' },
        transitionId: 'plan',
        expectedVersion: taskVersion,
      });
      assertSmoke(planned.fired, 'org plan transition did not fire');
      taskVersion = planned.taskVersion;
      const unitA = (await getTask(aX, taskSummary.id)).units.find(unit => unit.id === 'A');
      assertSmoke(unitA !== undefined, 'org unit A is missing');
      const submitted = await fireTransition(bX, taskSummary.id, {
        target: { kind: 'unit', unitId: 'A' },
        transitionId: 'submit-plan',
        expectedVersion: taskVersion,
        expectedUnitVersion: unitA.version,
      });
      assertSmoke(submitted.fired, 'org submit-plan transition did not fire');
      taskVersion = submitted.taskVersion;

      const publication = await postIdempotent<PublicationSummary>(
        aX,
        `/api/kfactory/tasks/${taskSummary.id}/artifacts`,
        newKey('x-publish-contract'),
        { producerUnitId: 'A', documentRevisionId: contractV2.currentRevision.id },
        201
      );
      assertSmokeEqual(publication.acceptance.status, 'pending', 'org publication not pending');
      runner.addCleanup('a-x', 'publication', publication.id, 'x feature contract publication');
      const accepted = await postIdempotent<AcceptanceDecision>(
        bX,
        `/api/kfactory/tasks/${taskSummary.id}/artifacts/${publication.id}/accept`,
        newKey('x-accept-contract-b'),
        { expectedVersion: 0 },
        200
      );
      assertSmoke(accepted.acceptance.accepted, 'org acceptance by B did not accept');
      assertSmokeEqual(accepted.receipt.actor, bUserId, 'org acceptance receipt actor mismatch');
      const handoff = await postIdempotent<HandoffSummary>(
        aX,
        `/api/kfactory/tasks/${taskSummary.id}/handoffs`,
        newKey('x-handoff-v1'),
        {
          unitId: 'A',
          expectedVersion: 0,
          kind: 'intermediate',
          summary: `${marker('X_HANDOFF_SUMMARY')} Org contract published.`,
          notes: `${marker('X_HANDOFF_NOTES')} Org handoff notes.`,
          outputPublicationIds: [publication.id],
          implementationRefs: [{ kind: 'ref', value: 'planning-only' }],
        },
        201
      );
      runner.addCleanup('a-x', 'handoff', handoff.id, 'x feature handoff');
      const validated = await fireTransition(bX, taskSummary.id, {
        target: { kind: 'unit', unitId: 'A' },
        transitionId: 'validate',
        expectedVersion: taskVersion,
        expectedUnitVersion: unitA.version + 1,
      });
      assertSmoke(validated.fired, 'org validate transition did not fire');
      taskVersion = validated.taskVersion;
      const finished = await fireTransition(bX, taskSummary.id, {
        target: { kind: 'unit', unitId: 'A' },
        transitionId: 'finish',
        expectedVersion: taskVersion,
        expectedUnitVersion: validated.unitVersion ?? 0,
      });
      assertSmoke(finished.fired, 'org finish transition did not fire');
      taskVersion = finished.taskVersion;
      const afterProducer = await getTransitions(bX, taskSummary.id);
      assertSmoke(
        afterProducer.readyUnits.includes('B') && afterProducer.readyUnits.includes('C'),
        'org consumers did not become ready after producer finished'
      );
      assertSmokeEqual(
        unitTransition(afterProducer, 'B').readyTransitions.join(','),
        'submit-plan',
        'org consumer ready transition mismatch'
      );

      const question = await postIdempotent<MessageSummary>(
        aX,
        `/api/kfactory/tasks/${taskSummary.id}/messages`,
        newKey('x-question'),
        {
          kind: 'question',
          body: `${marker('X_QUESTION')} Which org retention policy applies?`,
          sourceUnitId: 'A',
          targetUnitId: 'B',
          documentRevisionId: prdV2.currentRevision.id,
        },
        201
      );
      runner.addCleanup('a-x', 'message', question.id, 'x question');
      const reply = await postIdempotent<MessageSummary>(
        bX,
        `/api/kfactory/tasks/${taskSummary.id}/messages`,
        newKey('x-reply'),
        {
          kind: 'reply',
          body: `${marker('X_REPLY')} Use the org PRD revision 2.`,
          replyToMessageId: question.id,
          sourceUnitId: 'B',
          targetUnitId: 'A',
          documentRevisionId: prdV2.currentRevision.id,
        },
        201
      );
      runner.addCleanup('a-x', 'message', reply.id, 'x reply');
      const update = await postIdempotent<MessageSummary>(
        aX,
        `/api/kfactory/tasks/${taskSummary.id}/messages`,
        newKey('x-update'),
        { kind: 'update', body: `${marker('X_UPDATE')} Org task-wide update.` },
        201
      );
      runner.addCleanup('a-x', 'message', update.id, 'x update');
      const openQuestions = (
        await bX.request<{ messages: MessageSummary[]; nextCursor: string | null }>(
          `/api/kfactory/tasks/${taskSummary.id}/messages`,
          { query: { openQuestions: 'true' } }
        )
      ).body.messages;
      assertSmokeEqual(openQuestions.length, 0, 'org open questions not cleared after B reply');
      const readQuestion = (
        await bX.request<MessageRead>(
          `/api/kfactory/tasks/${taskSummary.id}/messages/${question.id}`
        )
      ).body;
      assertSmoke(
        compareSmokeContent(
          readQuestion.body,
          `${marker('X_QUESTION')} Which org retention policy applies?`
        ).matched,
        'org question body read mismatch'
      );
      const xMessages = (
        await aX.request<{ messages: MessageSummary[]; nextCursor: string | null }>(
          `/api/kfactory/tasks/${taskSummary.id}/messages`
        )
      ).body.messages;
      assertSmokeEqual(xMessages.length, 3, 'org message list count mismatch');
      assertSmoke(
        !JSON.stringify(xMessages).includes(marker('X_QUESTION')) &&
          !JSON.stringify(xMessages).includes(marker('X_REPLY')) &&
          !JSON.stringify(xMessages).includes(marker('X_UPDATE')),
        'org message summaries leaked bodies'
      );

      const contextLink = await postIdempotent<ContextLink>(
        bX,
        `/api/kfactory/tasks/${taskSummary.id}/context-links`,
        newKey('x-context-link'),
        { sourceUnitId: 'A', targetKind: 'unit', targetUnitId: 'B' },
        201
      );
      runner.addCleanup('a-x', 'context-link', contextLink.id, 'x context link');
      const xLinks = (
        await aX.request<{ contextLinks: ContextLink[]; nextCursor: string | null }>(
          `/api/kfactory/tasks/${taskSummary.id}/context-links`
        )
      ).body.contextLinks;
      assertSmokeEqual(xLinks.length, 1, 'org context link list mismatch');
      assertNoDispatchFields(await getTask(bX, taskSummary.id), 'org feature task read');

      orgState = {
        aUserId,
        bUserId,
        xFeatureTaskId: taskSummary.id,
        xFeatureTaskVersion: taskVersion,
        xFeaturePrdId: prd.id,
        xFeaturePrdCurrentRevisionId: prdV2.currentRevision.id,
        xFeatureContractId: contract.id,
        xFeatureContractCurrentRevisionId: contractV2.currentRevision.id,
        xFeaturePublicationId: publication.id,
        xFeatureHandoffId: handoff.id,
        xFeatureQuestionId: question.id,
        xFeatureContextLinkId: contextLink.id,
        xFeatureMessageIds: [question.id, reply.id, update.id],
        xQuickTaskId: '',
        xQuickTaskVersion: 0,
        xQuickTaskV1RevisionId: '',
        xQuickTaskPromptV2: '',
        xQuickTaskMessageAId: '',
        xQuickTaskMessageBId: '',
        yConfigId: '',
        yTaskId: '',
        bPersonalConfigId: '',
        bPersonalTaskId: '',
      };
      return {
        value: undefined,
        actual:
          'org X feature task collaborates with distinct A/B journal and receipt attribution; messages, reply, handoff and context link verified',
        details: { taskVersion, documents: 4, messages: 3, publications: 1 },
      };
    }
  );

  await runner.runCase(
    {
      id: 'api.org.shared-edit-attribution',
      area: 'organization',
      title: 'Have B read and edit A X plan with distinct attribution',
      expected:
        'B can read and revise the X task, old revision bytes stay intact, journal attributes both real actors',
    },
    async () => {
      const org = requireOrgState();
      const xRevision = orgConfigs.quick.revisions[0];
      assertSmoke(xRevision !== undefined, 'org quick configuration lacks revision 1');
      const promptV1 = `${marker('X_QUICK_PROMPT_V1')} Org quick plan.`;
      const created = await postIdempotent<TaskSummary>(
        aX,
        '/api/kfactory/tasks',
        newKey('x-quick-task-create'),
        {
          configurationId: orgConfigs.quick.id,
          configurationRevisionId: xRevision.id,
          prompt: promptV1,
          units: [{ id: 'plan', description: `${marker('X_QUICK_DESC_V1')} Org quick unit.` }],
        },
        201
      );
      trackTask('a-x', aX, created.id, 'x quick task');
      const readByB = await getTask(bX, created.id);
      assertSmoke(
        compareSmokeContent(promptV1, readByB.prompt).matched,
        'B could not read the X quick task prompt'
      );
      const promptV2 = `${marker('X_QUICK_PROMPT_V2')} Org quick plan revised by B.`;
      const revised = await patchIdempotent<TaskSummary>(
        bX,
        `/api/kfactory/tasks/${created.id}`,
        newKey('x-quick-edit-b'),
        {
          expectedVersion: 1,
          prompt: promptV2,
          units: [
            { id: 'plan', description: `${marker('X_QUICK_DESC_V2')} Org quick unit revised.` },
          ],
        },
        200
      );
      assertSmokeEqual(revised.version, 2, 'B X quick edit version mismatch');
      const readByA = await getTask(aX, created.id);
      assertSmoke(
        compareSmokeContent(promptV2, readByA.prompt).matched,
        'A did not see B X quick prompt update'
      );
      const oldRevision = (
        await aX.request<TaskRead>(
          `/api/kfactory/tasks/${created.id}/revisions/${created.currentRevisionId}`
        )
      ).body;
      assertSmoke(
        compareSmokeContent(promptV1, oldRevision.prompt).matched,
        'X quick old revision prompt changed'
      );
      const journal = await readTaskJournal(aX, created.id);
      const createEntry = journal.entries.find(entry => entry.action === 'create_task');
      const reviseEntry = journal.entries.find(entry => entry.action === 'revise_task');
      assertSmokeEqual(createEntry?.actor.userId, org.aUserId, 'X quick create actor mismatch');
      assertSmokeEqual(reviseEntry?.actor.userId, org.bUserId, 'X quick revise actor mismatch');
      assertSmoke(
        journal.entries.some(entry => entry.action === 'create_task') &&
          journal.entries.some(entry => entry.action === 'revise_task'),
        'X quick journal lacks create or revise actions'
      );
      org.xQuickTaskId = created.id;
      org.xQuickTaskVersion = revised.version;
      org.xQuickTaskV1RevisionId = created.currentRevisionId;
      org.xQuickTaskPromptV2 = promptV2;
      return {
        value: undefined,
        actual:
          'B read and revised X quick task; journal attributed A create and B revise separately',
        details: { taskVersion: revised.version, journalEntries: journal.entries.length },
      };
    }
  );

  await runner.runCase(
    {
      id: 'api.org.y-and-b-personal-seed',
      area: 'organization',
      title: 'Seed distinct disposable data in org Y and B Personal',
      expected: 'A can seed Y and B can seed B Personal with distinct sentinels',
    },
    async () => {
      const org = requireOrgState();
      const yConfigSummary = await postIdempotent<ConfigurationSummary>(
        aY,
        '/api/kfactory/configurations',
        newKey('y-config'),
        { workflow: quickFixWorkflow },
        201
      );
      runner.addCleanup('a-y', 'configuration', yConfigSummary.id, 'y configuration');
      const yQuick = (
        await aY.request<ConfigurationRevision>(
          `/api/kfactory/configurations/${yConfigSummary.id}/revisions/${yConfigSummary.currentRevisionId}`
        )
      ).body;
      const yTask = await postIdempotent<TaskSummary>(
        aY,
        '/api/kfactory/tasks',
        newKey('y-task'),
        {
          configurationId: yConfigSummary.id,
          configurationRevisionId: yConfigSummary.currentRevisionId,
          prompt: `${marker('Y_TASK_PROMPT')} Sentinel data in organization Y.`,
          units: [{ id: 'y', description: `${marker('Y_UNIT')} Y-only unit.` }],
        },
        201
      );
      trackTask('a-y', aY, yTask.id, 'y sentinel task');
      trackConfig('a-y', aY, yConfigSummary.id, 'y configuration', [yQuick.id]);

      const bConfigSummary = await postIdempotent<ConfigurationSummary>(
        bPersonal,
        '/api/kfactory/configurations',
        newKey('b-personal-config'),
        { workflow: quickFixWorkflow },
        201
      );
      runner.addCleanup(
        'b-personal',
        'configuration',
        bConfigSummary.id,
        'B personal configuration'
      );
      const bQuick = (
        await bPersonal.request<ConfigurationRevision>(
          `/api/kfactory/configurations/${bConfigSummary.id}/revisions/${bConfigSummary.currentRevisionId}`
        )
      ).body;
      const bTask = await postIdempotent<TaskSummary>(
        bPersonal,
        '/api/kfactory/tasks',
        newKey('b-personal-task'),
        {
          configurationId: bConfigSummary.id,
          configurationRevisionId: bConfigSummary.currentRevisionId,
          prompt: `${marker('B_PERSONAL_TASK_PROMPT')} Sentinel data in B Personal.`,
          units: [{ id: 'b-unit', description: `${marker('B_PERSONAL_UNIT')} B Personal unit.` }],
        },
        201
      );
      trackTask('b-personal', bPersonal, bTask.id, 'B personal task');
      trackConfig('b-personal', bPersonal, bConfigSummary.id, 'B personal configuration', [
        bQuick.id,
      ]);
      org.yConfigId = yConfigSummary.id;
      org.yTaskId = yTask.id;
      org.bPersonalConfigId = bConfigSummary.id;
      org.bPersonalTaskId = bTask.id;
      return {
        value: undefined,
        actual: 'distinct Y and B Personal configurations/tasks seeded',
        details: { yTask: yTask.id.length > 0, bPersonalTask: bTask.id.length > 0 },
      };
    }
  );

  await runner.runCase(
    {
      id: 'api.isolation.races-keys-cursors',
      area: 'isolation',
      title:
        'Race previews and edits, isolate idempotency keys across actors/scopes and reject foreign cursors',
      expected:
        'previews non-mutating, one concurrent apply wins with one journal effect, replays conflict cleanly, shared keys stay isolated by actor and scope, cursors stay task/scope bound',
    },
    async () => {
      const org = requireOrgState();
      const feature = requireFeatureState();
      const taskId = org.xQuickTaskId;
      const journalBeforePreview = await readTaskJournal(aX, taskId);
      const previews = await Promise.all([
        previewTask(aX, taskId, {
          expectedVersion: 2,
          prompt: `${marker('X_RACE_PREVIEW_A')} preview A`,
        }),
        previewTask(bX, taskId, {
          expectedVersion: 2,
          prompt: `${marker('X_RACE_PREVIEW_B')} preview B`,
        }),
      ]);
      assertSmoke(
        previews.every(preview => preview.changed && preview.proposedVersion === 3),
        'concurrent previews did not both propose version 3'
      );
      const afterPreviews = await getTask(aX, taskId);
      assertSmokeEqual(afterPreviews.version, 2, 'concurrent previews mutated the task');
      assertSmoke(
        compareSmokeContent(org.xQuickTaskPromptV2, afterPreviews.prompt).matched,
        'concurrent previews changed the prompt'
      );
      assertSmokeEqual(
        (await readTaskJournal(aX, taskId)).entries.length,
        journalBeforePreview.entries.length,
        'concurrent previews appended a journal entry'
      );

      const raceKeyA = newKey('x-race-a');
      const raceKeyB = newKey('x-race-b');
      const raceBodyA = {
        expectedVersion: 2,
        prompt: `${marker('X_RACE_APPLY_A')} concurrent apply A`,
        units: [{ id: 'plan', description: `${marker('X_RACE_DESC_A')} concurrent A` }],
      };
      const raceBodyB = {
        expectedVersion: 2,
        prompt: `${marker('X_RACE_APPLY_B')} concurrent apply B`,
        units: [{ id: 'plan', description: `${marker('X_RACE_DESC_B')} concurrent B` }],
      };
      type RaceBody = TaskSummary & JsonErrorBody;
      const raceResponses = await Promise.all([
        aX.request<RaceBody>(`/api/kfactory/tasks/${taskId}`, {
          method: 'PATCH',
          idempotencyKey: raceKeyA,
          body: raceBodyA,
          expectedStatus: [200, 409],
          retry: false,
        }),
        bX.request<RaceBody>(`/api/kfactory/tasks/${taskId}`, {
          method: 'PATCH',
          idempotencyKey: raceKeyB,
          body: raceBodyB,
          expectedStatus: [200, 409],
          retry: false,
        }),
      ]);
      const statuses = raceResponses
        .map(response => response.status)
        .sort()
        .join(',');
      assertSmokeEqual(
        statuses,
        '200,409',
        'concurrent task edit did not produce one winner and one conflict'
      );
      const winnerIndex = raceResponses[0]?.status === 200 ? 0 : 1;
      const winnerResponse = raceResponses[winnerIndex];
      assertSmoke(winnerResponse !== undefined, 'concurrent edit lost its response');
      const winner =
        winnerIndex === 0
          ? { client: aX, key: raceKeyA, body: raceBodyA, response: winnerResponse }
          : { client: bX, key: raceKeyB, body: raceBodyB, response: winnerResponse };
      const loserResponse = raceResponses[1 - winnerIndex];
      assertSmokeEqual(loserResponse?.body?.error, 'stale_version', 'race loser error mismatch');
      const winnerPrompt = winnerIndex === 0 ? raceBodyA.prompt : raceBodyB.prompt;
      const loserPrompt = winnerIndex === 0 ? raceBodyB.prompt : raceBodyA.prompt;
      const afterRace = await getTask(aX, taskId);
      assertSmokeEqual(afterRace.version, 3, 'race task version mismatch');
      assertSmoke(
        compareSmokeContent(winnerPrompt, afterRace.prompt).matched,
        'race winner prompt not stored'
      );
      assertSmoke(!afterRace.prompt.includes(loserPrompt), 'race loser prompt was stored');
      const journalAfterRace = await readTaskJournal(aX, taskId);
      assertSmokeEqual(
        countActions(journalAfterRace.entries, entry => entry.action === 'revise_task'),
        2,
        'concurrent edits produced unexpected journal effects'
      );
      const replayWinner = await winner.client.request<TaskSummary>(
        `/api/kfactory/tasks/${taskId}`,
        {
          method: 'PATCH',
          idempotencyKey: winner.key,
          body: winner.body,
          expectedStatus: 200,
        }
      );
      assertSmokeEqual(replayWinner.body.version, 3, 'race winner replay changed version');
      assertSmokeEqual(
        replayWinner.body.currentRevisionId,
        afterRace.currentRevisionId,
        'race winner replay changed revision'
      );
      assertSmokeEqual(
        (await readTaskJournal(aX, taskId)).entries.length,
        journalAfterRace.entries.length,
        'race winner replay appended a journal entry'
      );
      await expectErrorCode(
        winner.client.request<JsonErrorBody>(`/api/kfactory/tasks/${taskId}`, {
          method: 'PATCH',
          idempotencyKey: winner.key,
          body: { ...winner.body, prompt: `${marker('X_RACE_CONFLICT')} conflict` },
          expectedStatus: 409,
        }),
        409,
        'idempotency_conflict'
      );
      org.xQuickTaskVersion = 3;

      const sharedMessageKey = newKey('x-shared-message');
      const messageAPayload = {
        kind: 'update',
        body: `${marker('X_MSG_A')} Message from A with a shared key.`,
      };
      const messageBPayload = {
        kind: 'update',
        body: `${marker('X_MSG_B')} Message from B with a shared key.`,
      };
      const messageA = await postIdempotent<MessageSummary>(
        aX,
        `/api/kfactory/tasks/${taskId}/messages`,
        sharedMessageKey,
        messageAPayload,
        201
      );
      const messageB = await postIdempotent<MessageSummary>(
        bX,
        `/api/kfactory/tasks/${taskId}/messages`,
        sharedMessageKey,
        messageBPayload,
        201
      );
      assertSmoke(messageA.id !== messageB.id, 'shared idempotency key leaked across actors');
      const replayMessageA = await postIdempotent<MessageSummary>(
        aX,
        `/api/kfactory/tasks/${taskId}/messages`,
        sharedMessageKey,
        messageAPayload,
        200
      );
      const replayMessageB = await postIdempotent<MessageSummary>(
        bX,
        `/api/kfactory/tasks/${taskId}/messages`,
        sharedMessageKey,
        messageBPayload,
        200
      );
      assertSmokeEqual(replayMessageA.id, messageA.id, 'actor A message replay leaked');
      assertSmokeEqual(replayMessageB.id, messageB.id, 'actor B message replay leaked');
      const quickMessages = (
        await aX.request<{ messages: MessageSummary[]; nextCursor: string | null }>(
          `/api/kfactory/tasks/${taskId}/messages`
        )
      ).body.messages;
      assertSmoke(
        quickMessages.some(item => item.id === messageA.id) &&
          quickMessages.some(item => item.id === messageB.id),
        'X quick message list missed shared-key messages'
      );
      runner.addCleanup('a-x', 'message', messageA.id, 'x shared-key message A');
      runner.addCleanup('a-x', 'message', messageB.id, 'x shared-key message B');
      org.xQuickTaskMessageAId = messageA.id;
      org.xQuickTaskMessageBId = messageB.id;

      const sharedScopeKey = newKey('scope-shared-message');
      const personalScopeMessage = await postIdempotent<MessageSummary>(
        aPersonal,
        `/api/kfactory/tasks/${feature.taskId}/messages`,
        sharedScopeKey,
        { kind: 'update', body: `${marker('PERSONAL_SCOPE_MSG')} Personal scope message.` },
        201
      );
      const orgScopeMessage = await postIdempotent<MessageSummary>(
        aX,
        `/api/kfactory/tasks/${taskId}/messages`,
        sharedScopeKey,
        { kind: 'update', body: `${marker('X_SCOPE_MSG')} Organization scope message.` },
        201
      );
      assertSmoke(
        personalScopeMessage.id !== orgScopeMessage.id,
        'shared idempotency key leaked across scopes'
      );
      const replayPersonalScope = await postIdempotent<MessageSummary>(
        aPersonal,
        `/api/kfactory/tasks/${feature.taskId}/messages`,
        sharedScopeKey,
        { kind: 'update', body: `${marker('PERSONAL_SCOPE_MSG')} Personal scope message.` },
        200
      );
      assertSmokeEqual(
        replayPersonalScope.id,
        personalScopeMessage.id,
        'Personal scope replay leaked across scopes'
      );
      runner.addCleanup('a-personal', 'message', personalScopeMessage.id, 'personal scope message');
      runner.addCleanup('a-x', 'message', orgScopeMessage.id, 'org scope message');

      const xMessagePage = await aX.request<{
        messages: MessageSummary[];
        nextCursor: string | null;
      }>(`/api/kfactory/tasks/${taskId}/messages`, { query: { limit: 1 } });
      assertSmoke(xMessagePage.body.nextCursor !== null, 'X quick message paging lacks a cursor');
      await expectErrorCode(
        aPersonal.request<JsonErrorBody>(`/api/kfactory/tasks/${feature.taskId}/messages`, {
          query: { limit: 1, cursor: xMessagePage.body.nextCursor ?? '' },
          expectedStatus: 400,
        }),
        400,
        'invalid_cursor'
      );
      const personalMessagePage = await aPersonal.request<{
        messages: MessageSummary[];
        nextCursor: string | null;
      }>(`/api/kfactory/tasks/${feature.taskId}/messages`, { query: { limit: 1 } });
      assertSmoke(
        personalMessagePage.body.nextCursor !== null,
        'Personal message paging lacks a cursor'
      );
      await expectErrorCode(
        aX.request<JsonErrorBody>(`/api/kfactory/tasks/${taskId}/messages`, {
          query: { cursor: personalMessagePage.body.nextCursor ?? '' },
          expectedStatus: 400,
        }),
        400,
        'invalid_cursor'
      );
      await expectErrorCode(
        bX.request<JsonErrorBody>(`/api/kfactory/tasks/${org.xFeatureTaskId}/messages`, {
          query: { cursor: xMessagePage.body.nextCursor ?? '' },
          expectedStatus: 400,
        }),
        400,
        'invalid_cursor'
      );
      return {
        value: undefined,
        actual:
          'concurrent preview/apply race produced one effect; replay/conflict semantics verified; keys isolated by actor and scope; cursors rejected across tasks and scopes',
        details: { raceStatuses: statuses, sharedKeysIsolated: 4 },
      };
    }
  );

  await runner.runCase(
    {
      id: 'api.isolation.cross-scope-denials',
      area: 'isolation',
      title:
        'Deny cross-workspace reads, downloads, references and invalid graphs without leaking content',
      expected:
        'B, ungranted and mismatched scopes receive non-disclosing 404s; foreign references and invalid graphs are rejected without state changes',
    },
    async () => {
      const org = requireOrgState();
      const feature = requireFeatureState();
      const parallel = requireParallelState();
      const personalTaskIds = [quickTask.taskId, feature.taskId, parallel.taskId];
      const personalConfigIds = [
        personalConfigs.quick.id,
        personalConfigs.feature.id,
        personalConfigs.parallel.id,
      ];
      const deniedMarkers = [
        marker('FEATURE_TASK_PROMPT'),
        marker('PRD_V1'),
        marker('CONTRACT_V1'),
        marker('FEATURE_QUESTION'),
        marker('HANDOFF_V1_NOTES'),
        marker('PARALLEL_TASK_PROMPT'),
        marker('QUICK_TASK_PROMPT_V1'),
      ];
      const expectJsonNotFound = async (client: SmokeClient, path: string) => {
        await expectErrorCode(
          client.request<JsonErrorBody>(path, { expectedStatus: 404 }),
          404,
          'not_found'
        );
      };
      const expectDownloadNotFound = async (client: SmokeClient, path: string) => {
        await expectNotFoundWithoutContent(
          client.request<string>(path, { expectedStatus: 404, responseType: 'text' }),
          deniedMarkers
        );
      };

      for (const taskId of personalTaskIds) {
        await expectJsonNotFound(bPersonal, `/api/kfactory/tasks/${taskId}`);
        await expectJsonNotFound(bPersonal, `/api/kfactory/tasks/${taskId}/transitions`);
        await expectJsonNotFound(bPersonal, `/api/kfactory/tasks/${taskId}/journal`);
        await expectJsonNotFound(bPersonal, `/api/kfactory/tasks/${taskId}/documents`);
        await expectJsonNotFound(bPersonal, `/api/kfactory/tasks/${taskId}/handoffs`);
        await expectJsonNotFound(bPersonal, `/api/kfactory/tasks/${taskId}/messages`);
        await expectJsonNotFound(bPersonal, `/api/kfactory/tasks/${taskId}/context-links`);
        await expectJsonNotFound(bPersonal, `/api/kfactory/tasks/${taskId}/artifacts`);
      }
      for (const configurationId of personalConfigIds) {
        await expectJsonNotFound(bPersonal, `/api/kfactory/configurations/${configurationId}`);
      }
      await expectJsonNotFound(
        bPersonal,
        `/api/kfactory/configurations/${personalConfigs.quick.id}/revisions/${personalConfigs.quick.revisions[0]?.id ?? ''}`
      );
      await expectDownloadNotFound(
        bPersonal,
        `/api/kfactory/tasks/${feature.taskId}/documents/${feature.prdId}/revisions/${feature.prdRevisionV1Id}/download`
      );
      await expectDownloadNotFound(
        bPersonal,
        `/api/kfactory/tasks/${feature.taskId}/documents/${feature.contractId}/revisions/${feature.contractRevisionV1Id}/download`
      );
      await expectJsonNotFound(
        bPersonal,
        `/api/kfactory/tasks/${feature.taskId}/documents/${feature.prdId}`
      );
      await expectNotFoundWithoutContent(
        bPersonal.request<string>(
          `/api/kfactory/tasks/${feature.taskId}/documents/${feature.prdId}/revisions/${feature.prdRevisionV1Id}`,
          { expectedStatus: 404, responseType: 'text' }
        ),
        deniedMarkers
      );
      await expectNotFoundWithoutContent(
        bPersonal.request<string>(
          `/api/kfactory/tasks/${feature.taskId}/messages/${feature.questionId}`,
          { expectedStatus: 404, responseType: 'text' }
        ),
        deniedMarkers
      );
      await expectNotFoundWithoutContent(
        bPersonal.request<string>(
          `/api/kfactory/tasks/${feature.taskId}/handoffs/${feature.handoffId}`,
          { expectedStatus: 404, responseType: 'text' }
        ),
        deniedMarkers
      );
      await expectJsonNotFound(
        bPersonal,
        `/api/kfactory/tasks/${feature.taskId}/artifacts/${feature.publicationId}`
      );
      await expectJsonNotFound(
        bPersonal,
        `/api/kfactory/tasks/${feature.taskId}/context-links/${feature.contextLinkId}`
      );

      await expectJsonNotFound(bPersonal, `/api/kfactory/tasks/${org.xFeatureTaskId}`);
      await expectJsonNotFound(bPersonal, `/api/kfactory/tasks/${org.xQuickTaskId}`);
      await expectJsonNotFound(bPersonal, `/api/kfactory/configurations/${orgConfigs.feature.id}`);
      await expectDownloadNotFound(
        bPersonal,
        `/api/kfactory/tasks/${org.xFeatureTaskId}/documents/${org.xFeatureContractId}/revisions/${org.xFeatureContractCurrentRevisionId}/download`
      );
      await expectJsonNotFound(bX, `/api/kfactory/tasks/${feature.taskId}`);
      await expectJsonNotFound(bX, `/api/kfactory/configurations/${personalConfigs.quick.id}`);
      await expectJsonNotFound(
        bX,
        `/api/kfactory/tasks/${feature.taskId}/artifacts/${feature.publicationId}`
      );
      await expectDownloadNotFound(
        bX,
        `/api/kfactory/tasks/${feature.taskId}/documents/${feature.prdId}/revisions/${feature.prdRevisionV1Id}/download`
      );
      await expectJsonNotFound(bX, `/api/kfactory/tasks/${org.yTaskId}`);
      await expectJsonNotFound(bX, `/api/kfactory/configurations/${org.yConfigId}`);
      await expectJsonNotFound(aY, `/api/kfactory/tasks/${org.xFeatureTaskId}`);
      await expectJsonNotFound(aY, `/api/kfactory/tasks/${org.bPersonalTaskId}`);
      await expectJsonNotFound(aPersonal, `/api/kfactory/tasks/${org.xFeatureTaskId}`);
      await expectJsonNotFound(aX, `/api/kfactory/tasks/${feature.taskId}`);
      await expectJsonNotFound(aX, `/api/kfactory/tasks/${org.bPersonalTaskId}`);
      await expectJsonNotFound(aX, `/api/kfactory/tasks/${org.yTaskId}`);

      for (const denied of [
        bY.request<string>('/api/kfactory/tasks', { expectedStatus: 404, responseType: 'text' }),
        bY.request<string>('/api/kfactory/configurations', {
          expectedStatus: 404,
          responseType: 'text',
        }),
        bY.request<string>(`/api/kfactory/tasks/${org.xFeatureTaskId}`, {
          expectedStatus: 404,
          responseType: 'text',
        }),
        bY.request<string>(
          `/api/kfactory/tasks/${org.xFeatureTaskId}/documents/${org.xFeatureContractId}/revisions/${org.xFeatureContractCurrentRevisionId}/download`,
          { expectedStatus: 404, responseType: 'text' }
        ),
        ungrantedX.request<string>('/api/kfactory/tasks', {
          expectedStatus: 404,
          responseType: 'text',
        }),
        ungrantedX.request<string>(`/api/kfactory/tasks/${org.xFeatureTaskId}`, {
          expectedStatus: 404,
          responseType: 'text',
        }),
        ungrantedX.request<string>(`/api/kfactory/tasks/${org.xFeatureTaskId}/messages`, {
          expectedStatus: 404,
          responseType: 'text',
        }),
        ungrantedX.request<string>(`/api/kfactory/tasks/${org.xFeatureTaskId}/journal`, {
          expectedStatus: 404,
          responseType: 'text',
        }),
        ungrantedPersonal.request<string>(`/api/kfactory/tasks/${feature.taskId}`, {
          expectedStatus: 404,
          responseType: 'text',
        }),
      ]) {
        await expectEmptyDenied(denied);
      }

      await expectErrorCode(
        aX.request<JsonErrorBody>(`/api/kfactory/tasks/${org.xQuickTaskId}/messages`, {
          method: 'POST',
          idempotencyKey: newKey('x-foreign-message-ref'),
          body: {
            kind: 'update',
            body: 'foreign reference',
            documentRevisionId: feature.prdCurrentRevisionId,
          },
          expectedStatus: 400,
        }),
        400,
        'invalid_request'
      );
      await expectErrorCode(
        aX.request<JsonErrorBody>(`/api/kfactory/tasks/${org.xFeatureTaskId}/handoffs`, {
          method: 'POST',
          idempotencyKey: newKey('x-foreign-handoff-ref'),
          body: {
            unitId: 'B',
            expectedVersion: 0,
            kind: 'intermediate',
            summary: 'foreign output reference',
            notes: 'foreign output reference',
            outputPublicationIds: [feature.publicationId],
          },
          expectedStatus: 404,
        }),
        404,
        'not_found'
      );
      await expectErrorCode(
        aX.request<JsonErrorBody>(`/api/kfactory/tasks/${org.xFeatureTaskId}/context-links`, {
          method: 'POST',
          idempotencyKey: newKey('x-foreign-context-ref'),
          body: {
            sourceUnitId: 'B',
            targetKind: 'artifact',
            targetPublicationId: feature.publicationId,
          },
          expectedStatus: 404,
        }),
        404,
        'not_found'
      );
      await expectErrorCode(
        aX.request<JsonErrorBody>(`/api/kfactory/tasks/${org.xFeatureTaskId}/artifacts`, {
          method: 'POST',
          idempotencyKey: newKey('x-foreign-artifact-ref'),
          body: { producerUnitId: 'A', documentRevisionId: feature.prdCurrentRevisionId },
          expectedStatus: 404,
        }),
        404,
        'not_found'
      );

      const journalBeforeInvalid = await readTaskJournal(aX, org.xQuickTaskId);
      await expectErrorCode(
        aX.request<JsonErrorBody>(`/api/kfactory/tasks/${org.xQuickTaskId}/preview`, {
          method: 'POST',
          body: {
            expectedVersion: org.xQuickTaskVersion,
            units: [
              {
                id: 'broken',
                description: 'dangling prerequisite',
                conditions: [
                  { condition: 'builtin:work_item_state', workItemId: 'ghost', state: 'done' },
                ],
              },
            ],
          },
          expectedStatus: 400,
        }),
        400,
        'invalid_request'
      );
      await expectErrorCode(
        aX.request<JsonErrorBody>(`/api/kfactory/tasks/${org.xQuickTaskId}/preview`, {
          method: 'POST',
          body: {
            expectedVersion: org.xQuickTaskVersion,
            units: [
              {
                id: 'a',
                description: 'cycle a',
                conditions: [
                  { condition: 'builtin:work_item_state', workItemId: 'b', state: 'done' },
                ],
              },
              {
                id: 'b',
                description: 'cycle b',
                conditions: [
                  { condition: 'builtin:work_item_state', workItemId: 'a', state: 'done' },
                ],
              },
            ],
          },
          expectedStatus: 400,
        }),
        400,
        'invalid_request'
      );
      await expectErrorCode(
        aX.request<JsonErrorBody>(`/api/kfactory/tasks/${org.xQuickTaskId}`, {
          method: 'PATCH',
          idempotencyKey: newKey('x-identity-field'),
          body: { expectedVersion: org.xQuickTaskVersion, ownerId: randomUUID() },
          expectedStatus: 400,
        }),
        400,
        'invalid_request'
      );
      await expectErrorCode(
        aX.request<JsonErrorBody>(`/api/kfactory/tasks/${org.xFeatureTaskId}/documents`, {
          method: 'POST',
          idempotencyKey: newKey('x-invalid-doc-name'),
          body: { name: '../evil.md', mediaType: 'text/markdown', content: 'evil' },
          expectedStatus: 400,
        }),
        400,
        'invalid_request'
      );
      await expectErrorCode(
        aX.request<JsonErrorBody>(`/api/kfactory/tasks/${org.xQuickTaskId}/messages`, {
          method: 'POST',
          idempotencyKey: newKey('x-identity-message'),
          body: { kind: 'update', body: 'identity field', actor: { kind: 'user', userId: 'fake' } },
          expectedStatus: 400,
        }),
        400,
        'invalid_request'
      );
      await expectJsonNotFound(aX, '/api/kfactory/tasks/not-a-uuid');
      const afterInvalid = await getTask(aX, org.xQuickTaskId);
      assertSmokeEqual(afterInvalid.version, 3, 'invalid requests mutated the X quick task');
      const journalAfterInvalid = await readTaskJournal(aX, org.xQuickTaskId);
      assertSmokeEqual(
        journalAfterInvalid.entries.length,
        journalBeforeInvalid.entries.length,
        'invalid requests appended journal entries'
      );
      return {
        value: undefined,
        actual:
          'cross-workspace lists, reads, downloads, cursors, references and invalid graphs rejected with non-disclosing responses and no state change',
        details: { deniedTaskReads: personalTaskIds.length * 8, deniedScopes: 8 },
      };
    }
  );

  await runner.runCase(
    {
      id: 'api.isolation.operator-followups',
      area: 'isolation',
      title: 'Record operator steps for membership removal and grant revocation',
      expected: 'membership-removed-b and revoked-a follow-ups are recorded with verify commands',
    },
    async () => {
      runner.addOperatorFollowUp({
        id: 'membership-removed-b',
        description:
          'Remove B from organization X through Cloud membership management, then run the verify command; re-add B afterwards when restoring memberships during cleanup.',
        verifyCommand:
          'pnpm --filter web kfactory:m0-smoke -- verify --operator-step membership-removed-b',
      });
      runner.addOperatorFollowUp({
        id: 'revoked-a',
        description:
          "Revoke A's independent KFactory grant through Superadmin user management with step-up, confirm the Cloud audit entry, then run the verify command with A's old and fresh device-session tokens before restoring the grant during cleanup.",
        verifyCommand: 'pnpm --filter web kfactory:m0-smoke -- verify --operator-step revoked-a',
      });
      return {
        value: undefined,
        actual: 'operator follow-ups recorded for membership removal and grant revocation',
        details: { followUps: 2 },
      };
    }
  );

  await runner.runCase(
    {
      id: 'api.manifest.capture',
      area: 'manifest',
      title: 'Capture sanitized manifests for fresh-session and hard-reloaded viewer verification',
      expected:
        'workspace manifests capture configurations, tasks, documents, handoffs, messages, transitions and journal without content leaks',
    },
    async () => {
      const org = requireOrgState();
      const xTaskIds = [org.xFeatureTaskId, org.xQuickTaskId];
      const xConfigIds = [orgConfigs.quick.id, orgConfigs.feature.id];
      const aPersonalTaskIds = trackedTasks
        .filter(item => item.workspaceKey === 'a-personal')
        .map(item => item.id);
      const aPersonalConfigIds = trackedConfigurations
        .filter(item => item.workspaceKey === 'a-personal')
        .map(item => item.id);

      for (const [workspaceKey, deniedTasks, deniedConfigs] of [
        [
          'a-personal',
          [...xTaskIds, org.yTaskId, org.bPersonalTaskId],
          [...xConfigIds, org.yConfigId, org.bPersonalConfigId],
        ],
        [
          'a-x',
          [...aPersonalTaskIds, org.yTaskId, org.bPersonalTaskId],
          [...aPersonalConfigIds, org.yConfigId, org.bPersonalConfigId],
        ],
        [
          'a-y',
          [...aPersonalTaskIds, ...xTaskIds, org.bPersonalTaskId],
          [...aPersonalConfigIds, ...xConfigIds, org.bPersonalConfigId],
        ],
        [
          'b-personal',
          [...aPersonalTaskIds, ...xTaskIds, org.yTaskId],
          [...aPersonalConfigIds, ...xConfigIds, org.yConfigId],
        ],
        [
          'b-x',
          [...aPersonalTaskIds, org.yTaskId, org.bPersonalTaskId],
          [...aPersonalConfigIds, org.yConfigId, org.bPersonalConfigId],
        ],
      ] as const) {
        for (const taskId of deniedTasks) runner.recordDeniedTask(workspaceKey, taskId);
        for (const configurationId of deniedConfigs) {
          runner.recordDeniedConfiguration(workspaceKey, configurationId);
        }
      }

      const personalConfigRevisions = new Map([
        [personalConfigs.quick.id, personalConfigs.quick.revisions.map(item => item.id)],
        [personalConfigs.feature.id, personalConfigs.feature.revisions.map(item => item.id)],
        [personalConfigs.parallel.id, personalConfigs.parallel.revisions.map(item => item.id)],
      ]);
      const configTargets: Array<{
        id: string;
        label: string;
        workspaceKey: SmokeWorkspaceKey;
        client: SmokeClient;
        revisionIds: string[];
      }> = trackedConfigurations.map(item => ({
        id: item.id,
        label: item.label,
        workspaceKey: item.workspaceKey,
        client: item.client,
        revisionIds: personalConfigRevisions.get(item.id) ?? [...item.revisionIds],
      }));
      const orgConfigRevisions = [
        {
          summary: orgConfigs.quick,
          label: 'org quick configuration',
        },
        {
          summary: orgConfigs.feature,
          label: 'org feature configuration',
        },
      ];
      for (const clientEntry of [
        { client: aX, workspaceKey: 'a-x' as const },
        { client: bX, workspaceKey: 'b-x' as const },
      ]) {
        for (const entry of orgConfigRevisions) {
          configTargets.push({
            id: entry.summary.id,
            label: entry.label,
            workspaceKey: clientEntry.workspaceKey,
            client: clientEntry.client,
            revisionIds: entry.summary.revisions.map(revision => revision.id),
          });
        }
      }
      const taskTargets: Array<{
        id: string;
        label: string;
        workspaceKey: SmokeWorkspaceKey;
        client: SmokeClient;
      }> = [
        ...trackedTasks,
        {
          id: org.xFeatureTaskId,
          label: 'x feature task (B view)',
          workspaceKey: 'b-x',
          client: bX,
        },
        {
          id: org.xQuickTaskId,
          label: 'x quick task (B view)',
          workspaceKey: 'b-x',
          client: bX,
        },
      ];

      for (const target of configTargets) {
        const manifestConfiguration = await captureConfigurationManifest(target.client, {
          configurationId: target.id,
          revisionIds: target.revisionIds,
          workspaceKey: target.workspaceKey,
          label: target.label,
        });
        runner.upsertConfiguration(target.workspaceKey, manifestConfiguration);
      }
      let taskCount = 0;
      for (const target of taskTargets) {
        const snapshot = await captureTaskSnapshot(target.client, target.id);
        runner.upsertTask(
          target.workspaceKey,
          toTaskManifest(snapshot, target.workspaceKey, target.label)
        );
        taskCount += 1;
      }
      return {
        value: undefined,
        actual: `captured ${configTargets.length} configuration manifests and ${taskCount} task manifests`,
        details: { configurations: configTargets.length, tasks: taskCount },
      };
    }
  );

  await runner.runCase(
    {
      id: 'api.access.header-discipline',
      area: 'access',
      title:
        'Verify every organization call carried the explicit header and Personal calls omitted it',
      expected: 'all recorded requests match their workspace scope selection with no fallback',
    },
    async () => {
      let organizationRequests = 0;
      let personalRequests = 0;
      for (const { client, kind } of scopedClients) {
        const expectedOrganizationId =
          client.scope.kind === 'organization' ? client.scope.organizationId : null;
        for (const request of client.getRequests()) {
          if (kind === 'organization') {
            assertSmoke(
              request.scopeHeader === 'sent' &&
                request.organizationIdSent === expectedOrganizationId,
              'organization request omitted or mismatched the scope header'
            );
            organizationRequests += 1;
          } else {
            assertSmoke(
              request.scopeHeader === 'omitted' && request.organizationIdSent === null,
              'Personal request sent an organization scope header'
            );
            personalRequests += 1;
          }
        }
      }
      assertSmoke(
        organizationRequests > 0 && personalRequests > 0,
        'no scoped requests were recorded'
      );
      return {
        value: undefined,
        actual: `verified ${organizationRequests} organization and ${personalRequests} Personal requests`,
        details: {
          organizationRequests,
          personalRequests,
          total: organizationRequests + personalRequests,
        },
      };
    }
  );
}
