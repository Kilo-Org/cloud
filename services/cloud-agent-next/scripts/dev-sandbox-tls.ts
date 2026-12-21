import { readFile, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { convertV4MiniflareOptions, Miniflare, resolveDevRegistryPath } from 'miniflare';
import { unstable_getMiniflareWorkerOptions } from 'wrangler';
import { getWranglerRegistryPath } from '../../../dev/local/wrangler-registry.js';

const [bundle, certPath, keyPath, portText] = process.argv.slice(2);
const port = Number(portText);
if (
  !bundle ||
  !certPath ||
  !keyPath ||
  !portText ||
  !Number.isInteger(port) ||
  port < 0 ||
  port > 65535
) {
  throw new Error('Usage: dev:sandbox-tls <bundle-directory> <certificate.pem> <key.pem> <port>');
}

const { workerOptions, externalWorkers } = unstable_getMiniflareWorkerOptions(
  resolve('wrangler.jsonc'),
  'dev',
  { overrides: { enableContainers: false } }
);
const workerBindings = workerOptions.bindings;
if (
  typeof workerBindings !== 'object' ||
  workerBindings === null ||
  !('ENVIRONMENT' in workerBindings) ||
  workerBindings.ENVIRONMENT !== 'development'
) {
  throw new Error('Sandbox TLS listener requires the development Worker environment.');
}
const modulesRoot = resolve(bundle);
const [httpsCert, httpsKey, files] = await Promise.all([
  readFile(certPath, 'utf8'),
  readFile(keyPath, 'utf8'),
  readdir(modulesRoot),
]);
const { modulesRules: _bundledModuleRules, ...bindings } = workerOptions;
const miniflare = new Miniflare(
  convertV4MiniflareOptions({
    host: '127.0.0.1',
    port,
    https: true,
    httpsCert,
    httpsKey,
    unsafeDevRegistryPath: resolveDevRegistryPath(
      process.env.WRANGLER_REGISTRY_PATH ?? getWranglerRegistryPath(resolve('../..'))
    ),
    workers: [
      {
        ...bindings,
        name: 'cloud-agent-next-sandbox-tls-dev',
        modulesRoot,
        modules: [
          { type: 'ESModule', path: join(modulesRoot, 'index.js') },
          ...files
            .filter(file => file.endsWith('.sql'))
            .map(file => ({ type: 'Text' as const, path: join(modulesRoot, file) })),
        ],
      },
      ...externalWorkers,
    ],
  })
);

try {
  console.log(`Sandbox v1 development listener: ${(await miniflare.ready).origin}`);
  await new Promise<void>(done => {
    process.once('SIGINT', done);
    process.once('SIGTERM', done);
  });
} finally {
  await miniflare.dispose();
}
