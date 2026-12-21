import { env, runInDurableObject } from 'cloudflare:test';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { expect } from 'vitest';
import type { SandboxControlV2 } from '../../../src/control-plane/sandbox/sandbox-do.js';
import { allocation as allocationTable } from '../../../src/control-plane/sandbox/sqlite-schema.js';
import type { ControlPlaneWrapperFrame } from '../../../src/shared/control-plane-protocol.js';
import { CONTROL_PLANE_PROTOCOL_VERSION } from '../../../src/shared/control-plane-protocol.js';
import {
  FakeWrapper,
  type FakeWrapperConnectInput,
  type FakeWrapperHelloInput,
} from './fake-wrapper.js';
import type { FakeProvider } from './fake-provider.js';
import {
  createFakeCredentialBroker,
  FAKE_SANDBOX_CONTAINERS_NAMESPACE,
  installFakeSandboxEnv,
} from './fake-credentials.js';
import { installFakeRuntimeProxyPeer } from './fake-session-peer.js';
import type { RecordingMeter } from './recording-meter.js';
import { installFakeProvider } from './sandbox-seams.js';

const sandboxes = (env as unknown as { SANDBOX_CONTROL: DurableObjectNamespace<SandboxControlV2> })
  .SANDBOX_CONTROL;

const CONTROL_TEST_ENV = {
  SANDBOX_CONTAINERS: FAKE_SANDBOX_CONTAINERS_NAMESPACE,
  WORKER_URL: 'https://control.test',
  KILOCODE_BACKEND_BASE_URL: 'https://control.test',
  KILO_OPENROUTER_BASE: 'https://control.test',
  KILO_SESSION_INGEST_URL: 'https://control.test',
};

/**
 * Installs the fake sandbox environment and provider on a fresh Sandbox DO.
 * The allocation state is awaited first so the DO's real provider is replaced
 * before any allocation or session call can build it.
 */
export async function installSandbox(
  sandboxId: string,
  provider: FakeProvider,
  options: { meter?: RecordingMeter } = {}
): Promise<DurableObjectStub<SandboxControlV2>> {
  const stub = sandboxes.getByName(sandboxId);
  const broker = createFakeCredentialBroker();
  await runInDurableObject(stub, async instance => {
    await instance.getAllocationState();
    installFakeSandboxEnv(instance, broker, {
      ...CONTROL_TEST_ENV,
      ...(options.meter === undefined ? {} : { CONTAINER_USAGE_METER: options.meter }),
    });
    installFakeRuntimeProxyPeer(instance);
    installFakeProvider(instance, provider.adapter);
  });
  return stub;
}

export function launchIdentity(provider: FakeProvider): {
  credential: string;
  allocationId: string;
} {
  const launchEnv = provider.launchEnvs[0];
  if (!launchEnv) throw new Error('provider.launch was not called');
  const credential = launchEnv.SANDBOX_CONTROL_CREDENTIAL;
  const allocationId = launchEnv.CONTROL_PLANE_ALLOCATION_ID;
  if (!credential || !allocationId) throw new Error('launch environment is missing identity');
  return { credential, allocationId };
}

export async function connectAndHello(
  provider: FakeProvider,
  sandboxId: string,
  wrapperId: string,
  extra: Omit<FakeWrapperHelloInput, 'wrapperId' | 'allocationId'> = {},
  connect: Omit<FakeWrapperConnectInput, 'sandboxId' | 'credential'> = {}
): Promise<FakeWrapper> {
  const { credential, allocationId } = launchIdentity(provider);
  const wrapper = await FakeWrapper.connect({ sandboxId, credential, ...connect });
  const reply = await wrapper.hello({ wrapperId, allocationId, ...extra });
  expect(reply).toEqual({ type: 'welcome', protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION });
  return wrapper;
}

/** Reads frames until `type` arrives, so interleaved route frames are skipped. */
export async function awaitFrame<T extends ControlPlaneWrapperFrame['type']>(
  wrapper: FakeWrapper,
  type: T
): Promise<Extract<ControlPlaneWrapperFrame, { type: T }>> {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const frame = await wrapper.next();
    if (frame === null) throw new Error('wrapper socket closed');
    if (frame.type === type) return frame as Extract<ControlPlaneWrapperFrame, { type: T }>;
  }
  throw new Error(`did not receive a ${type} frame`);
}

/** Answers `session.prepare` with `session.ready` for the life of the wrapper socket. */
export function startWrapperPump(
  wrapper: FakeWrapper,
  onFrame?: (frame: ControlPlaneWrapperFrame) => void
): () => void {
  let stopped = false;
  void (async () => {
    while (!stopped) {
      const frame = await wrapper.next(250);
      if (frame === null) continue;
      try {
        onFrame?.(frame);
        if (frame.type === 'session.prepare') {
          wrapper.send({ type: 'session.ready', sessionId: frame.spec.sessionId });
        }
      } catch {
        return;
      }
    }
  })();
  return () => {
    stopped = true;
  };
}

/** Patches the single allocation row to reach a state the provider path cannot cheaply build. */
export async function patchAllocation(
  sandbox: DurableObjectStub<SandboxControlV2>,
  patch: Partial<{
    state: 'stopped' | 'creating' | 'starting' | 'connected' | 'disconnected' | 'stopping';
    allocation_id: string | null;
    provider_ref: string | null;
    unconfirmed_provider_ref: string | null;
    last_activity_at: number | null;
    stop_at: number | null;
  }>
): Promise<void> {
  await runInDurableObject(sandbox, async (_instance, state) => {
    const db = drizzle(state.storage, { logger: false });
    await db.update(allocationTable).set(patch).where(eq(allocationTable.id, 'current'));
  });
}
