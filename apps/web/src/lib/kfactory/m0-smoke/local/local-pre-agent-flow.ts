import { prdDrivenWorkflow } from '../../workflows.fixture';
import type { ConfigurationRevision, TaskRead, TaskTransitionsRead } from '../api-types';
import { assertSmoke, assertSmokeEqual } from '../runner';
import { personalScope, type LocalFlowContext } from './local-context';
import {
  createSentinelWorkspace,
  expectAuthFailure,
  expectEmptyDeniedLocal,
  listCounts,
  localKey,
  orgScope,
  smokeClientFor,
  recordCaseCheckpoint,
} from './local-helpers';
import { localHttp } from './local-identities';

function hasPermissionDenied(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === '42501'
  );
}

function expectMinimalNotFound(
  response: { status: number; text: string; headers: Headers },
  label: string,
  forbidden: string[]
): void {
  assertSmokeEqual(response.status, 404, `${label}: expected 404`);
  const cacheControl = response.headers.get('cache-control') ?? '';
  assertSmoke(cacheControl.includes('no-store'), `${label}: expected no-store`);
  assertSmoke(response.text.length <= 32, `${label}: response body is not minimal`);
  for (const marker of forbidden) {
    assertSmoke(!response.text.includes(marker), `${label}: response leaked protected content`);
  }
}

async function getTransitionsForLocal(
  client: ReturnType<typeof smokeClientFor>,
  taskId: string
): Promise<TaskTransitionsRead> {
  return (await client.request<TaskTransitionsRead>(`/api/kfactory/tasks/${taskId}/transitions`))
    .body;
}

export async function runLocalPreAgentFlow(ctx: LocalFlowContext): Promise<void> {
  const { env, identities, runner } = ctx;

  await runner.runIndependentCase(
    {
      id: 'local.infra.migrations',
      area: 'infrastructure',
      title: 'Apply Cloud and Factory migrations from scratch and replay both ledgers',
      expected:
        'fresh databases reach the current Cloud and Factory migration counts and a second migration pass changes nothing',
    },
    async () => {
      const cloud = await env.postgresQuery<{ count: string }>(
        'cloud',
        'select count(*)::text as count from drizzle.__drizzle_migrations'
      );
      const factory = await env.postgresQuery<{ count: string }>(
        'factoryOwner',
        'select count(*)::text as count from factory_migrations.__drizzle_migrations'
      );
      assertSmoke(Number(cloud[0]?.count ?? 0) >= 600, 'Cloud migration ledger is incomplete');
      assertSmoke(Number(factory[0]?.count ?? 0) >= 1, 'Factory migration ledger is empty');
      assertSmokeEqual(
        env.state.migrations.cloudReplayCount,
        env.state.migrations.cloudCount,
        'Cloud migration replay changed the ledger'
      );
      assertSmokeEqual(
        env.state.migrations.factoryReplayCount,
        env.state.migrations.factoryCount,
        'Factory migration replay changed the ledger'
      );
      return {
        value: undefined,
        actual: `cloud=${cloud[0]?.count} factory=${factory[0]?.count} replay stable`,
        details: {
          cloudMigrations: Number(cloud[0]?.count),
          factoryMigrations: Number(factory[0]?.count),
          cloudReplay: env.state.migrations.cloudReplayCount,
          factoryReplay: env.state.migrations.factoryReplayCount,
        },
      };
    }
  );

  await recordCaseCheckpoint(
    ctx,
    'local.infra.migrations',
    '00-environment-migrations',
    undefined,
    true
  );

  await runner.runIndependentCase(
    {
      id: 'local.infra.privileges',
      area: 'infrastructure',
      title:
        'Run the application on a restricted runtime database role and prove prohibited operations fail',
      expected:
        'factory_app can read application tables while direct writes to immutable history, owner columns, migrations, and legacy grants are denied',
    },
    async () => {
      const allowed = await env.postgresQuery<{ count: string }>(
        'factoryRuntime',
        'select count(*)::text as count from factory.configurations'
      );
      assertSmoke(Number(allowed[0]?.count ?? 0) >= 0, 'runtime role failed allowed read');
      const prohibited: Array<[string, string]> = [
        ['migration ledger', 'select count(*) from factory_migrations.__drizzle_migrations'],
        ['journal update', 'update factory.journal set action = action where false'],
        ['journal delete', 'delete from factory.journal where false'],
        [
          'idempotency request hash update',
          'update factory.idempotency_records set request_hash = request_hash where false',
        ],
        [
          'configuration owner update',
          'update factory.configurations set owner_id = owner_id where false',
        ],
        ['configuration delete', 'delete from factory.configurations where false'],
        ['task owner update', 'update factory.tasks set owner_id = owner_id where false'],
        ['task delete', 'delete from factory.tasks where false'],
        [
          'configuration revision delete',
          'delete from factory.configuration_revisions where false',
        ],
        ['document metadata update', 'update factory.documents set name = name where false'],
        ['document delete', 'delete from factory.documents where false'],
        ['document revision delete', 'delete from factory.document_revisions where false'],
        ['message update', 'update factory.messages set kind = kind where false'],
        ['message delete', 'delete from factory.messages where false'],
        ['legacy access grants read', 'select count(*) from factory.access_grants'],
        ['manual assertion delete', 'delete from factory.manual_assertions where false'],
        ['artifact publication delete', 'delete from factory.artifact_publications where false'],
        [
          'profile binding immutable update',
          'update factory.configuration_profile_bindings set created_at = created_at where false',
        ],
        ['schema create', 'create table factory.local_e2e_forbidden (id int)'],
      ];
      for (const [label, sql] of prohibited) {
        let denied = false;
        try {
          await env.postgresQuery('factoryRuntime', sql);
        } catch (error) {
          denied = hasPermissionDenied(error);
        }
        assertSmoke(denied, `runtime role was not denied for ${label}`);
      }
      return {
        value: undefined,
        actual: `allowed reads work; ${prohibited.length} prohibited operations returned SQLSTATE 42501`,
        details: { allowedRead: true, prohibitedChecks: prohibited.length },
      };
    }
  );

  await recordCaseCheckpoint(
    ctx,
    'local.infra.privileges',
    '00b-restricted-runtime-role',
    undefined,
    true
  );

  await runner.runIndependentCase(
    {
      id: 'local.infra.cloud-available',
      area: 'infrastructure',
      title:
        'Keep ordinary Cloud authentication and application routes available in the local stack',
      expected:
        'Cloud provider listing, authenticated session, CSRF and user query respond without server errors',
    },
    async () => {
      const providers = await localHttp(env.state.urls.baseUrl, '/api/auth/providers');
      assertSmokeEqual(providers.status, 200, 'Cloud auth providers unavailable');
      const cookie = await identities.browserCookieFor(identities.identities.superadmin);
      const session = await localHttp(env.state.urls.baseUrl, '/api/auth/session', {
        headers: { cookie },
      });
      assertSmokeEqual(session.status, 200, 'Cloud session unavailable');
      const sessionBody = session.json as { kiloUserId?: string } | null;
      assertSmokeEqual(
        sessionBody?.kiloUserId,
        identities.identities.superadmin.id,
        'Cloud session did not resolve the synthetic user'
      );
      const csrf = await localHttp(env.state.urls.baseUrl, '/api/auth/csrf');
      assertSmokeEqual(csrf.status, 200, 'Cloud CSRF endpoint unavailable');
      const me = await localHttp(env.state.urls.baseUrl, '/api/trpc/user.getMe', {
        headers: { cookie },
      });
      assertSmokeEqual(me.status, 200, 'Cloud user.getMe query unavailable');
      return {
        value: undefined,
        actual: `providers=${providers.status} session=${session.status} csrf=${csrf.status} user.getMe=${me.status}`,
        details: { providers: providers.status, session: session.status, csrf: csrf.status },
      };
    }
  );

  await runner.runIndependentCase(
    {
      id: 'local.infra.sentinels',
      area: 'isolation',
      title: 'Seed distinct sentinel configuration, task and document data in Personal, X and Y',
      expected:
        'three sentinel workspaces store distinct content and cross-scope reads return empty private denials',
    },
    async () => {
      const seeded = identities.identities;
      const token = ctx.tokens.a.token;
      const personal = await createSentinelWorkspace(
        ctx,
        'personal',
        token,
        seeded.sentinels.personal,
        `${seeded.sentinels.personal}-TASK`,
        `# ${seeded.sentinels.personal}\n\nLocal sentinel document.\n`
      );
      const x = await createSentinelWorkspace(
        ctx,
        'x',
        token,
        seeded.sentinels.x,
        `${seeded.sentinels.x}-TASK`,
        `# ${seeded.sentinels.x}\n\nLocal sentinel document.\n`
      );
      const y = await createSentinelWorkspace(
        ctx,
        'y',
        token,
        seeded.sentinels.y,
        `${seeded.sentinels.y}-TASK`,
        `# ${seeded.sentinels.y}\n\nLocal sentinel document.\n`
      );
      ctx.sentinels = { personal, x, y };
      const aX = smokeClientFor(ctx, token, orgScope(ctx, 'x'), 'local-sentinel-x');
      const denied = await identities.kfactoryRequest(token, {
        path: `/api/kfactory/tasks/${personal.taskId}`,
        organizationId: seeded.organizations.x.id,
      });
      expectMinimalNotFound(denied, 'Personal sentinel read through X header', [
        seeded.sentinels.personal,
        `${seeded.sentinels.personal}-TASK`,
      ]);
      const deniedConfig = await identities.kfactoryRequest(token, {
        path: `/api/kfactory/configurations/${x.configurationId}`,
      });
      expectMinimalNotFound(deniedConfig, 'X sentinel config read through Personal', [
        seeded.sentinels.x,
      ]);
      const xConfig = await aX.request<ConfigurationRevision>(
        `/api/kfactory/configurations/${x.configurationId}/revisions/${x.configurationRevisionId}`
      );
      assertSmokeEqual(xConfig.body.prompt, seeded.sentinels.x, 'X sentinel prompt mismatch');
      const personalTask = await smokeClientFor(
        ctx,
        token,
        personalScope,
        'local-sentinel-p'
      ).request<TaskRead>(`/api/kfactory/tasks/${personal.taskId}`);
      assertSmokeEqual(
        personalTask.body.prompt,
        `${seeded.sentinels.personal}-TASK`,
        'Personal sentinel task mismatch'
      );
      return {
        value: undefined,
        actual: 'distinct Personal, X and Y sentinels created and cross-scope reads denied',
        details: {
          personalConfig: personal.configurationId,
          xConfig: x.configurationId,
          yConfig: y.configurationId,
        },
      };
    }
  );

  await recordCaseCheckpoint(
    ctx,
    'local.infra.sentinels',
    '12-workspace-isolation',
    undefined,
    true
  );

  await runner.runIndependentCase(
    {
      id: 'local.infra.blob-roundtrip',
      area: 'storage',
      title:
        'Write application content to the local Blob substitute, read it back exactly and download it',
      expected:
        'real API writes persist bytes in the Blob substitute and revision readback/download match exactly',
    },
    async () => {
      const sentinels = ctx.sentinels;
      assertSmoke(sentinels !== undefined, 'sentinels were not seeded');
      const statsBefore = await env.blobStats<{ count: number; bytes: number }>();
      const personal = sentinels.personal;
      const text = `SENTINEL-BLOB-ROUNDTRIP-${env.state.runTag}`;
      const client = smokeClientFor(ctx, ctx.tokens.a.token, personalScope, 'local-blob');
      const doc = await client.request<{ id: string; currentRevision: { id: string } }>(
        `/api/kfactory/tasks/${personal.taskId}/documents`,
        {
          method: 'POST',
          idempotencyKey: localKey('blob-roundtrip-doc'),
          body: { name: 'evidence/blob-roundtrip.md', mediaType: 'text/markdown', content: text },
          expectedStatus: 201,
        }
      );
      const download = await identities.kfactoryRequest(ctx.tokens.a.token, {
        path: `/api/kfactory/tasks/${personal.taskId}/documents/${doc.body.id}/revisions/${doc.body.currentRevision.id}/download`,
      });
      assertSmokeEqual(download.status, 200, 'blob document download failed');
      assertSmokeEqual(download.text, text, 'blob document readback bytes differ');
      const revision = await client.request<{ content?: string; mediaType?: string }>(
        `/api/kfactory/tasks/${personal.taskId}/documents/${doc.body.id}/revisions/${doc.body.currentRevision.id}`
      );
      assertSmokeEqual(revision.body.content, text, 'blob document revision content differs');
      const statsAfter = await env.blobStats<{ count: number; bytes: number; keys: string[] }>();
      assertSmoke(
        statsAfter.count > statsBefore.count,
        'Blob substitute did not store a new object'
      );
      assertSmoke(
        statsAfter.bytes > statsBefore.bytes,
        'Blob substitute did not persist object bytes'
      );
      return {
        value: undefined,
        actual: `wrote ${statsAfter.count - statsBefore.count} object(s); exact download and revision readback matched`,
        details: {
          objectsBefore: statsBefore.count,
          objectsAfter: statsAfter.count,
          bytesDelta: statsAfter.bytes - statsBefore.bytes,
        },
      };
    }
  );

  await runner.runIndependentCase(
    {
      id: 'local.infra.checklist-not-condition',
      area: 'workflow',
      title: 'Confirm completed checklists alone cannot satisfy a work-item condition',
      expected:
        'checking every checklist item on a consumer unit leaves its explicit work_item_state condition unsatisfied and the unit waiting',
    },
    async () => {
      const client = smokeClientFor(ctx, ctx.tokens.a.token, personalScope, 'local-checklist');
      const config = await client.request<{ id: string; currentRevisionId: string }>(
        '/api/kfactory/configurations',
        {
          method: 'POST',
          idempotencyKey: localKey('checklist-config'),
          body: { workflow: prdDrivenWorkflow },
          expectedStatus: 201,
        }
      );
      const created = await client.request<TaskRead>('/api/kfactory/tasks', {
        method: 'POST',
        idempotencyKey: localKey('checklist-task'),
        body: {
          configurationId: config.body.id,
          configurationRevisionId: config.body.currentRevisionId,
          prompt: 'Checklist does not satisfy a dependency condition',
          units: [
            {
              id: 'producer',
              description: 'Producer unit still in draft',
              checklist: [{ id: 'producer-check', label: 'Producer checklist', done: false }],
            },
            {
              id: 'consumer',
              description: 'Consumer unit waiting on producer done',
              checklist: [{ id: 'consumer-check', label: 'Consumer checklist', done: false }],
              conditions: [
                { condition: 'builtin:work_item_state', workItemId: 'producer', state: 'done' },
              ],
            },
          ],
        },
        expectedStatus: 201,
      });
      const before = await getTransitionsForLocal(client, created.body.id);
      const beforeConsumer = before.units.find(item => item.target.unitId === 'consumer');
      assertSmoke(
        beforeConsumer?.dependencyWaitingReasons.some(item => item.workItemId === 'producer') ===
          true,
        'consumer was not waiting before checklist update'
      );
      const preview = await client.request<{ changed: boolean }>(
        `/api/kfactory/tasks/${created.body.id}/preview`,
        {
          method: 'POST',
          idempotencyKey: localKey('checklist-preview'),
          body: {
            expectedVersion: 1,
            units: [
              {
                id: 'producer',
                milestoneId: null,
                description: 'Producer unit still in draft',
                checklist: [{ id: 'producer-check', label: 'Producer checklist', done: true }],
              },
              {
                id: 'consumer',
                milestoneId: null,
                description: 'Consumer unit waiting on producer done',
                conditions: [
                  { condition: 'builtin:work_item_state', workItemId: 'producer', state: 'done' },
                ],
                checklist: [{ id: 'consumer-check', label: 'Consumer checklist', done: true }],
              },
            ],
          },
          expectedStatus: 200,
        }
      );
      assertSmoke(preview.body.changed, 'checklist preview reported no change');
      await client.request(`/api/kfactory/tasks/${created.body.id}`, {
        method: 'PATCH',
        idempotencyKey: localKey('checklist-apply'),
        body: {
          expectedVersion: 1,
          units: [
            {
              id: 'producer',
              milestoneId: null,
              description: 'Producer unit still in draft',
              checklist: [{ id: 'producer-check', label: 'Producer checklist', done: true }],
            },
            {
              id: 'consumer',
              milestoneId: null,
              description: 'Consumer unit waiting on producer done',
              conditions: [
                { condition: 'builtin:work_item_state', workItemId: 'producer', state: 'done' },
              ],
              checklist: [{ id: 'consumer-check', label: 'Consumer checklist', done: true }],
            },
          ],
        },
        expectedStatus: 200,
      });
      const applied = await client.request<TaskRead>(`/api/kfactory/tasks/${created.body.id}`);
      const unitsDump = applied.body.units.map(unit => ({
        id: unit.id,
        checklist: unit.checklist,
      }));
      assertSmoke(
        applied.body.units.every(
          unit => Array.isArray(unit.checklist) && unit.checklist.every(item => item.done)
        ),
        `checklist items were not completed: ${JSON.stringify(unitsDump)}`
      );
      const after = await getTransitionsForLocal(client, created.body.id);
      const afterConsumer = after.units.find(item => item.target.unitId === 'consumer');
      assertSmoke(
        afterConsumer?.dependencyWaitingReasons.some(item => item.workItemId === 'producer') ===
          true,
        'checking checklists incorrectly satisfied the dependency'
      );
      assertSmoke(
        afterConsumer?.waitingReasons.some(item => item.kind === 'dependency') === true,
        'consumer lost its dependency waiting reason after checklist completion'
      );
      assertSmokeEqual(
        afterConsumer?.readyTransitions.includes('submit-plan'),
        false,
        'checklist completion changed consumer readiness'
      );
      assertSmokeEqual(
        applied.body.units.find(unit => unit.id === 'producer')?.state,
        'draft',
        'checklist completion transitioned the producer state'
      );
      return {
        value: undefined,
        actual:
          'both units had all checklist items completed; producer stayed draft and consumer still waited on work_item_state producer done',
        details: { taskId: created.body.id, taskVersion: applied.body.version },
      };
    }
  );

  await runner.runIndependentCase(
    {
      id: 'local.auth.ungranted-identities',
      area: 'authorization',
      title:
        'Deny ungranted member, ungranted platform admin and ungranted Superadmin while keeping authentication errors distinct',
      expected:
        'valid ungranted credentials receive empty private 404s; legacy grant rows and admin flags alone do not authorize; malformed credentials receive JSON authentication failures',
    },
    async () => {
      const seeded = identities.identities;
      const legacy = await env.postgresQuery<{ role: string }>(
        'factoryOwner',
        'select role from factory.access_grants where user_id = $1',
        [seeded.c.id]
      );
      assertSmokeEqual(legacy[0]?.role, 'factory_user', 'legacy grant sentinel missing');
      const checks: Array<[string, string, string | null]> = [
        ['C member', ctx.tokens.c.token, null],
        ['C member X', ctx.tokens.c.token, seeded.organizations.x.id],
        ['ungranted admin Personal', ctx.tokens.admin.token, null],
        ['ungranted admin X', ctx.tokens.admin.token, seeded.organizations.x.id],
        ['ungranted Superadmin Personal', ctx.tokens.superadmin.token, null],
      ];
      for (const [label, token, organizationId] of checks) {
        const response = await identities.kfactoryRequest(token, {
          path: '/api/kfactory/tasks',
          organizationId,
        });
        expectEmptyDeniedLocal(response, label);
      }
      const malformed = await identities.kfactoryRequest('malformed-token-value', {
        path: '/api/kfactory/tasks',
      });
      expectAuthFailure(malformed, 'malformed bearer');
      const missing = await localHttp(env.state.urls.baseUrl, '/api/kfactory/tasks');
      expectAuthFailure(missing, 'missing bearer');
      return {
        value: undefined,
        actual: `5 ungranted identity probes returned empty private 404; malformed=${malformed.status} missing=${missing.status} JSON auth failures`,
        details: {
          malformedStatus: malformed.status,
          missingStatus: missing.status,
          legacyRowIgnored: true,
        },
      };
    }
  );

  await recordCaseCheckpoint(
    ctx,
    'local.auth.ungranted-identities',
    '13-authorization-denials',
    undefined,
    true
  );

  await runner.runIndependentCase(
    {
      id: 'local.auth.grant-management',
      area: 'authorization',
      title:
        'Manage KFactory grants through Superadmin tRPC, audit notes, and session invalidation',
      expected:
        'A/B grants and a new D grant are recorded in admin notes and audit logs; granting D invalidates an old credential while a fresh credential works',
    },
    async () => {
      const seeded = identities.identities;
      const users = await env.postgresQuery<{
        id: string;
        can_access_factory: boolean;
        staff_admin_flag: boolean;
        super_admin_flag: boolean;
      }>(
        'cloud',
        'select id, can_access_factory, is_admin as staff_admin_flag, is_super_admin as super_admin_flag from kilocode_users where id = any($1::text[]) order by id',
        [[seeded.a.id, seeded.b.id]]
      );
      for (const user of users) {
        assertSmokeEqual(user.can_access_factory, true, 'A/B grant missing');
        assertSmokeEqual(user.staff_admin_flag, false, 'A/B unexpectedly became admin');
      }
      const notes = await env.postgresQuery<{ kilo_user_id: string; note_content: string }>(
        'cloud',
        `select kilo_user_id, note_content from user_admin_notes
         where kilo_user_id = any($1::text[]) and note_content = 'Granted KFactory access.'`,
        [[seeded.a.id, seeded.b.id]]
      );
      assertSmokeEqual(notes.length >= 2, true, 'grant admin notes missing');
      const audit = await env.postgresQuery<{ target_id: string; outcome: string; action: string }>(
        'cloud',
        `select target_id, outcome, action from admin_action_audit_logs
         where action = 'admin.kfactory_access.set' and target_id = any($1::text[]) and outcome = 'success'`,
        [[seeded.a.id, seeded.b.id]]
      );
      assertSmoke(audit.length >= 2, 'grant audit events missing');

      const preGrantD = await identities.createDeviceCredential(seeded.d);
      const preDenied = await identities.kfactoryRequest(preGrantD.token, {
        path: '/api/kfactory/tasks',
      });
      expectEmptyDeniedLocal(preDenied, 'D before grant');
      const grantD = await identities.setKFactoryAccess(ctx.superadminCookie, seeded.d.id, true);
      assertSmokeEqual(grantD.changed, true, 'D grant did not change');
      const oldD = await identities.kfactoryRequest(preGrantD.token, {
        path: '/api/kfactory/tasks',
      });
      expectAuthFailure(oldD, 'D old credential after grant');
      const postGrantD = await identities.createDeviceCredential(seeded.d);
      ctx.tokens.d = postGrantD;
      const newDTasks = await identities.kfactoryRequest(postGrantD.token, {
        path: '/api/kfactory/tasks',
      });
      assertSmokeEqual(newDTasks.status, 200, 'D fresh credential after grant failed');
      const dNote = await env.postgresQuery<{ note_content: string }>(
        'cloud',
        `select note_content from user_admin_notes where kilo_user_id = $1 and note_content = 'Granted KFactory access.'`,
        [seeded.d.id]
      );
      assertSmokeEqual(dNote.length, 1, 'D grant admin note missing');
      const dAudit = await env.postgresQuery<{ outcome: string }>(
        'cloud',
        `select outcome from admin_action_audit_logs
         where action = 'admin.kfactory_access.set' and target_id = $1 and outcome = 'success'`,
        [seeded.d.id]
      );
      assertSmokeEqual(dAudit.length, 1, 'D grant audit event missing');
      return {
        value: undefined,
        actual: `A/B/D grants recorded with notes and audit; granting D invalidated old credential (HTTP ${oldD.status}) and fresh credential was admitted`,
        details: { seededGrantNotes: notes.length, seededGrantAudits: audit.length },
      };
    }
  );

  const seeded = identities.identities;
  const aCookie = await identities.browserCookieFor(seeded.a);

  await runner.runIndependentCase(
    {
      id: 'local.auth.membership-removal',
      area: 'authorization',
      title: 'Remove B from organization X through the organization management mutation',
      expected:
        'membership removal is audited, B immediately loses X while B Personal and A X stay accessible, and X data is retained for A',
    },
    async () => {
      const xScope = orgScope(ctx, 'x');
      const bBefore = await listCounts(ctx, ctx.tokens.b.token, xScope);
      await identities.removeOrganizationMember(aCookie, seeded.organizations.x.id, seeded.b.id);
      const membership = await env.postgresQuery(
        'cloud',
        'select role from organization_memberships where organization_id = $1 and kilo_user_id = $2',
        [seeded.organizations.x.id, seeded.b.id]
      );
      assertSmokeEqual(membership.length, 0, 'B membership row remained after removal');
      const audit = await env.postgresQuery<{ action: string; actor_id: string | null }>(
        'cloud',
        `select action, actor_id from organization_audit_logs
         where organization_id = $1 and action = 'organization.member.remove'
         order by created_at desc limit 1`,
        [seeded.organizations.x.id]
      );
      assertSmokeEqual(
        audit[0]?.action,
        'organization.member.remove',
        'member removal audit missing'
      );
      assertSmokeEqual(audit[0]?.actor_id, seeded.a.id, 'member removal actor mismatch');
      const bXDenied = await identities.kfactoryRequest(ctx.tokens.b.token, {
        path: '/api/kfactory/tasks',
        organizationId: seeded.organizations.x.id,
      });
      expectEmptyDeniedLocal(bXDenied, 'B X after removal');
      const bXWrite = await identities.kfactoryRequest(ctx.tokens.b.token, {
        method: 'POST',
        path: '/api/kfactory/configurations',
        organizationId: seeded.organizations.x.id,
        idempotencyKey: localKey('removed-member-write'),
        body: {},
      });
      expectEmptyDeniedLocal(bXWrite, 'B X write after removal');
      const bPersonal = await identities.kfactoryRequest(ctx.tokens.b.token, {
        path: '/api/kfactory/tasks',
      });
      assertSmokeEqual(bPersonal.status, 200, 'B Personal became inaccessible after X removal');
      const aX = await identities.kfactoryRequest(ctx.tokens.a.token, {
        path: `/api/kfactory/tasks/${ctx.sentinels?.x.taskId ?? ''}`,
        organizationId: seeded.organizations.x.id,
      });
      assertSmokeEqual(aX.status, 200, 'A lost X access after B removal');
      const aXList = await identities.kfactoryRequest(ctx.tokens.a.token, {
        path: '/api/kfactory/tasks',
        organizationId: seeded.organizations.x.id,
      });
      assertSmoke(aXList.status === 200 && aXList.json !== null, 'A X list failed after B removal');
      return {
        value: undefined,
        actual: `B X pre-removal tasks=${bBefore.tasks}; after removal B X=404, B Personal=200, A X=200; audit recorded`,
        details: { bXTasksBefore: bBefore.tasks, removalAudit: true },
      };
    }
  );

  await recordCaseCheckpoint(
    ctx,
    'local.auth.membership-removal',
    '13b-membership-removal',
    undefined,
    true
  );

  await runner.runIndependentCase(
    {
      id: 'local.auth.membership-restore',
      area: 'authorization',
      title: 'Restore B organization membership through the administrative management mutation',
      expected:
        'B regains X access with existing data, audit is recorded, and other workspaces remain unchanged',
    },
    async () => {
      await identities.adminAddOrganizationMember(
        ctx.superadminCookie,
        seeded.organizations.x.id,
        seeded.b.id,
        'member'
      );
      const membership = await env.postgresQuery<{ role: string }>(
        'cloud',
        'select role from organization_memberships where organization_id = $1 and kilo_user_id = $2',
        [seeded.organizations.x.id, seeded.b.id]
      );
      assertSmokeEqual(membership[0]?.role, 'member', 'B membership was not restored');
      const adminAudit = await env.postgresQuery<{ action: string }>(
        'cloud',
        `select action from admin_action_audit_logs
         where action = 'organization.member.admin_add'
         order by created_at desc limit 3`
      );
      assertSmoke(adminAudit.length >= 1, 'restore audit missing');
      const bXList = await identities.kfactoryRequest(ctx.tokens.b.token, {
        path: '/api/kfactory/configurations',
        organizationId: seeded.organizations.x.id,
      });
      assertSmokeEqual(bXList.status, 200, 'B X access was not restored');
      const bXTask = await identities.kfactoryRequest(ctx.tokens.b.token, {
        path: `/api/kfactory/tasks/${ctx.sentinels?.x.taskId ?? ''}`,
        organizationId: seeded.organizations.x.id,
      });
      assertSmokeEqual(
        bXTask.status,
        200,
        'B could not read existing X sentinel task after restore'
      );
      return {
        value: undefined,
        actual: 'B membership restored, admin audit present, existing X sentinel readable',
        details: { adminAuditRows: adminAudit.length },
      };
    }
  );

  await runner.runIndependentCase(
    {
      id: 'local.auth.pending-request-workspace-change',
      area: 'authorization',
      title:
        'Evaluate a pending request against a workspace membership change before it reaches the API',
      expected:
        'a request queued while B is a member is denied if membership is removed before the request is forwarded; membership can be restored',
    },
    async () => {
      ctx.proxy.holdNext({ method: 'GET', pathPrefix: '/api/kfactory/tasks', count: 1 });
      const pendingResponse = fetch(`${ctx.proxy.url}/api/kfactory/tasks`, {
        headers: {
          authorization: `Bearer ${ctx.tokens.b.token}`,
          'X-KiloCode-OrganizationId': seeded.organizations.x.id,
        },
      });
      pendingResponse.catch(() => undefined);
      try {
        for (let attempt = 0; attempt < 50; attempt += 1) {
          if (ctx.proxy.pending().length > 0) break;
          await new Promise(resolve => setTimeout(resolve, 100));
        }
        assertSmoke(
          ctx.proxy.pending().length === 1,
          'pending request did not arrive at the recording proxy'
        );
        await identities.removeOrganizationMember(aCookie, seeded.organizations.x.id, seeded.b.id);
      } finally {
        ctx.proxy.releaseAll();
      }
      const response = await pendingResponse;
      const body = await response.text();
      assertSmokeEqual(
        response.status,
        404,
        'pending request was not denied after membership removal'
      );
      assertSmokeEqual(body, '', 'pending denial body was not empty');
      const cacheControl = response.headers.get('cache-control') ?? '';
      assertSmoke(
        cacheControl.includes('private') && cacheControl.includes('no-store'),
        'pending denial missing private no-store cache headers'
      );
      const bPersonal = await identities.kfactoryRequest(ctx.tokens.b.token, {
        path: '/api/kfactory/tasks',
      });
      assertSmokeEqual(bPersonal.status, 200, 'B Personal failed after pending workspace removal');
      await identities.adminAddOrganizationMember(
        ctx.superadminCookie,
        seeded.organizations.x.id,
        seeded.b.id,
        'member'
      );
      const bXRestored = await identities.kfactoryRequest(ctx.tokens.b.token, {
        path: '/api/kfactory/tasks',
        organizationId: seeded.organizations.x.id,
      });
      assertSmokeEqual(
        bXRestored.status,
        200,
        'B X did not recover after pending membership restore'
      );
      return {
        value: undefined,
        actual:
          'pending request denied with empty private 404; Personal stayed available; membership restored',
        details: { pendingDenied: true, restored: true },
      };
    }
  );

  const oldToken = ctx.tokens.a.token;
  await runner.runIndependentCase(
    {
      id: 'local.auth.revocation-sessions',
      area: 'authorization',
      title: 'Revoke A grant through Superadmin management and invalidate old credentials',
      expected:
        'audit and admin notes record revocation; old token is rejected as an authentication failure across reads, writes, replays and downloads; a newly issued credential is authenticated but denied with empty private 404s',
    },
    async () => {
      const sentinels = ctx.sentinels;
      assertSmoke(sentinels !== undefined, 'sentinels were not seeded');
      const revoked = await identities.setKFactoryAccess(ctx.superadminCookie, seeded.a.id, false);
      assertSmokeEqual(revoked.changed, true, 'A revocation did not change access');
      const note = await env.postgresQuery<{ note_content: string }>(
        'cloud',
        `select note_content from user_admin_notes
         where kilo_user_id = $1 and note_content = 'Revoked KFactory access.'
         order by created_at desc limit 1`,
        [seeded.a.id]
      );
      assertSmokeEqual(
        note[0]?.note_content,
        'Revoked KFactory access.',
        'revocation admin note missing'
      );
      const audit = await env.postgresQuery<{ outcome: string; message: string }>(
        'cloud',
        `select outcome, message from admin_action_audit_logs
         where action = 'admin.kfactory_access.set' and target_id = $1
         order by created_at desc limit 1`,
        [seeded.a.id]
      );
      assertSmoke(audit[0]?.outcome === 'success', 'revocation audit missing');
      const sessions = await env.postgresQuery<{ revoked_at: string | null }>(
        'cloud',
        'select revoked_at from device_sessions where kilo_user_id = $1 order by created_at desc limit 5',
        [seeded.a.id]
      );
      assertSmoke(
        sessions.some(item => item.revoked_at !== null),
        'revocation did not invalidate device sessions'
      );
      const xId = seeded.organizations.x.id;
      const yId = seeded.organizations.y.id;
      const oldChecks: Array<[string, Parameters<typeof identities.kfactoryRequest>[1]]> = [
        ['old Personal read', { path: '/api/kfactory/tasks' }],
        ['old X read', { path: '/api/kfactory/tasks', organizationId: xId }],
        ['old Y read', { path: '/api/kfactory/tasks', organizationId: yId }],
        [
          'old Personal write',
          {
            method: 'POST',
            path: '/api/kfactory/configurations',
            idempotencyKey: localKey('revoked-write-personal'),
            body: {},
          },
        ],
        [
          'old X write',
          {
            method: 'POST',
            path: '/api/kfactory/configurations',
            organizationId: xId,
            idempotencyKey: localKey('revoked-write-x'),
            body: {},
          },
        ],
        [
          'old replay',
          {
            method: 'POST',
            path: '/api/kfactory/configurations',
            idempotencyKey: sentinels.personal.configurationReplayKey,
            body: sentinels.personal.configurationReplayBody,
          },
        ],
        [
          'old Personal download',
          {
            path: `/api/kfactory/tasks/${sentinels.personal.taskId}/documents/${sentinels.personal.documentId}/revisions/${sentinels.personal.documentRevisionId}/download`,
          },
        ],
        [
          'old X download',
          {
            path: `/api/kfactory/tasks/${sentinels.x.taskId}/documents/${sentinels.x.documentId}/revisions/${sentinels.x.documentRevisionId}/download`,
            organizationId: xId,
          },
        ],
      ];
      const oldStatuses: Record<string, number> = {};
      for (const [label, options] of oldChecks) {
        const response = await identities.kfactoryRequest(oldToken, options);
        expectAuthFailure(response, label);
        assertSmoke(
          !response.text.includes(sentinels.personal.documentContent) &&
            !response.text.includes(sentinels.x.documentContent),
          `${label} leaked document content`
        );
        oldStatuses[label] = response.status;
      }

      const freshCredential = await identities.createDeviceCredential(seeded.a);
      ctx.revocation = {
        preReplayKey: sentinels.personal.configurationReplayKey,
        preReplayBody: sentinels.personal.configurationReplayBody,
        personalDocument: {
          taskId: sentinels.personal.taskId,
          documentId: sentinels.personal.documentId,
          revisionId: sentinels.personal.documentRevisionId,
          content: sentinels.personal.documentContent,
        },
        xDocument: {
          taskId: sentinels.x.taskId,
          documentId: sentinels.x.documentId,
          revisionId: sentinels.x.documentRevisionId,
          content: sentinels.x.documentContent,
        },
        freshTokenAfterRevoke: freshCredential.token,
        oldToken,
      };
      const fresh = freshCredential.token;
      const freshChecks: Array<[string, Parameters<typeof identities.kfactoryRequest>[1]]> = [
        ['fresh Personal read', { path: '/api/kfactory/tasks' }],
        ['fresh Personal config read', { path: '/api/kfactory/configurations' }],
        ['fresh X read', { path: '/api/kfactory/tasks', organizationId: xId }],
        ['fresh Y read', { path: '/api/kfactory/tasks', organizationId: yId }],
        [
          'fresh Personal write',
          {
            method: 'POST',
            path: '/api/kfactory/configurations',
            idempotencyKey: localKey('fresh-ungranted-write'),
            body: {},
          },
        ],
        [
          'fresh replay',
          {
            method: 'POST',
            path: '/api/kfactory/configurations',
            idempotencyKey: sentinels.personal.configurationReplayKey,
            body: sentinels.personal.configurationReplayBody,
          },
        ],
        [
          'fresh Personal download',
          {
            path: `/api/kfactory/tasks/${sentinels.personal.taskId}/documents/${sentinels.personal.documentId}/revisions/${sentinels.personal.documentRevisionId}/download`,
          },
        ],
        [
          'fresh X download',
          {
            path: `/api/kfactory/tasks/${sentinels.x.taskId}/documents/${sentinels.x.documentId}/revisions/${sentinels.x.documentRevisionId}/download`,
            organizationId: xId,
          },
        ],
      ];
      for (const [label, options] of freshChecks) {
        const response = await identities.kfactoryRequest(fresh, options);
        expectEmptyDeniedLocal(response, label);
      }
      const freshSession = await localHttp(env.state.urls.baseUrl, '/api/auth/session', {
        headers: { cookie: freshCredential.cookie },
      });
      assertSmokeEqual(freshSession.status, 200, 'fresh Cloud session failed after revocation');
      return {
        value: undefined,
        actual: `revocation audited and noted; old credential returned auth failures (${Object.values(oldStatuses).join(',')}); fresh credential returned empty private 404 for ${freshChecks.length} scoped operations`,
        details: { oldStatuses, freshChecks: freshChecks.length },
      };
    }
  );

  await recordCaseCheckpoint(
    ctx,
    'local.auth.revocation-sessions',
    '14-grant-revocation',
    undefined,
    true
  );

  await runner.runIndependentCase(
    {
      id: 'local.auth.grant-restore',
      area: 'authorization',
      title:
        'Restore A grant through Superadmin management and verify recovery with a newly issued credential',
      expected:
        'audit and notes record restoration; previously revoked credentials stay invalid; a new credential regains Personal, X and Y reads, writes, replay and downloads while C and admin stay denied',
    },
    async () => {
      const sentinels = ctx.sentinels;
      const revocation = ctx.revocation;
      assertSmoke(sentinels !== undefined && revocation !== undefined, 'revocation state missing');
      const restored = await identities.setKFactoryAccess(ctx.superadminCookie, seeded.a.id, true);
      assertSmokeEqual(restored.changed, true, 'A grant restore did not change');
      const note = await env.postgresQuery<{ note_content: string }>(
        'cloud',
        `select note_content from user_admin_notes
         where kilo_user_id = $1 and note_content = 'Granted KFactory access.'
         order by created_at desc limit 1`,
        [seeded.a.id]
      );
      assertSmokeEqual(
        note[0]?.note_content,
        'Granted KFactory access.',
        'restore admin note missing'
      );
      const audit = await env.postgresQuery<{ outcome: string }>(
        'cloud',
        `select outcome from admin_action_audit_logs
         where action = 'admin.kfactory_access.set' and target_id = $1
         order by created_at desc limit 1`,
        [seeded.a.id]
      );
      assertSmokeEqual(audit[0]?.outcome, 'success', 'restore audit missing');
      const oldAfterRestore = await identities.kfactoryRequest(revocation.oldToken, {
        path: '/api/kfactory/tasks',
      });
      expectAuthFailure(oldAfterRestore, 'old credential after restore');
      const freshAfterRestore = await identities.kfactoryRequest(revocation.freshTokenAfterRevoke, {
        path: '/api/kfactory/tasks',
      });
      expectAuthFailure(freshAfterRestore, 'intermediate credential after restore');

      const newCredential = await identities.createDeviceCredential(seeded.a);
      ctx.tokens.a = newCredential;
      const token = newCredential.token;
      const xId = seeded.organizations.x.id;
      const yId = seeded.organizations.y.id;
      const personalTasks = await identities.kfactoryRequest(token, {
        path: '/api/kfactory/tasks',
      });
      assertSmokeEqual(personalTasks.status, 200, 'A Personal did not recover');
      const xTasks = await identities.kfactoryRequest(token, {
        path: `/api/kfactory/tasks/${sentinels.x.taskId}`,
        organizationId: xId,
      });
      assertSmokeEqual(xTasks.status, 200, 'A X did not recover');
      const yTasks = await identities.kfactoryRequest(token, {
        path: `/api/kfactory/tasks/${sentinels.y.taskId}`,
        organizationId: yId,
      });
      assertSmokeEqual(yTasks.status, 200, 'A Y did not recover');
      const replay = await identities.kfactoryRequest(token, {
        method: 'POST',
        path: '/api/kfactory/configurations',
        idempotencyKey: sentinels.personal.configurationReplayKey,
        body: sentinels.personal.configurationReplayBody,
      });
      assertSmokeEqual(replay.status, 200, 'A idempotency replay did not recover');
      const replayBody = replay.json as { id?: string } | null;
      assertSmokeEqual(
        replayBody?.id,
        sentinels.personal.configurationId,
        'replay returned wrong configuration'
      );
      const personalDownload = await identities.kfactoryRequest(token, {
        path: `/api/kfactory/tasks/${sentinels.personal.taskId}/documents/${sentinels.personal.documentId}/revisions/${sentinels.personal.documentRevisionId}/download`,
      });
      assertSmokeEqual(personalDownload.status, 200, 'A Personal download did not recover');
      assertSmokeEqual(
        personalDownload.text,
        sentinels.personal.documentContent,
        'recovered download bytes differ'
      );
      const xDownload = await identities.kfactoryRequest(token, {
        path: `/api/kfactory/tasks/${sentinels.x.taskId}/documents/${sentinels.x.documentId}/revisions/${sentinels.x.documentRevisionId}/download`,
        organizationId: xId,
      });
      assertSmokeEqual(xDownload.status, 200, 'A X download did not recover');
      assertSmokeEqual(
        xDownload.text,
        sentinels.x.documentContent,
        'recovered X download bytes differ'
      );
      const write = await smokeClientFor(
        ctx,
        token,
        orgScope(ctx, 'x'),
        'local-restore-write'
      ).request<{
        id: string;
      }>('/api/kfactory/configurations', {
        method: 'POST',
        idempotencyKey: localKey('restored-write'),
        body: {},
        expectedStatus: 201,
      });
      assertSmoke(write.body.id.length > 0, 'A write did not succeed after restore');
      const bStill = await identities.kfactoryRequest(ctx.tokens.b.token, {
        path: '/api/kfactory/tasks',
        organizationId: xId,
      });
      assertSmokeEqual(bStill.status, 200, 'B lost X access after A restore');
      const adminStill = await identities.kfactoryRequest(ctx.tokens.admin.token, {
        path: '/api/kfactory/tasks',
      });
      expectEmptyDeniedLocal(adminStill, 'ungranted admin after restore');
      return {
        value: undefined,
        actual:
          'A recovered Personal/X/Y reads, write, idempotency replay and downloads; old credentials stay invalid; C/admin remain denied',
        details: { replayStatus: replay.status, recoveredWriteId: write.body.id },
      };
    }
  );

  await recordCaseCheckpoint(ctx, 'local.auth.grant-restore', '14b-grant-restore', undefined, true);

  await runner.runIndependentCase(
    {
      id: 'local.infra.record',
      area: 'infrastructure',
      title: 'Record local environment, service versions and storage identity for evidence',
      expected: 'local environment metadata is captured without credentials or production data',
    },
    async () => {
      const providers = await localHttp(env.state.urls.baseUrl, '/api/auth/providers');
      const blob = await env.blobStats<{ count: number; bytes: number }>();
      return {
        value: undefined,
        actual: `local next app reachable (${providers.status}); Blob objects=${blob.count} bytes=${blob.bytes}; run=${env.state.runTag}`,
        details: {
          runTag: env.state.runTag,
          apiPort: env.state.ports.web,
          blobPort: env.state.ports.blob,
          postgresPort: env.state.ports.postgres,
          cloudMigrations: env.state.migrations.cloudCount,
          factoryMigrations: env.state.migrations.factoryCount,
          blobObjects: blob.count,
        },
      };
    }
  );
}
