import { FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN } from './helpers/fake-credentials.js';
import { env, reset, runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SandboxSessionV2 } from '../../src/control-plane/session/session-do.js';
import { logger } from '../../src/logger.js';
import { parseSessionMetadata } from '../../src/persistence/session-metadata.js';
import { generateSandboxId } from '../../src/sandbox-id.js';
import { CONTROL_PLANE_VARIANT_RECOVERY_EVENT } from '../../src/shared/control-plane-protocol.js';

const sessions = (env as unknown as { SANDBOX_SESSION: DurableObjectNamespace<SandboxSessionV2> })
  .SANDBOX_SESSION;

async function setup(agent: { mode?: string; model?: string; variant?: string } = {}) {
  const sessionId = `workspace_${crypto.randomUUID()}`;
  const stub = sessions.getByName(sessionId);
  const kiloSessionId = `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
  const registered = await stub.registerSessionFromMetadata({
    metadata: parseSessionMetadata({
      metadataSchemaVersion: 2,
      identity: {
        sessionId,
        userId: 'user_variant',
        createdOnPlatform: 'cloud-agent-web',
      },
      auth: { kiloSessionId, kilocodeToken: FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN },
      agent: { mode: 'code', model: 'kilo/test-model', variant: 'instant', ...agent },
      repository: {
        type: 'github',
        repo: 'acme/widgets',
        upstreamBranch: 'main',
      },
      workspace: {
        sandboxId: await generateSandboxId(sessionId),
        sandboxProvider: 'cloudflare-containers',
        branchName: 'kilo/test',
      },
      lifecycle: { version: 1, timestamp: 1 },
    }),
    sandboxSelection: { provider: 'cloudflare-containers' },
  });
  expect(registered).toEqual({ success: true });
  return { stub };
}

async function sendEvent(
  stub: DurableObjectStub<SandboxSessionV2>,
  properties: Record<string, unknown>,
  type = CONTROL_PLANE_VARIANT_RECOVERY_EVENT
) {
  return runInDurableObject(stub, instance =>
    instance.onEvents({ events: [{ type, properties }] })
  );
}

afterEach(async () => {
  await reset();
});

describe('session variant recovery', () => {
  it.each(['preflight_dropped', 'rejected_cleared'] as const)(
    'clears the stored pair for a %s report that still matches',
    async outcome => {
      const { stub } = await setup();
      const fields = vi.spyOn(logger, 'withFields');
      try {
        await sendEvent(stub, { model: 'test-model', variant: 'instant', outcome });
        const logged = fields.mock.calls
          .map(([record]) => record)
          .filter(record => record.metric === 'agent_variant_recovery');
        expect(logged).toEqual([
          { metric: 'agent_variant_recovery', model: 'test-model', variant: 'instant', outcome },
        ]);
      } finally {
        fields.mockRestore();
      }
      expect((await stub.getMetadata())?.agent?.variant).toBeUndefined();
      expect((await stub.getMetadata())?.agent?.model).toBe('kilo/test-model');
    }
  );

  it('does not clear a newer selection', async () => {
    const { stub } = await setup({ variant: 'newer' });
    const fields = vi.spyOn(logger, 'withFields');
    try {
      await sendEvent(stub, {
        model: 'test-model',
        variant: 'instant',
        outcome: 'rejected_cleared',
      });
      const logged = fields.mock.calls
        .map(([record]) => record)
        .filter(record => record.metric === 'agent_variant_recovery');
      expect(logged).toEqual([
        {
          metric: 'agent_variant_recovery',
          model: 'test-model',
          variant: 'instant',
          outcome: 'clear_skipped_stale',
        },
      ]);
    } finally {
      fields.mockRestore();
    }
    expect((await stub.getMetadata())?.agent?.variant).toBe('newer');
  });

  it('does not clear the variant when the stored model changed', async () => {
    const { stub } = await setup({ model: 'kilo/other-model' });
    await sendEvent(stub, {
      model: 'test-model',
      variant: 'instant',
      outcome: 'preflight_dropped',
    });
    expect((await stub.getMetadata())?.agent).toEqual({
      mode: 'code',
      model: 'kilo/other-model',
      variant: 'instant',
    });
  });

  it('leaves an unrelated event untouched', async () => {
    const { stub } = await setup();
    const fields = vi.spyOn(logger, 'withFields');
    try {
      await sendEvent(stub, { message: 'unrelated' }, 'some.other.event');
      expect(
        fields.mock.calls
          .map(([record]) => record)
          .filter(record => record.metric === 'agent_variant_recovery')
      ).toEqual([]);
    } finally {
      fields.mockRestore();
    }
    expect((await stub.getMetadata())?.agent?.variant).toBe('instant');
  });

  it('ignores a malformed recovery report', async () => {
    const { stub } = await setup();
    await sendEvent(stub, { model: '', variant: 'instant', outcome: 'preflight_dropped' });
    expect((await stub.getMetadata())?.agent?.variant).toBe('instant');
  });

  it('does not clear when the session has no stored variant', async () => {
    const { stub } = await setup({ variant: undefined });
    await sendEvent(stub, {
      model: 'test-model',
      variant: 'instant',
      outcome: 'rejected_cleared',
    });
    expect((await stub.getMetadata())?.agent?.variant).toBeUndefined();
  });
});
