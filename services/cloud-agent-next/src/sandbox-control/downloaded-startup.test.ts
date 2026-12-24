import { Hono } from 'hono';
import jwt from 'jsonwebtoken';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../types.js';
import type { HonoContext } from '../hono-context.js';
import { RUNTIME_BUN_PATH, selectedRuntimeCli } from '../shared/runtime-distribution.js';
import { CONTROL_SUPERVISOR_PATH, ENVIRONMENT_BUILDER_PATH } from './container-paths.js';
import { shellQuote } from '../kilo/utils.js';
import { FRESH_ALLOCATION_VERSION } from '../shared/control-plane-runtime-contract.js';
import { classifyControlPlaneFailure } from '../telemetry/control-plane-failure.js';
import { loadRuntimeRelease } from './runtime-release-loader.js';
import { downloadedStartup } from './downloaded-startup.js';
import { supportsIsolatedReadOnlyRepository } from './cloudflare-containers-provider.js';
import { newSandboxHarness, selectStartup } from './startup-selection.js';
import { RetiredSandboxProviderError } from './retired-provider.js';
import {
  mintRuntimeArtifactGrant,
  validateRuntimeArtifactGrant,
} from './runtime-artifact-grant.js';
import { registerRuntimeArtifactRoutes } from './runtime-artifact-routes.js';
import {
  STARTUP_FAILURES,
  registerStartupFailureRoute,
  startupFailureReportSchema,
} from './startup-failure.js';
import { mintSandboxLaunchCredential } from './credential.js';
import {
  RUNTIME_BASE_ABI,
  runtimeReleaseHarness,
  serializeRuntimeRelease,
  type RuntimeInventoryEntry,
  type RuntimeReleaseDescriptor,
} from './runtime-release.js';
import { runtimeArtifactObjectKey } from './runtime-artifact-keys.js';

const hashes: [string, string] = ['a'.repeat(64), 'b'.repeat(64)];
const secret = 'test-signing-secret';
const descriptor: RuntimeReleaseDescriptor = {
  format: 1,
  bootstrap: 1,
  platform: { os: 'linux', arch: 'x64', libc: 'glibc', cpu: 'baseline' },
  abi: RUNTIME_BASE_ABI,
  cliVersion: '7.8.1',
  cliExecutable: 'package/bin/kilo',
  wrapperSdkVersion: '7.8.1',
  protocol: '1',
  artifacts: hashes.map((sha256, i) => ({
    role: i === 0 ? 'cli' : 'control',
    sha256,
    transferBytes: 1,
    expandedBytes: 1,
    fileCount: 1,
  })),
  caps: { maxTransferBytes: 100, maxExpandedBytes: 100, maxFileCount: 10 },
  inventory: [
    ['cli', 'package/bin/kilo', 0o755, 1, hashes[0]],
    ['control', 'usr/local/bin/wrapper', 0o755, 1, hashes[1]],
  ],
};
const text = JSON.stringify(descriptor);
const kilo2Descriptor: RuntimeReleaseDescriptor = {
  ...descriptor,
  cliVersion: 'kilo2 v0.0.0-v2-13',
  cliExecutable: 'package/bin/kilo2',
  inventory: [
    ['cli', 'package/bin/kilo2', 0o755, 1, hashes[0]],
    ['control', 'usr/local/bin/wrapper', 0o755, 1, hashes[1]],
  ],
};
const kilo2Text = JSON.stringify(kilo2Descriptor);

const interactiveOrgId = '9d278969-5453-4ae3-a51f-a8d2274a7b56';
const otherOrgId = '11111111-1111-4111-8111-111111111111';
const isolatedSandboxId = `sbx-${'c'.repeat(48)}`;
const orgRoute = { orgId: interactiveOrgId };
const scopedEnv = {
  RUNTIME_STARTUP_MODE: 'downloaded',
  NATIVE_RUNTIME_IMAGE: 'runtime-free',
  RUNTIME_RELEASE_DESCRIPTOR: text,
} as const;
const isolatedCohort = {
  preparingRoutes: [orgRoute],
  sandboxId: isolatedSandboxId,
  sandboxKind: 'isolated' as const,
};
const scopedDownloaded = { mode: 'downloaded', image: 'runtime-free', descriptor: text } as const;

describe('startup selection and preflight', () => {
  it('requires a release descriptor instead of falling back to an image runtime', () => {
    for (const provider of ['cloudflare-containers', 'aws-ec2'] as const)
      expect(() => selectStartup({}, provider)).toThrow('configuration');
  });
  it.each([
    [{ RUNTIME_STARTUP_MODE: 'invalid' }, 'cloudflare-containers'],
    [{ NATIVE_RUNTIME_IMAGE: 'runtime-free' }, 'cloudflare-containers'],
    [{ RUNTIME_STARTUP_MODE: 'downloaded' }, 'cloudflare-containers'],
  ] as const)('rejects unsupported configuration before provider work: %s', (env, provider) => {
    expect(() => selectStartup(env, provider)).toThrow('configuration');
  });
  it.each(['cloudflare', 'vercel'] as const)(
    'rejects the retired %s provider for a new allocation',
    provider => {
      expect(() => selectStartup({}, provider)).toThrow(RetiredSandboxProviderError);
      expect(() =>
        selectStartup(
          { RUNTIME_STARTUP_MODE: 'downloaded', RUNTIME_RELEASE_DESCRIPTOR: text },
          provider
        )
      ).toThrow(RetiredSandboxProviderError);
    }
  );
  it('always selects the downloaded runtime-free image for customer compute', () => {
    for (const env of [
      {},
      { RUNTIME_STARTUP_MODE: 'preinstalled' },
      { RUNTIME_STARTUP_MODE: 'invalid', NATIVE_RUNTIME_IMAGE: 'all-in-one' },
      { RUNTIME_STARTUP_MODE: 'downloaded', NATIVE_RUNTIME_IMAGE: 'all-in-one' },
    ] as const)
      expect(selectStartup({ ...env, RUNTIME_RELEASE_DESCRIPTOR: text }, 'aws-ec2')).toEqual(
        scopedDownloaded
      );
    expect(() => selectStartup({ RUNTIME_STARTUP_MODE: 'downloaded' }, 'aws-ec2')).toThrow(
      'configuration'
    );
  });
  it('defaults to runtime-free and rejects retired startup selections', () => {
    for (const image of [undefined, 'runtime-free'])
      expect(
        selectStartup(
          {
            RUNTIME_STARTUP_MODE: 'downloaded',
            RUNTIME_RELEASE_DESCRIPTOR: text,
            NATIVE_RUNTIME_IMAGE: image,
          },
          'cloudflare-containers'
        ).mode
      ).toBe('downloaded');
    expect(() =>
      selectStartup(
        { RUNTIME_RELEASE_DESCRIPTOR: text, NATIVE_RUNTIME_IMAGE: 'all-in-one' },
        'cloudflare-containers'
      )
    ).toThrow('configuration');
    expect(() =>
      selectStartup(
        { RUNTIME_RELEASE_DESCRIPTOR: text, RUNTIME_STARTUP_MODE: 'preinstalled' },
        'cloudflare-containers'
      )
    ).toThrow('configuration');
  });
  it('keeps the configured target when no interactive org scope is configured', () => {
    expect(
      selectStartup(
        {
          RUNTIME_STARTUP_MODE: 'downloaded',
          NATIVE_RUNTIME_IMAGE: 'runtime-free',
          RUNTIME_RELEASE_DESCRIPTOR: text,
        },
        'cloudflare-containers'
      )
    ).toEqual(scopedDownloaded);
  });
  it('selects the configured target for an isolated cohort of any origin', () => {
    expect(selectStartup(scopedEnv, 'cloudflare-containers', isolatedCohort)).toEqual(
      scopedDownloaded
    );
    expect(
      selectStartup(scopedEnv, 'cloudflare-containers', {
        preparingRoutes: [orgRoute],
        sandboxId: `ses-${'a'.repeat(48)}`,
      })
    ).toEqual(scopedDownloaded);
    expect(
      selectStartup(scopedEnv, 'cloudflare-containers', {
        preparingRoutes: [orgRoute],
        sandboxId: `istd-${'b'.repeat(48)}`,
      })
    ).toEqual(scopedDownloaded);
    expect(
      selectStartup(scopedEnv, 'cloudflare-containers', {
        preparingRoutes: [orgRoute],
        sandboxId: `sbx-${'d'.repeat(48)}`,
        sandboxKind: 'isolated-standard',
      })
    ).toEqual(scopedDownloaded);
  });
  it.each([
    [
      'another organization',
      {
        preparingRoutes: [{ ...orgRoute, orgId: otherOrgId }],
        sandboxId: isolatedSandboxId,
        sandboxKind: 'isolated' as const,
      },
    ],
    [
      'a missing organization',
      {
        preparingRoutes: [{}],
        sandboxId: isolatedSandboxId,
        sandboxKind: 'isolated' as const,
      },
    ],
    [
      'mixed organizations',
      {
        preparingRoutes: [orgRoute, { ...orgRoute, orgId: otherOrgId }],
        sandboxId: isolatedSandboxId,
        sandboxKind: 'isolated' as const,
      },
    ],
    [
      'a shared sandbox',
      { preparingRoutes: [orgRoute], sandboxId: isolatedSandboxId, sandboxKind: 'shared' as const },
    ],
    [
      'a code-review sandbox',
      {
        preparingRoutes: [orgRoute],
        sandboxId: isolatedSandboxId,
        sandboxKind: 'code-review' as const,
      },
    ],
    [
      'a sandbox without a kind or legacy isolation',
      { preparingRoutes: [orgRoute], sandboxId: 'shared-owner' },
    ],
    [
      'a placed sandbox without a stored kind',
      { preparingRoutes: [orgRoute], sandboxId: isolatedSandboxId },
    ],
    [
      'a legacy sandbox with a stored kind',
      {
        preparingRoutes: [orgRoute],
        sandboxId: `ses-${'e'.repeat(48)}`,
        sandboxKind: 'isolated' as const,
      },
    ],
    [
      'no preparing routes',
      { preparingRoutes: [], sandboxId: isolatedSandboxId, sandboxKind: 'isolated' as const },
    ],
  ])('downloads the runtime even for %s', (_name, cohort) => {
    expect(selectStartup(scopedEnv, 'cloudflare-containers', cohort)).toEqual(scopedDownloaded);
  });
  it('requires a descriptor regardless of cohort', () => {
    expect(() =>
      selectStartup(
        { ...scopedEnv, RUNTIME_RELEASE_DESCRIPTOR: undefined },
        'cloudflare-containers',
        {
          preparingRoutes: [{ ...orgRoute, orgId: otherOrgId }],
          sandboxId: isolatedSandboxId,
          sandboxKind: 'isolated',
        }
      )
    ).toThrow('configuration');
    expect(() =>
      selectStartup(
        { ...scopedEnv, RUNTIME_RELEASE_DESCRIPTOR: undefined },
        'cloudflare-containers',
        isolatedCohort
      )
    ).toThrow('configuration');
  });
  it('rejects SDK pins even for a matching cohort', () => {
    expect(() => selectStartup(scopedEnv, 'cloudflare', isolatedCohort)).toThrow(
      RetiredSandboxProviderError
    );
  });
  it('ignores the native cohort and configured scope for customer compute', () => {
    expect(selectStartup(scopedEnv, 'aws-ec2', { preparingRoutes: [orgRoute] })).toEqual(
      scopedDownloaded
    );
    expect(selectStartup(scopedEnv, 'aws-ec2', {})).toEqual(scopedDownloaded);
    expect(
      selectStartup(scopedEnv, 'aws-ec2', { preparingRoutes: [{ ...orgRoute, orgId: otherOrgId }] })
    ).toEqual(scopedDownloaded);
  });
  it('checks both payload objects and leaves storage failures transient', async () => {
    const keys: string[] = [];
    await expect(
      loadRuntimeRelease(text, {
        async head(key) {
          keys.push(key);
          return { size: 1 };
        },
      })
    ).resolves.toEqual(descriptor);
    expect(keys).toEqual(hashes.map(runtimeArtifactObjectKey));
    await expect(
      loadRuntimeRelease(text, {
        async head() {
          return null;
        },
      })
    ).rejects.toMatchObject({ permanentReason: 'invalid_configuration' });
    await expect(
      loadRuntimeRelease(text, {
        async head() {
          throw new Error('storage unavailable');
        },
      })
    ).rejects.toThrow('storage unavailable');
    await expect(
      loadRuntimeRelease('{}', {
        async head() {
          throw new Error('must not read');
        },
      })
    ).rejects.toMatchObject({ permanentReason: 'invalid_configuration' });
  });
  it.each([undefined, 'environment-builder'] as const)(
    'renders bounded %s commands using the Worker host',
    async mainProcess => {
      const deadlineAt = Date.now() + 420123;
      const command = await downloadedStartup({
        env: {
          WORKER_URL: 'https://worker.test',
          NEXTAUTH_SECRET: secret,
          RUNTIME_RELEASE_BUCKET: {
            async head() {
              return { size: 1 };
            },
          } as unknown as R2Bucket,
        },
        descriptor: text,
        sandboxId: 'sbx_test',
        allocationId: crypto.randomUUID(),
        deadlineAt,
        mainProcess,
      });
      const launch =
        command.argv[2]?.split('\n').find(line => line.startsWith('exec /usr/bin/env -i ')) ?? '';
      const expectedLaunch =
        mainProcess === 'environment-builder'
          ? `${RUNTIME_BUN_PATH} ${shellQuote(ENVIRONMENT_BUILDER_PATH)}`
          : `/bin/sh ${shellQuote(CONTROL_SUPERVISOR_PATH)}`;
      expect(launch.endsWith(expectedLaunch)).toBe(true);
      expect(command.argv[0]).toBe('/bin/sh');
      expect(command.user).toBe('root');
      expect(command.deadlineAt).toBe(deadlineAt);
      expect(command.argv.every(arg => new TextEncoder().encode(arg).byteLength < 128 * 1024)).toBe(
        true
      );
      // Do not include command or token values in assertion output.
      expect(command.argv.some(arg => arg.includes('https://worker.test'))).toBe(true);
    }
  );
  it('rejects an escaped bootstrap argument above the Linux limit even when the descriptor fits', async () => {
    const large = structuredClone(descriptor);
    const control = large.artifacts.find(artifact => artifact.role === 'control')!;
    control.fileCount = 14;
    control.expandedBytes = 14;
    large.caps.maxFileCount = 20;
    large.inventory = [
      large.inventory[0]!,
      ...Array.from({ length: 14 }, (_, index): RuntimeInventoryEntry => [
        'control',
        `usr/local/bin/${index}-${"'".repeat(4000)}`,
        0o755,
        1,
        hashes[1],
      ]),
    ];
    const bytes = serializeRuntimeRelease(large);
    expect(bytes.byteLength).toBeLessThanOrEqual(65536);
    let checked = 0;
    await expect(
      downloadedStartup({
        env: {
          WORKER_URL: 'https://worker.test',
          NEXTAUTH_SECRET: secret,
          RUNTIME_RELEASE_BUCKET: {
            async head() {
              checked++;
              return { size: 1 };
            },
          } as unknown as R2Bucket,
        },
        descriptor: new TextDecoder().decode(bytes),
        sandboxId: 'sbx_test',
        allocationId: crypto.randomUUID(),
        deadlineAt: Date.now() + 420000,
      })
    ).rejects.toMatchObject({ permanentReason: 'invalid_configuration' });
    expect(checked).toBe(2);
  });

  it('uses only the bootstrap-selected absolute CLI; absence retains preinstalled PATH behavior', () => {
    expect(selectedRuntimeCli({})).toBe('kilo');
    expect(
      selectedRuntimeCli({
        KILO_RUNTIME_CLI_PATH: '/opt/kilo-cloud/cli/hash/generation/package/bin/kilo',
      })
    ).toBe('/opt/kilo-cloud/cli/hash/generation/package/bin/kilo');
    for (const path of ['kilo', '/tmp/kilo', '/opt/kilo-cloud/cli/../kilo'])
      expect(() => selectedRuntimeCli({ KILO_RUNTIME_CLI_PATH: path })).toThrow(
        'Invalid selected runtime CLI'
      );
  });
});

describe('runtime harness selection', () => {
  const webRoute = { ...orgRoute, billingOrigin: 'cloud-agent-web' };
  const webCohort = { ...isolatedCohort, preparingRoutes: [webRoute] };
  const kilo2Env = {
    ...scopedEnv,
    RUNTIME_KILO2_ORG_IDS: interactiveOrgId,
    RUNTIME_RELEASE_DESCRIPTOR_KILO2: kilo2Text,
  };
  const bucket = {
    async head() {
      return { size: 1 };
    },
  } as unknown as R2Bucket;
  const render = (value: string, harness?: 'kilo' | 'kilo2') =>
    downloadedStartup({
      harness,
      env: {
        WORKER_URL: 'https://worker.test',
        NEXTAUTH_SECRET: secret,
        RUNTIME_RELEASE_BUCKET: bucket,
      },
      descriptor: value,
      sandboxId: 'sbx_test',
      allocationId: crypto.randomUUID(),
      deadlineAt: Date.now() + 420000,
    });
  const execLine = (command: { argv: readonly string[] }) =>
    command.argv[2]?.split('\n').findLast(line => line.startsWith('exec ')) ?? '';

  it('derives the harness from the release CLI executable', () => {
    expect(runtimeReleaseHarness(descriptor)).toBe('kilo');
    expect(runtimeReleaseHarness(kilo2Descriptor)).toBe('kilo2');
    expect(runtimeReleaseHarness({ ...descriptor, cliExecutable: 'kilo2/bin/kilo' })).toBe('kilo');
  });
  it('passes the release harness to the main process through the clean environment', async () => {
    expect(execLine(await render(text))).toContain(
      `KILO_RUNTIME_CLI_PATH="$cli_path" KILO_RUNTIME_HARNESS='kilo' `
    );
    expect(execLine(await render(kilo2Text, 'kilo2'))).toContain(
      `KILO_RUNTIME_CLI_PATH="$cli_path" KILO_RUNTIME_HARNESS='kilo2' `
    );
  });
  it('rejects a release for another harness than the sandbox stored', async () => {
    await expect(render(kilo2Text)).rejects.toMatchObject({
      permanentReason: 'invalid_configuration',
    });
    await expect(render(text, 'kilo2')).rejects.toMatchObject({
      permanentReason: 'invalid_configuration',
    });
  });
  it('requires the actual content-addressed runtime to declare fresh allocation support', async () => {
    const release: RuntimeReleaseDescriptor = {
      ...descriptor,
      freshAllocation: FRESH_ALLOCATION_VERSION,
    };
    const start = async (value: RuntimeReleaseDescriptor, inline = false) => {
      const bytes = serializeRuntimeRelease(value);
      const digest = await crypto.subtle.digest('SHA-256', new Uint8Array(bytes).buffer);
      return downloadedStartup({
        requireFreshAllocation: true,
        env: {
          WORKER_URL: 'https://worker.test',
          NEXTAUTH_SECRET: secret,
          RUNTIME_RELEASE_BUCKET: {
            async head() {
              return { size: 1 };
            },
            async get() {
              return { size: bytes.length, body: new Blob([new Uint8Array(bytes)]).stream() };
            },
          } as unknown as R2Bucket,
        },
        descriptor: inline ? new TextDecoder().decode(bytes) : Buffer.from(digest).toString('hex'),
        sandboxId: isolatedSandboxId,
        allocationId: crypto.randomUUID(),
        deadlineAt: Date.now() + 10_000,
      });
    };
    await expect(start(descriptor)).rejects.toMatchObject({
      permanentReason: 'invalid_configuration',
    });
    await expect(start(release, true)).rejects.toMatchObject({
      permanentReason: 'invalid_configuration',
    });
    await expect(
      start({ ...kilo2Descriptor, freshAllocation: FRESH_ALLOCATION_VERSION })
    ).rejects.toMatchObject({ permanentReason: 'invalid_configuration' });
    await expect(start(release)).resolves.toMatchObject({ runtimeArtifactHashes: hashes });
  });
  it('uses the Sandbox v1 Kilo2 descriptor for isolated provider readiness', async () => {
    const bytes = serializeRuntimeRelease({
      ...kilo2Descriptor,
      freshAllocation: FRESH_ALLOCATION_VERSION,
    });
    const digest = await crypto.subtle.digest('SHA-256', new Uint8Array(bytes).buffer);
    const env = {
      ENVIRONMENT: 'development',
      WORKER_URL: 'https://worker.test',
      NEXTAUTH_SECRET: secret,
      RUNTIME_RELEASE_DESCRIPTOR: text,
      RUNTIME_RELEASE_DESCRIPTOR_KILO2: Buffer.from(digest).toString('hex'),
      RUNTIME_HANDLE_ISSUER: 'uts',
      SANDBOX_GRANT_ISSUER: 'uts',
      SESSION_SYNC: {},
      STS: { mintTokens() {} },
      SANDBOX_CONTAINERS: {
        getByName: () => ({
          async supportsIsolatedReadOnlyRepository() {
            return true;
          },
        }),
      },
      RUNTIME_RELEASE_BUCKET: {
        async head() {
          return { size: 1 };
        },
        async get() {
          return { size: bytes.length, body: new Blob([new Uint8Array(bytes)]).stream() };
        },
      },
    } as unknown as Env;
    const gateway = vi.fn(() =>
      Promise.resolve(Response.json({ isolatedRepositoryInferenceVersion: 1 }))
    );
    vi.stubGlobal('fetch', gateway);
    await expect(supportsIsolatedReadOnlyRepository(env, isolatedSandboxId)).resolves.toBe(true);
    expect(gateway).toHaveBeenCalledWith(
      expect.objectContaining({ pathname: '/api/v1/isolated/ready' }),
      expect.objectContaining({ redirect: 'manual' })
    );
    gateway.mockImplementationOnce(() =>
      Promise.resolve(Response.json({ isolatedRepositoryInferenceVersion: 0 }))
    );
    await expect(supportsIsolatedReadOnlyRepository(env, isolatedSandboxId)).resolves.toBe(false);
    await expect(
      supportsIsolatedReadOnlyRepository(
        { ...env, RUNTIME_RELEASE_DESCRIPTOR_KILO2: undefined },
        isolatedSandboxId
      )
    ).resolves.toBe(false);
    vi.unstubAllGlobals();
  });
  it('selects v2 only for web routes that all belong to one listed organization', () => {
    expect(newSandboxHarness(kilo2Env, 'cloudflare-containers', webCohort)).toBe('kilo2');
    expect(newSandboxHarness(kilo2Env, 'aws-ec2', { preparingRoutes: [webRoute] })).toBe('kilo2');
    for (const preparingRoutes of [
      [{ ...webRoute, orgId: otherOrgId }],
      [{}],
      [webRoute, { ...webRoute, orgId: otherOrgId }],
      [],
    ])
      expect(
        newSandboxHarness(kilo2Env, 'cloudflare-containers', { ...webCohort, preparingRoutes })
      ).toBe('kilo');
    expect(
      newSandboxHarness(kilo2Env, 'cloudflare-containers', {
        ...webCohort,
        sandboxKind: 'shared',
      })
    ).toBe('kilo');
  });
  it.each([undefined, '', otherOrgId])(
    'selects v2 for web accounts with organization %s when the scope is all accounts',
    orgId => {
      const env = { ...kilo2Env, RUNTIME_KILO2_ORG_IDS: '*' };
      for (const provider of ['cloudflare-containers', 'aws-ec2'] as const) {
        expect(
          newSandboxHarness(env, provider, {
            ...webCohort,
            preparingRoutes: [{ billingOrigin: 'cloud-agent-web', orgId }],
          })
        ).toBe('kilo2');
      }
    }
  );
  it('keeps v1 for missing routes and non-isolated native sandboxes with all accounts enabled', () => {
    const env = { ...kilo2Env, RUNTIME_KILO2_ORG_IDS: '*' };
    for (const provider of ['cloudflare-containers', 'aws-ec2'] as const) {
      expect(newSandboxHarness(env, provider)).toBe('kilo');
      expect(newSandboxHarness(env, provider, { ...webCohort, preparingRoutes: [] })).toBe('kilo');
    }
    expect(
      newSandboxHarness(env, 'cloudflare-containers', { ...webCohort, sandboxKind: 'shared' })
    ).toBe('kilo');
  });
  it.each(['code-review', 'desktop', 'agent-manager', 'slack', 'unknown', '', undefined])(
    'keeps v1 regardless of account scope when the origin is %s',
    billingOrigin => {
      const route = { ...webRoute, billingOrigin, createdOnPlatform: 'cloud-agent-web' };
      for (const provider of ['cloudflare-containers', 'aws-ec2'] as const) {
        for (const preparingRoutes of [[route], [webRoute, route], [route, webRoute]]) {
          for (const ids of [interactiveOrgId, '*'])
            expect(
              newSandboxHarness({ ...kilo2Env, RUNTIME_KILO2_ORG_IDS: ids }, provider, {
                ...webCohort,
                preparingRoutes,
              })
            ).toBe('kilo');
        }
      }
    }
  );
  it.each([
    'cloud-agent-web',
    'code-review',
    'desktop',
    'agent-manager',
    'slack',
    'cloud-agent',
    undefined,
  ])('selects v2 from origin %s for an all-session organization', billingOrigin => {
    const env = { ...kilo2Env, RUNTIME_KILO2_ALL_SESSION_ORG_IDS: interactiveOrgId };
    for (const provider of ['cloudflare-containers', 'aws-ec2'] as const)
      expect(
        newSandboxHarness(env, provider, {
          ...webCohort,
          preparingRoutes: [{ ...orgRoute, billingOrigin }],
        })
      ).toBe('kilo2');
  });
  it('keeps v1 outside the all-session scope and for mixed or missing cohorts', () => {
    const env = { ...kilo2Env, RUNTIME_KILO2_ALL_SESSION_ORG_IDS: otherOrgId };
    const reviewRoute = { ...orgRoute, billingOrigin: 'code-review' };
    for (const preparingRoutes of [
      [reviewRoute],
      [{ ...reviewRoute, orgId: otherOrgId }],
      [reviewRoute, { ...reviewRoute, orgId: otherOrgId }],
      [{ billingOrigin: 'code-review' }],
      [],
    ])
      expect(
        newSandboxHarness(env, 'cloudflare-containers', { ...webCohort, preparingRoutes })
      ).toBe('kilo');
    expect(
      newSandboxHarness(
        { ...env, RUNTIME_KILO2_ALL_SESSION_ORG_IDS: '*', RUNTIME_KILO2_ORG_IDS: '*' },
        'aws-ec2',
        { ...webCohort, preparingRoutes: [{ billingOrigin: 'code-review' }] }
      )
    ).toBe('kilo2');
  });
  it('admits the code-review native class for an all-session organization', () => {
    const env = { ...kilo2Env, RUNTIME_KILO2_ALL_SESSION_ORG_IDS: interactiveOrgId };
    const preparingRoutes = [{ ...orgRoute, billingOrigin: 'code-review' }];
    expect(
      newSandboxHarness(env, 'cloudflare-containers', {
        ...webCohort,
        preparingRoutes,
        sandboxKind: 'code-review',
      })
    ).toBe('kilo2');
    expect(
      newSandboxHarness(
        { ...env, RUNTIME_KILO2_ALL_SESSION_ORG_IDS: undefined },
        'cloudflare-containers',
        { ...webCohort, preparingRoutes, sandboxKind: 'code-review' }
      )
    ).toBe('kilo');
  });
  it('requires native isolation outside the all-session scope', () => {
    const env = { ...kilo2Env, RUNTIME_KILO2_ALL_SESSION_ORG_IDS: otherOrgId };
    const preparingRoutes = [{ ...orgRoute, billingOrigin: 'code-review' }];
    expect(
      newSandboxHarness(env, 'cloudflare-containers', {
        ...webCohort,
        preparingRoutes,
        sandboxKind: 'shared',
      })
    ).toBe('kilo');
    expect(newSandboxHarness(env, 'aws-ec2', { preparingRoutes })).toBe('kilo');
  });
  it('rejects an invalid all-session organization list', () => {
    expect(() =>
      newSandboxHarness(
        { ...kilo2Env, RUNTIME_KILO2_ALL_SESSION_ORG_IDS: 'not-an-organization' },
        'aws-ec2',
        { ...webCohort, preparingRoutes: [{ ...orgRoute, billingOrigin: 'code-review' }] }
      )
    ).toThrow('configuration');
  });
  it('keeps v1 when its list is unset or empty and rejects retired startup paths', () => {
    for (const ids of [undefined, ''])
      expect(
        newSandboxHarness(
          { ...kilo2Env, RUNTIME_KILO2_ORG_IDS: ids },
          'cloudflare-containers',
          webCohort
        )
      ).toBe('kilo');
    expect(() => newSandboxHarness(kilo2Env, 'cloudflare', webCohort)).toThrow(
      RetiredSandboxProviderError
    );
    expect(() =>
      newSandboxHarness(
        { ...kilo2Env, RUNTIME_KILO2_ORG_IDS: `*,${interactiveOrgId}` },
        'cloudflare-containers',
        webCohort
      )
    ).toThrow('configuration');
  });
  it('starts a v2 sandbox only from the v2 release', () => {
    expect(selectStartup(kilo2Env, 'cloudflare-containers', isolatedCohort, 'kilo2')).toEqual({
      ...scopedDownloaded,
      descriptor: kilo2Text,
    });
    expect(selectStartup(kilo2Env, 'cloudflare-containers', isolatedCohort, 'kilo')).toEqual(
      scopedDownloaded
    );
    expect(() =>
      selectStartup(
        { ...kilo2Env, RUNTIME_RELEASE_DESCRIPTOR_KILO2: undefined },
        'cloudflare-containers',
        isolatedCohort,
        'kilo2'
      )
    ).toThrow('configuration');
    expect(() =>
      selectStartup(
        { ...kilo2Env, RUNTIME_STARTUP_MODE: 'preinstalled', NATIVE_RUNTIME_IMAGE: 'all-in-one' },
        'cloudflare-containers',
        isolatedCohort,
        'kilo2'
      )
    ).toThrow('configuration');
  });
});

describe('artifact access', () => {
  it('scopes a grant to two hashes, an audience and the exact allocation deadline', () => {
    const expiresAt = Date.now() + 420123;
    const token = mintRuntimeArtifactGrant(hashes, secret, expiresAt);
    const decoded = jwt.decode(token);
    expect(typeof decoded === 'object' && decoded?.exp === expiresAt / 1000).toBe(true);
    expect(validateRuntimeArtifactGrant(`Bearer ${token}`, secret)?.hashes).toEqual(hashes);
    expect(validateRuntimeArtifactGrant(`Bearer ${token}`, 'wrong')).toBeUndefined();
    const logToken = jwt.sign({ type: 'runtime_artifact_read', hashes }, secret, {
      audience: 'cloud-agent-control-log-upload',
      expiresIn: 60,
    });
    expect(validateRuntimeArtifactGrant(`Bearer ${logToken}`, secret)).toBeUndefined();
    const expired = jwt.sign({ type: 'runtime_artifact_read', hashes, exp: 1 }, secret, {
      audience: 'cloud-agent-runtime-artifact-read',
    });
    expect(validateRuntimeArtifactGrant(`Bearer ${expired}`, secret)).toBeUndefined();
    expect(validateRuntimeArtifactGrant(`Bearer ${'x'.repeat(5000)}`, secret)).toBeUndefined();
  });
  it('serves only the selected payload keys and handles unavailable storage', async () => {
    const app = new Hono<HonoContext>();
    registerRuntimeArtifactRoutes(app);
    const keys: string[] = [];
    const env = {
      NEXTAUTH_SECRET: secret,
      RUNTIME_RELEASE_BUCKET: {
        async get(key: string) {
          keys.push(key);
          return { body: 'payload', size: 7 };
        },
      },
    } as unknown as Env;
    const token = mintRuntimeArtifactGrant(hashes, secret, Date.now() + 60000);
    const headers = { Authorization: `Bearer ${token}` };
    expect(
      (await app.request(`/sandbox-artifacts/v1/objects/${hashes[0]}`, { headers }, env)).status
    ).toBe(200);
    expect(
      (await app.request(`/sandbox-artifacts/v1/objects/${'c'.repeat(64)}`, { headers }, env))
        .status
    ).toBe(403);
    expect((await app.request(`/sandbox-artifacts/v1/objects/${hashes[0]}`, {}, env)).status).toBe(
      401
    );
    expect(keys).toEqual([runtimeArtifactObjectKey(hashes[0])]);
  });
  it('reports an unavailable signing secret as retryable', async () => {
    const app = new Hono<HonoContext>();
    registerRuntimeArtifactRoutes(app);
    const env = {
      NEXTAUTH_SECRET: {
        async get() {
          throw new Error('secrets store unavailable');
        },
      },
    } as unknown as Env;
    const token = mintRuntimeArtifactGrant(hashes, secret, Date.now() + 60000);
    const response = await app.request(
      `/sandbox-artifacts/v1/objects/${hashes[0]}`,
      { headers: { Authorization: `Bearer ${token}` } },
      env
    );
    expect(response.status).toBe(503);
  });
});

describe('startup failure admission', () => {
  it('rejects unsigned and cross-sandbox bindings before DO lookup', async () => {
    const app = new Hono<HonoContext>();
    registerStartupFailureRoute(app);
    let lookups = 0;
    const env = {
      NEXTAUTH_SECRET: secret,
      SANDBOX_CONTROL: {
        getByName() {
          lookups++;
          throw new Error('must not look up');
        },
      },
    } as unknown as Env;
    const allocationId = crypto.randomUUID();
    const token = mintSandboxLaunchCredential(
      { sandboxId: 'sbx_other', allocationId, credential: 'a'.repeat(64) },
      secret
    );
    for (const Authorization of ['Bearer invalid', `Bearer ${token}`]) {
      const response = await app.request(
        '/sandbox-control/sbx_test/startup-failure',
        {
          method: 'POST',
          headers: { Authorization },
          body: JSON.stringify({ allocationId, code: 'artifact_invalid' }),
        },
        env
      );
      expect(response.status).toBe(401);
    }
    expect(lookups).toBe(0);
  });
  it('requires matching allocation, bounded body and known code before dispatch', async () => {
    const app = new Hono<HonoContext>();
    registerStartupFailureRoute(app);
    let dispatches = 0;
    const env = {
      NEXTAUTH_SECRET: secret,
      SANDBOX_CONTROL: {
        getByName() {
          return {
            async reportStartupFailure() {
              dispatches++;
              return true;
            },
          };
        },
      },
    } as unknown as Env;
    const allocationId = crypto.randomUUID();
    const token = mintSandboxLaunchCredential(
      { sandboxId: 'sbx_test', allocationId, credential: 'a'.repeat(64) },
      secret
    );
    for (const [body, status] of [
      [JSON.stringify({ allocationId, code: 'artifact_invalid' }), 204],
      [JSON.stringify({ allocationId, code: 'environment_restore_unavailable' }), 204],
      [JSON.stringify({ allocationId, code: 'environment_restore_failed' }), 204],
      [
        JSON.stringify({
          allocationId,
          code: 'install_interrupted',
          lock: 'held',
          lockHolderPid: 42,
          lockHolderCommand: 'sh',
          stage: 'lock',
          causeCode: 'ENOSPC',
        }),
        204,
      ],
      [JSON.stringify({ allocationId: crypto.randomUUID(), code: 'artifact_invalid' }), 400],
      [JSON.stringify({ allocationId, code: 'unknown' }), 400],
      [JSON.stringify({ allocationId, code: 'install_interrupted', lock: 'unknown' }), 400],
      [
        // Text outside the fixed vocabularies cannot fail the report; the
        // boundary replaces it with `unknown` instead of forwarding it.
        JSON.stringify({
          allocationId,
          code: 'install_interrupted',
          lockHolderCommand: 'customer process',
          stage: 'customer_step',
          causeCode: 'E_CUSTOM',
        }),
        204,
      ],
      ['x'.repeat(1025), 413],
    ] as const)
      expect(
        (
          await app.request(
            '/sandbox-control/sbx_test/startup-failure',
            { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body },
            env
          )
        ).status
      ).toBe(status);
    expect(dispatches).toBe(5);
  });
  it('propagates Durable Object RPC failures to the app error handler', async () => {
    const app = new Hono<HonoContext>();
    let handled: unknown;
    app.onError((err, c) => {
      handled = err;
      return c.text('Internal error', 500);
    });
    registerStartupFailureRoute(app);
    const failure = new Error('Durable Object unavailable');
    const env = {
      NEXTAUTH_SECRET: secret,
      SANDBOX_CONTROL: {
        getByName() {
          throw failure;
        },
      },
    } as unknown as Env;
    const allocationId = crypto.randomUUID();
    const token = mintSandboxLaunchCredential(
      { sandboxId: 'sbx_test', allocationId, credential: 'a'.repeat(64) },
      secret
    );
    const response = await app.request(
      '/sandbox-control/sbx_test/startup-failure',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ allocationId, code: 'artifact_invalid' }),
      },
      env
    );
    expect(response.status).toBe(500);
    expect(handled).toBe(failure);
  });
  it('forwards the bounded lock diagnostic for the failure line', async () => {
    const app = new Hono<HonoContext>();
    registerStartupFailureRoute(app);
    const forwarded: unknown[] = [];
    const env = {
      NEXTAUTH_SECRET: secret,
      SANDBOX_CONTROL: {
        getByName() {
          return {
            async reportStartupFailure(input: unknown) {
              forwarded.push(input);
              return true;
            },
          };
        },
      },
    } as unknown as Env;
    const allocationId = crypto.randomUUID();
    const token = mintSandboxLaunchCredential(
      { sandboxId: 'sbx_test', allocationId, credential: 'a'.repeat(64) },
      secret
    );
    const response = await app.request(
      '/sandbox-control/sbx_test/startup-failure',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          allocationId,
          code: 'install_interrupted',
          lock: 'held',
          lockHolderPid: 42,
          lockHolderCommand: 'sh',
          stage: 'lock',
        }),
      },
      env
    );
    expect(response.status).toBe(204);
    expect(forwarded).toEqual([
      {
        allocationId,
        code: 'install_interrupted',
        credential: 'a'.repeat(64),
        lock: 'held',
        lockHolderPid: 42,
        lockHolderCommand: 'sh',
        stage: 'lock',
      },
    ]);
  });
  it('replaces text outside the fixed diagnostic vocabulary with unknown', () => {
    const parsed = startupFailureReportSchema.parse({
      allocationId: crypto.randomUUID(),
      code: 'install_interrupted',
      lock: 'held',
      lockHolderPid: 12,
      lockHolderCommand: 'customer-process',
      stage: 'customer_step',
      causeCode: 'E_CUSTOM',
    });
    expect(parsed).toMatchObject({
      lockHolderCommand: 'unknown',
      stage: 'unknown',
      causeCode: 'unknown',
    });
  });
  it.each([
    ['a number', 42],
    ['an object', { name: 'sh' }],
    ['an array', ['sh']],
    ['null', null],
    ['a boolean', true],
  ])('replaces %s diagnostic value with unknown', (_label, value) => {
    const parsed = startupFailureReportSchema.parse({
      allocationId: crypto.randomUUID(),
      code: 'install_interrupted',
      lockHolderCommand: value,
      stage: value,
      causeCode: value,
    });
    expect(parsed).toMatchObject({
      lockHolderCommand: 'unknown',
      stage: 'unknown',
      causeCode: 'unknown',
    });
  });
  it('rejects an unknown diagnostic key', () => {
    expect(
      startupFailureReportSchema.safeParse({
        allocationId: crypto.randomUUID(),
        code: 'install_interrupted',
        processName: 'customer-process',
      }).success
    ).toBe(false);
  });
  it('maps only permanent codes to the public pre-dispatch contract', () => {
    for (const value of Object.values(STARTUP_FAILURES)) {
      if (value.reason !== null)
        expect(classifyControlPlaneFailure(value.reason, 'pre_dispatch', 'failed')).toEqual({
          stage: 'pre_dispatch',
          code: 'wrapper_start_failed',
        });
    }
    expect(STARTUP_FAILURES.base_incompatible.reason).toBeNull();
    // The exhausted-retry reason is not a startup code, so the loop above never
    // covers it: pin its telemetry classification exactly.
    expect(classifyControlPlaneFailure('runtime_startup_failed', 'pre_dispatch', 'failed')).toEqual(
      {
        stage: 'pre_dispatch',
        code: 'wrapper_start_failed',
      }
    );
  });
});

describe('startup failure body reads', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const allocationId = '00000000-0000-4000-8000-000000000003';

  function setup() {
    const app = new Hono<HonoContext>();
    registerStartupFailureRoute(app);
    const reportStartupFailure = vi.fn().mockResolvedValue(true);
    const env = {
      NEXTAUTH_SECRET: secret,
      SANDBOX_CONTROL: {
        getByName() {
          return { reportStartupFailure };
        },
      },
    } as unknown as Env;
    const token = mintSandboxLaunchCredential(
      { sandboxId: 'sbx_test', allocationId, credential: 'a'.repeat(64) },
      secret
    );
    const send = (body: BodyInit, init: RequestInit = {}) =>
      Promise.resolve(
        app.request(
          '/sandbox-control/sbx_test/startup-failure',
          {
            method: 'POST',
            ...init,
            headers: {
              Authorization: `Bearer ${token}`,
              ...((init.headers as Record<string, string> | undefined) ?? {}),
            },
            body,
          },
          env
        )
      );
    return { send, reportStartupFailure };
  }

  function settleWithinTurn<T>(promise: Promise<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      const handle = setImmediate(() => reject(new Error('Request did not settle')));
      promise.then(
        value => {
          clearImmediate(handle);
          resolve(value);
        },
        error => {
          clearImmediate(handle);
          reject(error);
        }
      );
    });
  }

  function stallingStream() {
    let markStarted!: () => void;
    const started = new Promise<void>(resolve => {
      markStarted = resolve;
    });
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>(
      {
        pull() {
          markStarted();
          return new Promise<void>(() => {});
        },
        cancel,
      },
      { highWaterMark: 0 }
    );
    return { stream, started, cancel };
  }

  function erroringStream(error: Error) {
    let pulls = 0;
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (pulls === 1) {
          controller.enqueue(new Uint8Array([1]));
          return;
        }
        controller.error(error);
      },
    });
  }

  it('returns 408 when the body stalls past the ten-second deadline', async () => {
    const { send, reportStartupFailure } = setup();
    const { stream, started, cancel } = stallingStream();
    const pending = send(stream, { duplex: 'half' } as RequestInit);
    await started;
    await vi.advanceTimersByTimeAsync(9_999);
    const early = await Promise.race([
      pending.then(() => 'settled' as const),
      Promise.resolve('pending' as const),
    ]);
    expect(early).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    const response = await settleWithinTurn(pending);
    expect(response.status).toBe(408);
    expect(reportStartupFailure).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledOnce();
    expect(stream.locked).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('returns 400 when the request aborts mid-read', async () => {
    const { send, reportStartupFailure } = setup();
    const controller = new AbortController();
    const { stream, started, cancel } = stallingStream();
    const pending = send(stream, { signal: controller.signal, duplex: 'half' } as RequestInit);
    await started;
    controller.abort();
    const response = await settleWithinTurn(pending);
    expect(response.status).toBe(400);
    expect(reportStartupFailure).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledOnce();
    expect(stream.locked).toBe(false);
  });

  it('returns 400 for a pre-aborted request without dispatching', async () => {
    const { send, reportStartupFailure } = setup();
    const controller = new AbortController();
    controller.abort();
    const response = await settleWithinTurn(
      send(JSON.stringify({ allocationId, code: 'artifact_invalid' }), {
        signal: controller.signal,
      })
    );
    expect(response.status).toBe(400);
    expect(reportStartupFailure).not.toHaveBeenCalled();
  });

  it('returns 400 when the body stream fails after a partial chunk', async () => {
    const { send, reportStartupFailure } = setup();
    const stream = erroringStream(new Error('stream reset'));
    const response = await settleWithinTurn(send(stream, { duplex: 'half' } as RequestInit));
    expect(response.status).toBe(400);
    expect(reportStartupFailure).not.toHaveBeenCalled();
    expect(stream.locked).toBe(false);
  });

  it('returns 413 when a streamed body exceeds the cap without Content-Length', async () => {
    const { send, reportStartupFailure } = setup();
    const chunk = new Uint8Array(512).fill(0x20);
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (sent > 2048) return controller.close();
          sent += chunk.byteLength;
          controller.enqueue(chunk);
        },
      },
      { highWaterMark: 0 }
    );
    const response = await settleWithinTurn(send(stream, { duplex: 'half' } as RequestInit));
    expect(response.status).toBe(413);
    expect(reportStartupFailure).not.toHaveBeenCalled();
  });

  it('returns 400 for an invalid JSON body without dispatching', async () => {
    const { send, reportStartupFailure } = setup();
    const response = await send('not json');
    expect(response.status).toBe(400);
    expect(reportStartupFailure).not.toHaveBeenCalled();
  });
});
