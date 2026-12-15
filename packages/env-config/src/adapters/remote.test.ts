import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli } from '../cli';
import { computeReconcilePlan, ProtectedVarConflictError } from '../diff';
import { loadManifest } from '../load';
import { BEGIN_CATALOG_MARKER, END_CATALOG_MARKER, spliceEnvironmentCatalog } from './docs';
import { applyEasPlan, parseEasLongEnvList, readEasProductionPlainVars } from './eas';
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
function parseDotenvLine(line: string): [string, string] {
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

describe('GitHub adapter', () => {
  it('follows Link pagination with per_page=30, retries 403 rate limits, fails fast on permission 403, and deletes before creating at quota', async () => {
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
    expect(
      calls.every(c => c.url.includes('/actions/variables') && !c.url.includes('/secrets'))
    ).toBe(true);

    // Quota-enforcing stand-in (max 2 variables): replacing DEL_VAR with NEW_VAR must delete before creating.
    const liveStore = new Map<string, string>([
      ['UPD_VAR', 'v1'],
      ['DEL_VAR', 'old'],
    ]);
    const quotaFetch = async (url: string, init?: RequestInit): Promise<Response> => {
      const method = init?.method ?? 'GET';
      const parsed = new URL(url);
      if (method === 'PATCH') {
        const name = parsed.pathname.split('/').pop() ?? '';
        const rawBody = typeof init?.body === 'string' ? init.body : '{}';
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
        const rawBody = typeof init?.body === 'string' ? init.body : '{}';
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
      manualKeys: new Set(),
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

    // Permission 403 (no Retry-After or x-ratelimit-remaining=0) fails fast on attempt 1.
    let permCalls = 0;
    await expect(
      readGithubVariables(scope, {
        token: 'ghs_bad',
        retry: {
          fetch: async () => {
            permCalls++;
            return new Response('forbidden', { status: 403 });
          },
          sleep: async () => undefined,
        },
      })
    ).rejects.toThrow(RemoteApiError);
    expect(permCalls).toBe(1);
  });
});

describe('Vercel adapter', () => {
  it('blocks protected conflicts, preserves customEnvironmentIds, and rolls back on failed split', async () => {
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    let failPost = false;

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
              type: 'encrypted',
              target: ['production'],
            },
            {
              id: 'env_custom',
              key: 'CUSTOM_SHARED',
              value: 'old',
              type: 'plain',
              target: ['production'],
              customEnvironmentIds: ['env_staging_1'],
            },
          ],
        });
      }
      if ((init?.method ?? 'GET') === 'POST' && failPost) {
        return new Response('internal error', { status: 400 });
      }
      return Response.json({ ok: true });
    };

    const scope = { projectId: 'prj_123', projectName: 'kilocode-app', teamId: 'team_abc' };
    const read = await readVercelProductionPlainVars(scope, {
      token: 'v_tok',
      retry: { fetch: fakeFetch, sleep: async () => undefined },
    });

    // Attempting to manage an encrypted key must raise ProtectedVarConflictError before any write.
    const conflictPlan = computeReconcilePlan({
      targetId: 'vercel:app',
      desired: new Map([
        ['ADMIN_ALLOWED_NETWORKS', '203.0.113.0/24'],
        ['CUSTOM_SHARED', 'old'],
      ]),
      current: read.current,
      manualKeys: new Set(),
      skippedSecrets: read.skippedProtected,
    });
    expect(conflictPlan.conflicts).toEqual(['ADMIN_ALLOWED_NETWORKS']);
    calls.length = 0;
    await expect(
      applyVercelPlan(scope, conflictPlan, read.records, {
        token: 'v_tok',
        retry: { fetch: fakeFetch, sleep: async () => undefined },
      })
    ).rejects.toThrow(ProtectedVarConflictError);
    expect(calls).toHaveLength(0);

    // Failed split on custom-env-shared record must roll back original targets + customEnvironmentIds.
    const updatePlan = computeReconcilePlan({
      targetId: 'vercel:app',
      desired: new Map([['CUSTOM_SHARED', 'new-prod']]),
      current: read.current,
      manualKeys: new Set(),
      skippedSecrets: read.skippedProtected,
    });
    failPost = true;
    calls.length = 0;
    await expect(
      applyVercelPlan(scope, updatePlan, read.records, {
        token: 'v_tok',
        retry: { fetch: fakeFetch, sleep: async () => undefined },
      })
    ).rejects.toThrow(RemoteApiError);
    expect(calls).toEqual([
      {
        method: 'PATCH',
        path: '/v9/projects/prj_123/env/env_custom?teamId=team_abc',
        body: { target: [], type: 'plain', customEnvironmentIds: ['env_staging_1'] },
      },
      {
        method: 'POST',
        path: '/v10/projects/prj_123/env?teamId=team_abc',
        body: { key: 'CUSTOM_SHARED', value: 'new-prod', type: 'plain', target: ['production'] },
      },
      {
        method: 'PATCH',
        path: '/v9/projects/prj_123/env/env_custom?teamId=team_abc',
        body: {
          target: ['production'],
          type: 'plain',
          customEnvironmentIds: ['env_staging_1'],
        },
      },
    ]);
  });
});

describe('EAS adapter', () => {
  it('parses EAS v27.9.0 PUBLIC format, protects SECRET & shared-env records, omits --non-interactive on list and --force on create, and allowlists child env', async () => {
    const sampleStdout = `
ID            1111
Name          API_BASE_URL
Value         https://app.kilo.ai
Visibility    PUBLIC
Environments  production

ID            2222
Name          SENTRY_AUTH_TOKEN
Value         ********
Visibility    SECRET
Environments  production

ID            3333
Name          SHARED_PREVIEW_VAR
Value         shared-val
Visibility    PUBLIC
Environments  production, preview

ID            4444
Name          STALE_VAR
Value         old
Visibility    PUBLIC
Environments  production
`;

    const parsed = parseEasLongEnvList(sampleStdout);
    expect(parsed.current).toEqual(
      new Map([
        ['API_BASE_URL', 'https://app.kilo.ai'],
        ['STALE_VAR', 'old'],
      ])
    );
    expect(parsed.skippedProtected.sort()).toEqual(['SENTRY_AUTH_TOKEN', 'SHARED_PREVIEW_VAR']);

    const prevGh = process.env.GITHUB_TOKEN;
    const prevVc = process.env.VERCEL_TOKEN;
    process.env.GITHUB_TOKEN = 'leaked-gh';
    process.env.VERCEL_TOKEN = 'leaked-vc';
    try {
      const commands: Array<{ args: readonly string[]; envKeys: string[] }> = [];
      const runner = async (
        args: readonly string[],
        options: { cwd: string; env: NodeJS.ProcessEnv }
      ) => {
        commands.push({ args, envKeys: Object.keys(options.env) });
        return { stdout: sampleStdout, stderr: '' };
      };

      const read = await readEasProductionPlainVars({
        expoToken: 'expo_tok',
        projectDir: '/tmp/mobile',
        run: runner,
      });

      // env:list must NOT pass --non-interactive (unsupported in EAS CLI v27.9.0) and must NOT inherit GITHUB_TOKEN/VERCEL_TOKEN.
      expect(commands[0]?.args).toEqual([
        'env:list',
        '--environment',
        'production',
        '--format',
        'long',
      ]);
      expect(commands[0]?.envKeys).not.toContain('GITHUB_TOKEN');
      expect(commands[0]?.envKeys).not.toContain('VERCEL_TOKEN');
      expect(commands[0]?.envKeys).toContain('EXPO_TOKEN');

      // Desired key colliding with SECRET or shared-env must fail closed before writing.
      const conflictPlan = computeReconcilePlan({
        targetId: 'eas:mobile',
        desired: new Map([
          ['API_BASE_URL', 'https://app.kilo.ai'],
          ['SENTRY_AUTH_TOKEN', 'attempt'],
        ]),
        current: read.current,
        manualKeys: new Set(),
        skippedSecrets: read.skippedProtected,
      });
      await expect(
        applyEasPlan(conflictPlan, read.records, {
          expoToken: 'expo_tok',
          projectDir: '/tmp/mobile',
          run: runner,
        })
      ).rejects.toThrow(ProtectedVarConflictError);

      // New create must NOT pass --force; delete only removes exclusive-production record.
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
      await applyEasPlan(plan, read.records, {
        expoToken: 'expo_tok',
        projectDir: '/tmp/mobile',
        run: runner,
      });
      expect(commands[0]?.args).not.toContain('--force');
      expect(commands[1]?.args).toEqual([
        'env:delete',
        'production',
        '--variable-name',
        'STALE_VAR',
        '--non-interactive',
      ]);
    } finally {
      if (prevGh === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = prevGh;
      if (prevVc === undefined) delete process.env.VERCEL_TOKEN;
      else process.env.VERCEL_TOKEN = prevVc;
    }
  });
});

describe('Docs, local-dev round-trip, and CLI selector/containment checks', () => {
  it('round-trips tricky dotenv values (tabs, quotes, #, spaces, newlines) through stripEnvQuotes', () => {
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
      expect(parseDotenvLine(line)).toEqual([k, v]);
    }
    const rendered = renderLocalDotenv(
      [{ key: 'MODE', value: 'local', description: 'Demo' }],
      new Map([['MODE', 'override\twith\ttab']])
    );
    const modeLine = rendered.split('\n').find(l => l.startsWith('MODE=')) ?? '';
    expect(parseDotenvLine(modeLine)).toEqual(['MODE', 'override\twith\ttab']);
  });

  it('keeps docs splicing idempotent even when descriptions quote catalog markers, detects Wrangler type drift, and rejects invalid CLI selectors or symlink escapes', async () => {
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
    dev: "true"
    production: "true"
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

    // Boolean `true` vs manifest string `"true"` must be detected as drift by check-files!
    expect(await runCli(['check-files', '--repo-root', dir, '--docs', 'ENVIRONMENT.md'], io)).toBe(
      2
    );
    expect(await runCli(['sync-files', '--repo-root', dir, '--docs', 'ENVIRONMENT.md'], io)).toBe(
      0
    );
    expect(await runCli(['check-files', '--repo-root', dir, '--docs', 'ENVIRONMENT.md'], io)).toBe(
      0
    );

    // Docs splicing with literal sentinel markers inside description must be idempotent.
    const docsAfterFirst = fs.readFileSync(path.join(dir, 'ENVIRONMENT.md'), 'utf8');
    const manifest = loadManifest(path.join(dir, 'config/env'));
    expect(spliceEnvironmentCatalog(docsAfterFirst, manifest)).toBe(docsAfterFirst);

    // Unknown --target and comma-only --target must fail closed (exit 1 / throw).
    expect(await runCli(['check-files', '--repo-root', dir, '--target', 'typo:id'], io)).toBe(1);
    await expect(
      runCli(['check-files', '--repo-root', dir, '--target', ',,,'], io)
    ).rejects.toThrow();
    expect(await runCli(['plan', '--repo-root', dir, '--target', 'worker:demo'], io)).toBe(1);

    // Symlink pointing outside repoRoot must be refused.
    fs.writeFileSync(path.join(outsideDir, 'wrangler.jsonc'), '{"name":"outside","vars":{}}');
    fs.symlinkSync(
      path.join(outsideDir, 'wrangler.jsonc'),
      path.join(dir, 'services/demo/escaped.jsonc')
    );
    fs.writeFileSync(
      path.join(dir, 'config/env/env.yaml'),
      `
targets:
  worker:escape:
    kind: worker
    wranglerPath: services/demo/escaped.jsonc
vars:
  FOO:
    description: Demo.
    production: bar
    targets: [worker:escape]
`,
      'utf8'
    );
    await expect(runCli(['check-files', '--repo-root', dir], io)).rejects.toThrow(/symlink/);
  });
});
