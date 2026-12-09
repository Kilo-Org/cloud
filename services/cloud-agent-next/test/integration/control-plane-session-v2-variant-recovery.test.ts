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
  const metadata = parseSessionMetadata({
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
  });
  const registered = await stub.registerSessionFromMetadata({
    metadata,
    sandboxSelection: { provider: 'cloudflare-containers' },
  });
  expect(registered).toEqual({ success: true });
  return { stub, metadata };
}

async function sendEvent(
  stub: DurableObjectStub<SandboxSessionV2>,
  properties: Record<string, unknown>,
  type = CONTROL_PLANE_VARIANT_RECOVERY_EVENT,
  delivery?: { id: string; expiresAt: number }
) {
  return runInDurableObject(stub, instance =>
    instance.onEvents({
      events: [{ type, properties }],
      ...(delivery === undefined ? {} : { delivery }),
    })
  );
}

afterEach(async () => {
  await reset();
});

describe('session variant recovery', () => {
  it.each(['preflight_dropped', 'rejected_cleared'] as const)(
    'clears the stored pair for a %s report that still matches',
    async outcome => {
      const { stub } = await setup({ variant: 'high' });
      const fields = vi.spyOn(logger, 'withFields');
      try {
        await sendEvent(stub, { model: 'test-model', variant: 'high', outcome });
        const logged = fields.mock.calls
          .map(([record]) => record)
          .filter(record => record.metric === 'agent_variant_recovery');
        expect(logged).toEqual([{ metric: 'agent_variant_recovery', variant: 'high', outcome }]);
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
          variant: '<other>',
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

  it('records the pair when the session has no stored variant', async () => {
    const { stub } = await setup({ variant: undefined });
    const fields = vi.spyOn(logger, 'withFields');
    try {
      await sendEvent(stub, {
        model: 'test-model',
        variant: 'high',
        outcome: 'rejected_cleared',
      });
      expect(
        fields.mock.calls
          .map(([record]) => record)
          .filter(record => record.metric === 'agent_variant_recovery')
      ).toEqual([
        {
          metric: 'agent_variant_recovery',
          variant: 'high',
          outcome: 'no_stored_variant',
        },
      ]);
    } finally {
      fields.mockRestore();
    }
    expect((await stub.getMetadata())?.agent?.variant).toBeUndefined();
  });

  it('logs <other> for a private-looking variant the runtime catalog lists', async () => {
    // The runtime catalog can list a custom variant name. The recovery log still
    // uses the standard-name allowlist, never the catalog.
    const identifier = 'user-1-example.com';
    const { stub } = await setup({ variant: identifier });
    const fields = vi.spyOn(logger, 'withFields');
    try {
      await sendEvent(stub, {
        model: 'test-model',
        variant: identifier,
        outcome: 'preflight_dropped',
      });
      expect(
        fields.mock.calls
          .map(([record]) => record)
          .filter(record => record.metric === 'agent_variant_recovery')
      ).toEqual([
        {
          metric: 'agent_variant_recovery',
          variant: '<other>',
          outcome: 'preflight_dropped',
        },
      ]);
    } finally {
      fields.mockRestore();
    }
    expect((await stub.getMetadata())?.agent?.variant).toBeUndefined();
  });

  it.each(['preflight_dropped', 'rejected_cleared'] as const)(
    'clears a matching custom-router selection for a %s report and logs no identifier',
    async outcome => {
      // Gateway validation can accept a private custom-router ID and its own
      // slug, so a matching stored pair still must not put either in the log.
      const model = 'custom-router/placeholder-slug';
      const variant = 'placeholder-custom-variant';
      const { stub } = await setup({ model: `kilo/${model}`, variant });
      const fields = vi.spyOn(logger, 'withFields');
      try {
        await sendEvent(stub, { model, variant, outcome });
        const logged = fields.mock.calls
          .map(([record]) => record)
          .filter(record => record.metric === 'agent_variant_recovery');
        expect(logged).toEqual([{ metric: 'agent_variant_recovery', variant: '<other>', outcome }]);
        expect(JSON.stringify(logged)).not.toContain('placeholder');
      } finally {
        fields.mockRestore();
      }
      expect((await stub.getMetadata())?.agent?.variant).toBeUndefined();
      expect((await stub.getMetadata())?.agent?.model).toBe(`kilo/${model}`);
    }
  );

  it('does not clear and logs no model when the report model differs from the stored model', async () => {
    const { stub } = await setup();
    const fields = vi.spyOn(logger, 'withFields');
    try {
      await sendEvent(stub, {
        model: 'other-model',
        variant: 'high',
        outcome: 'preflight_dropped',
      });
      expect(
        fields.mock.calls
          .map(([record]) => record)
          .filter(record => record.metric === 'agent_variant_recovery')
      ).toEqual([
        {
          metric: 'agent_variant_recovery',
          variant: 'high',
          outcome: 'clear_skipped_stale',
        },
      ]);
    } finally {
      fields.mockRestore();
    }
    expect((await stub.getMetadata())?.agent?.variant).toBe('instant');
  });

  it('accepts an exact registration replay after recovery without restoring the variant', async () => {
    const { stub, metadata } = await setup();
    await sendEvent(stub, {
      model: 'test-model',
      variant: 'instant',
      outcome: 'preflight_dropped',
    });
    expect((await stub.getMetadata())?.agent?.variant).toBeUndefined();

    const replayed = await stub.registerSessionFromMetadata({
      metadata,
      sandboxSelection: { provider: 'cloudflare-containers' },
    });

    expect(replayed).toEqual({ success: true });
    expect((await stub.getMetadata())?.agent?.variant).toBeUndefined();
  });

  it('keeps exact replay for a registration stored before the intent field', async () => {
    const { stub, metadata } = await setup();
    await runInDurableObject(stub, async instance => {
      const registration = instance.registration;
      if (registration === null) throw new Error('registration missing');
      const legacy = { ...registration };
      delete legacy.agent;
      instance.registration = legacy;
      await instance.ctx.storage.put('control_plane_session', legacy);
    });

    await sendEvent(stub, {
      model: 'test-model',
      variant: 'instant',
      outcome: 'preflight_dropped',
    });

    const replayed = await stub.registerSessionFromMetadata({
      metadata,
      sandboxSelection: { provider: 'cloudflare-containers' },
    });
    expect(replayed).toEqual({ success: true });
    expect((await stub.getMetadata())?.agent?.variant).toBeUndefined();
  });

  it('applies a recovery delivery once when the sender retries it', async () => {
    const { stub } = await setup({ variant: 'high' });
    const fields = vi.spyOn(logger, 'withFields');
    const delivery = { id: crypto.randomUUID(), expiresAt: Date.now() + 60_000 };
    const properties = {
      model: 'test-model',
      variant: 'high',
      outcome: 'preflight_dropped',
    };
    try {
      await sendEvent(stub, properties, CONTROL_PLANE_VARIANT_RECOVERY_EVENT, delivery);
      await sendEvent(stub, properties, CONTROL_PLANE_VARIANT_RECOVERY_EVENT, delivery);
      expect(
        fields.mock.calls
          .map(([record]) => record)
          .filter(record => record.metric === 'agent_variant_recovery')
      ).toEqual([
        {
          metric: 'agent_variant_recovery',
          variant: 'high',
          outcome: 'preflight_dropped',
        },
      ]);
    } finally {
      fields.mockRestore();
    }
  });

  it('distinguishes a failed write from a stale selection', async () => {
    const { stub } = await setup();
    const fields = vi.spyOn(logger, 'withFields');
    await runInDurableObject(stub, async instance => {
      const put = instance.ctx.storage.put;
      instance.ctx.storage.put = async () => {
        throw new Error('storage unavailable');
      };
      try {
        await instance.onEvents({
          events: [
            {
              type: CONTROL_PLANE_VARIANT_RECOVERY_EVENT,
              properties: {
                model: 'test-model',
                variant: 'instant',
                outcome: 'preflight_dropped',
              },
            },
          ],
        });
      } finally {
        instance.ctx.storage.put = put;
      }
    });
    try {
      expect(
        fields.mock.calls
          .map(([record]) => record)
          .filter(record => record.metric === 'agent_variant_recovery')
      ).toEqual([
        {
          metric: 'agent_variant_recovery',
          variant: '<other>',
          outcome: 'clear_failed',
        },
      ]);
    } finally {
      fields.mockRestore();
    }
    expect((await stub.getMetadata())?.agent?.variant).toBe('instant');
  });
});
