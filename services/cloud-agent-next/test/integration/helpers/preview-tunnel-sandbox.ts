import { runInDurableObject } from 'cloudflare:test';
import { expect } from 'vitest';
import type { SandboxControlV2 } from '../../../src/control-plane/sandbox/sandbox-do.js';
import { generateSandboxId } from '../../../src/sandbox-id.js';
import {
  CONTROL_PLANE_PROTOCOL_VERSION,
  type ControlPlaneWrapperFrame,
} from '../../../src/shared/control-plane-protocol.js';
import { waitFor } from '../wait-for.js';
import { createFakeProvider } from './fake-provider.js';
import { FakeWrapper } from './fake-wrapper.js';
import { installSandbox, launchIdentity } from './sandbox-fixture.js';

export type TunnelSandbox = {
  sandboxId: string;
  allocationId: string;
  /** The signed launch credential that the wrapper presents as its bearer token. */
  launchCredential: string;
  stub: DurableObjectStub<SandboxControlV2>;
  wrapper: FakeWrapper;
  demands: () => number;
};

/** A real Sandbox DO with a fake provider, and a fake wrapper bound to its allocation. */
export async function startTunnelSandbox(options: {
  previewTunnel: boolean;
}): Promise<TunnelSandbox> {
  const sandboxId = await generateSandboxId(`workspace_${crypto.randomUUID()}`);
  const provider = createFakeProvider();
  const stub = await installSandbox(sandboxId, provider);
  await stub.ensureAllocation({ provider: 'cloudflare-containers', allocationName: sandboxId });
  await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
  const { credential: launchCredential, allocationId } = launchIdentity(provider);
  const wrapper = await FakeWrapper.connect({ sandboxId, credential: launchCredential });
  let demands = 0;
  wrapper.onFrame((frame: ControlPlaneWrapperFrame) => {
    if (frame.type === 'preview.tunnel') demands += 1;
  });
  expect(
    await wrapper.hello({
      wrapperId: 'wr_preview_tunnel',
      allocationId,
      previewTunnel: options.previewTunnel,
    })
  ).toEqual({ type: 'welcome', protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION });
  await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('connected'));
  return { sandboxId, allocationId, launchCredential, stub, wrapper, demands: () => demands };
}

export function readSandboxAlarm(stub: DurableObjectStub<SandboxControlV2>) {
  return runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
}
