import { createSmokeClient, type SmokeClient, type SmokeFetch, type SmokeResponse } from './client';
import { requireActorToken } from './config';
import { assertNoDispatchFields, expectEmptyDenied } from './flow-helpers';
import { assertSmoke, type SmokeRunner } from './runner';
import { compareConfigurationManifest, compareTaskManifest } from './snapshot';
import type {
  SmokeConfig,
  SmokeRunState,
  SmokeScope,
  SmokeWorkspaceKey,
  SmokeWorkspaceManifest,
} from './types';

export type VerifyOperatorStep = 'membership-removed-b' | 'revoked-a';

export type VerifySmokeOptions = {
  config: SmokeConfig;
  state: SmokeRunState;
  runner: SmokeRunner;
  fetchImpl?: SmokeFetch;
  operatorStep?: VerifyOperatorStep | null;
  freshTokenA?: string | null;
};

type TokenActorKey = 'a' | 'b' | 'superadmin';

export async function runVerifySmoke(options: VerifySmokeOptions): Promise<void> {
  const { config, state, runner } = options;
  const personalScope: SmokeScope = { kind: 'personal' };
  const xScope: SmokeScope = {
    kind: 'organization',
    organizationId: config.organizationXId,
  };
  const yScope: SmokeScope = {
    kind: 'organization',
    organizationId: config.organizationYId,
  };
  const freshClients: Array<{ client: SmokeClient; kind: 'personal' | 'organization' }> = [];

  function makeClient(actorKey: TokenActorKey, token: string, scope: SmokeScope): SmokeClient {
    const client = createSmokeClient({
      baseUrl: config.baseUrl,
      token,
      actorKey,
      scope,
      fetchImpl: options.fetchImpl,
      maxRetries: config.maxRetries,
      metrics: runner.metrics,
    });
    freshClients.push({
      client,
      kind: scope.kind === 'organization' ? 'organization' : 'personal',
    });
    return client;
  }

  function tokenForWorkspace(workspaceKey: SmokeWorkspaceKey): {
    actorKey: TokenActorKey;
    token: string;
  } {
    if (workspaceKey.startsWith('b-')) return { actorKey: 'b', ...requireActorToken(config, 'b') };
    if (workspaceKey.startsWith('a-')) return { actorKey: 'a', ...requireActorToken(config, 'a') };
    if (workspaceKey.startsWith('superadmin')) {
      const token = config.actors.superadmin.token;
      if (!token) throw new Error('Missing required credential: KFACTORY_M0_TOKEN_SUPERADMIN');
      return { actorKey: 'superadmin', token };
    }
    throw new Error(`Unsupported manifest workspace: ${workspaceKey}`);
  }

  const workspaceEntries = Object.entries(state.manifest.workspaces).filter(
    (entry): entry is [SmokeWorkspaceKey, SmokeWorkspaceManifest] => entry[1] !== undefined
  );

  if (!options.operatorStep) {
    await runner.runCase(
      {
        id: 'verify.versions',
        area: 'verify',
        title: 'Confirm recorded deployment, schema and skill versions in a fresh process',
        expected: 'manifest versions match configuration and the published skill version',
      },
      async () => {
        assertSmoke(
          state.manifest.skillVersion === config.skillVersion,
          'manifest skill version differs from the published skill file'
        );
        if (
          config.deploymentSha !== null &&
          state.manifest.deploymentSha !== config.deploymentSha
        ) {
          throw new Error('manifest deployment SHA differs from configuration');
        }
        if (
          config.schemaMigrations !== null &&
          state.manifest.schemaMigrations !== config.schemaMigrations
        ) {
          throw new Error('manifest migration count differs from configuration');
        }
        return {
          value: undefined,
          actual: `deployment=${state.manifest.deploymentSha ?? 'unrecorded'} schemaMigrations=${state.manifest.schemaMigrations ?? 'unrecorded'} skill=${state.manifest.skillVersion}`,
          details: {
            deploymentSha: state.manifest.deploymentSha,
            schemaMigrations: state.manifest.schemaMigrations,
            skillVersion: state.manifest.skillVersion,
          },
        };
      }
    );

    await runner.runCase(
      {
        id: 'verify.configurations',
        area: 'verify',
        title: 'Re-read configurations and historical revisions byte-for-byte from a fresh session',
        expected: 'every manifest configuration list entry and revision matches fresh reads',
      },
      async () => {
        let checked = 0;
        for (const [workspaceKey, workspace] of workspaceEntries) {
          const { actorKey, token } = tokenForWorkspace(workspaceKey);
          const client = makeClient(actorKey, token, workspace.scope);
          for (const configuration of workspace.configurations) {
            const mismatches = await compareConfigurationManifest(client, configuration);
            assertSmoke(
              mismatches.length === 0,
              `configuration mismatch in ${workspaceKey} ${configuration.label ?? configuration.id}: ${mismatches.slice(0, 5).join(', ')}`
            );
            checked += 1;
          }
        }
        assertSmoke(checked > 0, 'manifest contains no configurations to verify');
        return {
          value: undefined,
          actual: `fresh session matched ${checked} configurations and their revision history`,
          details: { configurations: checked },
        };
      }
    );

    await runner.runCase(
      {
        id: 'verify.tasks',
        area: 'verify',
        title: 'Re-read tasks, content, handoffs, messages, transitions and journal byte-for-byte',
        expected: 'every manifest task snapshot matches fresh reads without mutation',
      },
      async () => {
        let checked = 0;
        for (const [workspaceKey, workspace] of workspaceEntries) {
          const { actorKey, token } = tokenForWorkspace(workspaceKey);
          const client = makeClient(actorKey, token, workspace.scope);
          for (const task of workspace.tasks) {
            const mismatches = await compareTaskManifest(client, task);
            assertSmoke(
              mismatches.length === 0,
              `task mismatch in ${workspaceKey} ${task.label ?? task.id}: ${mismatches.slice(0, 5).join(', ')}`
            );
            checked += 1;
          }
        }
        assertSmoke(checked > 0, 'manifest contains no tasks to verify');
        return {
          value: undefined,
          actual: `fresh session matched ${checked} task snapshots including IDs, versions, waiting reasons and content`,
          details: { tasks: checked },
        };
      }
    );

    await runner.runCase(
      {
        id: 'verify.lists-isolation',
        area: 'verify',
        title: 'Verify list membership and denied task absence in every manifest workspace',
        expected: 'each workspace lists its manifest resources and none of the denied resources',
      },
      async () => {
        let checkedWorkspaces = 0;
        for (const [workspaceKey, workspace] of workspaceEntries) {
          const { actorKey, token } = tokenForWorkspace(workspaceKey);
          const client = makeClient(actorKey, token, workspace.scope);
          const taskIds = new Set<string>();
          let cursor: string | null = null;
          do {
            const tasksResponse: SmokeResponse<{
              tasks: Array<{ id: string }>;
              nextCursor: string | null;
            }> = await client.request<{
              tasks: Array<{ id: string }>;
              nextCursor: string | null;
            }>('/api/kfactory/tasks', {
              query: { limit: 100, ...(cursor ? { cursor } : {}) },
            });
            assertNoDispatchFields(tasksResponse.body, `${workspaceKey} task list`);
            for (const task of tasksResponse.body.tasks) taskIds.add(task.id);
            cursor = tasksResponse.body.nextCursor;
          } while (cursor !== null);
          for (const task of workspace.tasks) {
            assertSmoke(taskIds.has(task.id), `${workspaceKey} task list missed a manifest task`);
          }
          for (const deniedId of workspace.deniedTaskIds) {
            assertSmoke(!taskIds.has(deniedId), `${workspaceKey} task list exposed a denied task`);
          }
          const configResponse = await client.request<{
            configurations: Array<{ id: string }>;
          }>('/api/kfactory/configurations');
          assertNoDispatchFields(configResponse.body, `${workspaceKey} configuration list`);
          const configIds = new Set(configResponse.body.configurations.map(item => item.id));
          for (const configuration of workspace.configurations) {
            assertSmoke(
              configIds.has(configuration.id),
              `${workspaceKey} configuration list missed a manifest configuration`
            );
          }
          for (const deniedId of workspace.deniedConfigurationIds) {
            assertSmoke(
              !configIds.has(deniedId),
              `${workspaceKey} configuration list exposed a denied configuration`
            );
          }
          checkedWorkspaces += 1;
        }
        assertSmoke(checkedWorkspaces > 0, 'manifest contains no workspaces to verify');
        return {
          value: undefined,
          actual: `list membership and denied absence verified for ${checkedWorkspaces} workspaces`,
          details: { workspaces: checkedWorkspaces },
        };
      }
    );

    await runner.runCase(
      {
        id: 'verify.header-discipline',
        area: 'verify',
        title: 'Confirm fresh-session requests used explicit scoped headers',
        expected: 'organization requests sent the exact header; Personal requests omitted it',
      },
      async () => {
        let organizationRequests = 0;
        let personalRequests = 0;
        for (const { client, kind } of freshClients) {
          const expectedOrganizationId =
            client.scope.kind === 'organization' ? client.scope.organizationId : null;
          for (const request of client.getRequests()) {
            if (kind === 'organization') {
              assertSmoke(
                request.scopeHeader === 'sent' &&
                  request.organizationIdSent === expectedOrganizationId,
                'fresh organization request omitted or mismatched the scope header'
              );
              organizationRequests += 1;
            } else {
              assertSmoke(
                request.scopeHeader === 'omitted' && request.organizationIdSent === null,
                'fresh Personal request sent an organization header'
              );
              personalRequests += 1;
            }
          }
        }
        assertSmoke(
          organizationRequests > 0 && personalRequests > 0,
          'fresh verification recorded no scoped requests'
        );
        return {
          value: undefined,
          actual: `verified ${organizationRequests} organization and ${personalRequests} Personal fresh requests`,
          details: {
            organizationRequests,
            personalRequests,
            total: organizationRequests + personalRequests,
          },
        };
      }
    );
    return;
  }

  if (options.operatorStep === 'membership-removed-b') {
    await runner.runCase(
      {
        id: 'verify.membership-removed-b',
        area: 'verify',
        title: 'Verify B lost X access while B Personal and A X remain intact',
        expected:
          'B X lists, reads and downloads are empty 404; B Personal and A X/A Personal match the manifest',
      },
      async () => {
        const xWorkspace = state.manifest.workspaces['a-x'];
        const aPersonalWorkspace = state.manifest.workspaces['a-personal'];
        const bPersonalWorkspace = state.manifest.workspaces['b-personal'];
        assertSmoke(
          xWorkspace !== undefined &&
            aPersonalWorkspace !== undefined &&
            bPersonalWorkspace !== undefined,
          'manifest lacks X, A Personal or B Personal workspaces'
        );
        const tokenA = requireActorToken(config, 'a').token;
        const tokenB = requireActorToken(config, 'b').token;
        const aX = makeClient('a', tokenA, xScope);
        const aPersonal = makeClient('a', tokenA, personalScope);
        const bX = makeClient('b', tokenB, xScope);
        const bPersonal = makeClient('b', tokenB, personalScope);

        await expectEmptyDenied(
          bX.request<string>('/api/kfactory/tasks', {
            expectedStatus: 404,
            responseType: 'text',
          })
        );
        await expectEmptyDenied(
          bX.request<string>('/api/kfactory/configurations', {
            expectedStatus: 404,
            responseType: 'text',
          })
        );
        for (const task of xWorkspace.tasks) {
          await expectEmptyDenied(
            bX.request<string>(`/api/kfactory/tasks/${task.id}`, {
              expectedStatus: 404,
              responseType: 'text',
            })
          );
          await expectEmptyDenied(
            bX.request<string>(`/api/kfactory/tasks/${task.id}/journal`, {
              expectedStatus: 404,
              responseType: 'text',
            })
          );
        }
        const xDocument = xWorkspace.tasks
          .flatMap(task => task.documents.map(document => ({ taskId: task.id, document })))
          .at(0);
        assertSmoke(xDocument !== undefined, 'X manifest lacks a document download target');
        await expectEmptyDenied(
          bX.request<string>(
            `/api/kfactory/tasks/${xDocument.taskId}/documents/${xDocument.document.id}/revisions/${xDocument.document.current.revisionId}/download`,
            { expectedStatus: 404, responseType: 'text' }
          )
        );

        assertSmoke(bPersonalWorkspace.tasks.length > 0, 'manifest lacks B Personal tasks');
        for (const task of bPersonalWorkspace.tasks) {
          const mismatches = await compareTaskManifest(bPersonal, task);
          assertSmoke(
            mismatches.length === 0,
            `B Personal task changed after membership removal: ${mismatches.slice(0, 5).join(', ')}`
          );
        }
        for (const configuration of bPersonalWorkspace.configurations) {
          const mismatches = await compareConfigurationManifest(bPersonal, configuration);
          assertSmoke(
            mismatches.length === 0,
            `B Personal configuration changed after membership removal: ${mismatches.slice(0, 5).join(', ')}`
          );
        }
        for (const task of xWorkspace.tasks) {
          const mismatches = await compareTaskManifest(aX, task);
          assertSmoke(
            mismatches.length === 0,
            `A X task changed after B membership removal: ${mismatches.slice(0, 5).join(', ')}`
          );
        }
        for (const configuration of xWorkspace.configurations) {
          const mismatches = await compareConfigurationManifest(aX, configuration);
          assertSmoke(
            mismatches.length === 0,
            `A X configuration changed after B membership removal: ${mismatches.slice(0, 5).join(', ')}`
          );
        }
        for (const task of aPersonalWorkspace.tasks) {
          const mismatches = await compareTaskManifest(aPersonal, task);
          assertSmoke(
            mismatches.length === 0,
            `A Personal task changed after membership removal: ${mismatches.slice(0, 5).join(', ')}`
          );
        }
        for (const configuration of aPersonalWorkspace.configurations) {
          const mismatches = await compareConfigurationManifest(aPersonal, configuration);
          assertSmoke(
            mismatches.length === 0,
            `A Personal configuration changed after membership removal: ${mismatches.slice(0, 5).join(', ')}`
          );
        }
        return {
          value: undefined,
          actual:
            'B X access denied; B Personal and A X/A Personal match the manifest byte-for-byte',
          details: {
            deniedXTasks: xWorkspace.tasks.length,
            preservedBPersonalTasks: bPersonalWorkspace.tasks.length,
            preservedAXTasks: xWorkspace.tasks.length,
          },
        };
      }
    );
    return;
  }

  await runner.runCase(
    {
      id: 'verify.revoked-a-old-session',
      area: 'verify',
      title: 'Verify A old device sessions are denied after KFactory grant revocation',
      expected:
        'A lists, reads, journals, messages, downloads and writes are empty 404; B X remains intact',
    },
    async () => {
      const aPersonalWorkspace = state.manifest.workspaces['a-personal'];
      const xWorkspace = state.manifest.workspaces['a-x'];
      const yWorkspace = state.manifest.workspaces['a-y'];
      assertSmoke(
        aPersonalWorkspace !== undefined && xWorkspace !== undefined && yWorkspace !== undefined,
        'manifest lacks A Personal, X or Y workspaces'
      );
      const tokenA = requireActorToken(config, 'a').token;
      const tokenB = requireActorToken(config, 'b').token;
      const aPersonal = makeClient('a', tokenA, personalScope);
      const aX = makeClient('a', tokenA, xScope);
      const aY = makeClient('a', tokenA, yScope);

      for (const client of [aPersonal, aX, aY]) {
        await expectEmptyDenied(
          client.request<string>('/api/kfactory/tasks', {
            expectedStatus: 404,
            responseType: 'text',
          })
        );
        await expectEmptyDenied(
          client.request<string>('/api/kfactory/configurations', {
            expectedStatus: 404,
            responseType: 'text',
          })
        );
      }
      const denyTaskReads = async (client: SmokeClient, tasks: SmokeWorkspaceManifest['tasks']) => {
        for (const task of tasks) {
          await expectEmptyDenied(
            client.request<string>(`/api/kfactory/tasks/${task.id}`, {
              expectedStatus: 404,
              responseType: 'text',
            })
          );
          await expectEmptyDenied(
            client.request<string>(`/api/kfactory/tasks/${task.id}/journal`, {
              expectedStatus: 404,
              responseType: 'text',
            })
          );
          await expectEmptyDenied(
            client.request<string>(`/api/kfactory/tasks/${task.id}/messages`, {
              expectedStatus: 404,
              responseType: 'text',
            })
          );
          await expectEmptyDenied(
            client.request<string>(`/api/kfactory/tasks/${task.id}`, {
              method: 'PATCH',
              idempotencyKey: `revoked-write-${crypto.randomUUID()}`,
              body: { expectedVersion: 1, prompt: 'revoked write' },
              expectedStatus: 404,
              responseType: 'text',
            })
          );
        }
      };
      await denyTaskReads(aPersonal, aPersonalWorkspace.tasks);
      await denyTaskReads(aX, xWorkspace.tasks);
      await denyTaskReads(aY, yWorkspace.tasks);
      const personalDocument = aPersonalWorkspace.tasks
        .flatMap(task => task.documents.map(document => ({ taskId: task.id, document })))
        .at(0);
      assertSmoke(personalDocument !== undefined, 'A Personal manifest lacks a document');
      await expectEmptyDenied(
        aPersonal.request<string>(
          `/api/kfactory/tasks/${personalDocument.taskId}/documents/${personalDocument.document.id}/revisions/${personalDocument.document.current.revisionId}/download`,
          { expectedStatus: 404, responseType: 'text' }
        )
      );
      const xDocument = xWorkspace.tasks
        .flatMap(task => task.documents.map(document => ({ taskId: task.id, document })))
        .at(0);
      assertSmoke(xDocument !== undefined, 'X manifest lacks a document');
      await expectEmptyDenied(
        aX.request<string>(
          `/api/kfactory/tasks/${xDocument.taskId}/documents/${xDocument.document.id}/revisions/${xDocument.document.current.revisionId}/download`,
          { expectedStatus: 404, responseType: 'text' }
        )
      );

      const bX = makeClient('b', tokenB, xScope);
      for (const task of xWorkspace.tasks) {
        const mismatches = await compareTaskManifest(bX, task);
        assertSmoke(
          mismatches.length === 0,
          `B X task changed after A revocation: ${mismatches.slice(0, 5).join(', ')}`
        );
      }
      for (const configuration of xWorkspace.configurations) {
        const mismatches = await compareConfigurationManifest(bX, configuration);
        assertSmoke(
          mismatches.length === 0,
          `B X configuration changed after A revocation: ${mismatches.slice(0, 5).join(', ')}`
        );
      }
      return {
        value: undefined,
        actual:
          'A old sessions denied on Personal/X/Y lists, reads, journals, messages, downloads and writes; B X intact',
        details: {
          deniedPersonalTasks: aPersonalWorkspace.tasks.length,
          deniedXTasks: xWorkspace.tasks.length,
          preservedXTasks: xWorkspace.tasks.length,
        },
      };
    }
  );

  const freshTokenA = options.freshTokenA ?? config.freshActorTokenA;
  if (!freshTokenA) {
    runner.recordBlocked(
      {
        id: 'verify.revoked-a-fresh-session',
        area: 'verify',
        title: 'Verify a fresh A device session is denied after revocation',
        expected: 'fresh A Personal/X lists, reads and downloads are empty 404',
      },
      'KFACTORY_M0_TOKEN_A_FRESH was not provided'
    );
    return;
  }
  await runner.runCase(
    {
      id: 'verify.revoked-a-fresh-session',
      area: 'verify',
      title: 'Verify a fresh A device session is denied after revocation',
      expected: 'fresh A Personal/X lists, reads and downloads are empty 404',
    },
    async () => {
      const aPersonalWorkspace = state.manifest.workspaces['a-personal'];
      const xWorkspace = state.manifest.workspaces['a-x'];
      assertSmoke(
        aPersonalWorkspace !== undefined && xWorkspace !== undefined,
        'manifest lacks A Personal or X workspaces'
      );
      const freshPersonal = makeClient('a', freshTokenA, personalScope);
      const freshX = makeClient('a', freshTokenA, xScope);
      for (const client of [freshPersonal, freshX]) {
        await expectEmptyDenied(
          client.request<string>('/api/kfactory/tasks', {
            expectedStatus: 404,
            responseType: 'text',
          })
        );
        await expectEmptyDenied(
          client.request<string>('/api/kfactory/configurations', {
            expectedStatus: 404,
            responseType: 'text',
          })
        );
      }
      for (const task of aPersonalWorkspace.tasks) {
        await expectEmptyDenied(
          freshPersonal.request<string>(`/api/kfactory/tasks/${task.id}`, {
            expectedStatus: 404,
            responseType: 'text',
          })
        );
      }
      for (const task of xWorkspace.tasks) {
        await expectEmptyDenied(
          freshX.request<string>(`/api/kfactory/tasks/${task.id}`, {
            expectedStatus: 404,
            responseType: 'text',
          })
        );
      }
      const personalDocument = aPersonalWorkspace.tasks
        .flatMap(task => task.documents.map(document => ({ taskId: task.id, document })))
        .at(0);
      assertSmoke(personalDocument !== undefined, 'A Personal manifest lacks a document');
      await expectEmptyDenied(
        freshPersonal.request<string>(
          `/api/kfactory/tasks/${personalDocument.taskId}/documents/${personalDocument.document.id}/revisions/${personalDocument.document.current.revisionId}/download`,
          { expectedStatus: 404, responseType: 'text' }
        )
      );
      const xDocument = xWorkspace.tasks
        .flatMap(task => task.documents.map(document => ({ taskId: task.id, document })))
        .at(0);
      assertSmoke(xDocument !== undefined, 'X manifest lacks a document');
      await expectEmptyDenied(
        freshX.request<string>(
          `/api/kfactory/tasks/${xDocument.taskId}/documents/${xDocument.document.id}/revisions/${xDocument.document.current.revisionId}/download`,
          { expectedStatus: 404, responseType: 'text' }
        )
      );
      return {
        value: undefined,
        actual: 'fresh A device session denied on Personal/X lists, reads and downloads',
        details: { freshSessionDenied: true },
      };
    }
  );
}
