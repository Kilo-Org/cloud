import { quickFixWorkflow } from '../../workflows.fixture';
import type { ConfigurationSummary, PublicationResult } from '../api-types';
import { assertSmoke, assertSmokeEqual } from '../runner';
import type { SmokeScope } from '../types';
import type { LocalAgentState } from './local-agent';
import { personalScope, type LocalFlowContext } from './local-context';
import {
  cronRequest,
  expectEmptyDeniedLocal,
  localKey,
  recordCaseCheckpoint,
  smokeClientFor,
} from './local-helpers';
import { localHttp } from './local-identities';

function scopeForOrgId(organizationId: string): SmokeScope {
  return { kind: 'organization', organizationId };
}

function errorCodeOf(body: unknown): string | null {
  if (typeof body !== 'object' || body === null) return null;
  const error = (body as { error?: unknown }).error;
  return typeof error === 'string' ? error : null;
}

async function listConfigurationIds(
  ctx: LocalFlowContext,
  token: string,
  scope: SmokeScope
): Promise<string[]> {
  const response = await ctx.identities.kfactoryRequest(token, {
    path: '/api/kfactory/configurations',
    organizationId: scope.kind === 'organization' ? scope.organizationId : null,
  });
  assertSmokeEqual(response.status, 200, 'configuration list failed');
  const body = response.json as { configurations?: Array<{ id: string }> } | null;
  return (body?.configurations ?? []).map(item => item.id).sort();
}

async function dropFactoryTrigger(
  ctx: LocalFlowContext,
  table: string,
  trigger: string,
  fn: string
): Promise<void> {
  await ctx.env.postgresQuery('factoryOwner', `drop trigger if exists ${trigger} on ${table}`);
  await ctx.env.postgresQuery('factoryOwner', `drop function if exists ${fn}()`);
}

async function dropCloudTrigger(
  ctx: LocalFlowContext,
  table: string,
  trigger: string,
  fn: string
): Promise<void> {
  await ctx.env.postgresQuery('cloud', `drop trigger if exists ${trigger} on ${table}`);
  await ctx.env.postgresQuery('cloud', `drop function if exists ${fn}()`);
}

export async function runLocalFailureFlow(
  ctx: LocalFlowContext,
  agentState?: LocalAgentState
): Promise<void> {
  const { env, identities, runner } = ctx;
  const aToken = ctx.tokens.a.token;
  const seeded = identities.identities;
  const personalClient = () => smokeClientFor(ctx, aToken, personalScope, 'failure-personal');

  await runner.runIndependentCase(
    {
      id: 'local.storage.upload-failure',
      area: 'failure',
      title: 'Fail Blob uploads, keep failures atomic, and safely retry the same idempotent write',
      expected:
        'a simulated Blob upload outage returns unavailable with no visible configuration or duplicate effect, and retry after recovery creates exactly one configuration',
    },
    async () => {
      const beforeIds = await listConfigurationIds(ctx, aToken, personalScope);
      const beforeBlob = await env.blobStats<{
        count: number;
        bytes: number;
        requests: Array<{ operation: string; faulted: boolean; status: number }>;
      }>();
      const key = localKey('upload-failure-config');
      const body = { workflow: quickFixWorkflow };
      await env.blobFault({
        operation: 'put',
        status: 503,
        code: 'service_unavailable',
        error: 'simulated_upload_outage',
        remaining: null,
      });
      try {
        const failed = await identities.kfactoryRequest(aToken, {
          method: 'POST',
          path: '/api/kfactory/configurations',
          idempotencyKey: key,
          body,
        });
        assertSmokeEqual(failed.status, 503, 'upload failure did not return 503');
        assertSmokeEqual(
          errorCodeOf(failed.json),
          'unavailable',
          'upload failure error body mismatch'
        );
        const duringIds = await listConfigurationIds(ctx, aToken, personalScope);
        assertSmokeEqual(
          duringIds.join(','),
          beforeIds.join(','),
          'failed upload exposed a configuration'
        );
        const duringBlob = await env.blobStats<{
          count: number;
          bytes: number;
          requests: Array<{ operation: string; faulted: boolean; status: number }>;
        }>();
        assertSmokeEqual(duringBlob.count, beforeBlob.count, 'failed upload stored a Blob object');
        assertSmoke(
          duringBlob.requests.some(
            item => item.operation === 'put' && item.faulted && item.status === 503
          ),
          'Blob substitute did not record the faulted upload'
        );
      } finally {
        await env.clearBlobFaults();
      }
      const retried = await identities.kfactoryRequest(aToken, {
        method: 'POST',
        path: '/api/kfactory/configurations',
        idempotencyKey: key,
        body,
      });
      assertSmoke(
        retried.status === 200 || retried.status === 201,
        `upload retry returned ${retried.status}`
      );
      const createdId = (retried.json as { id?: string } | null)?.id ?? '';
      assertSmoke(createdId.length > 0, 'upload retry did not create a configuration');
      const replay = await identities.kfactoryRequest(aToken, {
        method: 'POST',
        path: '/api/kfactory/configurations',
        idempotencyKey: key,
        body,
      });
      assertSmokeEqual(replay.status, 200, 'upload retry replay status mismatch');
      assertSmokeEqual(
        (replay.json as { id?: string } | null)?.id,
        createdId,
        'upload replay changed id'
      );
      const afterIds = await listConfigurationIds(ctx, aToken, personalScope);
      assertSmokeEqual(
        afterIds.length,
        beforeIds.length + 1,
        'upload retry duplicated configuration'
      );
      const afterBlob = await env.blobStats<{ count: number }>();
      assertSmoke(
        afterBlob.count > beforeBlob.count,
        'recovered upload did not persist a Blob object'
      );
      const xRead = await identities.kfactoryRequest(aToken, {
        path: `/api/kfactory/tasks/${ctx.sentinels?.x.taskId ?? ''}`,
        organizationId: seeded.organizations.x.id,
      });
      assertSmokeEqual(xRead.status, 200, 'unrelated X workspace broke during upload failure');
      return {
        value: undefined,
        actual: `faulted upload returned 503 unavailable with no visible config/blob; retry ${retried.status} created one config ${createdId}; replay stable`,
        details: { configId: createdId, retryStatus: retried.status },
      };
    }
  );

  await recordCaseCheckpoint(
    ctx,
    'local.storage.upload-failure',
    '14c-storage-upload-failure',
    undefined,
    true
  );

  await runner.runIndependentCase(
    {
      id: 'local.storage.download-failure',
      area: 'failure',
      title: 'Fail Blob downloads without leaking content and recover exact byte readback',
      expected:
        'a simulated Blob read outage returns unavailable without document content; metadata stays readable; recovery returns exact bytes',
    },
    async () => {
      const sentinel = ctx.sentinels?.personal;
      assertSmoke(sentinel !== undefined, 'personal sentinel missing');
      const downloadPath = `/api/kfactory/tasks/${sentinel.taskId}/documents/${sentinel.documentId}/revisions/${sentinel.documentRevisionId}/download`;
      const baseline = await identities.kfactoryRequest(aToken, { path: downloadPath });
      assertSmokeEqual(baseline.status, 200, 'baseline download failed');
      assertSmokeEqual(
        baseline.text,
        sentinel.documentContent,
        'baseline download content mismatch'
      );
      await env.blobFault({
        operation: 'get',
        status: 503,
        code: 'service_unavailable',
        error: 'simulated_download_outage',
        remaining: null,
      });
      try {
        const failed = await identities.kfactoryRequest(aToken, { path: downloadPath });
        assertSmokeEqual(failed.status, 503, 'download failure did not return 503');
        assertSmokeEqual(failed.text, '', 'download failure returned a body');
        const cache = failed.headers.get('cache-control') ?? '';
        assertSmoke(cache.includes('no-store'), 'download failure missing no-store');
        assertSmoke(
          !failed.text.includes(sentinel.documentContent),
          'download failure leaked protected content'
        );
        const docs = await identities.kfactoryRequest(aToken, {
          path: `/api/kfactory/tasks/${sentinel.taskId}/documents`,
        });
        assertSmokeEqual(
          docs.status,
          200,
          'document metadata became unavailable during Blob outage'
        );
        const stats = await env.blobStats<{
          requests: Array<{ operation: string; faulted: boolean; status: number }>;
        }>();
        assertSmoke(
          stats.requests.some(
            item => item.operation === 'get' && item.faulted && item.status === 503
          ),
          'Blob substitute did not record the faulted download'
        );
      } finally {
        await env.clearBlobFaults();
      }
      const recovered = await identities.kfactoryRequest(aToken, { path: downloadPath });
      assertSmokeEqual(recovered.status, 200, 'download did not recover');
      assertSmokeEqual(recovered.text, sentinel.documentContent, 'recovered download bytes differ');
      return {
        value: undefined,
        actual:
          'faulted Blob get returned 503 unavailable with no content leak; metadata stayed 200; recovery download matched exact bytes',
        details: { documentBytes: recovered.text.length },
      };
    }
  );

  await runner.runIndependentCase(
    {
      id: 'local.db.transaction-failure',
      area: 'failure',
      title: 'Roll back a configuration write when the Factory database transaction fails',
      expected:
        'a database constraint/trigger failure returns an error with no partial configuration, journal or visible state; retry after recovery creates one configuration',
    },
    async () => {
      const beforeIds = await listConfigurationIds(ctx, aToken, personalScope);
      const beforeDb = await env.postgresQuery<{ count: string }>(
        'factoryOwner',
        'select count(*)::text as count from factory.configurations'
      );
      const key = localKey('db-transaction-failure');
      const body = { workflow: quickFixWorkflow };
      let transactionFailureStatus = 0;
      await env.postgresQuery(
        'factoryOwner',
        `create or replace function factory.local_e2e_fail_configuration_revision()
         returns trigger language plpgsql as $$
         begin
           raise exception 'local_e2e_transaction_failure';
         end;
         $$`
      );
      await env.postgresQuery(
        'factoryOwner',
        `create trigger local_e2e_fail_configuration_revision_trg
         before insert on factory.configuration_revisions
         for each row execute function factory.local_e2e_fail_configuration_revision()`
      );
      try {
        const failed = await identities.kfactoryRequest(aToken, {
          method: 'POST',
          path: '/api/kfactory/configurations',
          idempotencyKey: key,
          body,
        });
        transactionFailureStatus = failed.status;
        assertSmoke(
          failed.status === 500 || failed.status === 503,
          `database failure returned ${failed.status}`
        );
        const duringIds = await listConfigurationIds(ctx, aToken, personalScope);
        assertSmokeEqual(
          duringIds.join(','),
          beforeIds.join(','),
          'failed transaction exposed a configuration'
        );
        const duringDb = await env.postgresQuery<{ count: string }>(
          'factoryOwner',
          'select count(*)::text as count from factory.configurations'
        );
        assertSmokeEqual(
          duringDb[0]?.count,
          beforeDb[0]?.count,
          'failed transaction left a configuration row behind'
        );
      } finally {
        await dropFactoryTrigger(
          ctx,
          'factory.configuration_revisions',
          'local_e2e_fail_configuration_revision_trg',
          'factory.local_e2e_fail_configuration_revision'
        );
      }
      const retried = await identities.kfactoryRequest(aToken, {
        method: 'POST',
        path: '/api/kfactory/configurations',
        idempotencyKey: key,
        body,
      });
      assertSmoke(
        retried.status === 200 || retried.status === 201,
        `transaction retry returned ${retried.status}`
      );
      const createdId = (retried.json as { id?: string } | null)?.id ?? '';
      assertSmoke(createdId.length > 0, 'transaction retry did not create configuration');
      const afterIds = await listConfigurationIds(ctx, aToken, personalScope);
      assertSmokeEqual(
        afterIds.length,
        beforeIds.length + 1,
        'transaction retry duplicated configuration'
      );
      const replay = await identities.kfactoryRequest(aToken, {
        method: 'POST',
        path: '/api/kfactory/configurations',
        idempotencyKey: key,
        body,
      });
      assertSmokeEqual(replay.status, 200, 'transaction retry replay status mismatch');
      assertSmokeEqual(
        (replay.json as { id?: string } | null)?.id,
        createdId,
        'transaction replay changed id'
      );
      return {
        value: undefined,
        actual: `database failure returned ${transactionFailureStatus} with atomic rollback; retry ${retried.status} created one config ${createdId} and replay was stable`,
        details: { configId: createdId, retryStatus: retried.status, transactionFailureStatus },
      };
    }
  );

  await runner.runIndependentCase(
    {
      id: 'local.db.uncertain-commit-retry',
      area: 'failure',
      title: 'Recover from an uncertain commit outcome by replaying the same idempotency key',
      expected:
        'when a client loses a committed success response, retrying the same key returns the original result without duplicate rows or journal entries',
    },
    async () => {
      const beforeIds = await listConfigurationIds(ctx, aToken, personalScope);
      const key = localKey('uncertain-commit');
      const body = { workflow: quickFixWorkflow };
      ctx.proxy.dropNextResponse({
        method: 'POST',
        pathPrefix: '/api/kfactory/configurations',
        count: 1,
      });
      const dropped = await fetch(`${ctx.proxy.url}/api/kfactory/configurations`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${aToken}`,
          'content-type': 'application/json',
          'idempotency-key': key,
        },
        body: JSON.stringify(body),
      });
      assertSmokeEqual(dropped.status, 502, 'proxy did not drop the committed response');
      const droppedBody = await dropped.text();
      assertSmoke(
        droppedBody.includes('injected_uncertain_outcome'),
        'uncertain outcome marker missing'
      );
      const afterCommitIds = await listConfigurationIds(ctx, aToken, personalScope);
      const newIds = afterCommitIds.filter(id => !beforeIds.includes(id));
      assertSmokeEqual(
        newIds.length,
        1,
        'dropped response did not correspond to one committed configuration'
      );
      const createdId = newIds[0] ?? '';
      const replay = await identities.kfactoryRequest(aToken, {
        method: 'POST',
        path: '/api/kfactory/configurations',
        idempotencyKey: key,
        body,
      });
      assertSmokeEqual(replay.status, 200, 'idempotent retry did not replay the committed result');
      assertSmokeEqual(
        (replay.json as { id?: string } | null)?.id,
        createdId,
        'idempotent retry created another config'
      );
      const afterReplayIds = await listConfigurationIds(ctx, aToken, personalScope);
      assertSmokeEqual(
        afterReplayIds.length,
        beforeIds.length + 1,
        'idempotent retry duplicated state'
      );
      const journal = await identities.kfactoryRequest(aToken, {
        path: `/api/kfactory/configurations/${createdId}/journal`,
      });
      assertSmokeEqual(journal.status, 200, 'configuration journal read failed');
      const entries =
        (journal.json as { entries?: Array<{ action: string }> } | null)?.entries ?? [];
      assertSmokeEqual(
        entries.filter(entry => entry.action === 'create_configuration').length,
        1,
        'uncertain commit replay duplicated configuration journal entries'
      );
      return {
        value: undefined,
        actual: `committed response dropped with 502; replay returned 200 for config ${createdId}; exactly one journal entry and row`,
        details: { configId: createdId, replayStatus: replay.status },
      };
    }
  );

  await runner.runIndependentCase(
    {
      id: 'local.profile.partial-publication',
      area: 'failure',
      title: 'Surface partial profile publication and reconcile it without duplicate managed items',
      expected:
        'an interrupted profile sync returns partial with a readback mismatch while keeping the old confirmed revision; retry after recovery confirms the new revision with no duplicates',
    },
    async () => {
      const client = personalClient();
      const config = await client.request<ConfigurationSummary>('/api/kfactory/configurations', {
        method: 'POST',
        idempotencyKey: localKey('partial-profile-config'),
        body: { workflow: quickFixWorkflow },
        expectedStatus: 201,
      });
      const binding = await client.request<{ profile: { id: string }; status: string }>(
        `/api/kfactory/configurations/${config.body.id}/profile`,
        {
          method: 'POST',
          idempotencyKey: localKey('partial-profile-bind'),
          body: { create: { name: `Local partial profile ${env.state.runTag}` } },
          expectedStatus: 201,
        }
      );
      const profileId = binding.body.profile.id;
      const publishV1 = await client.request<PublicationResult>(
        `/api/kfactory/configurations/${config.body.id}/publish`,
        {
          method: 'POST',
          idempotencyKey: localKey('partial-profile-publish-v1'),
          body: { revisionId: config.body.currentRevisionId },
          expectedStatus: 200,
        }
      );
      assertSmokeEqual(
        publishV1.body.status,
        'confirmed',
        'initial profile publication was not confirmed'
      );
      const patched = await client.request<ConfigurationSummary>(
        `/api/kfactory/configurations/${config.body.id}`,
        {
          method: 'PATCH',
          idempotencyKey: localKey('partial-profile-patch'),
          body: {
            expectedVersion: 1,
            prompt: `Partial publication prompt ${env.state.runTag}`,
            skills: [{ name: 'partial-skill', text: 'partial skill v2' }],
          },
          expectedStatus: 200,
        }
      );
      const revisionId = patched.body.currentRevisionId;
      const triggerName = 'local_e2e_fail_profile_instruction_update_trg';
      const functionName = 'local_e2e_fail_profile_instruction_update';
      await env.postgresQuery(
        'cloud',
        `create or replace function ${functionName}() returns trigger language plpgsql as $$
         begin
           raise exception 'local_e2e_partial_publication';
         end;
         $$`
      );
      await env.postgresQuery(
        'cloud',
        `create trigger ${triggerName}
         before update on agent_environment_profile_instructions
         for each row execute function ${functionName}()`
      );
      const publishKey = localKey('partial-profile-publish-v2');
      let partialStatus = 0;
      try {
        const partial = await client.request<PublicationResult>(
          `/api/kfactory/configurations/${config.body.id}/publish`,
          {
            method: 'POST',
            idempotencyKey: publishKey,
            body: { revisionId },
            expectedStatus: 200,
          }
        );
        partialStatus = partial.body.status === 'partial' ? 200 : 0;
        assertSmokeEqual(partial.body.status, 'partial', 'interrupted publication was not partial');
        assertSmokeEqual(
          partial.body.confirmedRevisionId,
          config.body.currentRevisionId,
          'partial publication changed the confirmed revision'
        );
        assertSmoke(
          partial.body.issues.some(issue => issue.reason === 'readback_mismatch'),
          'partial publication did not report readback mismatch'
        );
      } finally {
        await dropCloudTrigger(
          ctx,
          'agent_environment_profile_instructions',
          triggerName,
          functionName
        );
      }
      const retried = await client.request<PublicationResult>(
        `/api/kfactory/configurations/${config.body.id}/publish`,
        {
          method: 'POST',
          idempotencyKey: publishKey,
          body: { revisionId },
          expectedStatus: 200,
        }
      );
      assertSmokeEqual(retried.body.status, 'confirmed', 'profile publication did not reconcile');
      assertSmokeEqual(
        retried.body.confirmedRevisionId,
        revisionId,
        'reconciled publication revision mismatch'
      );
      const replay = await client.request<PublicationResult>(
        `/api/kfactory/configurations/${config.body.id}/publish`,
        {
          method: 'POST',
          idempotencyKey: publishKey,
          body: { revisionId },
          expectedStatus: 200,
        }
      );
      assertSmokeEqual(
        replay.body.status,
        'confirmed',
        'reconciled publication replay was not confirmed'
      );
      const instructionRows = await env.postgresQuery<{ count: string }>(
        'cloud',
        'select count(*)::text as count from agent_environment_profile_instructions where profile_id = $1',
        [profileId]
      );
      assertSmokeEqual(
        Number(instructionRows[0]?.count ?? 0),
        1,
        'partial reconciliation duplicated instructions'
      );
      const skillRows = await env.postgresQuery<{ count: string }>(
        'cloud',
        'select count(*)::text as count from agent_environment_profile_skills where profile_id = $1 and name = $2',
        [profileId, 'partial-skill']
      );
      assertSmokeEqual(
        Number(skillRows[0]?.count ?? 0),
        1,
        'partial reconciliation duplicated skills'
      );
      assertSmokeEqual(
        retried.body.items.filter(item => item.kind === 'instruction').length,
        1,
        'reconciled publication managed item count mismatch'
      );
      assertSmoke(partialStatus === 200, 'partial publication status probe failed');
      return {
        value: undefined,
        actual: `interrupted sync returned partial (readback_mismatch) keeping old confirmed revision; retry confirmed ${revisionId}; one instruction and one skill without duplicates`,
        details: { configurationId: config.body.id, profileId, issues: retried.body.issues.length },
      };
    }
  );

  await runner.runIndependentCase(
    {
      id: 'local.storage.wrong-store-id',
      area: 'failure',
      title: 'Reproduce the wrong Blob store configuration incident with fail-closed recovery',
      expected:
        'app restart with a wrong Blob store id returns unavailable, records store_not_found without writing objects or exposing partial configuration, and correct store retry succeeds once',
    },
    async () => {
      const beforeIds = await listConfigurationIds(ctx, aToken, personalScope);
      const beforeBlob = await env.blobStats<{
        count: number;
        requests: Array<{ operation: string; storeOk: boolean | null; status: number }>;
      }>();
      const wrongStoreId = `store_local_m0_wrong_${env.state.runTag.replace(/[^a-z0-9]/gi, '').toLowerCase()}`;
      await env.restartWeb({ set: { FACTORY_BLOB_STORE_ID: wrongStoreId } });
      const wrongKey = localKey('wrong-store-config');
      const wrongBody = { workflow: quickFixWorkflow };
      let failureStatus = 0;
      let storeMismatchRequests = 0;
      try {
        const failed = await identities.kfactoryRequest(aToken, {
          method: 'POST',
          path: '/api/kfactory/configurations',
          idempotencyKey: wrongKey,
          body: wrongBody,
        });
        failureStatus = failed.status;
        assertSmokeEqual(failed.status, 503, 'wrong store id did not fail closed with 503');
        assertSmokeEqual(
          errorCodeOf(failed.json),
          'unavailable',
          'wrong store failure body mismatch'
        );
        const duringIds = await listConfigurationIds(ctx, aToken, personalScope);
        assertSmokeEqual(
          duringIds.join(','),
          beforeIds.join(','),
          'wrong store id exposed a partial configuration'
        );
        const duringBlob = await env.blobStats<{
          count: number;
          requests: Array<{ operation: string; storeOk: boolean | null; status: number }>;
        }>();
        assertSmokeEqual(duringBlob.count, beforeBlob.count, 'wrong store id wrote a Blob object');
        storeMismatchRequests = duringBlob.requests.filter(
          item => item.operation === 'store' && item.storeOk === false && item.status === 404
        ).length;
        assertSmoke(storeMismatchRequests >= 1, 'Blob substitute did not observe store_not_found');
        const sentinelTask = await identities.kfactoryRequest(aToken, {
          path: `/api/kfactory/tasks/${ctx.sentinels?.personal.taskId ?? ''}`,
        });
        assertSmokeEqual(sentinelTask.status, 200, 'read API unavailable under wrong store id');
      } finally {
        await env.restartWeb();
      }
      const afterRestoreIds = await listConfigurationIds(ctx, aToken, personalScope);
      assertSmokeEqual(
        afterRestoreIds.join(','),
        beforeIds.join(','),
        'wrong store attempt left a configuration'
      );
      const retried = await identities.kfactoryRequest(aToken, {
        method: 'POST',
        path: '/api/kfactory/configurations',
        idempotencyKey: wrongKey,
        body: wrongBody,
      });
      assertSmoke(
        retried.status === 200 || retried.status === 201,
        `wrong store retry returned ${retried.status}`
      );
      const createdId = (retried.json as { id?: string } | null)?.id ?? '';
      assertSmoke(createdId.length > 0, 'corrected store retry did not create configuration');
      const finalIds = await listConfigurationIds(ctx, aToken, personalScope);
      assertSmokeEqual(
        finalIds.length,
        beforeIds.length + 1,
        'corrected retry duplicated configuration'
      );
      const afterBlob = await env.blobStats<{ count: number }>();
      assertSmoke(
        afterBlob.count > beforeBlob.count,
        'corrected retry did not persist Blob content'
      );
      const sentinelConfig = await identities.kfactoryRequest(aToken, {
        path: `/api/kfactory/configurations/${ctx.sentinels?.personal.configurationId ?? ''}/revisions/${ctx.sentinels?.personal.configurationRevisionId ?? ''}`,
      });
      assertSmokeEqual(sentinelConfig.status, 200, 'sentinel config lost after store recovery');
      return {
        value: undefined,
        actual: `wrong store id produced 503 unavailable and ${storeMismatchRequests} store_not_found requests without partial state; corrected retry ${retried.status} created one config ${createdId}`,
        details: { wrongStoreId, failureStatus, storeMismatchRequests, configId: createdId },
      };
    }
  );

  await recordCaseCheckpoint(
    ctx,
    'local.storage.wrong-store-id',
    '15-storage-failure-recovery',
    undefined,
    true
  );

  await runner.runIndependentCase(
    {
      id: 'local.storage.missing-config',
      area: 'failure',
      title:
        'Fail closed when Factory configuration is missing without falling back to Cloud storage',
      expected:
        'missing Factory database and missing Blob store configuration both return 503 unavailable for KFactory while ordinary Cloud auth remains available; restoring configuration preserves all data',
    },
    async () => {
      const personalSentinel = ctx.sentinels?.personal;
      assertSmoke(personalSentinel !== undefined, 'personal sentinel missing');
      const cloudCookie = await identities.browserCookieFor(seeded.superadmin);
      const missingResults: Array<{ variant: string; readStatus: number; writeStatus: number }> =
        [];
      const variants: Array<{ name: string; overrides: { remove?: string[] } }> = [
        { name: 'missing_factory_database_url', overrides: { remove: ['FACTORY_DATABASE_URL'] } },
        { name: 'missing_blob_store_id', overrides: { remove: ['FACTORY_BLOB_STORE_ID'] } },
      ];
      try {
        for (const variant of variants) {
          await env.restartWeb(variant.overrides);
          const read = await identities.kfactoryRequest(aToken, { path: '/api/kfactory/tasks' });
          const write = await identities.kfactoryRequest(aToken, {
            method: 'POST',
            path: '/api/kfactory/configurations',
            idempotencyKey: localKey(`missing-${variant.name}`),
            body: { workflow: quickFixWorkflow },
          });
          assertSmokeEqual(read.status, 503, `${variant.name}: KFactory read did not fail closed`);
          assertSmokeEqual(read.text, '', `${variant.name}: KFactory read returned a body`);
          assertSmokeEqual(
            write.status,
            503,
            `${variant.name}: KFactory write did not fail closed`
          );
          assertSmokeEqual(write.text, '', `${variant.name}: KFactory write returned a body`);
          const providers = await localHttp(env.state.urls.baseUrl, '/api/auth/providers');
          assertSmokeEqual(
            providers.status,
            200,
            `${variant.name}: Cloud auth providers unavailable`
          );
          const session = await localHttp(env.state.urls.baseUrl, '/api/auth/session', {
            headers: { cookie: cloudCookie },
          });
          assertSmokeEqual(session.status, 200, `${variant.name}: Cloud session unavailable`);
          const me = await localHttp(env.state.urls.baseUrl, '/api/trpc/user.getMe', {
            headers: { cookie: cloudCookie },
          });
          assertSmokeEqual(me.status, 200, `${variant.name}: Cloud user query unavailable`);
          missingResults.push({
            variant: variant.name,
            readStatus: read.status,
            writeStatus: write.status,
          });
        }
      } finally {
        await env.restartWeb();
      }
      const restored = await identities.kfactoryRequest(aToken, {
        path: `/api/kfactory/configurations/${personalSentinel.configurationId}/revisions/${personalSentinel.configurationRevisionId}`,
      });
      assertSmokeEqual(restored.status, 200, 'configuration missing variant lost persisted data');
      assertSmokeEqual(
        (restored.json as { prompt?: string } | null)?.prompt,
        seeded.sentinels.personal,
        'restored sentinel prompt mismatch'
      );
      const restoredTask = await identities.kfactoryRequest(aToken, {
        path: `/api/kfactory/tasks/${personalSentinel.taskId}`,
      });
      assertSmokeEqual(restoredTask.status, 200, 'restored task unreadable after missing config');
      return {
        value: undefined,
        actual: `both missing-config variants returned 503 unavailable for KFactory while Cloud auth stayed 200; restored data intact (${missingResults.map(item => item.variant).join(', ')})`,
        details: { missingResults },
      };
    }
  );

  await recordCaseCheckpoint(
    ctx,
    'local.storage.missing-config',
    '16-missing-config-fail-closed',
    undefined,
    true
  );

  const zId = seeded.organizations.z.id;
  const zScope = scopeForOrgId(zId);

  await runner.runIndependentCase(
    {
      id: 'local.cleanup.org-deletion',
      area: 'failure',
      title:
        'Delete an organization through admin management, interrupt Blob deletion, retry cleanup and preserve unrelated workspaces',
      expected:
        'organization deletion is audited and enqueues erasure; a Blob delete failure defers cleanup without losing rows; retry removes only the deleted organization workspace and Blob objects while preserving all other workspaces and pins',
    },
    async () => {
      const zClient = smokeClientFor(ctx, aToken, zScope, 'failure-z');
      const zConfig = await zClient.request<ConfigurationSummary>('/api/kfactory/configurations', {
        method: 'POST',
        idempotencyKey: localKey('z-config'),
        body: { workflow: quickFixWorkflow },
        expectedStatus: 201,
      });
      const zPatched = await zClient.request<ConfigurationSummary>(
        `/api/kfactory/configurations/${zConfig.body.id}`,
        {
          method: 'PATCH',
          idempotencyKey: localKey('z-prompt'),
          body: {
            expectedVersion: 1,
            prompt: `SENTINEL-ORG-Z-${env.state.runTag}`,
          },
          expectedStatus: 200,
        }
      );
      const zTask = await zClient.request<{ id: string }>('/api/kfactory/tasks', {
        method: 'POST',
        idempotencyKey: localKey('z-task'),
        body: {
          configurationId: zConfig.body.id,
          configurationRevisionId: zPatched.body.currentRevisionId,
          prompt: `SENTINEL-ORG-Z-TASK-${env.state.runTag}`,
          units: [{ id: 'zeta', description: 'Organization Z cleanup sentinel' }],
        },
        expectedStatus: 201,
      });
      const zDoc = await zClient.request<{ id: string; currentRevision: { id: string } }>(
        `/api/kfactory/tasks/${zTask.body.id}/documents`,
        {
          method: 'POST',
          idempotencyKey: localKey('z-doc'),
          body: {
            name: 'cleanup/org-z.md',
            mediaType: 'text/markdown',
            content: `# SENTINEL-ORG-Z-DOC-${env.state.runTag}\n`,
          },
          expectedStatus: 201,
        }
      );
      const zOwner = `org:${zId}`;
      const ownerCounts = async (): Promise<Record<string, number>> => {
        const tables = [
          'tasks',
          'configurations',
          'documents',
          'journal',
          'messages',
          'instruction_versions',
          'content_versions',
          'idempotency_records',
        ];
        const counts: Record<string, number> = {};
        for (const table of tables) {
          const rows = await env.postgresQuery<{ count: string }>(
            'factoryOwner',
            `select count(*)::text as count from factory.${table} where owner_id = $1`,
            [zOwner]
          );
          counts[table] = Number(rows[0]?.count ?? 0);
        }
        return counts;
      };
      const countsBefore = await ownerCounts();
      assertSmoke((countsBefore.tasks ?? 0) === 1, 'organization Z task seed missing');
      assertSmoke((countsBefore.documents ?? 0) === 1, 'organization Z document seed missing');
      const blobBefore = await env.blobStats<{ count: number }>();
      await identities.adminDeleteOrganization(ctx.superadminCookie, zId);
      const deletedOrg = await env.postgresQuery<{ deleted_at: string | null }>(
        'cloud',
        'select deleted_at from organizations where id = $1',
        [zId]
      );
      assertSmokeEqual(deletedOrg.length, 1, 'organization row missing after soft deletion');
      assertSmoke(
        deletedOrg[0]?.deleted_at !== null,
        'organization deletion did not set deleted_at'
      );
      const outboxRows = await env.postgresQuery<{
        status: string;
        attempts: number;
        next_attempt_at: string | null;
      }>(
        'cloud',
        `select status, attempts, next_attempt_at from external_side_effect_outbox
         where operation = 'purge_kfactory_organization'
           and payload->>'organizationId' = $1`,
        [zId]
      );
      assertSmokeEqual(outboxRows.length, 1, 'organization erasure outbox row missing');
      assertSmokeEqual(outboxRows[0]?.status, 'pending', 'erasure outbox row not pending');
      const deniedZ = await identities.kfactoryRequest(aToken, {
        path: '/api/kfactory/tasks',
        organizationId: zId,
      });
      expectEmptyDeniedLocal(deniedZ, 'deleted organization workspace');
      await env.blobFault({
        operation: 'delete',
        status: 503,
        code: 'service_unavailable',
        error: 'simulated_delete_outage',
        remaining: null,
      });
      let interruptedSummary: Record<string, unknown> | null = null;
      try {
        const firstCron = await cronRequest(ctx, '/api/cron/dispatch-invite-email-outbox');
        assertSmokeEqual(firstCron.status, 200, 'interrupted cleanup cron failed');
        const firstBody = firstCron.json as {
          kfactoryOrganizationErasureSummary?: Record<string, unknown> | null;
        } | null;
        interruptedSummary = firstBody?.kfactoryOrganizationErasureSummary ?? null;
        assertSmoke(
          Number(interruptedSummary?.retried ?? 0) >= 1,
          'interrupted cleanup was not deferred for retry'
        );
        const outboxAfterFailure = await env.postgresQuery<{
          status: string;
          attempts: number;
        }>(
          'cloud',
          `select status, attempts from external_side_effect_outbox
           where operation = 'purge_kfactory_organization'
             and payload->>'organizationId' = $1`,
          [zId]
        );
        assertSmokeEqual(outboxAfterFailure.length, 1, 'interrupted cleanup deleted outbox row');
        assertSmoke(
          (outboxAfterFailure[0]?.attempts ?? 0) >= 1,
          'interrupted cleanup did not increment attempts'
        );
        const countsDuring = await ownerCounts();
        assertSmokeEqual(
          countsDuring.tasks,
          countsBefore.tasks,
          'interrupted cleanup partially erased organization tasks'
        );
        const blobDuring = await env.blobStats<{
          count: number;
          requests: Array<{ operation: string; faulted: boolean; status: number }>;
        }>();
        assertSmokeEqual(
          blobDuring.count,
          blobBefore.count,
          'interrupted cleanup changed Blob object count'
        );
        assertSmoke(
          blobDuring.requests.some(
            item => item.operation === 'delete' && item.faulted && item.status === 503
          ),
          'Blob substitute did not record the faulted delete'
        );
      } finally {
        await env.clearBlobFaults();
      }
      await env.postgresQuery(
        'cloud',
        `update external_side_effect_outbox
         set next_attempt_at = now() - interval '1 second'
         where operation = 'purge_kfactory_organization'
           and payload->>'organizationId' = $1`,
        [zId]
      );
      const secondCron = await cronRequest(ctx, '/api/cron/dispatch-invite-email-outbox');
      assertSmokeEqual(secondCron.status, 200, 'cleanup retry cron failed');
      const secondBody = secondCron.json as {
        kfactoryOrganizationErasureSummary?: Record<string, unknown> | null;
      } | null;
      assertSmoke(
        Number(secondBody?.kfactoryOrganizationErasureSummary?.delivered ?? 0) >= 1,
        'cleanup retry did not deliver erasure'
      );
      const outboxGone = await env.postgresQuery(
        'cloud',
        `select id from external_side_effect_outbox
         where operation = 'purge_kfactory_organization'
           and payload->>'organizationId' = $1`,
        [zId]
      );
      assertSmokeEqual(outboxGone.length, 0, 'cleanup retry did not remove outbox row');
      const countsAfter = await ownerCounts();
      for (const [table, count] of Object.entries(countsAfter)) {
        assertSmokeEqual(count, 0, `organization Z ${table} rows remained after erasure`);
      }
      const blobAfter = await env.blobStats<{ count: number }>();
      assertSmoke(
        blobAfter.count < blobBefore.count,
        'organization Z Blob objects were not deleted'
      );
      const thirdCron = await cronRequest(ctx, '/api/cron/dispatch-invite-email-outbox');
      assertSmokeEqual(thirdCron.status, 200, 'post-cleanup idempotent cron failed');
      const thirdBody = thirdCron.json as {
        kfactoryOrganizationErasureSummary?: { claimed?: number; delivered?: number } | null;
      } | null;
      assertSmokeEqual(
        Number(thirdBody?.kfactoryOrganizationErasureSummary?.delivered ?? 0),
        0,
        'repeated cleanup delivered duplicate effects'
      );
      for (const workspace of ['personal', 'x', 'y'] as const) {
        const sentinel = ctx.sentinels?.[workspace];
        assertSmoke(sentinel !== undefined, `${workspace} sentinel missing after org deletion`);
        const response = await identities.kfactoryRequest(aToken, {
          path: `/api/kfactory/tasks/${sentinel.taskId}`,
          organizationId: workspace === 'personal' ? null : seeded.organizations[workspace].id,
        });
        assertSmokeEqual(response.status, 200, `${workspace} workspace was not preserved`);
      }
      if (agentState) {
        for (const scope of ['personal', 'x'] as const) {
          const taskId = agentState.scopes[scope].bTaskId;
          const snapshot = agentState.scopes[scope].snapshot;
          if (taskId === undefined) continue;
          assertSmoke(snapshot !== undefined, `agent snapshot missing for ${scope}`);
          const response = await identities.kfactoryRequest(aToken, {
            path: `/api/kfactory/tasks/${taskId}`,
            organizationId: scope === 'x' ? seeded.organizations.x.id : null,
          });
          assertSmokeEqual(response.status, 200, `${scope} agent task was not preserved`);
          const task = response.json as {
            version?: number;
            configurationRevisionId?: string;
          } | null;
          assertSmokeEqual(
            task?.version,
            snapshot?.taskVersion,
            `${scope} agent task version changed`
          );
          assertSmokeEqual(
            task?.configurationRevisionId,
            snapshot?.configurationRevisionId,
            `${scope} retained configuration pin changed`
          );
        }
      }
      assertSmokeEqual(
        (
          await identities.kfactoryRequest(aToken, {
            path: `/api/kfactory/tasks/${ctx.sentinels?.x.taskId}`,
            organizationId: seeded.organizations.x.id,
          })
        ).status,
        200,
        'X sentinel task missing after org Z cleanup'
      );
      return {
        value: undefined,
        actual: `org Z deleted and audited; interrupted cleanup retried=${Number(interruptedSummary?.retried ?? 0)}; retry delivered=1; factory rows ${JSON.stringify(countsAfter)}; Blob objects ${blobBefore.count}->${blobAfter.count}; unrelated workspaces and pins preserved`,
        details: {
          zId,
          zTaskId: zTask.body.id,
          zDocId: zDoc.body.id,
          blobBefore: blobBefore.count,
          blobAfter: blobAfter.count,
          interruptedRetried: Number(interruptedSummary?.retried ?? 0),
          retryDelivered: Number(secondBody?.kfactoryOrganizationErasureSummary?.delivered ?? 0),
          tasksBefore: countsBefore.tasks ?? 0,
          tasksAfter: countsAfter.tasks ?? 0,
        },
      };
    }
  );

  await recordCaseCheckpoint(
    ctx,
    'local.cleanup.org-deletion',
    '17-org-deletion-cleanup-retry',
    undefined,
    true
  );

  await runner.runIndependentCase(
    {
      id: 'local.cleanup.account-deletion',
      area: 'failure',
      title:
        'Delete a synthetic account through its deletion request and purge only that account workspace',
      expected:
        'the account deletion request and worker purge D Personal KFactory rows and Blobs while preserving other users and workspaces; deleted credentials are rejected',
    },
    async () => {
      const d = seeded.d;
      if (!ctx.tokens.d) {
        ctx.tokens.d = await identities.createDeviceCredential(d);
      }
      const dToken = ctx.tokens.d.token;
      const dClient = smokeClientFor(ctx, dToken, personalScope, 'failure-d');
      const config = await dClient.request<ConfigurationSummary>('/api/kfactory/configurations', {
        method: 'POST',
        idempotencyKey: localKey('d-config'),
        body: { workflow: quickFixWorkflow },
        expectedStatus: 201,
      });
      const patched = await dClient.request<ConfigurationSummary>(
        `/api/kfactory/configurations/${config.body.id}`,
        {
          method: 'PATCH',
          idempotencyKey: localKey('d-prompt'),
          body: {
            expectedVersion: 1,
            prompt: `SENTINEL-DELETE-D-${env.state.runTag}`,
          },
          expectedStatus: 200,
        }
      );
      const task = await dClient.request<{ id: string }>('/api/kfactory/tasks', {
        method: 'POST',
        idempotencyKey: localKey('d-task'),
        body: {
          configurationId: config.body.id,
          configurationRevisionId: patched.body.currentRevisionId,
          prompt: `SENTINEL-DELETE-D-TASK-${env.state.runTag}`,
          units: [{ id: 'delete-me', description: 'Synthetic account deletion task' }],
        },
        expectedStatus: 201,
      });
      const doc = await dClient.request<{ id: string; currentRevision: { id: string } }>(
        `/api/kfactory/tasks/${task.body.id}/documents`,
        {
          method: 'POST',
          idempotencyKey: localKey('d-doc'),
          body: {
            name: 'cleanup/account-d.md',
            mediaType: 'text/markdown',
            content: `# SENTINEL-DELETE-D-DOC-${env.state.runTag}\n`,
          },
          expectedStatus: 201,
        }
      );
      const dDownload = await identities.kfactoryRequest(dToken, {
        path: `/api/kfactory/tasks/${task.body.id}/documents/${doc.body.id}/revisions/${doc.body.currentRevision.id}/download`,
      });
      assertSmokeEqual(dDownload.status, 200, 'D document baseline download failed');
      const blobBefore = await env.blobStats<{ count: number }>();
      const ownerKeys = [`user:${d.id}`, d.id];
      const countOwnerRows = async (): Promise<number> => {
        const rows = await env.postgresQuery<{ count: string }>(
          'factoryOwner',
          `select (
            (select count(*) from factory.tasks where owner_id = any($1::text[])) +
            (select count(*) from factory.configurations where owner_id = any($1::text[])) +
            (select count(*) from factory.documents where owner_id = any($1::text[])) +
            (select count(*) from factory.journal where owner_id = any($1::text[])) +
            (select count(*) from factory.messages where owner_id = any($1::text[])) +
            (select count(*) from factory.instruction_versions where owner_id = any($1::text[])) +
            (select count(*) from factory.content_versions where owner_id = any($1::text[])) +
            (select count(*) from factory.idempotency_records where owner_id = any($1::text[]))
          )::text as count`,
          [ownerKeys]
        );
        return Number(rows[0]?.count ?? 0);
      };
      assertSmoke((await countOwnerRows()) > 0, 'D workspace seed missing');
      const deletionRequest = await identities.requestAccountDeletion(d);
      assertSmokeEqual(
        deletionRequest.status,
        'deleted',
        'account deletion request did not queue removal'
      );
      const initialRequestRows = await env.postgresQuery<{ id: string; status: string }>(
        'cloud',
        'select id, status from user_deletion_requests order by created_at desc limit 1'
      );
      assertSmokeEqual(
        initialRequestRows.length,
        1,
        'account deletion request row was not created'
      );
      const deletionRequestId = initialRequestRows[0]?.id ?? '';
      const manualEligible = new Set([
        'kiloclaw_destroy',
        'customerio',
        'cli_v1_blobs',
        'cli_v2_sessions',
        'posthog',
        'substack',
        'iterable',
        'pylon_reply',
        'pylon_finalize',
        'completion_email',
        'pylon_contact',
      ]);
      const manuallyVerified: string[] = [];
      let lastCron: Awaited<ReturnType<typeof cronRequest>> | null = null;
      let requestRows: Array<{ id: string; status: string }> = [];
      let steps: Array<{ step_key: string; status: string }> = [];
      for (let attempt = 0; attempt < 8; attempt += 1) {
        lastCron = await cronRequest(ctx, '/api/cron/process-user-deletions');
        requestRows = await env.postgresQuery<{ id: string; status: string }>(
          'cloud',
          'select id, status from user_deletion_requests where id = $1',
          [deletionRequestId]
        );
        steps = await env.postgresQuery<{ step_key: string; status: string }>(
          'cloud',
          'select step_key, status from user_deletion_steps where request_id = $1 order by step_key',
          [deletionRequestId]
        );
        if (requestRows[0]?.status === 'completed') break;
        const requestId = requestRows[0]?.id;
        if (!requestId) break;
        let changed = false;
        for (const step of steps) {
          if (
            (step.status === 'needs_attention' || step.status === 'manual_action_required') &&
            manualEligible.has(step.step_key)
          ) {
            await identities.trpcMutation(
              ctx.superadminCookie,
              'admin.userDeletionQueue.verifyTask',
              {
                requestId,
                stepKey: step.step_key,
                reason: 'Local isolated environment has no external provider configured',
                evidence: 'Synthetic local end-to-end deletion validation manual verification',
              }
            );
            manuallyVerified.push(step.step_key);
            changed = true;
          }
        }
        await env.postgresQuery(
          'cloud',
          `update user_deletion_steps
           set available_at = now() - interval '1 second'
           where request_id = $1 and status = 'retry_wait'`,
          [deletionRequestId]
        );
        if (!changed && lastCron.status !== 200) break;
      }
      assertSmokeEqual(
        requestRows[0]?.status,
        'completed',
        `account deletion did not complete (cron ${lastCron?.status}: ${steps.map(item => `${item.step_key}=${item.status}`).join(',')})`
      );
      const kfactoryStep = steps.find(item => item.step_key === 'kfactory_data');
      assertSmoke(
        kfactoryStep !== undefined &&
          ['succeeded', 'applied', 'completed'].includes(kfactoryStep.status),
        `KFactory deletion step did not succeed (${kfactoryStep?.status ?? 'missing'})`
      );
      assertSmokeEqual(
        await countOwnerRows(),
        0,
        'D KFactory rows remained after account deletion'
      );
      const blobAfter = await env.blobStats<{ count: number }>();
      assertSmoke(
        blobAfter.count < blobBefore.count,
        'D Blob objects remained after account deletion'
      );
      const oldD = await identities.kfactoryRequest(dToken, { path: '/api/kfactory/tasks' });
      assertSmoke(
        oldD.status === 401 || oldD.status === 403 || oldD.status === 404,
        `deleted D credential was not rejected (${oldD.status})`
      );
      for (const workspace of ['personal', 'x', 'y'] as const) {
        const sentinel = ctx.sentinels?.[workspace];
        assertSmoke(sentinel !== undefined, `${workspace} sentinel missing after account deletion`);
        const response = await identities.kfactoryRequest(aToken, {
          path: `/api/kfactory/tasks/${sentinel.taskId}`,
          organizationId: workspace === 'personal' ? null : seeded.organizations[workspace].id,
        });
        assertSmokeEqual(
          response.status,
          200,
          `${workspace} workspace was not preserved by account deletion`
        );
      }
      if (agentState) {
        for (const scope of ['personal', 'x'] as const) {
          const taskId = agentState.scopes[scope].bTaskId;
          if (taskId === undefined) continue;
          const response = await identities.kfactoryRequest(aToken, {
            path: `/api/kfactory/tasks/${taskId}`,
            organizationId: scope === 'x' ? seeded.organizations.x.id : null,
          });
          assertSmokeEqual(response.status, 200, `${scope} agent task was not preserved`);
        }
      }
      const bPersonal = await identities.kfactoryRequest(ctx.tokens.b.token, {
        path: '/api/kfactory/tasks',
      });
      assertSmokeEqual(bPersonal.status, 200, 'B Personal was not preserved by D deletion');
      return {
        value: undefined,
        actual: `D account deletion completed; KFactory rows=0; Blob objects ${blobBefore.count}->${blobAfter.count}; old credential rejected (${oldD.status}); unrelated workspaces and pins preserved`,
        details: {
          deletionStatus: requestRows[0]?.status,
          kfactoryStep: kfactoryStep?.status ?? null,
          manuallyVerifiedExternalSteps: manuallyVerified,
          blobBefore: blobBefore.count,
          blobAfter: blobAfter.count,
        },
      };
    }
  );
  await recordCaseCheckpoint(
    ctx,
    'local.cleanup.account-deletion',
    '18-account-deletion-cleanup',
    undefined,
    true
  );
}
