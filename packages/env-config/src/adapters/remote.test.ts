import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli } from '../cli';
import { computeReconcilePlan } from '../diff';
import { spliceEnvironmentCatalog } from './docs';
import { applyEasPlan, parseEasLongEnvList, readEasProductionPlainVars } from './eas';
import { applyGithubPlan, readGithubVariables } from './github';
import { RemoteApiError } from './http';
import { renderLocalDotenv } from './local-dev';
import { applyVercelPlan, readVercelProductionPlainVars } from './vercel';
import { loadManifest } from '../load';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('GitHub adapter', () => {
  it('paginates reads, retries 429, fails fast on 403, and only calls /actions/variables', async () => {
    const calls: Array<{ url: string; method: string; body?: string }> = [];
    let attempt = 0;

    const fakeFetch = async (url: string, init?: RequestInit): Promise<Response> => {
      calls.push({
        url,
        method: init?.method ?? 'GET',
        body: typeof init?.body === 'string' ? init.body : undefined,
      });

      const page = new URL(url).searchParams.get('page');
      if (page === '1' && attempt === 0) {
        attempt++;
        return new Response('rate limited', { status: 429, headers: { 'retry-after': '0' } });
      }
      if (page === '1') {
        return Response.json({
          total_count: 101,
          variables: Array.from({ length: 100 }, (_, i) => ({
            name: `VAR_${String(i)}`,
            value: String(i),
          })),
        });
      }
      if (page === '2') {
        return Response.json({
          total_count: 101,
          variables: [{ name: 'VAR_100', value: '100' }],
        });
      }
      return new Response(null, { status: 204 });
    };

    const scope = { kind: 'github-repo' as const, repository: 'Kilo-Org/cloud' };
    const vars = await readGithubVariables(scope, {
      token: 'ghs_test',
      retry: { fetch: fakeFetch, sleep: async () => undefined },
    });
    expect(vars.size).toBe(101);
    expect(vars.get('VAR_100')).toBe('100');
    expect(
      calls.every(c => c.url.includes('/actions/variables') && !c.url.includes('/secrets'))
    ).toBe(true);

    const plan = computeReconcilePlan({
      targetId: 'github:repo',
      desired: new Map([
        ['NEW_VAR', 'hello'],
        ['UPD_VAR', 'v2'],
      ]),
      current: new Map([
        ['UPD_VAR', 'v1'],
        ['DEL_VAR', 'bye'],
      ]),
      manualKeys: new Set(),
    });

    calls.length = 0;
    await applyGithubPlan(scope, plan, {
      token: 'ghs_test',
      retry: { fetch: fakeFetch, sleep: async () => undefined },
    });

    expect(calls.map(c => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
      'POST /repos/Kilo-Org/cloud/actions/variables',
      'PATCH /repos/Kilo-Org/cloud/actions/variables/UPD_VAR',
      'DELETE /repos/Kilo-Org/cloud/actions/variables/DEL_VAR',
    ]);

    // 403 must fail fast on attempt 1 without retrying.
    let forbiddenCalls = 0;
    await expect(
      readGithubVariables(scope, {
        token: 'ghs_bad',
        retry: {
          fetch: async () => {
            forbiddenCalls++;
            return new Response('forbidden', { status: 403 });
          },
          sleep: async () => undefined,
        },
      })
    ).rejects.toThrow(RemoteApiError);
    expect(forbiddenCalls).toBe(1);
  });
});

describe('Vercel adapter', () => {
  it('ignores encrypted/sensitive/preview vars and splits multi-target plain vars safely', async () => {
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];

    const fakeFetch = async (url: string, init?: RequestInit): Promise<Response> => {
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
              value: 'encrypted-blob',
              type: 'encrypted',
              target: ['production'],
            },
            {
              id: 'env_sensitive',
              key: 'BOOTSTRAP_KEY',
              type: 'sensitive',
              target: ['production'],
            },
            {
              id: 'env_preview_only',
              key: 'PREVIEW_ONLY',
              value: '1',
              type: 'plain',
              target: ['preview'],
            },
            {
              id: 'env_prod_only',
              key: 'PROD_UPDATE',
              value: 'old',
              type: 'plain',
              target: ['production'],
            },
            {
              id: 'env_shared_update',
              key: 'SHARED_UPDATE',
              value: 'old-shared',
              type: 'plain',
              target: ['production', 'preview'],
            },
            {
              id: 'env_shared_delete',
              key: 'SHARED_DELETE',
              value: 'drop-from-prod',
              type: 'plain',
              target: ['production', 'preview', 'development'],
            },
            {
              id: 'env_exclusive_delete',
              key: 'EXCLUSIVE_DELETE',
              value: 'gone',
              type: 'plain',
              target: ['production'],
            },
          ],
        });
      }
      return Response.json({ ok: true });
    };

    const scope = {
      projectId: 'prj_123',
      projectName: 'kilocode-app',
      teamId: 'team_abc',
    };
    const read = await readVercelProductionPlainVars(scope, {
      token: 'v_tok',
      retry: { fetch: fakeFetch, sleep: async () => undefined },
    });

    expect(read.skippedProtected).toEqual(['ADMIN_ALLOWED_NETWORKS', 'BOOTSTRAP_KEY']);
    expect([...read.current.keys()].sort()).toEqual([
      'EXCLUSIVE_DELETE',
      'PROD_UPDATE',
      'SHARED_DELETE',
      'SHARED_UPDATE',
    ]);

    const plan = computeReconcilePlan({
      targetId: 'vercel:app',
      desired: new Map([
        ['BRAND_NEW', 'created'],
        ['PROD_UPDATE', 'new'],
        ['SHARED_UPDATE', 'new-prod-only'],
      ]),
      current: read.current,
      manualKeys: new Set(),
      skippedSecrets: read.skippedProtected,
    });

    calls.length = 0;
    await applyVercelPlan(scope, plan, read.records, {
      token: 'v_tok',
      retry: { fetch: fakeFetch, sleep: async () => undefined },
    });

    expect(calls).toEqual([
      {
        method: 'POST',
        path: '/v10/projects/prj_123/env?teamId=team_abc',
        body: { key: 'BRAND_NEW', value: 'created', type: 'plain', target: ['production'] },
      },
      {
        method: 'PATCH',
        path: '/v9/projects/prj_123/env/env_prod_only?teamId=team_abc',
        body: { value: 'new', target: ['production'], type: 'plain' },
      },
      {
        method: 'PATCH',
        path: '/v9/projects/prj_123/env/env_shared_update?teamId=team_abc',
        body: { target: ['preview'], type: 'plain' },
      },
      {
        method: 'POST',
        path: '/v10/projects/prj_123/env?teamId=team_abc',
        body: {
          key: 'SHARED_UPDATE',
          value: 'new-prod-only',
          type: 'plain',
          target: ['production'],
        },
      },
      {
        method: 'DELETE',
        path: '/v9/projects/prj_123/env/env_exclusive_delete?teamId=team_abc',
        body: undefined,
      },
      {
        method: 'PATCH',
        path: '/v9/projects/prj_123/env/env_shared_delete?teamId=team_abc',
        body: { target: ['preview', 'development'], type: 'plain' },
      },
    ]);
  });
});

describe('EAS adapter', () => {
  it('parses plaintext vs secret vars, never touches secrets, and strips GitHub OIDC env', async () => {
    const sampleStdout = `
Name          API_BASE_URL
Value         https://app.kilo.ai
Visibility    Plain text

Name          SENTRY_AUTH_TOKEN
Value         ********
Visibility    Secret

Name          STALE_VAR
Value         old
Visibility    Plain text
`;

    const parsed = parseEasLongEnvList(sampleStdout);
    expect(parsed.current).toEqual(
      new Map([
        ['API_BASE_URL', 'https://app.kilo.ai'],
        ['STALE_VAR', 'old'],
      ])
    );
    expect(parsed.skippedProtected).toEqual(['SENTRY_AUTH_TOKEN']);

    const commands: Array<{ args: readonly string[]; hasOidc: boolean }> = [];
    const runner = async (
      args: readonly string[],
      options: { cwd: string; env: NodeJS.ProcessEnv }
    ) => {
      commands.push({
        args,
        hasOidc: 'ACTIONS_ID_TOKEN_REQUEST_TOKEN' in options.env,
      });
      return { stdout: sampleStdout, stderr: '' };
    };

    const read = await readEasProductionPlainVars({
      expoToken: 'expo_tok',
      projectDir: '/tmp/mobile',
      run: runner,
    });
    const plan = computeReconcilePlan({
      targetId: 'eas:mobile',
      desired: new Map([
        ['API_BASE_URL', 'https://app.kilo.ai'],
        ['NEW_URL', 'https://api.kilo.ai'],
      ]),
      current: read.current,
      manualKeys: new Set(),
      skippedSecrets: read.skippedProtected,
    });

    commands.length = 0;
    await applyEasPlan(plan, {
      expoToken: 'expo_tok',
      projectDir: '/tmp/mobile',
      run: runner,
    });

    expect(commands).toEqual([
      {
        args: [
          'env:create',
          '--environment',
          'production',
          '--name',
          'NEW_URL',
          '--value',
          'https://api.kilo.ai',
          '--visibility',
          'plaintext',
          '--force',
          '--non-interactive',
        ],
        hasOidc: false,
      },
      {
        args: ['env:delete', 'production', '--variable-name', 'STALE_VAR', '--non-interactive'],
        hasOidc: false,
      },
    ]);
  });
});

describe('Docs, local-dev, and CLI integration', () => {
  it('syncs wrangler.jsonc + ENVIRONMENT.md, checks drift, hashes targets, and renders local overrides', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'env-config-cli-'));
    tempDirs.push(dir);

    fs.mkdirSync(path.join(dir, 'config/env'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'services/demo'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'services/demo/wrangler.jsonc'),
      `{\n  "name": "demo",\n  "vars": {\n    // preserve comment\n    "MODE": "old",\n  },\n}\n`,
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
  MODE:
    description: Demo worker mode.
    dev: local
    production: prod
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

    expect(await runCli(['validate', '--repo-root', dir], io)).toBe(0);
    expect(await runCli(['check-files', '--repo-root', dir, '--docs', 'ENVIRONMENT.md'], io)).toBe(
      2
    );
    expect(await runCli(['sync-files', '--repo-root', dir, '--docs', 'ENVIRONMENT.md'], io)).toBe(
      0
    );
    expect(await runCli(['check-files', '--repo-root', dir, '--docs', 'ENVIRONMENT.md'], io)).toBe(
      0
    );

    const updatedWrangler = fs.readFileSync(path.join(dir, 'services/demo/wrangler.jsonc'), 'utf8');
    expect(updatedWrangler).toContain('// preserve comment');
    expect(updatedWrangler).toContain('"MODE": "prod"');

    const updatedDocs = fs.readFileSync(path.join(dir, 'ENVIRONMENT.md'), 'utf8');
    expect(updatedDocs).toContain('Existing prose.');
    expect(updatedDocs).toContain('| `MODE` | `worker:demo`, `local:demo` | `local` | `prod` |');

    // Splicing again is idempotent.
    const manifest = loadManifest(path.join(dir, 'config/env'));
    expect(spliceEnvironmentCatalog(updatedDocs, manifest)).toBe(updatedDocs);

    // Hash target is deterministic 64-hex SHA-256.
    out.length = 0;
    expect(await runCli(['hash-target', '--repo-root', dir, '--target', 'worker:demo'], io)).toBe(
      0
    );
    expect(out[0]).toMatch(/^[0-9a-f]{64}$/);

    // Local dotenv applies developer overrides on top of defaults.
    const dotenv = renderLocalDotenv(
      [{ key: 'MODE', value: 'local', description: 'Demo mode' }],
      new Map([
        ['MODE', 'custom-dev'],
        ['EXTRA', 'hello world'],
      ])
    );
    expect(dotenv).toContain('MODE=custom-dev');
    expect(dotenv).toContain('EXTRA="hello world"');
  });
});
