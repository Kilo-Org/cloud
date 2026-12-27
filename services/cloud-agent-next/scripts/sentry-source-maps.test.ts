import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { SourceMap, type SourceMapPayload } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parse } from 'jsonc-parser';
import type { ErrorEvent } from '@sentry/core';
import { RUNTIME_DISTRIBUTION, WRAPPER_BUNDLES } from '../src/shared/runtime-distribution.js';
import { controlBundleEntries } from './publish-runtime.js';
import {
  prepareBunSentryArtifact,
  readSentryArtifact,
  runSentryCli,
  sentryUploadConfigured,
  sha256,
  validateSentryArtifacts,
  workerBuildArgs,
} from './sentry-source-maps.js';

const directories: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(
    directories.splice(0).map(directory => rm(directory, { recursive: true, force: true }))
  );
});

async function fixture(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'cloud-agent-sentry-'));
  directories.push(directory);
  return directory;
}

describe('Cloud Agent Sentry build artifacts', () => {
  it('keeps built image, dist, and published runtime bytes identical to injected artifacts', async () => {
    execFileSync('bun', ['run', 'build.ts'], {
      cwd: resolve('wrapper'),
      timeout: 30_000,
      stdio: 'pipe',
    });
    const published = await controlBundleEntries(resolve('.'));
    for (const bundle of WRAPPER_BUNDLES) {
      const canonical = await readFile(resolve('wrapper/dist/sentry', bundle.installName));
      expect(
        (await readFile(resolve('wrapper/dist/runtime', bundle.installName))).equals(canonical)
      ).toBe(true);
      expect((await readFile(resolve('wrapper/dist', bundle.distName))).equals(canonical)).toBe(
        true
      );
      const map = await readFile(resolve('wrapper/dist/sentry', `${bundle.installName}.map`));
      expect(
        (await readFile(resolve('wrapper/dist', `${bundle.installName}.map`))).equals(map)
      ).toBe(true);
      expect((await readFile(resolve('wrapper/dist', `${bundle.distName}.map`))).equals(map)).toBe(
        true
      );
      const entry = published.find(item => item.path === `usr/local/bin/${bundle.installName}`);
      if (!entry) throw new Error(`Missing published runtime bundle: ${bundle.installName}`);
      expect(Buffer.from(entry.bytes).equals(canonical)).toBe(true);
    }
    expect(
      await validateSentryArtifacts('wrapper/dist/sentry', 'wrapper/dist/runtime')
    ).toHaveLength(WRAPPER_BUNDLES.filter(bundle => bundle.installName.endsWith('.js')).length);
  }, 40_000);

  it('requires only the shared auth token to upload', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(sentryUploadConfigured({})).toBe(false);
    expect(sentryUploadConfigured({ SENTRY_AUTH_TOKEN: '' })).toBe(false);
    expect(sentryUploadConfigured({ SENTRY_AUTH_TOKEN: ' \t ' })).toBe(false);
    expect(log).toHaveBeenLastCalledWith(
      expect.stringContaining('SENTRY_AUTH_TOKEN is not configured')
    );
    expect(sentryUploadConfigured({ SENTRY_AUTH_TOKEN: 'shared-web-token' })).toBe(true);
  });

  it('uploads Worker and wrapper maps to the fixed Cloud Agent project', async () => {
    const sourceMaps = await import('./sentry-source-maps.js');
    vi.stubEnv('SENTRY_AUTH_TOKEN', 'shared-web-token');
    vi.stubEnv('SENTRY_ORG', 'unrelated-org');
    vi.stubEnv('SENTRY_PROJECT', 'unrelated-project');
    vi.spyOn(sourceMaps, 'validateSentryArtifacts').mockResolvedValue([
      {
        file: 'index.js',
        sha256: 'a'.repeat(64),
        mapSha256: 'b'.repeat(64),
        debugId: '2f361bcc-1d43-4fa2-b8d4-c6db9a131c85',
      },
    ]);
    const cli = vi.spyOn(sourceMaps, 'runSentryCli').mockImplementation(() => {});

    await import('./upload-sentry-source-maps.js');

    expect(cli).toHaveBeenCalledTimes(2);
    for (const [index, directory] of ['wrapper/dist/sentry', 'dist/worker'].entries()) {
      expect(cli).toHaveBeenNthCalledWith(index + 1, [
        'sourcemaps',
        'upload',
        '--org',
        'anaconda-nq',
        '--project',
        'kilo-cloud-agent',
        '--strict',
        '--validate',
        '--no-rewrite',
        '--wait-for',
        '120',
        resolve(directory, 'index.js'),
        resolve(directory, 'index.js.map'),
      ]);
    }
  });

  it('uses a dry run with external maps and the actual target environment for the Worker build', () => {
    expect(workerBuildArgs('production')).toEqual([
      'deploy',
      '--dry-run',
      '--outdir',
      'dist/worker',
      '--upload-source-maps',
      '--containers-rollout',
      'none',
    ]);
    expect(workerBuildArgs('staging').slice(-2)).toEqual(['--env', 'staging']);
    expect(workerBuildArgs(undefined)).toEqual(workerBuildArgs('production'));
  });

  it('rejects map IDs without SDK runtime registration', async () => {
    const directory = await fixture();
    await writeFile(join(directory, 'index.js'), 'throw new Error("fixture");');
    await writeFile(
      join(directory, 'index.js.map'),
      JSON.stringify({ debug_id: '2f361bcc-1d43-4fa2-b8d4-c6db9a131c85' })
    );
    await expect(readSentryArtifact(directory, 'index.js')).rejects.toThrow('registration');
  });

  it('injects the release banner after a shebang without shifting source map lines', async () => {
    const directory = await fixture();
    const entry = join(directory, 'index.ts');
    await writeFile(
      entry,
      '#!/usr/bin/env bun\nexport function fixtureCrash() { throw new Error("banner-fixture"); }\nfixtureCrash();\n'
    );
    execFileSync('bun', [
      'build',
      entry,
      '--target=bun',
      '--minify',
      '--sourcemap=external',
      '--outdir',
      directory,
    ]);
    const original = await readFile(join(directory, 'index.js'), 'utf8');
    const release = `cloud-agent-wrapper@${sha256(original)}`;
    await prepareBunSentryArtifact(directory, 'index.js', release);
    const code = await readFile(join(directory, 'index.js'), 'utf8');
    const lines = code.split('\n');
    expect(lines[0]).toBe('#!/usr/bin/env bun');
    expect(lines[1]).toBe(`globalThis.SENTRY_RELEASE = { id: ${JSON.stringify(release)} };`);
    const position = code.indexOf('"banner-fixture"');
    expect(position).toBeGreaterThan(code.indexOf('SENTRY_RELEASE'));
    const preceding = code.slice(0, position).split('\n');
    const entryLocation = new SourceMap(
      JSON.parse(await readFile(join(directory, 'index.js.map'), 'utf8')) as SourceMapPayload
    ).findEntry(preceding.length - 1, preceding.at(-1)?.length ?? 0);
    if (!('originalSource' in entryLocation) || !('originalLine' in entryLocation)) {
      throw new Error('Missing banner fixture source mapping');
    }
    expect(entryLocation.originalSource).toMatch(/index\.ts$/);
    expect(entryLocation.originalLine).toBe(1);
  });

  it('injects registration into actual Bun output and rejects later byte changes', async () => {
    const directory = await fixture();
    const entry = join(directory, 'index.ts');
    await writeFile(entry, 'export function fixtureCrash() { throw new Error("fixture"); }');
    execFileSync('bun', [
      'build',
      entry,
      '--target=bun',
      '--minify',
      '--sourcemap=external',
      '--outdir',
      directory,
    ]);
    const original = await readFile(join(directory, 'index.js'), 'utf8');
    const originalMap = await readFile(join(directory, 'index.js.map'), 'utf8');
    await prepareBunSentryArtifact(directory, 'index.js');
    runSentryCli(['sourcemaps', 'inject', directory]);
    const artifact = await readSentryArtifact(
      directory,
      'index.js',
      `cloud-agent-wrapper@${sha256(original)}`
    );
    await writeFile(join(directory, 'sentry-artifacts.json'), JSON.stringify([artifact]));
    expect(await validateSentryArtifacts(directory)).toEqual([artifact]);
    const registration = (await readFile(join(directory, 'index.js'), 'utf8'))
      .split('\n')
      .find(line => line.includes('_sentryDebugIds'));
    expect(registration).toContain(artifact.debugId);
    if (!registration) throw new Error('Missing registration');
    const context: { _sentryDebugIds?: Record<string, string> } = {};
    runInNewContext(registration, context);
    expect(Object.values(context._sentryDebugIds ?? {})).toContain(artifact.debugId);
    const shippedDirectory = join(directory, 'runtime');
    await mkdir(shippedDirectory);
    const shippedFile = join(shippedDirectory, 'index.js');
    await copyFile(join(directory, 'index.js'), shippedFile);
    expect(await validateSentryArtifacts(directory, shippedDirectory)).toEqual([artifact]);
    const stackOutput = execFileSync(
      'bun',
      [
        '--eval',
        `const { fixtureCrash } = await import(${JSON.stringify(pathToFileURL(shippedFile).href)}); try { fixtureCrash(); } catch (error) { console.log(JSON.stringify({ stack: error.stack, debugIds: globalThis._sentryDebugIds })); }`,
      ],
      { encoding: 'utf8' }
    );
    const observation: { stack: string; debugIds: Record<string, string> } =
      JSON.parse(stackOutput);
    expect(observation.stack).toContain(shippedFile);
    expect(Object.values(observation.debugIds)).toContain(artifact.debugId);
    expect(Object.keys(observation.debugIds).some(stack => stack.includes(shippedFile))).toBe(true);
    const code = await readFile(join(directory, 'index.js'), 'utf8');
    const position = code.indexOf('"fixture"');
    const preceding = code.slice(0, position).split('\n');
    const entryLocation = new SourceMap(
      JSON.parse(await readFile(join(directory, 'index.js.map'), 'utf8')) as SourceMapPayload
    ).findEntry(preceding.length - 1, preceding.at(-1)?.length ?? 0);
    if (!('originalSource' in entryLocation) || !('originalLine' in entryLocation)) {
      throw new Error('Missing fixture source mapping');
    }
    expect(entryLocation.originalSource).toMatch(/index\.ts$/);
    expect(entryLocation.originalLine).toBe(0);
    await writeFile(join(directory, 'index.js'), original);
    await writeFile(join(directory, 'index.js.map'), originalMap);
    await prepareBunSentryArtifact(directory, 'index.js');
    runSentryCli(['sourcemaps', 'inject', directory]);
    expect(await validateSentryArtifacts(directory)).toEqual([artifact]);
    await writeFile(
      join(directory, 'index.js'),
      `${await readFile(join(directory, 'index.js'), 'utf8')}\nvoid 0;`
    );
    await expect(validateSentryArtifacts(directory)).rejects.toThrow('changed after build');
  });

  it('preserves injected Worker bytes and SQL through Wrangler no-bundle', async () => {
    const directory = await fixture();
    const config = join(directory, 'wrangler.jsonc');
    const workerConfig = parse(await readFile(resolve('wrangler.jsonc'), 'utf8')) as {
      rules: { type: string; globs: string[]; fallthrough?: boolean }[];
    };
    await writeFile(
      config,
      JSON.stringify({
        name: 'cloud-agent-sentry-fixture',
        main: 'index.ts',
        compatibility_date: '2026-06-03',
        compatibility_flags: ['nodejs_compat'],
        rules: workerConfig.rules,
      })
    );
    await writeFile(join(directory, 'migration.sql'), 'SELECT 1;');
    await writeFile(
      join(directory, 'index.ts'),
      'import sql from "./migration.sql"; export default { fetch() { return new Response(sql); } };'
    );
    const bundleDirectory = join(directory, 'bundle');
    const deployedDirectory = join(directory, 'deployed');
    const wrangler = resolve('node_modules/.bin/wrangler');
    const options = { env: { ...process.env, CLOUDFLARE_SEND_METRICS: 'false' } };
    execFileSync(
      wrangler,
      [
        'deploy',
        '--config',
        config,
        '--dry-run',
        '--upload-source-maps',
        '--outdir',
        bundleDirectory,
      ],
      options
    );
    runSentryCli(['sourcemaps', 'inject', bundleDirectory]);
    const artifact = await readSentryArtifact(bundleDirectory, 'index.js');
    execFileSync(
      wrangler,
      [
        'deploy',
        join(bundleDirectory, 'index.js'),
        '--no-bundle',
        '--config',
        config,
        '--dry-run',
        '--upload-source-maps',
        '--outdir',
        deployedDirectory,
      ],
      options
    );
    expect(sha256(await readFile(join(deployedDirectory, 'index.js')))).toBe(artifact.sha256);
    const sqlModules = (await readdir(bundleDirectory)).filter(file => file.endsWith('.sql'));
    expect(sqlModules).toHaveLength(1);
    for (const file of sqlModules) {
      expect(await readFile(join(deployedDirectory, file), 'utf8')).toBe('SELECT 1;');
    }
  }, 180_000);

  it('preserves the injected debug ID and usable frames through the compiled Bun SDK and sanitizer', async () => {
    const directory = await fixture();
    const entry = join(directory, 'index.ts');
    const release = `cloud-agent-wrapper@${sha256('compiled-sentry-sdk-smoke')}`;
    await writeFile(
      entry,
      `
import { createWrapperSentryReporter } from ${JSON.stringify(resolve('wrapper/src/sentry.ts'))};
import { Kilo2HttpError } from ${JSON.stringify(resolve('wrapper/src/control-plane/kilo2-api.ts'))};
globalThis.SENTRY_RELEASE = { id: ${JSON.stringify(release)} };
const events = [];
const reporter = await createWrapperSentryReporter({
  env: { CLOUD_AGENT_SENTRY_DSN: 'https://public@o1.ingest.sentry.io/42', CLOUD_AGENT_SENTRY_ENVIRONMENT: 'test' },
  log: () => {},
  transport: () => ({
    send: async envelope => {
      for (const [header, payload] of envelope[1]) {
        if (header.type === 'event') events.push(payload);
      }
      return { statusCode: 200 };
    },
    flush: async () => true,
  }),
});
reporter.capture(new TypeError('private-source-map-message'), { operation: 'startup', allocationId: 'allocation_smoke' });
class CloudAgentFixtureError extends Error {
  constructor() {
    super('private-source-map-message');
    this.name = 'CloudAgentFixtureError';
  }
}
reporter.capture(new CloudAgentFixtureError(), { operation: 'unhandled_rejection', allocationId: 'allocation_smoke' });
const unnamedError = new Kilo2HttpError(500, 'private-source-map-message');
if (Object.hasOwn(unnamedError, 'name')) throw new Error('Expected an error without an own name');
reporter.capture(unnamedError, { operation: 'uncaught_exception' });
await reporter.flush();
console.log(JSON.stringify(events));
`
    );
    execFileSync('bun', [
      'build',
      entry,
      '--target=bun',
      '--minify',
      '--sourcemap=external',
      '--outdir',
      directory,
    ]);
    await prepareBunSentryArtifact(directory, 'index.js');
    runSentryCli(['sourcemaps', 'inject', directory]);
    const artifact = await readSentryArtifact(directory, 'index.js', release);
    const shippedDirectory = join(directory, 'runtime');
    await mkdir(shippedDirectory);
    const shippedFile = join(shippedDirectory, 'index.js');
    await copyFile(join(directory, 'index.js'), shippedFile);
    const events: ErrorEvent[] = JSON.parse(
      execFileSync('bun', [shippedFile], { encoding: 'utf8' })
    );
    expect(events).toHaveLength(3);
    const event = events.find(event => event.contexts?.cloud_agent?.operation === 'startup');
    if (!event) throw new Error('Missing compiled SDK event');
    expect(event.release).toBe(release);
    expect(event.debug_meta?.images).toContainEqual({
      type: 'sourcemap',
      code_file: shippedFile,
      debug_id: artifact.debugId,
    });
    const frames = event.exception?.values?.[0]?.stacktrace?.frames;
    expect(frames).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          filename: shippedFile,
          lineno: expect.any(Number),
          colno: expect.any(Number),
        }),
      ])
    );
    const frame = frames?.find(frame => frame.filename === shippedFile);
    if (typeof frame?.lineno !== 'number' || typeof frame.colno !== 'number') {
      throw new Error('Missing compiled SDK frame location');
    }
    const location = new SourceMap(
      JSON.parse(await readFile(join(directory, 'index.js.map'), 'utf8')) as SourceMapPayload
    ).findEntry(frame.lineno - 1, frame.colno - 1);
    if (!('originalSource' in location)) throw new Error('Missing compiled SDK source mapping');
    expect(location.originalSource).toMatch(/index\.ts$/);
    for (const frame of frames ?? []) {
      for (const key of ['context_line', 'pre_context', 'post_context', 'vars']) {
        expect(frame).not.toHaveProperty(key);
      }
    }
    expect(JSON.stringify(event)).not.toContain('private-source-map-message');
    expect(event.contexts?.cloud_agent).toEqual({
      component: 'wrapper',
      operation: 'startup',
      allocationId: 'allocation_smoke',
      errorClass: 'TypeError',
    });

    const named = events.find(
      event => event.contexts?.cloud_agent?.operation === 'unhandled_rejection'
    );
    expect(named?.contexts?.cloud_agent).toEqual({
      component: 'wrapper',
      operation: 'unhandled_rejection',
      allocationId: 'allocation_smoke',
      errorClass: 'CloudAgentFixtureError',
    });
    expect(named?.fingerprint).toEqual([
      '{{ default }}',
      'CloudAgentFixtureError',
      'operation:unhandled_rejection',
    ]);
    expect(JSON.stringify(named)).not.toContain('private-source-map-message');

    const unnamed = events.find(
      event => event.contexts?.cloud_agent?.operation === 'uncaught_exception'
    );
    expect(unnamed?.tags?.errorClass).toBe('Kilo2HttpError');
    expect(unnamed?.fingerprint).toEqual([
      '{{ default }}',
      'Kilo2HttpError',
      'operation:uncaught_exception',
    ]);
    expect(JSON.stringify(unnamed)).not.toContain('private-source-map-message');
  }, 15_000);

  it('pins @sentry/cli to the workspace catalog release recorded in the lockfile', async () => {
    const workspace = await readFile(resolve('../../pnpm-workspace.yaml'), 'utf8');
    const version = workspace.match(/^ {2}'@sentry\/cli': (\d+\.\d+\.\d+)$/m)?.[1];
    expect(version).toBe('4.8.0');
    const lockfile = await readFile(resolve('../../pnpm-lock.yaml'), 'utf8');
    expect(lockfile).toMatch(
      new RegExp(
        `^  '@sentry/cli@${version}':\\n    resolution: \\{integrity: sha512-[A-Za-z0-9+/=]+\\}$`,
        'm'
      )
    );
    for (const importer of ['apps/mobile', 'services/cloud-agent-next']) {
      const start = lockfile.indexOf(`\n  ${importer}:\n`);
      expect(start).toBeGreaterThan(-1);
      const block = lockfile.slice(start + 1);
      const contentStart = importer.length + 4;
      const relativeEnd = block.slice(contentStart).search(/\n {2}[^ ]/);
      const end = relativeEnd === -1 ? block.length : contentStart + relativeEnd;
      expect(block.slice(0, end)).toMatch(
        /^ {6}'@sentry\/cli':\n {8}specifier: 'catalog:'\n {8}version: 4\.8\.0$/m
      );
    }
  });

  it('keeps the containers image runtime-free and keeps auth tokens out of image definitions', async () => {
    for (const name of ['Dockerfile.containers.runtime-free']) {
      const dockerfile = await readFile(resolve(name), 'utf8');
      expect(dockerfile).not.toContain('COPY wrapper/dist/runtime/');
      expect(dockerfile).not.toContain('bun run build.ts');
      expect(dockerfile).not.toContain('SENTRY_AUTH_TOKEN');
      expect(dockerfile).toContain(`ARG BUN_VERSION="${RUNTIME_DISTRIBUTION.bun}"`);
    }
    const workflow = await readFile(resolve('../../.github/workflows/deploy-workers.yml'), 'utf8');
    const cloudAgentWorkflow = await readFile(
      resolve('../../.github/workflows/deploy-cloud-agent-next.yml'),
      'utf8'
    );
    // Cloud Agent staging lives in its dedicated workflow, which stages its maps
    // for the isolated STS uploader and keeps no legacy secret upload. The shared
    // deploy-workers workflow keeps none of that wiring.
    expect(cloudAgentWorkflow.match(/name: Stage Cloud Agent Sentry source maps/g)).toHaveLength(1);
    expect(
      cloudAgentWorkflow.match(/name: Hand over Cloud Agent Sentry source maps/g)
    ).toHaveLength(1);
    expect(cloudAgentWorkflow.match(/steps\.runtime\.outputs\.command/g)).toHaveLength(2);
    expect(
      cloudAgentWorkflow.match(/dist\/worker\/index\.js --no-bundle --upload-source-maps/g)
    ).toHaveLength(2);
    expect(cloudAgentWorkflow).not.toContain('Upload Cloud Agent Sentry source maps');
    expect(cloudAgentWorkflow).not.toContain('SENTRY_AUTH_TOKEN');
    expect(cloudAgentWorkflow).not.toContain('CLOUD_AGENT_SENTRY_ORG');
    expect(cloudAgentWorkflow).not.toContain('CLOUD_AGENT_SENTRY_PROJECT');
    expect(workflow).not.toContain('name: Stage Cloud Agent Sentry source maps');
    expect(workflow).not.toContain('name: Hand over Cloud Agent Sentry source maps');
    expect(workflow).not.toContain('Upload Cloud Agent Sentry source maps');
    expect(workflow).not.toContain('SENTRY_AUTH_TOKEN');
    expect(workflow).not.toContain('CLOUD_AGENT_SENTRY_ORG');
    expect(workflow).not.toContain('CLOUD_AGENT_SENTRY_PROJECT');
    expect(workflow.match(/name: Deploy to Cloudflare Workers \(retry\)/g)).toHaveLength(4);
  });
});
