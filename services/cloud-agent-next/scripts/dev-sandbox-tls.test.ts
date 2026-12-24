import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, URL } from 'node:url';
import { expect, it } from 'vitest';

it('uses the same Miniflare build as the Wrangler config adapter', () => {
  const require = createRequire(import.meta.url);
  const requireFromWrangler = createRequire(require.resolve('wrangler'));
  expect(require.resolve('miniflare/package.json')).toBe(
    requireFromWrangler.resolve('miniflare/package.json')
  );
});

it('serves synthetic preflight and shuts down when started outside the service directory', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'sandbox-dev-listener-'));
  const checkout = join(directory, 'checkout');
  const service = join(checkout, 'services', 'cloud-agent-next');
  const launcher = join(service, 'scripts', 'dev-sandbox-tls.ts');
  const registryHelper = join(checkout, 'dev', 'local');
  const serviceName = 'cloud-agent-next-sandbox-v1.development.kilo.invalid';
  const token = 'synthetic-tls-workflow-token';
  const organizationId = crypto.randomUUID();
  const certificate = join(directory, 'cert.pem');
  const key = join(directory, 'key.pem');
  const config = fileURLToPath(new URL('../wrangler.jsonc', import.meta.url));
  const sdk = new URL('../../../packages/sandbox-sdk/src/development.ts', import.meta.url).href;
  const tsx = import.meta.resolve('tsx');
  let stop: (() => Promise<unknown[]>) | undefined;
  try {
    await Promise.all([
      mkdir(join(service, 'scripts'), { recursive: true }),
      mkdir(registryHelper, { recursive: true }),
    ]);
    await Promise.all([
      copyFile(config, join(service, 'wrangler.jsonc')),
      copyFile(fileURLToPath(new URL('./dev-sandbox-tls.ts', import.meta.url)), launcher),
      copyFile(
        fileURLToPath(new URL('../../../dev/local/wrangler-registry.ts', import.meta.url)),
        join(registryHelper, 'wrangler-registry.ts')
      ),
      symlink(
        fileURLToPath(new URL('../node_modules', import.meta.url)),
        join(service, 'node_modules'),
        'junction'
      ),
      writeFile(join(service, 'package.json'), '{"type":"module"}'),
    ]);
    await writeFile(
      join(directory, 'index.js'),
      `
      import { DurableObject } from 'cloudflare:workers';
      export default { async fetch(request, env) {
        if (env.ENVIRONMENT !== 'development' ||
            request.headers.get('authorization') !== ${JSON.stringify(`Bearer ${token}`)} ||
            request.headers.get('x-kilocode-organizationid') !== ${JSON.stringify(organizationId)}) {
          return new Response(null, { status: 401 });
        }
        if (request.method !== 'POST' || new URL(request.url).pathname !== '/v1/sandboxes/preflight' ||
            (await request.json()).repositoryPolicy !== 'isolated-read-only') {
          return new Response(null, { status: 400 });
        }
        const id = env.SANDBOX_CONTAINERS.idFromName('preflight-fixture');
        if (await env.SANDBOX_CONTAINERS.get(id).hasContainer()) {
          return new Response(null, { status: 500 });
        }
        return Response.json({ error: {
          kind: 'Unavailable', code: 'repository_policy_unavailable',
          message: 'Synthetic provider refusal', retryable: true, details: null,
        } }, { status: 503 });
      } };
      export class StreamTicketNonceDO {};
      export class UserKiloFacade {};
      export class SandboxControl {};
      export class SandboxSession {};
      export class CloudAgentWorkspace {};
      export class SandboxContainers extends DurableObject {
        hasContainer() { return Boolean(this.ctx.container); }
      }
      export class SandboxContainment {};
      export class SandboxSmallContainment {};
      export class EnvironmentBuild {};
      export class VercelSnapshotBuild {};
      export class PreviewTunnel {};
      export class AwsStackProxy {};
    `
    );
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:P-256',
        '-nodes',
        '-days',
        '1',
        '-subj',
        `/CN=${serviceName}`,
        '-addext',
        `subjectAltName=DNS:${serviceName}`,
        '-addext',
        'basicConstraints=critical,CA:FALSE',
        '-addext',
        'extendedKeyUsage=serverAuth',
        '-keyout',
        key,
        '-out',
        certificate,
      ],
      { stdio: 'ignore' }
    );

    const child = spawn(
      process.execPath,
      ['--import', tsx, launcher, '.', 'cert.pem', 'key.pem', '0'],
      {
        cwd: directory,
        env: {
          ...process.env,
          CI: 'true',
          CLOUDFLARE_DEV_REGISTRY_PATH: '',
          WRANGLER_REGISTRY_PATH: '',
          WRANGLER_SEND_METRICS: 'false',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );
    const lines = createInterface({ input: child.stdout });
    const closed = once(child, 'close');
    stop = async () => {
      lines.close();
      child.kill('SIGTERM');
      return closed;
    };
    let errors = '';
    child.stderr.setEncoding('utf8').on('data', (data: string) => {
      errors += data;
    });
    const listening = new Promise<URL>((resolve, reject) => {
      lines.on('line', line => {
        const address = /^Sandbox v1 development listener: (https:\/\/127\.0\.0\.1:\d+)$/.exec(
          line
        )?.[1];
        if (address) resolve(new URL(address));
      });
      void closed.then(
        () => reject(new Error(`Sandbox TLS launcher stopped before it was ready: ${errors}`)),
        reject
      );
      AbortSignal.timeout(20_000).addEventListener(
        'abort',
        () => reject(new Error('Timed out starting the Sandbox TLS launcher')),
        { once: true }
      );
    });

    const port = Number((await listening).port);
    await access(join(checkout, '.wrangler', 'dev-registry'));
    execFileSync(
      process.execPath,
      [
        '--import',
        tsx,
        '--input-type=module',
        '-e',
        `
      import assert from 'node:assert/strict';
      import { readFileSync } from 'node:fs';
      import { createDevelopmentSandboxClient } from ${JSON.stringify(sdk)};
      const client = createDevelopmentSandboxClient({
        port: ${port},
        certificate: readFileSync(${JSON.stringify(certificate)}, 'utf8'),
        organizationId: ${JSON.stringify(organizationId)},
        token: ${JSON.stringify(token)},
      });
      await assert.rejects(client.sandboxes.preflight({
        repositoryPolicy: 'isolated-read-only',
        repositories: [{ platform: 'github', fullName: 'example/source', branch: 'main' }],
      }, { timeoutMs: 3_000 }), { status: 503, code: 'repository_policy_unavailable' });
    `,
      ],
      { timeout: 5_000 }
    );
    const exit = await stop();
    stop = undefined;
    expect([0, 143], errors).toContain(exit[0]);
    expect(exit[1], errors).toBeNull();
  } finally {
    try {
      await stop?.();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}, 15_000);
