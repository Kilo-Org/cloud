import { once } from 'node:events';
import type { Server } from 'node:net';
import { z } from 'zod';
import { awsBucketSchema } from '@kilocode/worker-utils/aws-byoc';
import {
  AWS_STACK_PROXY_VM_PORT,
  awsStackProxyInstallationIdSchema,
} from '@kilocode/worker-utils/aws-stack-proxy';
import { createAwsStackProxyProof } from '@kilocode/worker-utils/aws-stack-proxy-proof';
import {
  createHostCertificates,
  createProxyAuthority,
  type HostTlsMaterial,
} from './host-certificates.js';
import { publicHttpsFetch } from './https-transport.js';
import { createInstanceRole, createProxyAws } from './proxy-aws.js';
import { createPublicResolver } from './resolver.js';
import { createStackLink } from './stack-link.js';
import { createTransparentHttpServer } from './transparent-http.js';
import { createTransparentTlsServer } from './transparent-tls.js';
import { createVmEndpointServer } from './vm-endpoints.js';

/** systemd gives the service this root-only volatile directory. */
const RUNTIME = '/run/kilo-proxy';

/** The stack's user data writes these values to /etc/kilo/proxy.env. */
const configSchema = z.object({
  KILO_ORIGIN: z.string().min(1),
  KILO_INSTALLATION_ID: awsStackProxyInstallationIdSchema,
  KILO_PROXY_ADDRESS: z.ipv4(),
  KILO_LAUNCH_BUCKET: awsBucketSchema,
  KILO_KMS_KEY_ARN: z.string().regex(/^arn:aws:kms:[a-z0-9-]+:\d{12}:key\/[a-f0-9-]{36}$/),
});
const authoritySchema = z.object({ certificate: z.string(), privateKey: z.string() }).strict();
let stage = 'configuration';

/** One CA for the stack's lifetime: the first proxy creates it, later ones reuse it. */
async function stackAuthority(
  aws: ReturnType<typeof createProxyAws>,
  name: string,
  keyId: string
): Promise<HostTlsMaterial> {
  const stored = await aws.readParameter(name);
  if (stored !== undefined) return authoritySchema.parse(JSON.parse(stored));
  const created = await createProxyAuthority(RUNTIME);
  if (await aws.createParameter(name, JSON.stringify(created), keyId)) return created;
  const winner = await aws.readParameter(name);
  if (winner === undefined) throw new Error('Proxy CA unavailable');
  return authoritySchema.parse(JSON.parse(winner));
}

async function listen(server: Server, port: number, address: string) {
  server.listen(port, address);
  await once(server, 'listening');
}

async function startStackProxy() {
  const controller = new AbortController();
  process.once('SIGTERM', () => controller.abort());
  process.once('SIGINT', () => controller.abort());
  const config = configSchema.parse(process.env);
  stage = 'identity';
  const role = createInstanceRole();
  const identity = await role.identity();
  const aws = createProxyAws({ role, identity, bucket: config.KILO_LAUNCH_BUCKET });

  stage = 'authority';
  const certificates = await createHostCertificates(
    RUNTIME,
    await stackAuthority(
      aws,
      `/kilo/${config.KILO_INSTALLATION_ID}/proxy-ca`,
      config.KILO_KMS_KEY_ARN
    )
  );
  const resolve = createPublicResolver();
  const link = createStackLink({
    origin: config.KILO_ORIGIN,
    installationId: config.KILO_INSTALLATION_ID,
    prove: async nonce =>
      createAwsStackProxyProof({
        credentials: await role.credentials(),
        region: identity.region,
        nonce,
      }),
    upstream: publicHttpsFetch(resolve),
    readSecret: (ref, signal) => aws.readSecret(ref, signal),
  });
  const http = createTransparentHttpServer({ leases: link.grants, resolve });
  const tls = createTransparentTlsServer({
    leases: link.grants,
    resolve,
    certificate: hostname => certificates.certificate(hostname),
  });
  const vm = createVmEndpointServer({
    lookup: source => link.grants.lookup(source),
    certificateAuthority: () => certificates.authority,
    launch: (grant, signal) => aws.readLaunch(grant, signal),
    stopped: (grant, signal) => aws.recordStop(grant, signal),
  });
  try {
    stage = 'listen';
    await Promise.all([
      listen(http.server, 80, config.KILO_PROXY_ADDRESS),
      listen(tls.server, 443, config.KILO_PROXY_ADDRESS),
      listen(vm, AWS_STACK_PROXY_VM_PORT, config.KILO_PROXY_ADDRESS),
    ]);
    stage = 'link';
    console.log('Stack proxy ready');
    await link.run(controller.signal);
  } finally {
    http.close();
    tls.close();
    vm.close();
    vm.closeAllConnections();
    link.grants.close();
    await certificates.close();
  }
}

void startStackProxy().catch((error: unknown) => {
  // AWS errors carry a status and code only; none of these messages contain credentials.
  const detail = error instanceof Error ? error.message.slice(0, 300) : 'unknown error';
  console.error(`Stack proxy failed during ${stage}: ${detail}`);
  process.exitCode = 1;
});
