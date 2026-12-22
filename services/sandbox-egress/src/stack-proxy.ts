import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import type { Server } from 'node:net';
import { z } from 'zod';
import {
  AWS_STACK_PROXY_VM_ENDPOINT_SOURCE_PORT_CAPABILITY,
  AWS_STACK_PROXY_VM_PORT,
  awsStackProxyEnvFilePathSchema,
  awsStackProxyEnvKeySchemas,
  awsStackProxyEnvV1Schema,
  awsStackProxyVersionSchema,
} from '@kilocode/worker-utils/aws-stack-proxy';
import { createAwsStackProxyProof } from '@kilocode/worker-utils/aws-stack-proxy-proof';
import { createEgressDiagnostics, type EgressDiagnostics } from './egress-diagnostics.js';
import { isEntrypoint } from './entrypoint.js';
import {
  createHostCertificates,
  createProxyAuthority,
  type HostTlsMaterial,
} from './host-certificates.js';
import { publicHttpsFetch } from './https-transport.js';
import {
  createInstanceRole,
  createProxyAws,
  type InstanceNetworkState,
  type InstanceRole,
} from './proxy-aws.js';
import { createPublicResolver } from './resolver.js';
import { createStackLink, workerOrigin } from './stack-link.js';
import { createTransparentHttpServer } from './transparent-http.js';
import { createTransparentTlsServer } from './transparent-tls.js';
import { createVmEndpointServer } from './vm-endpoints.js';

/** systemd gives the service this root-only volatile directory. */
const RUNTIME = '/run/kilo-proxy';
const DEFAULT_READY_FILE = `${RUNTIME}/ready`;
const DEFAULT_EXPECTED_EGRESS_IP_FILE = `${RUNTIME}/expected-egress-ip`;
const OWNERSHIP_POLL_MS = 2_000;
const MAX_IMDS_POLL_ERRORS = 3;

/** The stack's user data writes these values to /etc/kilo/proxy.env. */
const configSchema = awsStackProxyEnvV1Schema.extend({
  // V1 stacks have no egress allocation, so it stays optional for stack-proxy.
  KILO_EGRESS_ALLOCATION_ID: awsStackProxyEnvKeySchemas.KILO_EGRESS_ALLOCATION_ID.optional(),
  KILO_PROXY_VERSION: awsStackProxyVersionSchema.optional(),
  KILO_READY_FILE: awsStackProxyEnvFilePathSchema.optional(),
  KILO_EXPECTED_EGRESS_IP_FILE: awsStackProxyEnvFilePathSchema.optional(),
  // Rollout gate for host images that still send /launch and /stopped from port >= 1024.
  KILO_VM_ENDPOINT_REQUIRE_PRIVILEGED_PORT:
    awsStackProxyEnvKeySchemas.KILO_VM_ENDPOINT_REQUIRE_PRIVILEGED_PORT.optional(),
});
const authoritySchema = z.object({ certificate: z.string(), privateKey: z.string() }).strict();
let stage = 'configuration';

/**
 * Active ownership monitor for Option B stacks: polls IMDS every 2s so a displaced proxy
 * immediately drops listeners, active connections, grants, and its DO WebSocket link rather than
 * leaking traffic through an ephemeral public IP.
 */
export interface OwnershipMonitor {
  check(): Promise<boolean>;
  stop(): void;
}

export function flushDiagnosticsOnAbort(signal: AbortSignal, diagnostics: EgressDiagnostics) {
  signal.addEventListener('abort', () => diagnostics.flush(), { once: true });
}

export function createOwnershipMonitor(input: {
  readNetworkState: () => Promise<InstanceNetworkState>;
  proxyAddress: string;
  expectedEgressIp: string;
  onLost: (reason: string) => void;
  intervalMs?: number;
  maxConsecutiveErrors?: number;
}): OwnershipMonitor {
  const intervalMs = input.intervalMs ?? OWNERSHIP_POLL_MS;
  const maxErrors = input.maxConsecutiveErrors ?? MAX_IMDS_POLL_ERRORS;
  let stopped = false;
  let consecutiveErrors = 0;
  let inFlight = false;

  async function check(): Promise<boolean> {
    if (stopped || inFlight) return true;
    inFlight = true;
    try {
      const state = await input.readNetworkState();
      consecutiveErrors = 0;
      if (!state.localIpv4s.includes(input.proxyAddress)) {
        stopped = true;
        input.onLost(`lost proxy private address ${input.proxyAddress}`);
        return false;
      }
      if (state.publicIp !== input.expectedEgressIp) {
        stopped = true;
        input.onLost(
          `lost expected egress IP ${input.expectedEgressIp} (observed ${state.publicIp ?? 'none'})`
        );
        return false;
      }
      return true;
    } catch {
      consecutiveErrors += 1;
      if (consecutiveErrors >= maxErrors) {
        stopped = true;
        input.onLost('IMDS ownership check failed repeatedly');
        return false;
      }
      return true;
    } finally {
      inFlight = false;
    }
  }

  const timer = setInterval(() => {
    void check();
  }, intervalMs);
  timer.unref?.();

  return {
    check,
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}

async function readExpectedEgressIp(path: string): Promise<string> {
  const content = (await readFile(path, 'utf8')).trim();
  return z.ipv4().parse(content);
}

async function writeReadyMarker(
  path: string,
  payload: {
    instanceId: string;
    generation: string;
    proxyVersion: string;
    capabilities: readonly string[];
  }
) {
  const tmp = `${path}.tmp-${process.pid}`;
  await writeFile(tmp, JSON.stringify({ ...payload, readyAt: Date.now() }), { mode: 0o600 });
  await rename(tmp, path);
}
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

async function verifyInitialOwnership(
  role: InstanceRole,
  proxyAddress: string,
  expectedEgressIp: string
) {
  const state = await role.networkState();
  if (!state.localIpv4s.includes(proxyAddress) || state.publicIp !== expectedEgressIp)
    throw new Error(
      `Proxy does not own ${proxyAddress} and ${expectedEgressIp} (observed public ${state.publicIp ?? 'none'})`
    );
}

async function startStackProxy() {
  const controller = new AbortController();
  process.once('SIGTERM', () => controller.abort());
  process.once('SIGINT', () => controller.abort());
  const config = configSchema.parse(process.env);
  const readyFile = config.KILO_READY_FILE ?? DEFAULT_READY_FILE;
  const expectedIpFile = config.KILO_EXPECTED_EGRESS_IP_FILE ?? DEFAULT_EXPECTED_EGRESS_IP_FILE;
  const proxyVersion = config.KILO_PROXY_VERSION ?? 'baked';
  const generation = randomUUID();
  await rm(readyFile, { force: true });

  stage = 'identity';
  const role = createInstanceRole();
  const identity = await role.identity();
  const expectedEgressIp = config.KILO_EGRESS_ALLOCATION_ID
    ? await readExpectedEgressIp(expectedIpFile)
    : undefined;
  if (expectedEgressIp) {
    stage = 'ownership';
    await verifyInitialOwnership(role, config.KILO_PROXY_ADDRESS, expectedEgressIp);
  }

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
    proxyVersion,
    generation,
    prove: async nonce =>
      createAwsStackProxyProof({
        credentials: await role.credentials(),
        region: identity.region,
        nonce,
      }),
    upstream: publicHttpsFetch(resolve),
    readSecret: (ref, signal) => aws.readSecret(ref, signal),
    onReady: () => {
      if (controller.signal.aborted) return;
      void writeReadyMarker(readyFile, {
        instanceId: identity.instanceId,
        generation,
        proxyVersion,
        capabilities: [AWS_STACK_PROXY_VM_ENDPOINT_SOURCE_PORT_CAPABILITY],
      }).catch(() => {});
    },
    onDisconnected: () => {
      void rm(readyFile, { force: true }).catch(() => {});
    },
  });
  const diagnostics = createEgressDiagnostics({
    workerHost: workerOrigin(config.KILO_ORIGIN).hostname,
    onReport: report => {
      link.publishEgressDiagnostics(report);
    },
  });
  flushDiagnosticsOnAbort(controller.signal, diagnostics);
  const http = createTransparentHttpServer({ leases: link.grants, resolve, diagnostics });
  const tls = createTransparentTlsServer({
    leases: link.grants,
    resolve,
    certificate: hostname => certificates.certificate(hostname),
    diagnostics,
  });
  const vm = createVmEndpointServer({
    lookup: source => link.grants.lookup(source),
    certificateAuthority: () => certificates.authority,
    launch: (grant, signal) => aws.readLaunch(grant, signal),
    stopped: (grant, signal) => aws.recordStop(grant, signal),
    gitSign: (grant, handle, commitBytes, signal) =>
      link.gitSign(grant, handle, commitBytes, signal),
    requirePrivilegedSourcePort: config.KILO_VM_ENDPOINT_REQUIRE_PRIVILEGED_PORT === 'true',
  });
  let ownershipMonitor: OwnershipMonitor | undefined;
  try {
    stage = 'listen';
    await Promise.all([
      listen(http.server, 80, config.KILO_PROXY_ADDRESS),
      listen(tls.server, 443, config.KILO_PROXY_ADDRESS),
      listen(vm, AWS_STACK_PROXY_VM_PORT, config.KILO_PROXY_ADDRESS),
    ]);
    if (expectedEgressIp) {
      ownershipMonitor = createOwnershipMonitor({
        readNetworkState: () => role.networkState(),
        proxyAddress: config.KILO_PROXY_ADDRESS,
        expectedEgressIp,
        onLost: reason => {
          console.error(`Stack proxy lost ownership: ${reason}`);
          void rm(readyFile, { force: true }).catch(() => {});
          controller.abort();
        },
      });
    }
    stage = 'link';
    console.log('Stack proxy ready');
    await link.run(controller.signal);
  } finally {
    ownershipMonitor?.stop();
    await rm(readyFile, { force: true }).catch(() => {});
    http.close();
    tls.close();
    diagnostics.close();
    vm.close();
    vm.closeAllConnections();
    link.grants.close();
    await certificates.close();
  }
}

if (isEntrypoint(process.argv[1], import.meta.url)) {
  void startStackProxy().catch((error: unknown) => {
    // AWS errors carry a status and code only; none of these messages contain credentials.
    const detail = error instanceof Error ? error.message.slice(0, 300) : 'unknown error';
    console.error(`Stack proxy failed during ${stage}: ${detail}`);
    process.exitCode = 1;
  });
}
