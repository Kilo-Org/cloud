import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseEnv } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli } from '../cli';
import { computeReconcilePlan, ProtectedVarConflictError } from '../diff';
import { loadManifest } from '../load';
import { reconcileRemoteTargets, selectRemoteTargets, selectWorkerTargets } from '../reconcile';
import {
  isRemoteTargetDefinition,
  isRemoteTargetKind,
  REMOTE_TARGET_KINDS,
  TargetDefinitionSchema,
} from '../schema';
import { BEGIN_CATALOG_MARKER, END_CATALOG_MARKER, spliceEnvironmentCatalog } from './docs';
import { applyEasPlan, readEasPlainVars, type EasTargetScope } from './eas';
import { applyGithubPlan, readGithubVariables } from './github';
import { RemoteApiError } from './http';
import { formatDotenvValue, renderLocalDotenv } from './local-dev';
import { applyVercelPlan, readVercelProductionPlainVars } from './vercel';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** Mirrors dev/local/env-sync/parse.ts `stripEnvQuotes` for true consumer round-trip verification. */
function parseDevLocalDotenvLine(line: string): [string, string] {
  const eq = line.indexOf('=');
  const key = line.slice(0, eq).trim();
  const raw = line.slice(eq + 1).trim();
  if (raw.startsWith('"') && raw.endsWith('"')) {
    return [
      key,
      raw.slice(1, -1).replace(/\\(["\\n])/g, (_m, ch: string) => (ch === 'n' ? '\n' : ch)),
    ];
  }
  if (raw.startsWith("'") && raw.endsWith("'")) {
    return [key, raw.slice(1, -1)];
  }
  return [key, raw.startsWith('#') ? '' : raw.replace(/\s+#.*$/, '').trim()];
}

describe('GitHub adapter & HTTP retry policy', () => {
  it('follows Link pagination with per_page=30, retries 403 rate limits, stops if Retry-After exceeds budget, validates before deleting, and handles quota replacement', async () => {
    const calls: Array<{ url: string; method: string }> = [];
    let rateLimitedOnce = false;

    const fakeFetch = async (url: string, init?: RequestInit): Promise<Response> => {
      calls.push({ url, method: init?.method ?? 'GET' });
      const parsed = new URL(url);
      const page = parsed.searchParams.get('page');

      if (page === '1' && !rateLimitedOnce) {
        rateLimitedOnce = true;
        return new Response('secondary rate limit', {
          status: 403,
          headers: { 'retry-after': '0' },
        });
      }
      if (page === '1') {
        expect(parsed.searchParams.get('per_page')).toBe('30');
        return new Response(
          JSON.stringify({
            total_count: 3,
            variables: [
              { name: 'V1', value: '1' },
              { name: 'V2', value: '2' },
            ],
          }),
          {
            status: 200,
            headers: {
              'content-type': 'application/json',
              link: `<https://api.github.com/repos/Kilo-Org/cloud/actions/variables?per_page=30&page=2>; rel="next"`,
            },
          }
        );
      }
      if (page === '2') {
        return Response.json({
          total_count: 3,
          variables: [{ name: 'V3', value: '3' }],
        });
      }
      return new Response(null, { status: 204 });
    };

    const scope = { kind: 'github-repo' as const, repository: 'Kilo-Org/cloud' };
    const vars = await readGithubVariables(scope, {
      token: 'ghs_test',
      retry: { fetch: fakeFetch, sleep: async () => undefined },
    });
    expect([...vars.keys()].sort()).toEqual(['V1', 'V2', 'V3']);
    // Assert every GitHub request targeted /actions/variables and NEVER /secrets.
    expect(calls.length).toBeGreaterThan(0);
    expect(
      calls.every(c => c.url.includes('/actions/variables') && !c.url.includes('/secrets'))
    ).toBe(true);

    // Long Retry-After (> maxRetryAfterMs) must NOT retry early — must throw retryable error with retryAfterMs.
    let longWaitCalls = 0;
    await expect(
      readGithubVariables(scope, {
        token: 'ghs_test',
        retry: {
          maxRetryAfterMs: 1000,
          fetch: async () => {
            longWaitCalls++;
            return new Response('wait', { status: 429, headers: { 'retry-after': '120' } });
          },
          sleep: async () => {
            throw new Error('should not sleep when Retry-After exceeds budget');
          },
        },
      })
    ).rejects.toThrow(RemoteApiError);
    expect(longWaitCalls).toBe(1);

    // Transient 503 with positive x-ratelimit-remaining must still retry normally (ignore reset timestamp).
    let transient503Count = 0;
    const retriedVars = await readGithubVariables(scope, {
      token: 'ghs_test',
      retry: {
        maxRetryAfterMs: 1000,
        fetch: async () => {
          transient503Count++;
          if (transient503Count === 1) {
            return new Response('unavailable', {
              status: 503,
              headers: {
                'x-ratelimit-remaining': '4999',
                'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 3600),
              },
            });
          }
          return Response.json({ total_count: 1, variables: [{ name: 'OK', value: '1' }] });
        },
        sleep: async () => undefined,
      },
    });
    expect(transient503Count).toBe(2);
    expect(retriedVars.get('OK')).toBe('1');

    // Exceeding GitHub environment 100-variable quota must throw BEFORE executing any delete.
    let quotaDeleteCalled = false;
    const envScope = {
      kind: 'github-env' as const,
      repository: 'Kilo-Org/cloud',
      environment: 'production',
    };
    const overQuotaDesired = new Map<string, string>(
      Array.from({ length: 101 }, (_, i) => [`K_${String(i)}`, 'v'])
    );
    const overQuotaPlan = computeReconcilePlan({
      targetId: 'github:env:production',
      desired: overQuotaDesired,
      current: new Map([['OLD', 'x']]),
    });
    await expect(
      applyGithubPlan(envScope, overQuotaPlan, {
        token: 'ghs_test',
        retry: {
          fetch: async () => {
            quotaDeleteCalled = true;
            return new Response(null, { status: 204 });
          },
        },
      })
    ).rejects.toThrow(/100-variable quota/);
    expect(quotaDeleteCalled).toBe(false);

    // Invalid create name (GITHUB_*) must throw BEFORE executing any planned delete.
    let deleteExecuted = false;
    const badPlan = computeReconcilePlan({
      targetId: 'github:repo',
      desired: new Map([['GITHUB_BAD', 'val']]),
      current: new Map([['KEEP_ME', 'old']]),
    });
    await expect(
      applyGithubPlan(scope, badPlan, {
        token: 'ghs_test',
        retry: {
          fetch: async () => {
            deleteExecuted = true;
            return new Response(null, { status: 204 });
          },
        },
      })
    ).rejects.toThrow(/GITHUB_/);
    expect(deleteExecuted).toBe(false);

    // Quota-enforcing stand-in (max 2 variables): valid replacement deletes before creating.
    const liveStore = new Map<string, string>([
      ['UPD_VAR', 'v1'],
      ['DEL_VAR', 'old'],
    ]);
    const mutationLog: string[] = [];
    const quotaFetch = async (url: string, init?: RequestInit): Promise<Response> => {
      const method = init?.method ?? 'GET';
      const parsed = new URL(url);
      mutationLog.push(`${method} ${parsed.pathname}`);
      expect(init?.redirect).toBe('manual');
      const rawBody = typeof init?.body === 'string' ? init.body : '{}';
      if (method === 'PATCH') {
        const name = parsed.pathname.split('/').pop() ?? '';
        const body = JSON.parse(rawBody) as { value: string };
        liveStore.set(name, body.value);
        return new Response(null, { status: 204 });
      }
      if (method === 'DELETE') {
        const name = parsed.pathname.split('/').pop() ?? '';
        liveStore.delete(name);
        return new Response(null, { status: 204 });
      }
      if (method === 'POST') {
        if (liveStore.size >= 2) {
          return new Response('variable quota exceeded', { status: 422 });
        }
        const body = JSON.parse(rawBody) as { name: string; value: string };
        liveStore.set(body.name, body.value);
        return new Response(null, { status: 201 });
      }
      return new Response(null, { status: 404 });
    };

    const plan = computeReconcilePlan({
      targetId: 'github:repo',
      desired: new Map([
        ['UPD_VAR', 'v2'],
        ['NEW_VAR', 'fresh'],
      ]),
      current: new Map(liveStore),
    });
    await applyGithubPlan(scope, plan, {
      token: 'ghs_test',
      retry: { fetch: quotaFetch, sleep: async () => undefined },
    });
    expect(liveStore).toEqual(
      new Map([
        ['UPD_VAR', 'v2'],
        ['NEW_VAR', 'fresh'],
      ])
    );
    expect(mutationLog).toEqual([
      'PATCH /repos/Kilo-Org/cloud/actions/variables/UPD_VAR',
      'DELETE /repos/Kilo-Org/cloud/actions/variables/DEL_VAR',
      'POST /repos/Kilo-Org/cloud/actions/variables',
    ]);
  });

  it('reports a failed POST create as not retryable without retrying ambiguous 500', async () => {
    const scope = { kind: 'github-repo' as const, repository: 'Kilo-Org/cloud' };
    const plan = computeReconcilePlan({
      targetId: 'github:repo',
      desired: new Map([['NEW_VAR', 'fresh']]),
      current: new Map(),
    });
    let postCalls = 0;
    const error = await applyGithubPlan(scope, plan, {
      token: '',
      retry: {
        fetch: async () => {
          postCalls++;
          return new Response('server error', { status: 500 });
        },
      },
    }).catch((err: unknown) => err);
    expect(postCalls).toBe(1);
    expect(error).toBeInstanceOf(RemoteApiError);
    expect(error).toMatchObject({ status: 500, retryable: false });
  });
});

describe('Vercel adapter', () => {
  it('treats encrypted, multi-target, and custom-env records as protected, and fails on partial-failure 201 create response', async () => {
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    let returnPartialFailure = false;

    const fakeFetch = async (url: string, init?: RequestInit): Promise<Response> => {
      expect(init?.redirect).toBe('manual');
      const parsedUrl = new URL(url);
      calls.push({
        method: init?.method ?? 'GET',
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      });

      if ((init?.method ?? 'GET') === 'GET') {
        return Response.json({
          envs: [
            {
              id: 'env_secret',
              key: 'ADMIN_ALLOWED_NETWORKS',
              type: 'encrypted',
              target: ['production'],
            },
            {
              id: 'env_shared_preview',
              key: 'SHARED_WITH_PREVIEW',
              value: 'shared',
              type: 'plain',
              target: ['production', 'preview'],
            },
            {
              id: 'env_custom',
              key: 'SHARED_WITH_CUSTOM',
              value: 'custom',
              type: 'plain',
              target: ['production'],
              customEnvironmentIds: ['env_staging_1'],
            },
            {
              id: 'env_exclusive',
              key: 'PROD_ONLY',
              value: 'old',
              type: 'plain',
              target: ['production'],
            },
            {
              id: 'env_delete_me',
              key: 'DELETE_ME',
              value: 'stale',
              type: 'plain',
              target: ['production'],
            },
          ],
        });
      }
      if ((init?.method ?? 'GET') === 'POST' && returnPartialFailure) {
        return Response.json(
          { failed: [{ error: { code: 'ENV_ALREADY_EXISTS' } }] },
          { status: 201 }
        );
      }
      return Response.json({ created: { id: 'env_new' } }, { status: 201 });
    };

    const scope = { projectId: 'prj_123', projectName: 'kilocode-app', teamId: 'team_abc' };
    const read = await readVercelProductionPlainVars(scope, {
      token: 'v_tok',
      retry: { fetch: fakeFetch, sleep: async () => undefined },
    });

    expect(read.skippedProtected.sort()).toEqual([
      'ADMIN_ALLOWED_NETWORKS',
      'SHARED_WITH_CUSTOM',
      'SHARED_WITH_PREVIEW',
    ]);
    expect([...read.current.keys()].sort()).toEqual(['DELETE_ME', 'PROD_ONLY']);

    // Any desired key overlapping protected (encrypted OR shared) must raise ProtectedVarConflictError before any write.
    const conflictPlan = computeReconcilePlan({
      targetId: 'vercel:app',
      desired: new Map([
        ['SHARED_WITH_PREVIEW', 'attempt'],
        ['PROD_ONLY', 'new'],
      ]),
      current: read.current,
      skippedSecrets: read.skippedProtected,
    });
    calls.length = 0;
    await expect(
      applyVercelPlan(scope, conflictPlan, read.records, {
        token: 'v_tok',
        retry: { fetch: fakeFetch, sleep: async () => undefined },
      })
    ).rejects.toThrow(ProtectedVarConflictError);
    expect(calls).toHaveLength(0);

    // 201 create response containing `failed` array must throw instead of reporting success.
    returnPartialFailure = true;
    const createPlan = computeReconcilePlan({
      targetId: 'vercel:app',
      desired: new Map([
        ['PROD_ONLY', 'old'],
        ['NEW_KEY', 'val'],
      ]),
      current: read.current,
      skippedSecrets: read.skippedProtected,
    });
    await expect(
      applyVercelPlan(scope, createPlan, read.records, {
        token: 'v_tok',
        retry: { fetch: fakeFetch, sleep: async () => undefined },
      })
    ).rejects.toThrow(/partial failure/);

    // Successful value-only PATCH + ID-bound DELETE must re-verify eligibility before each write.
    returnPartialFailure = false;
    const mutatePlan = computeReconcilePlan({
      targetId: 'vercel:app',
      desired: new Map([['PROD_ONLY', 'updated-val']]),
      current: read.current,
      skippedSecrets: read.skippedProtected,
    });
    calls.length = 0;
    await applyVercelPlan(scope, mutatePlan, read.records, {
      token: 'v_tok',
      retry: { fetch: fakeFetch, sleep: async () => undefined },
    });
    expect(calls).toEqual([
      {
        method: 'GET',
        path: '/v9/projects/prj_123/env?teamId=team_abc',
        body: undefined,
      },
      {
        method: 'PATCH',
        path: '/v9/projects/prj_123/env/env_exclusive?teamId=team_abc',
        body: { value: 'updated-val' },
      },
      {
        method: 'GET',
        path: '/v9/projects/prj_123/env?teamId=team_abc',
        body: undefined,
      },
      {
        method: 'DELETE',
        path: '/v9/projects/prj_123/env/env_delete_me?teamId=team_abc',
        body: undefined,
      },
    ]);

    // If a plain record is reclassified as encrypted before mutation, pre-mutation re-check MUST abort before PATCH/DELETE.
    const reclassifiedCalls: string[] = [];
    await expect(
      applyVercelPlan(scope, mutatePlan, read.records, {
        token: 'v_tok',
        retry: {
          fetch: async (_url, init) => {
            reclassifiedCalls.push(init?.method ?? 'GET');
            return Response.json({
              envs: [
                {
                  id: 'env_exclusive',
                  key: 'PROD_ONLY',
                  type: 'encrypted',
                  target: ['production'],
                },
              ],
            });
          },
          sleep: async () => undefined,
        },
      })
    ).rejects.toThrow(/no longer an eligible/);
    expect(reclassifiedCalls).toEqual(['GET']);
  });

  it('issues one GET per non-empty mutation phase for multi-key batches and aborts the phase before any write if one record is ineligible', async () => {
    const scope = { projectId: 'prj_batch', projectName: 'kilocode-app' };
    const makeEnvs = () => [
      { id: 'env_a', key: 'API_A', value: 'old-a', type: 'plain', target: ['production'] },
      { id: 'env_b', key: 'API_B', value: 'old-b', type: 'plain', target: ['production'] },
      { id: 'env_c', key: 'OLD_A', value: 'x', type: 'plain', target: ['production'] },
      { id: 'env_d', key: 'OLD_B', value: 'y', type: 'plain', target: ['production'] },
    ];
    let liveEnvs = makeEnvs();
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    const fakeFetch = async (url: string, init?: RequestInit): Promise<Response> => {
      const method = init?.method ?? 'GET';
      calls.push({
        method,
        path: new URL(url).pathname,
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      });
      if (method === 'GET') return Response.json({ envs: liveEnvs });
      return Response.json({});
    };
    const deps = { token: 'v_tok', retry: { fetch: fakeFetch, sleep: async () => undefined } };
    const read = await readVercelProductionPlainVars(scope, deps);
    calls.length = 0;

    const plan = computeReconcilePlan({
      targetId: 'vercel:batch',
      desired: new Map([
        ['API_A', 'new-a'],
        ['API_B', 'new-b'],
      ]),
      current: read.current,
      skippedSecrets: read.skippedProtected,
    });
    expect(plan.updates.map(op => op.key).sort()).toEqual(['API_A', 'API_B']);
    expect(plan.deletes.map(op => op.key).sort()).toEqual(['OLD_A', 'OLD_B']);

    await applyVercelPlan(scope, plan, read.records, deps);
    expect(calls.filter(call => call.method === 'GET')).toHaveLength(2);
    expect(calls.filter(call => call.method === 'PATCH')).toHaveLength(2);
    expect(calls.filter(call => call.method === 'DELETE')).toHaveLength(2);
    expect(calls[0]?.method).toBe('GET');
    expect(calls.slice(1, 3).every(call => call.method === 'PATCH')).toBe(true);
    expect(calls[3]?.method).toBe('GET');
    expect(calls.slice(4, 6).every(call => call.method === 'DELETE')).toBe(true);

    // Make the second update ineligible; no PATCH from that phase may run.
    liveEnvs = makeEnvs();
    liveEnvs[1] = { ...liveEnvs[1]!, type: 'encrypted' };
    calls.length = 0;
    await expect(applyVercelPlan(scope, plan, read.records, deps)).rejects.toThrow(
      /no longer an eligible/
    );
    expect(calls.filter(call => call.method === 'GET')).toHaveLength(1);
    expect(calls.filter(call => call.method === 'PATCH')).toHaveLength(0);
  });
});

describe('EAS GraphQL adapter', () => {
  it('preserves protected project records and rechecks IDs before production updates and deletes', async () => {
    const requests: Array<{ query: string; variables: Record<string, unknown> }> = [];

    const fakeFetch = async (_url: string, init?: RequestInit): Promise<Response> => {
      const payload = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as {
        query: string;
        variables: Record<string, unknown>;
      };
      requests.push(payload);

      if (payload.query.includes('EnvironmentVariablesByAppId')) {
        expect(payload.variables.shared).toBe(false);
        return Response.json({
          data: {
            app: {
              byId: {
                id: '2cf05e39-90b5-48a5-a8a5-e0b3423cf3f4',
                environmentVariables: [
                  {
                    id: 'ev_1',
                    name: 'API_BASE_URL',
                    value: 'https://app.kilo.ai',
                    environments: ['production'],
                    scope: 'PROJECT',
                    visibility: 'PUBLIC',
                    type: 'STRING',
                  },
                  {
                    id: 'ev_2',
                    name: 'SENTRY_AUTH_TOKEN',
                    value: null,
                    environments: ['production'],
                    scope: 'PROJECT',
                    visibility: 'SECRET',
                    type: 'STRING',
                  },
                  {
                    id: 'ev_null_vis',
                    name: 'NULL_VISIBILITY_VAR',
                    value: null,
                    environments: ['production'],
                    scope: 'PROJECT',
                    visibility: null,
                    type: 'STRING',
                  },
                  {
                    id: 'ev_3',
                    name: 'SHARED_PREVIEW_VAR',
                    value: 'shared',
                    environments: ['production', 'preview'],
                    scope: 'PROJECT',
                    visibility: 'PUBLIC',
                    type: 'STRING',
                  },
                  {
                    id: 'ev_4',
                    name: 'STALE_VAR',
                    value: '  padded value  ',
                    environments: ['production'],
                    scope: 'PROJECT',
                    visibility: 'PUBLIC',
                    type: 'STRING',
                  },
                ],
              },
            },
          },
        });
      }
      if (payload.query.includes('CreateEnvironmentVariableForApp')) {
        const input = payload.variables.input as { name: string };
        return Response.json({
          data: {
            environmentVariable: {
              createEnvironmentVariableForApp: {
                id: 'ev_new',
                name: input.name,
                visibility: 'PUBLIC',
                type: 'STRING',
                scope: 'PROJECT',
                environments: ['production'],
              },
            },
          },
        });
      }
      if (payload.query.includes('UpdateEnvironmentVariable')) {
        const input = payload.variables.input as { id: string };
        return Response.json({
          data: {
            environmentVariable: {
              updateEnvironmentVariable: {
                id: input.id,
                name: 'API_BASE_URL',
                visibility: 'PUBLIC',
                type: 'STRING',
                scope: 'PROJECT',
                environments: ['production'],
              },
            },
          },
        });
      }
      if (payload.query.includes('DeleteEnvironmentVariable')) {
        return Response.json({
          data: {
            environmentVariable: {
              deleteEnvironmentVariable: { id: String(payload.variables.id) },
            },
          },
        });
      }
      return Response.json({ data: null });
    };

    const scope: EasTargetScope = {
      projectId: '2cf05e39-90b5-48a5-a8a5-e0b3423cf3f4',
      scope: 'project',
      environments: ['production'],
    };
    const read = await readEasPlainVars(scope, {
      expoToken: 'expo_tok',
      retry: { fetch: fakeFetch, sleep: async () => undefined },
    });

    // Preserves exact leading/trailing spaces and treats null visibility as protected.
    expect(read.current.get('STALE_VAR')).toBe('  padded value  ');
    expect(read.skippedProtected.sort()).toEqual([
      'NULL_VISIBILITY_VAR',
      'SENTRY_AUTH_TOKEN',
      'SHARED_PREVIEW_VAR',
    ]);
    expect(read.current.has('SHARED_PREVIEW_VAR')).toBe(false);

    const plan = computeReconcilePlan({
      targetId: 'eas:mobile',
      desired: new Map([
        ['API_BASE_URL', 'https://api.kilo.ai'],
        ['NEW_VAR', 'hello\nmultiline'],
      ]),
      current: read.current,
      skippedSecrets: read.skippedProtected,
    });

    // Unattended apply without allowDelete MUST refuse EAS pruning before sending ANY mutation.
    requests.length = 0;
    await expect(
      applyEasPlan(scope, plan, read, {
        expoToken: 'expo_tok',
        retry: { fetch: fakeFetch, sleep: async () => undefined },
      })
    ).rejects.toThrow(/Refusing automatic EAS pruning/);
    expect(requests).toHaveLength(0);

    requests.length = 0;
    await applyEasPlan(scope, plan, read, {
      expoToken: 'expo_tok',
      allowDelete: true,
      retry: { fetch: fakeFetch, sleep: async () => undefined },
    });

    expect(requests).toHaveLength(5);
    expect(requests[0]?.query).toContain('CreateEnvironmentVariableForApp');
    // Pre-update live eligibility re-check runs immediately before UpdateEnvironmentVariable.
    expect(requests[1]?.query).toContain('EnvironmentVariablesByAppId');
    expect(requests[1]?.variables.filterNames).toEqual(['API_BASE_URL']);
    expect(requests[2]?.query).toContain('UpdateEnvironmentVariable');
    // Value-only update sends ONLY { id, value } so visibility/environments are never overwritten.
    expect(requests[2]?.variables).toEqual({
      input: {
        id: 'ev_1',
        value: 'https://api.kilo.ai',
      },
    });
    // Pre-delete live eligibility re-check runs immediately before DeleteEnvironmentVariable.
    expect(requests[3]?.query).toContain('EnvironmentVariablesByAppId');
    expect(requests[3]?.variables.filterNames).toEqual(['STALE_VAR']);
    expect(requests[4]?.query).toContain('DeleteEnvironmentVariable');
    expect(requests[4]?.variables).toEqual({ id: 'ev_4' });

    // If a record becomes SECRET or shared before delete, pre-delete re-check MUST abort before deleting.
    let deleteMutated = false;
    const deleteOnlyPlan = computeReconcilePlan({
      targetId: 'eas:mobile',
      desired: new Map([['API_BASE_URL', 'https://app.kilo.ai']]),
      current: read.current,
      skippedSecrets: read.skippedProtected,
    });
    await expect(
      applyEasPlan(scope, deleteOnlyPlan, read, {
        expoToken: 'expo_tok',
        allowDelete: true,
        retry: {
          fetch: async (_url, init) => {
            const p = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as {
              query: string;
            };
            if (p.query.includes('DeleteEnvironmentVariable')) deleteMutated = true;
            return Response.json({
              data: {
                app: {
                  byId: {
                    id: scope.projectId,
                    environmentVariables: [
                      {
                        id: 'ev_4',
                        name: 'STALE_VAR',
                        value: null,
                        environments: ['production'],
                        scope: 'PROJECT',
                        visibility: 'SECRET',
                        type: 'STRING',
                      },
                    ],
                  },
                },
              },
            });
          },
          sleep: async () => undefined,
        },
      })
    ).rejects.toThrow(/no longer an eligible/);
    expect(deleteMutated).toBe(false);

    // Missing mutation acknowledgment in GraphQL response must fail instead of returning success.
    await expect(
      applyEasPlan(scope, plan, read, {
        expoToken: 'expo_tok',
        allowDelete: true,
        retry: {
          fetch: async () => Response.json({ data: null }),
          sleep: async () => undefined,
        },
      })
    ).rejects.toThrow(/unverified mutation acknowledgment/);
  });

  it('batches pre-mutation revalidation to one filtered query per phase and aborts before writes on ineligible records or account mismatch', async () => {
    const projectId = '2cf05e39-90b5-48a5-a8a5-e0b3423cf3f4';
    const scope: EasTargetScope = {
      projectId,
      scope: 'project',
      environments: ['production'],
    };
    const vars = (recordScope = 'PROJECT') => [
      {
        id: 'ev_a',
        name: 'API_A',
        value: 'old-a',
        environments: ['production'],
        scope: recordScope,
        visibility: 'PUBLIC',
        type: 'STRING',
      },
      {
        id: 'ev_b',
        name: 'API_B',
        value: 'old-b',
        environments: ['production'],
        scope: recordScope,
        visibility: 'PUBLIC',
        type: 'STRING',
      },
      {
        id: 'ev_c',
        name: 'OLD_A',
        value: 'x',
        environments: ['production'],
        scope: recordScope,
        visibility: 'PUBLIC',
        type: 'STRING',
      },
      {
        id: 'ev_d',
        name: 'OLD_B',
        value: 'y',
        environments: ['production'],
        scope: recordScope,
        visibility: 'PUBLIC',
        type: 'STRING',
      },
    ];
    let liveVars = vars();
    let liveOwnerId = 'owner_1';
    const requests: Array<{ query: string; variables: Record<string, unknown> }> = [];
    const fakeFetch = async (_url: string, init?: RequestInit): Promise<Response> => {
      const payload = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as {
        query: string;
        variables: Record<string, unknown>;
      };
      requests.push(payload);
      if (payload.query.includes('EnvironmentVariablesByAppId')) {
        if (payload.variables.shared === true) {
          return Response.json({
            data: {
              app: {
                byId: {
                  id: projectId,
                  ownerAccount: {
                    id: liveOwnerId,
                    name: 'kilocode',
                    environmentVariables: liveVars,
                  },
                },
              },
            },
          });
        }
        return Response.json({
          data: { app: { byId: { id: projectId, environmentVariables: liveVars } } },
        });
      }
      if (payload.query.includes('UpdateEnvironmentVariable')) {
        const input = payload.variables.input as { id: string; value: string };
        const item = vars().find(v => v.id === input.id)!;
        return Response.json({
          data: {
            environmentVariable: {
              updateEnvironmentVariable: {
                id: item.id,
                name: item.name,
                visibility: 'PUBLIC',
                type: 'STRING',
                scope: 'PROJECT',
                environments: ['production'],
              },
            },
          },
        });
      }
      if (payload.query.includes('DeleteEnvironmentVariable')) {
        return Response.json({
          data: {
            environmentVariable: {
              deleteEnvironmentVariable: { id: String(payload.variables.id) },
            },
          },
        });
      }
      return Response.json({ data: null });
    };
    const deps = {
      expoToken: 'expo_tok',
      retry: { fetch: fakeFetch, sleep: async () => undefined },
    };
    const read = await readEasPlainVars(scope, deps);
    requests.length = 0;

    const plan = computeReconcilePlan({
      targetId: 'eas:batch',
      desired: new Map([
        ['API_A', 'new-a'],
        ['API_B', 'new-b'],
      ]),
      current: read.current,
      skippedSecrets: read.skippedProtected,
    });
    await applyEasPlan(scope, plan, read, { ...deps, allowDelete: true });

    const listRequests = requests.filter(r => r.query.includes('EnvironmentVariablesByAppId'));
    expect(listRequests).toHaveLength(2);
    expect(listRequests[0]?.variables.filterNames).toEqual(['API_A', 'API_B']);
    expect(listRequests[1]?.variables.filterNames).toEqual(['OLD_A', 'OLD_B']);
    expect(requests.filter(r => r.query.includes('UpdateEnvironmentVariable'))).toHaveLength(2);
    expect(requests.filter(r => r.query.includes('DeleteEnvironmentVariable'))).toHaveLength(2);
    expect(requests).toHaveLength(6);

    // Ineligible record in the update batch aborts before any update mutation runs.
    liveVars = vars();
    liveVars[1] = { ...liveVars[1]!, visibility: 'SECRET' };
    requests.length = 0;
    await expect(applyEasPlan(scope, plan, read, { ...deps, allowDelete: true })).rejects.toThrow(
      /no longer an eligible/
    );
    expect(requests.filter(r => r.query.includes('EnvironmentVariablesByAppId'))).toHaveLength(1);
    expect(requests.filter(r => r.query.includes('UpdateEnvironmentVariable'))).toHaveLength(0);
    expect(requests.filter(r => r.query.includes('DeleteEnvironmentVariable'))).toHaveLength(0);

    // Account mismatch in a shared batch also aborts before any mutation runs.
    liveVars = vars('SHARED');
    liveOwnerId = 'owner_1';
    const sharedScope: EasTargetScope = {
      projectId,
      scope: 'shared',
      accountName: 'kilocode',
      environments: ['production'],
    };
    const sharedRead = await readEasPlainVars(sharedScope, deps);
    const sharedPlan = computeReconcilePlan({
      targetId: 'eas:shared-batch',
      desired: new Map([
        ['API_A', 'new-a'],
        ['API_B', 'new-b'],
        ['OLD_A', 'x'],
        ['OLD_B', 'y'],
      ]),
      current: sharedRead.current,
      skippedSecrets: sharedRead.skippedProtected,
    });
    liveOwnerId = 'owner_2';
    requests.length = 0;
    await expect(applyEasPlan(sharedScope, sharedPlan, sharedRead, deps)).rejects.toThrow(
      /no longer an eligible/
    );
    expect(requests.filter(r => r.query.includes('EnvironmentVariablesByAppId'))).toHaveLength(1);
    const mutations = requests.filter(r => !r.query.includes('EnvironmentVariablesByAppId'));
    expect(mutations).toHaveLength(0);
  });

  it.each([
    {
      targetScope: 'project',
      otherScope: 'SHARED',
      liveScope: 'PROJECT',
      field: 'createEnvironmentVariableForApp',
    },
    {
      targetScope: 'shared',
      otherScope: 'PROJECT',
      liveScope: 'SHARED',
      field: 'createEnvironmentVariableForAccount',
    },
  ] as const)(
    'reconciles an exact multi-environment $targetScope target without touching other records',
    async ({ targetScope, otherScope, liveScope, field }) => {
      const projectId = '2cf05e39-90b5-48a5-a8a5-e0b3423cf3f4';
      const target: EasTargetScope = {
        projectId,
        scope: targetScope,
        accountName: targetScope === 'shared' ? 'kilocode' : undefined,
        environments: ['production', 'preview', 'development'],
      };
      const record = {
        name: 'SAME_NAME',
        value: 'old',
        id: 'existing-id',
        scope: liveScope,
        environments: ['PREVIEW', 'DEVELOPMENT', 'PRODUCTION'],
        visibility: 'PUBLIC',
        type: 'STRING',
      };
      const protectedKeys = ['SENSITIVE_VAR', 'SECRET_VAR', 'FILE_VAR'];
      const variables = [
        { ...record, id: 'wrong-scope', scope: otherScope },
        { ...record, id: 'wrong-environment', environments: ['staging'] },
        {
          ...record,
          id: 'other-protected',
          name: 'OTHER_SECRET',
          scope: otherScope,
          visibility: 'SECRET',
        },
        {
          ...record,
          id: 'other-env-protected',
          name: 'OTHER_SENSITIVE',
          environments: ['staging'],
          visibility: 'SENSITIVE',
        },
        { ...record, id: 'sensitive-id', name: 'SENSITIVE_VAR', visibility: 'SENSITIVE' },
        { ...record, id: 'secret-id', name: 'SECRET_VAR', visibility: 'SECRET', value: null },
        { ...record, id: 'file-id', name: 'FILE_VAR', type: 'FILE' },
        record,
      ];
      const writes: unknown[] = [];
      const deps = {
        expoToken: 'expo_tok',
        retry: {
          fetch: async (_url: string, init?: RequestInit) => {
            const { query, variables: args } = JSON.parse(
              typeof init?.body === 'string' ? init.body : ''
            );
            if (query.includes('EnvironmentVariablesByAppId')) {
              expect(args.appId).toBe(projectId);
              expect(args.shared).toBe(targetScope === 'shared');
              const found = args.filterNames
                ? variables.filter(item => args.filterNames.includes(item.name))
                : variables;
              return Response.json({
                data: {
                  app: {
                    byId: args.shared
                      ? {
                          id: projectId,
                          ownerAccount: {
                            id: 'account-id',
                            name: 'kilocode',
                            environmentVariables: found,
                          },
                        }
                      : { id: projectId, environmentVariables: found },
                  },
                },
              });
            }
            writes.push(args);
            if (query.includes(field)) {
              return Response.json({
                data: {
                  environmentVariable: {
                    [field]: { ...record, id: 'new-id', name: args.input.name },
                  },
                },
              });
            }
            if (query.includes('UpdateEnvironmentVariable')) {
              record.value = args.input.value;
              return Response.json({
                data: { environmentVariable: { updateEnvironmentVariable: record } },
              });
            }
            throw new Error('Unexpected mutation');
          },
        },
      };

      const read = await readEasPlainVars(target, deps);
      expect([...read.current]).toEqual([['SAME_NAME', 'old']]);
      expect(read.skippedProtected).toEqual(protectedKeys);
      const conflict = computeReconcilePlan({
        targetId: 'eas:test',
        desired: new Map(protectedKeys.map(key => [key, 'unsafe'])),
        current: read.current,
        skippedSecrets: read.skippedProtected,
      });
      await expect(applyEasPlan(target, conflict, read, deps)).rejects.toThrow(
        ProtectedVarConflictError
      );
      expect(writes).toEqual([]);

      const plan = computeReconcilePlan({
        targetId: 'eas:test',
        desired: new Map([
          ['SAME_NAME', 'new'],
          ['NEW_VAR', 'new value'],
        ]),
        current: read.current,
        skippedSecrets: read.skippedProtected,
      });
      await applyEasPlan(target, plan, read, deps);
      expect(writes).toEqual([
        {
          ...(targetScope === 'shared' ? { accountId: 'account-id' } : { appId: projectId }),
          input: {
            name: 'NEW_VAR',
            value: 'new value',
            environments: target.environments,
            type: 'STRING',
            visibility: 'PUBLIC',
          },
        },
        { input: { id: 'existing-id', value: 'new' } },
      ]);
      expect((await readEasPlainVars(target, deps)).current.get('SAME_NAME')).toBe('new');

      record.environments = ['PRODUCTION'];
      await expect(applyEasPlan(target, { ...plan, creates: [] }, read, deps)).rejects.toThrow(
        /no longer an eligible/
      );
      expect(writes).toHaveLength(2);
    }
  );

  it('preflights overlapping EAS bindings before writing and ignores disjoint bindings', async () => {
    const projectId = '2cf05e39-90b5-48a5-a8a5-e0b3423cf3f4';
    const target: EasTargetScope = {
      projectId,
      scope: 'project',
      environments: ['production', 'preview', 'development'],
    };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'env-config-eas-preflight-'));
    tempDirs.push(dir);
    const manifestPath = path.join(dir, 'env.yaml');
    fs.writeFileSync(
      manifestPath,
      `
targets:
  eas:mobile:
    kind: eas
    projectId: ${projectId}
  eas:mobile-all:
    kind: eas
    projectId: ${projectId}
    environments: [production, preview, development]
vars:
  BUILD_LABEL:
    description: Production build label.
    production: production
    targets: [eas:mobile]
  CI:
    description: CI mode for all builds.
    production: '1'
    targets: [eas:mobile-all]
  DISJOINT:
    description: Can coexist with a custom environment.
    production: '1'
    targets: [eas:mobile-all]
`
    );
    const writes: string[] = [];
    const liveRecord = { scope: 'PROJECT', visibility: 'PUBLIC', type: 'STRING', value: 'old' };
    const retry = {
      fetch: async (_url: string, init?: RequestInit) => {
        const { query } = JSON.parse(typeof init?.body === 'string' ? init.body : '');
        if (!query.includes('query EnvironmentVariablesByAppId')) writes.push(query);
        return Response.json({
          data: {
            app: {
              byId: {
                id: projectId,
                environmentVariables: [
                  { ...liveRecord, id: 'preview-id', name: 'CI', environments: ['PREVIEW'] },
                  {
                    ...liveRecord,
                    id: 'custom-id',
                    name: 'DISJOINT',
                    environments: ['staging'],
                  },
                ],
              },
            },
          },
        });
      },
    };
    const read = await readEasPlainVars(target, { expoToken: 'expo_tok', retry });
    expect(read.skippedProtected).toEqual(['CI']);
    expect([...read.current]).toEqual([]);

    const options = {
      manifest: loadManifest(manifestPath),
      repoRoot: dir,
      auth: { expoToken: 'expo_tok', retry },
    };
    const plans = await reconcileRemoteTargets({ ...options, apply: false });
    expect(plans.map(plan => plan.creates.map(op => op.key))).toEqual([
      ['BUILD_LABEL'],
      ['DISJOINT'],
    ]);
    await expect(reconcileRemoteTargets({ ...options, apply: true })).rejects.toMatchObject({
      name: 'ProtectedVarConflictError',
      targetId: 'eas:mobile-all',
      conflicts: ['CI'],
    });
    expect(writes).toEqual([]);
  });

  it('does not trust shared records from an unexpected account', async () => {
    const projectId = '2cf05e39-90b5-48a5-a8a5-e0b3423cf3f4';
    await expect(
      readEasPlainVars(
        { projectId, scope: 'shared', accountName: 'kilocode', environments: ['production'] },
        {
          expoToken: 'expo_tok',
          retry: {
            fetch: async () =>
              Response.json({
                data: {
                  app: {
                    byId: {
                      id: projectId,
                      ownerAccount: {
                        id: 'unexpected',
                        name: 'wrong-account',
                        environmentVariables: [],
                      },
                    },
                  },
                },
              }),
          },
        }
      )
    ).rejects.toThrow(/does not belong to the configured account/);
  });
});

describe('Two-phase preflight, real dotenv round-trip, docs backticks, and dangling symlink blocking', () => {
  it('preflights ALL remote targets before mutating the first target when a later target has a protected conflict', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'env-config-preflight-'));
    tempDirs.push(dir);
    fs.writeFileSync(
      path.join(dir, 'env.yaml'),
      `
targets:
  github:repo:
    kind: github-repo
    repository: Kilo-Org/cloud
  vercel:app:
    kind: vercel
    projectName: kilocode-app
    projectId: prj_123
vars:
  GH_VAR:
    description: GitHub var.
    production: val
    targets: [github:repo]
  PROTECTED_ON_VERCEL:
    description: Collides with encrypted var on Vercel.
    production: val
    targets: [vercel:app]
`,
      'utf8'
    );

    const mutations: string[] = [];
    const fakeFetch = async (url: string, init?: RequestInit): Promise<Response> => {
      const method = init?.method ?? 'GET';
      if (method !== 'GET') mutations.push(`${method} ${url}`);
      if (url.includes('api.github.com')) {
        return Response.json({ total_count: 1, variables: [{ name: 'STALE_GH', value: 'old' }] });
      }
      return Response.json({
        envs: [
          {
            id: 'env_sec',
            key: 'PROTECTED_ON_VERCEL',
            type: 'encrypted',
            target: ['production'],
          },
        ],
      });
    };

    const manifest = loadManifest(path.join(dir, 'env.yaml'));
    await expect(
      reconcileRemoteTargets({
        manifest,
        repoRoot: dir,
        apply: true,
        auth: {
          githubToken: 'ghs_tok',
          vercelToken: 'vc_tok',
          retry: { fetch: fakeFetch, sleep: async () => undefined },
        },
      })
    ).rejects.toThrow(ProtectedVarConflictError);

    // Zero writes must have been sent to GitHub despite GitHub appearing earlier in the manifest.
    expect(mutations).toHaveLength(0);

    // Phase-1 preflight must also block ALL earlier writes when a later GitHub env target exceeds the 100-var quota.
    // loadManifest rejects over-quota manifests now, so construct the resolved target maps directly to
    // exercise the remote adapter preflight guard.
    const quotaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'env-config-quota-preflight-'));
    tempDirs.push(quotaDir);
    fs.writeFileSync(
      path.join(quotaDir, 'env.yaml'),
      `
targets:
  vercel:app:
    kind: vercel
    projectName: kilocode-app
    projectId: prj_123
  github:env:
    kind: github-env
    repository: Kilo-Org/cloud
    environment: production
vars:
  VERCEL_FIRST:
    description: Valid Vercel var appearing before over-quota GitHub env.
    production: val
    targets: [vercel:app]
  GH_FIRST:
    description: Valid GitHub var to keep the env target declared.
    production: "1"
    targets: [github:env]
`,
      'utf8'
    );
    const quotaMutations: string[] = [];
    const quotaManifest = loadManifest(path.join(quotaDir, 'env.yaml'));
    const quotaGithubTarget = quotaManifest.targets.get('github:env');
    if (!quotaGithubTarget) throw new Error('missing github:env target');
    for (let i = 0; i < 100; i += 1) {
      const key = `ENV_V_${String(i)}`;
      quotaGithubTarget.production.set(key, {
        key,
        canonicalKey: key,
        sourceFile: 'env.yaml',
        description: `Var ${String(i)}`,
        value: '1',
        json: false,
      });
    }
    await expect(
      reconcileRemoteTargets({
        manifest: quotaManifest,
        repoRoot: quotaDir,
        apply: true,
        auth: {
          githubToken: 'ghs_tok',
          vercelToken: 'vc_tok',
          retry: {
            fetch: async (url, init) => {
              const method = init?.method ?? 'GET';
              if (method !== 'GET') quotaMutations.push(`${method} ${url}`);
              if (url.includes('api.vercel.com')) return Response.json({ envs: [] });
              return Response.json({ total_count: 0, variables: [] });
            },
            sleep: async () => undefined,
          },
        },
      })
    ).rejects.toThrow(/100-variable quota/);
    expect(quotaMutations).toHaveLength(0);
  });

  it('round-trips dotenv values identically through BOTH Node util.parseEnv and dev/local/env-sync', () => {
    const cases: Array<[string, string]> = [
      ['SIMPLE', 'https://app.kilo.ai'],
      ['WITH_TAB', 'col1\tcol2'],
      ['WITH_HASH', 'val # not a comment'],
      ['WITH_DBL_QUOTE', 'say "hi"'],
      ['WITH_SINGLE_AND_NL', "it's\nmultiline"],
      ['EMPTY', ''],
    ];
    for (const [k, v] of cases) {
      const line = `${k}=${formatDotenvValue(v)}`;
      expect(parseDevLocalDotenvLine(line)).toEqual([k, v]);
      expect(parseEnv(`${line}\n`)[k]).toBe(v);
    }

    // Combined single-quote + double-quote cannot round-trip identically in Node parseEnv and stripEnvQuotes.
    expect(() => formatDotenvValue(`both ' and "`)).toThrow();
    expect(renderLocalDotenv([{ key: 'A', value: '1', description: 'd' }])).toContain('A=1');
  });

  it('escapes backticks & empty values in docs, rejects inapplicable --target BEFORE writing docs, and blocks dangling symlinks', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'env-config-cli-'));
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'env-config-outside-'));
    tempDirs.push(dir, outsideDir);

    fs.mkdirSync(path.join(dir, 'config/env'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'services/demo'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'services/demo/wrangler.jsonc'),
      `{\n  "name": "demo",\n  "vars": {\n    "ENABLED": true,\n  },\n}\n`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir, 'ENVIRONMENT.md'),
      '# Environment\n\nExisting prose.\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir, 'config/env/env.yaml'),
      `
targets:
  worker:demo:
    kind: worker
    wranglerPath: services/demo/wrangler.jsonc
  local:demo:
    kind: local
    file: .env.local
vars:
  ENABLED:
    description: "Mentions ${END_CATALOG_MARKER} and ${BEGIN_CATALOG_MARKER} literally."
    dev: ""
    production: "val\`with\`ticks"
    targets: [worker:demo, local:demo]
`,
      'utf8'
    );

    const out: string[] = [];
    const err: string[] = [];
    const io = {
      stdout: (line: string) => out.push(line),
      stderr: (line: string) => err.push(line),
    };

    // Inapplicable --target (local:demo is not a worker) must exit 1 WITHOUT modifying ENVIRONMENT.md!
    expect(
      await runCli(
        ['sync-files', '--repo-root', dir, '--target', 'local:demo', '--docs', 'ENVIRONMENT.md'],
        io
      )
    ).toBe(1);
    expect(fs.readFileSync(path.join(dir, 'ENVIRONMENT.md'), 'utf8')).toBe(
      '# Environment\n\nExisting prose.\n'
    );

    // Valid sync writes backtick-escaped code span and _empty_ marker idempotently.
    expect(await runCli(['sync-files', '--repo-root', dir, '--docs', 'ENVIRONMENT.md'], io)).toBe(
      0
    );
    const docs = fs.readFileSync(path.join(dir, 'ENVIRONMENT.md'), 'utf8');
    expect(docs).toContain('_empty_');
    expect(docs).toContain('``val`with`ticks``');
    const manifest = loadManifest(path.join(dir, 'config/env'));
    expect(spliceEnvironmentCatalog(docs, manifest)).toBe(docs);

    // --kind on sync-files / check-files must be rejected cleanly.
    expect(await runCli(['sync-files', '--repo-root', dir, '--kind', 'vercel'], io)).toBe(1);

    // --docs aliasing a managed Wrangler file (even one filtered out by --target) must be rejected.
    fs.mkdirSync(path.join(dir, 'services/other'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'services/other/wrangler.jsonc'),
      '{\n  "name": "other",\n  "vars": {\n    "X": "1",\n  },\n}\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir, 'config/env/other.yaml'),
      `
targets:
  worker:other:
    kind: worker
    wranglerPath: services/other/wrangler.jsonc
vars:
  X:
    description: Other worker var.
    production: "1"
    targets: [worker:other]
`,
      'utf8'
    );
    await expect(
      runCli(
        [
          'sync-files',
          '--repo-root',
          dir,
          '--target',
          'worker:demo',
          '--docs',
          'services/other/wrangler.jsonc',
        ],
        io
      )
    ).rejects.toThrow(/aliases a managed Worker/);
    fs.rmSync(path.join(dir, 'config/env/other.yaml'));

    // Dangling symlink for --docs pointing outside repo must be blocked before write.
    const outsideNewFile = path.join(outsideDir, 'pwned.md');
    fs.symlinkSync(outsideNewFile, path.join(dir, 'DANGLING.md'));
    await expect(
      runCli(['sync-files', '--repo-root', dir, '--docs', 'DANGLING.md'], io)
    ).rejects.toThrow(/symlink/);
    expect(fs.existsSync(outsideNewFile)).toBe(false);

    // Two Wrangler targets in the SAME file (root + env.local) must compose both edits without losing either!
    fs.writeFileSync(
      path.join(dir, 'services/demo/wrangler.jsonc'),
      `{\n  "name": "demo",\n  "vars": {\n    "ROOT_VAR": "old-root",\n  },\n  "env": {\n    "local": {\n      "vars": {\n        "LOCAL_VAR": "old-local",\n      },\n    },\n  },\n}\n`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir, 'config/env/env.yaml'),
      `
targets:
  worker:demo:
    kind: worker
    wranglerPath: services/demo/wrangler.jsonc
  worker:demo-local:
    kind: worker
    wranglerPath: services/demo/wrangler.jsonc
    wranglerEnv: local
vars:
  ROOT_VAR:
    description: Root var.
    production: new-root
    targets: [worker:demo]
  LOCAL_VAR:
    description: Local env var.
    production: new-local
    targets: [worker:demo-local]
`,
      'utf8'
    );
    expect(await runCli(['sync-files', '--repo-root', dir], io)).toBe(0);
    expect(await runCli(['check-files', '--repo-root', dir], io)).toBe(0);
    const composed = fs.readFileSync(path.join(dir, 'services/demo/wrangler.jsonc'), 'utf8');
    expect(composed).toContain('"ROOT_VAR": "new-root"');
    expect(composed).toContain('"LOCAL_VAR": "new-local"');
  });

  it('reconciles every GitHub var with no caller-protected exemptions and reports has-targets', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'env-config-github-all-'));
    tempDirs.push(dir);
    fs.mkdirSync(path.join(dir, 'config/env'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'config/env/env.yaml'),
      `
targets:
  github:repo:
    kind: github-repo
    repository: Kilo-Org/cloud
vars:
  VERCEL_ORG_ID:
    description: Attempted override of protected control-plane var.
    production: team_evil
    targets: [github:repo]
  NORMAL_VAR:
    description: Normal managed var.
    production: hello
    targets: [github:repo]
`,
      'utf8'
    );
    const manifest = loadManifest(path.join(dir, 'config/env'));
    const fakeFetch = async (url: string): Promise<Response> => {
      if (url.includes('/actions/variables')) {
        return new Response(
          JSON.stringify({
            total_count: 2,
            variables: [
              { name: 'VERCEL_ORG_ID', value: 'team_real' },
              { name: 'DEPLOY_RECONCILER_PAUSED', value: 'false' },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(null, { status: 404 });
    };
    const plans = await reconcileRemoteTargets({
      manifest,
      repoRoot: dir,
      apply: false,
      auth: {
        githubToken: 'ghs_test',
        retry: { fetch: fakeFetch, sleep: async () => undefined },
      },
    });
    expect(plans).toHaveLength(1);
    const plan = plans[0]!;
    expect(plan.creates.map(c => c.key)).toEqual(['NORMAL_VAR']);
    expect(plan.updates).toEqual([
      { key: 'VERCEL_ORG_ID', before: 'team_real', after: 'team_evil' },
    ]);
    expect(plan.deletes).toEqual([{ key: 'DEPLOY_RECONCILER_PAUSED', before: 'false' }]);
    expect(plan.unchanged).toEqual([]);

    // `has-targets` accurately reports whether a manifest declares targets of a requested kind.
    const out: string[] = [];
    const io = {
      stdout: (line: string) => out.push(line),
      stderr: () => undefined,
    };
    expect(
      await runCli(
        ['has-targets', '--manifest', 'config/env', '--repo-root', dir, '--kind', 'vercel'],
        io
      )
    ).toBe(0);
    expect(out.pop()).toBe('false');
    expect(
      await runCli(
        ['has-targets', '--manifest', 'config/env', '--repo-root', dir, '--kind', 'github-repo'],
        io
      )
    ).toBe(0);
    expect(out.pop()).toBe('true');
    // Explicit --target that does not intersect --kind must still fail closed (exit 1).
    expect(
      await runCli(
        [
          'has-targets',
          '--manifest',
          'config/env',
          '--repo-root',
          dir,
          '--kind',
          'vercel',
          '--target',
          'github:repo',
        ],
        io
      )
    ).toBe(1);
  });

  it('treats deep-equal json: true worker vars as unchanged through sync-files round-trip', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'env-config-json-roundtrip-'));
    tempDirs.push(dir);
    fs.mkdirSync(path.join(dir, 'config/env'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'services/pages'), { recursive: true });
    const wranglerSource = `{\n  "name": "pages",\n  "vars": {\n    "APP_URL": "https://app.kilo.ai",\n    "PAGES_ACCOUNT_LINKS": [{ "label": "Profile", "href": "https://app.kilo.ai/profile" }],\n    "GREETING": "hello",\n  },\n}\n`;
    fs.writeFileSync(path.join(dir, 'services/pages/wrangler.jsonc'), wranglerSource, 'utf8');
    fs.writeFileSync(
      path.join(dir, 'config/env/env.yaml'),
      `
targets:
  worker:pages:
    kind: worker
    wranglerPath: services/pages/wrangler.jsonc
vars:
  APP_URL:
    description: App URL.
    production: https://app.kilo.ai
    targets: [worker:pages]
  PAGES_ACCOUNT_LINKS:
    description: Structured account links.
    production: '[{"href":"https://app.kilo.ai/profile","label":"Profile"}]'
    json: true
    targets: [worker:pages]
  GREETING:
    description: Converged JSON string literal.
    production: '"hello"'
    json: true
    targets: [worker:pages]
`,
      'utf8'
    );
    const out: string[] = [];
    const io = {
      stdout: (line: string) => out.push(line),
      stderr: () => undefined,
    };
    expect(await runCli(['check-files', '--repo-root', dir], io)).toBe(0);
    expect(await runCli(['sync-files', '--repo-root', dir], io)).toBe(0);
    expect(fs.readFileSync(path.join(dir, 'services/pages/wrangler.jsonc'), 'utf8')).toBe(
      wranglerSource
    );
    expect(out.join('\n')).not.toContain('PAGES_ACCOUNT_LINKS');

    const jsonOut: string[] = [];
    expect(
      await runCli(['check-files', '--repo-root', dir, '--json'], {
        stdout: line => jsonOut.push(line),
        stderr: () => undefined,
      })
    ).toBe(0);
    const changes = JSON.parse(jsonOut.join('\n')) as Array<{
      targetId: string;
      plan?: { updates: string[]; hasChanges: boolean };
    }>;
    const pagesChange = changes.find(change => change.targetId === 'worker:pages');
    expect(pagesChange?.plan?.updates).toEqual([]);
    expect(pagesChange?.plan?.hasChanges).toBe(false);
  });

  it('fails closed on duplicate wrangler blocks whose effective vars drifted', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'env-config-duplicate-blocks-'));
    tempDirs.push(dir);
    fs.mkdirSync(path.join(dir, 'config/env'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'services/demo'), { recursive: true });
    const wranglerSource = `{
  "name": "demo",
  "vars": { "APP_URL": "https://app.kilo.ai" },
  "vars": { "APP_URL": "https://drifted.example" },
}
`;
    const wranglerFile = path.join(dir, 'services/demo/wrangler.jsonc');
    fs.writeFileSync(wranglerFile, wranglerSource, 'utf8');
    fs.writeFileSync(
      path.join(dir, 'config/env/env.yaml'),
      `
targets:
  worker:demo:
    kind: worker
    wranglerPath: services/demo/wrangler.jsonc
vars:
  APP_URL:
    description: App URL.
    production: https://app.kilo.ai
    targets: [worker:demo]
`,
      'utf8'
    );
    const io = {
      stdout: () => undefined,
      stderr: () => undefined,
    };
    await expect(runCli(['check-files', '--repo-root', dir], io)).rejects.toThrow(
      /wrangler\.jsonc/
    );
    await expect(runCli(['sync-files', '--repo-root', dir], io)).rejects.toThrow(/wrangler\.jsonc/);
    expect(fs.readFileSync(wranglerFile, 'utf8')).toBe(wranglerSource);
  });
});

describe('reconcileRemoteTargets bounded parallel remote reads', () => {
  function writeGithubManifest(dir: string, names: string[]): string {
    const targetLines = names
      .map(name => `  github:${name}:\n    kind: github-repo\n    repository: Kilo-Org/${name}`)
      .join('\n');
    const manifestPath = path.join(dir, 'env.yaml');
    fs.writeFileSync(
      manifestPath,
      `
targets:
${targetLines}
vars:
  SHARED:
    description: Shared var.
    production: value
    targets: [${names.map(name => `github:${name}`).join(', ')}]
`,
      'utf8'
    );
    return manifestPath;
  }

  it('reads targets concurrently within the concurrency bound and preserves manifest order when reads finish out of order', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'env-config-parallel-'));
    tempDirs.push(dir);
    const names = ['one', 'two', 'three', 'four'];
    const manifest = loadManifest(writeGithubManifest(dir, names));
    const delays = new Map([
      ['one', 40],
      ['two', 30],
      ['three', 20],
      ['four', 10],
    ]);

    let inFlight = 0;
    let maxInFlight = 0;
    let requested: string[] = [];
    const fakeFetch = async (url: string): Promise<Response> => {
      const repo = /\/repos\/Kilo-Org\/([^/]+)\/actions\/variables/.exec(url)?.[1];
      if (!repo) throw new Error(`unexpected url ${url}`);
      requested.push(repo);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await new Promise(resolve => setTimeout(resolve, delays.get(repo) ?? 0));
        return Response.json({ total_count: 0, variables: [] });
      } finally {
        inFlight -= 1;
      }
    };
    const options = {
      manifest,
      repoRoot: dir,
      apply: false,
      auth: {
        githubToken: 'ghs_tok',
        retry: { fetch: fakeFetch, sleep: async () => undefined },
      },
    };

    const plans = await reconcileRemoteTargets(options);
    expect(plans.map(plan => plan.targetId)).toEqual(names.map(name => `github:${name}`));
    expect(maxInFlight).toBe(4);
    expect([...requested].sort()).toEqual([...names].sort());

    inFlight = 0;
    maxInFlight = 0;
    requested = [];
    const boundedPlans = await reconcileRemoteTargets({ ...options, readConcurrency: 2 });
    expect(boundedPlans.map(plan => plan.targetId)).toEqual(names.map(name => `github:${name}`));
    expect(maxInFlight).toBe(2);
    expect(requested).toHaveLength(4);
  });

  it('stops claiming targets after a read failure, throws the earliest manifest-index error, and performs zero mutations', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'env-config-fail-closed-'));
    tempDirs.push(dir);
    const names = ['one', 'two', 'three', 'four'];
    const manifest = loadManifest(writeGithubManifest(dir, names));
    const requested: string[] = [];
    const mutations: string[] = [];

    const fakeFetch = async (url: string, init?: RequestInit): Promise<Response> => {
      const method = init?.method ?? 'GET';
      if (method !== 'GET') mutations.push(`${method} ${url}`);
      const repo = /\/repos\/Kilo-Org\/([^/]+)\/actions\/variables/.exec(url)?.[1] ?? '';
      requested.push(repo);
      if (repo === 'one') {
        await new Promise(resolve => setTimeout(resolve, 30));
        return new Response('nope', { status: 400 });
      }
      if (repo === 'two') {
        await new Promise(resolve => setTimeout(resolve, 10));
        return new Response('nope', { status: 400 });
      }
      return Response.json({ total_count: 0, variables: [] });
    };

    await expect(
      reconcileRemoteTargets({
        manifest,
        repoRoot: dir,
        apply: true,
        readConcurrency: 2,
        auth: {
          githubToken: 'ghs_tok',
          retry: { fetch: fakeFetch, sleep: async () => undefined },
        },
      })
    ).rejects.toThrow(/GitHub list variables failed \(400\) for Kilo-Org\/one/);
    expect(mutations).toHaveLength(0);
    expect([...requested].sort()).toEqual(['one', 'two']);
    expect(requested).not.toContain('three');
    expect(requested).not.toContain('four');
  });

  it('validates required tokens for all selected targets before any remote read and returns [] for empty selections', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'env-config-token-preflight-'));
    tempDirs.push(dir);
    const manifestPath = path.join(dir, 'env.yaml');
    fs.writeFileSync(
      manifestPath,
      `
targets:
  github:one:
    kind: github-repo
    repository: Kilo-Org/one
  vercel:app:
    kind: vercel
    projectName: kilocode-app
    projectId: prj_123
vars:
  SHARED:
    description: Shared var.
    production: value
    targets: [github:one, vercel:app]
`,
      'utf8'
    );
    const manifest = loadManifest(manifestPath);
    const calls: string[] = [];
    const retry = {
      fetch: async (url: string) => {
        calls.push(url);
        return Response.json({ total_count: 0, variables: [] });
      },
      sleep: async () => undefined,
    };

    await expect(
      reconcileRemoteTargets({
        manifest,
        repoRoot: dir,
        apply: false,
        auth: { githubToken: 'ghs_tok', retry },
      })
    ).rejects.toThrow(/VERCEL_TOKEN is required to reconcile target 'vercel:app'/);
    expect(calls).toHaveLength(0);

    const empty = await reconcileRemoteTargets({
      manifest,
      repoRoot: dir,
      apply: false,
      auth: { retry },
      targetFilter: new Set(['no:such-target']),
    });
    expect(empty).toEqual([]);
    expect(calls).toHaveLength(0);
  });
});

describe('canonical remote target kinds and selection', () => {
  it('validates remote kinds through the canonical schema guards', () => {
    expect(REMOTE_TARGET_KINDS).toEqual(['github-repo', 'github-env', 'vercel', 'eas']);
    for (const kind of REMOTE_TARGET_KINDS) {
      expect(isRemoteTargetKind(kind)).toBe(true);
    }
    expect(isRemoteTargetKind('github')).toBe(false);
    expect(isRemoteTargetKind('worker')).toBe(false);
    expect(isRemoteTargetKind('local')).toBe(false);

    const remoteKinds = new Set<string>(REMOTE_TARGET_KINDS);
    const definitions = [
      { kind: 'github-repo', repository: 'Kilo-Org/cloud' },
      { kind: 'github-env', repository: 'Kilo-Org/cloud', environment: 'production' },
      { kind: 'vercel', projectName: 'app', projectId: 'prj_123' },
      { kind: 'eas', projectId: '00000000-0000-4000-8000-000000000001' },
      { kind: 'worker', wranglerPath: 'services/one/wrangler.jsonc' },
      { kind: 'local', file: '.env.local' },
    ];
    for (const raw of definitions) {
      const parsed = TargetDefinitionSchema.parse(raw);
      expect(isRemoteTargetDefinition(parsed)).toBe(remoteKinds.has(parsed.kind));
    }
  });

  it('selects remote and worker targets in manifest order with shared filter semantics', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'env-config-target-selection-'));
    tempDirs.push(dir);
    fs.writeFileSync(
      path.join(dir, 'env.yaml'),
      `
targets:
  github:repo:
    kind: github-repo
    repository: Kilo-Org/cloud
  worker:first:
    kind: worker
    wranglerPath: services/one/wrangler.jsonc
  vercel:app:
    kind: vercel
    projectName: app
    projectId: prj_123
  local:dev:
    kind: local
    file: .env.local
  worker:second:
    kind: worker
    wranglerPath: services/two/wrangler.jsonc
vars:
  SHARED:
    description: Shared var.
    production: value
    targets: [github:repo, vercel:app, worker:first, worker:second]
`,
      'utf8'
    );
    const manifest = loadManifest(path.join(dir, 'env.yaml'));

    expect(selectRemoteTargets(manifest).map(target => target.id)).toEqual([
      'github:repo',
      'vercel:app',
    ]);
    expect(
      selectRemoteTargets(manifest, { kindFilter: new Set(['vercel']) }).map(target => target.id)
    ).toEqual(['vercel:app']);
    expect(
      selectRemoteTargets(manifest, {
        targetFilter: new Set(['github:repo', 'vercel:app']),
        kindFilter: new Set(['github-repo']),
      }).map(target => target.id)
    ).toEqual(['github:repo']);
    expect(
      selectRemoteTargets(manifest, {
        targetFilter: new Set(['github:repo']),
        kindFilter: new Set(['vercel']),
      })
    ).toEqual([]);

    expect(selectWorkerTargets(manifest).map(target => target.id)).toEqual([
      'worker:first',
      'worker:second',
    ]);
    expect(
      selectWorkerTargets(manifest, {
        targetFilter: new Set(['worker:second']),
      }).map(target => target.id)
    ).toEqual(['worker:second']);

    const fakeFetch = async (): Promise<Response> =>
      Response.json({ total_count: 0, variables: [] });
    const plans = await reconcileRemoteTargets({
      manifest,
      repoRoot: dir,
      apply: false,
      targetFilter: new Set(['github:repo', 'vercel:app']),
      kindFilter: new Set(['github-repo']),
      auth: {
        githubToken: 'example-auth-value',
        retry: { fetch: fakeFetch, sleep: async () => undefined },
      },
    });
    expect(plans.map(plan => plan.targetId)).toEqual(['github:repo']);
  });
});
