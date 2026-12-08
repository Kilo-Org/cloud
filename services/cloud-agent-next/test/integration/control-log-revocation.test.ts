import { env, evictDurableObject, reset, runInDurableObject } from 'cloudflare:test';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveSecret } from '../../src/auth.js';
import type { AllocationKind } from '../../src/control-plane/sandbox/allocation.js';
import { allocation } from '../../src/control-plane/sandbox/sqlite-schema.js';
import type { HonoContext } from '../../src/hono-context.js';
import { LOG_UPLOAD_MAX_WINDOW_REQUESTS } from '../../src/log-upload-policy.js';
import { registerControlLogRoutes } from '../../src/sandbox-control/log-routes.js';
import type * as SandboxControlDiagnostics from '../../src/sandbox-control/diagnostics.js';
import { mintControlLogUploadGrant } from '../../src/sandbox-control/sandbox-transfer-grant.js';
import {
  CONTROL_FINAL_LOG_ARCHIVE_NAME,
  CONTROL_LOG_ARCHIVE_NAME,
} from '../../src/shared/control-diagnostics.js';
import { isRegisteredRetryable } from '../../src/utils/retryable-registry.js';

/** The denied-upload diagnostics the Sandbox DO emits, observed directly. */
const diagnostics = vi.hoisted(() => ({
  entries: [] as Array<{ event: string; fields: Record<string, unknown>; level: string }>,
}));

vi.mock('../../src/sandbox-control/diagnostics.js', async importOriginal => {
  const original = await importOriginal<typeof SandboxControlDiagnostics>();
  return {
    ...original,
    logControlDiagnostic: (event: string, fields: Record<string, unknown>, level?: string) => {
      diagnostics.entries.push({ event, fields: { ...fields }, level: level ?? 'info' });
    },
  };
});

function denials() {
  return diagnostics.entries.filter(entry => entry.event === 'log_upload_denied');
}

const batch = JSON.stringify({
  version: 1,
  sequence: 0,
  droppedRecords: 0,
  records: [{ timestamp: 100, event: 'wrapper.lifecycle', fields: { phase: 'starting' } }],
});
const uploads = [
  { name: 'batch', contentType: 'application/json', body: batch },
  { name: 'archive', contentType: 'application/gzip', body: 'synthetic archive bytes' },
] as const;

async function fixture(kind: AllocationKind = 'connected', bucket = env.R2_BUCKET) {
  const identity = {
    sandboxId: `sbx_log_${crypto.randomUUID()}`,
    allocationId: crypto.randomUUID(),
    wrapperInstanceId: crypto.randomUUID(),
  };
  const stub = env.SANDBOX_CONTROL.getByName(identity.sandboxId);
  await stub.getAllocationState();
  async function setAllocation(state: AllocationKind, allocationId = identity.allocationId) {
    await runInDurableObject(stub, async (_instance, context) => {
      const db = drizzle(context.storage);
      const row = {
        id: 'current',
        state,
        allocation_id: allocationId,
        // The connection and diagnostic wrapper identities are independent.
        wrapper_id: 'connection-wrapper',
        last_frame_at: 100,
        last_activity_at: 100,
        stop_attempt: 0,
        stop_pending: false,
      };
      await db
        .insert(allocation)
        .values(row)
        .onConflictDoUpdate({ target: allocation.id, set: row });
    });
  }
  await setAllocation(kind);
  const app = new Hono<HonoContext>();
  registerControlLogRoutes(app);
  const secret = await resolveSecret(env.NEXTAUTH_SECRET);
  if (!secret) throw new Error('Missing test secret');
  const grant = mintControlLogUploadGrant(identity, secret);
  function upload(
    spec: (typeof uploads)[number],
    body: BodyInit = spec.body,
    archiveName = CONTROL_LOG_ARCHIVE_NAME
  ) {
    const filename = spec.name === 'archive' ? archiveName : `${crypto.randomUUID()}.json`;
    const suffix = filename.endsWith('.json') ? filename.slice(0, -5) : filename;
    const prefix = `${identity.sandboxId}/${identity.allocationId}/${identity.wrapperInstanceId}`;
    return {
      key: `logs/control/${prefix}/${filename}`,
      response: app.request(
        `http://worker.test/sandbox-logs/${prefix}/${suffix}`,
        {
          method: 'PUT',
          headers: { Authorization: `Bearer ${grant}`, 'Content-Type': spec.contentType },
          body,
        },
        { ...env, R2_BUCKET: bucket }
      ),
    };
  }
  return { identity, stub, grant, setAllocation, upload };
}

async function seedExhaustedBudget(f: Awaited<ReturnType<typeof fixture>>): Promise<void> {
  await runInDurableObject(f.stub, async (_instance, context) => {
    context.storage.kv.put('log_upload_budget', {
      scope: f.identity.allocationId,
      bytes: 0,
      requests: LOG_UPLOAD_MAX_WINDOW_REQUESTS,
      windowStartedAt: Date.now(),
    });
  });
}

afterEach(async () => {
  diagnostics.entries.length = 0;
  await reset();
});

describe('control log allocation revocation', () => {
  it('registers the final archive allocation read, but not the quota write, for native retry', async () => {
    const f = await fixture('stopping');
    const retryable = await runInDurableObject(f.stub, instance => ({
      allocationRead: isRegisteredRetryable(Reflect.get(instance, 'isLogUploadAuthorized')),
      quotaWrite: isRegisteredRetryable(Reflect.get(instance, 'reserveLogUpload')),
    }));
    expect(retryable).toEqual({ allocationRead: true, quotaWrite: false });

    const upload = f.upload(uploads[1], uploads[1].body, CONTROL_FINAL_LOG_ARCHIVE_NAME);
    expect((await upload.response).status).toBe(204);
    expect(await (await env.R2_BUCKET.get(upload.key))?.text()).toBe(uploads[1].body);
  });

  it('rejects unknown allocations and identities belonging to another sandbox', async () => {
    const f = await fixture();
    const unknownSandboxId = `sbx_log_${crypto.randomUUID()}`;
    const other = env.SANDBOX_CONTROL.getByName(unknownSandboxId);
    expect(await other.isLogUploadAuthorized({ ...f.identity, sandboxId: unknownSandboxId })).toBe(
      false
    );
    expect(
      await f.stub.isLogUploadAuthorized({ ...f.identity, sandboxId: 'another-sandbox' })
    ).toBe(false);
    expect(
      await f.stub.isLogUploadAuthorized({ ...f.identity, allocationId: 'another-allocation' })
    ).toBe(false);
  });

  it.each(['creating', 'starting', 'connected', 'disconnected'] as const)(
    'accepts current %s allocation logs without refreshing liveness',
    async kind => {
      const f = await fixture(kind);
      const before = await f.stub.getAllocationState();
      for (const spec of uploads) {
        const upload = f.upload(spec);
        expect((await upload.response).status).toBe(204);
        const object = await env.R2_BUCKET.get(upload.key);
        expect(await object?.text()).toBe(spec.body);
      }
      expect(await f.stub.getAllocationState()).toEqual(before);
    }
  );

  it.each(['stopping', 'stopped'] as const)(
    'stores the final archive for a %s allocation',
    async kind => {
      const f = await fixture(kind);
      for (const spec of uploads) {
        const upload = f.upload(spec);
        expect((await upload.response).status).toBe(204);
        const object = await env.R2_BUCKET.get(upload.key);
        expect(await object?.text()).toBe(spec.body);
      }
    }
  );

  it('rejects an old grant after allocation replacement and eviction', async () => {
    const f = await fixture();
    await f.setAllocation('connected', crypto.randomUUID());
    await evictDurableObject(f.stub);
    for (const spec of uploads) {
      const upload = f.upload(spec);
      expect((await upload.response).status).toBe(403);
      expect(await env.R2_BUCKET.head(upload.key)).toBeNull();
    }
  });

  it('stores the final archive after the owner reports the provider stopped', async () => {
    const f = await fixture();
    expect((await f.upload(uploads[0]).response).status).toBe(204);
    await f.stub.reportProviderGone();
    expect((await f.stub.getAllocationState()).kind).toBe('stopped');
    // The stop clears `allocationId`; the retired fence keeps the final upload admitted.
    const fence = await runInDurableObject(f.stub, async (_instance, context) =>
      context.storage.kv.get('log_upload_allocation')
    );
    expect(fence).toBe(f.identity.allocationId);
    const upload = f.upload(uploads[1]);
    expect((await upload.response).status).toBe(204);
    expect(await (await env.R2_BUCKET.get(upload.key))?.text()).toBe(uploads[1].body);
  });

  it('denies an upload once a replacement allocation is current and logs its reason', async () => {
    const f = await fixture();
    await f.stub.reportProviderGone();
    expect((await f.upload(uploads[0]).response).status).toBe(204);
    await f.setAllocation('connected', crypto.randomUUID());
    const upload = f.upload(uploads[1]);
    expect((await upload.response).status).toBe(403);
    expect(await env.R2_BUCKET.head(upload.key)).toBeNull();
    expect(denials()).toEqual([
      {
        event: 'log_upload_denied',
        fields: { sandboxId: f.identity.sandboxId, reason: 'allocation_inactive' },
        level: 'warn',
      },
    ]);
    expect(JSON.stringify(diagnostics.entries)).not.toContain(f.grant);
  });

  it.each(['connected', 'disconnected'] as const)(
    'refuses an archive for a %s allocation with an exhausted rate window',
    async kind => {
      const f = await fixture(kind);
      await seedExhaustedBudget(f);
      for (const name of [CONTROL_LOG_ARCHIVE_NAME, CONTROL_FINAL_LOG_ARCHIVE_NAME]) {
        const upload = f.upload(uploads[1], undefined, name);
        const response = await upload.response;
        expect(response.status).toBe(429);
        expect(await response.text()).toBe('Log upload rate exceeded');
        expect(await env.R2_BUCKET.head(upload.key)).toBeNull();
      }
    }
  );

  it('logs the rate-exhausted reason without the grant', async () => {
    const f = await fixture('connected');
    await seedExhaustedBudget(f);
    const response = await f.upload(uploads[1]).response;
    expect(response.status).toBe(429);
    expect(denials()).toEqual([
      {
        event: 'log_upload_denied',
        fields: { sandboxId: f.identity.sandboxId, reason: 'rate_exhausted' },
        level: 'warn',
      },
    ]);
    expect(JSON.stringify(diagnostics.entries)).not.toContain(f.grant);
  });

  it.each(['stopping', 'stopped'] as const)(
    'stores only the archive for a %s allocation with an exhausted rate window',
    async kind => {
      const f = await fixture(kind);
      await seedExhaustedBudget(f);
      const archiveUpload = f.upload(uploads[1], undefined, CONTROL_FINAL_LOG_ARCHIVE_NAME);
      expect((await archiveUpload.response).status).toBe(204);
      expect(await (await env.R2_BUCKET.get(archiveUpload.key))?.text()).toBe(uploads[1].body);

      const batchUpload = f.upload(uploads[0]);
      const response = await batchUpload.response;
      expect(response.status).toBe(429);
      expect(await response.text()).toBe('Log upload rate exceeded');
      expect(await env.R2_BUCKET.head(batchUpload.key)).toBeNull();
    }
  );

  it('keeps the final archive when a periodic R2 write starts first and finishes last', async () => {
    const periodicStarted = Promise.withResolvers<void>();
    const finishPeriodic = Promise.withResolvers<void>();
    const bucket = new Proxy(env.R2_BUCKET, {
      get(target, property, receiver) {
        if (property !== 'put') return Reflect.get(target, property, receiver);
        return async (
          key: string,
          value: Parameters<R2Bucket['put']>[1],
          options?: R2PutOptions
        ) => {
          if (!key.endsWith(`/${CONTROL_LOG_ARCHIVE_NAME}`) || !(value instanceof Uint8Array)) {
            return target.put(key, value, options);
          }
          const { readable, writable } = new FixedLengthStream(value.byteLength);
          const writer = writable.getWriter();
          const write = target.put(key, readable, options);
          periodicStarted.resolve();
          await finishPeriodic.promise;
          await writer.write(value);
          await writer.close();
          return write;
        };
      },
    });
    const f = await fixture('connected', bucket);
    const periodic = f.upload(uploads[1], 'periodic bytes');
    let finalKey: string;
    try {
      await periodicStarted.promise;
      await f.setAllocation('stopping');
      const final = f.upload(uploads[1], 'final bytes', CONTROL_FINAL_LOG_ARCHIVE_NAME);
      finalKey = final.key;
      expect((await final.response).status).toBe(204);
      expect(await env.R2_BUCKET.head(periodic.key)).toBeNull();
      expect(await (await env.R2_BUCKET.get(finalKey))?.text()).toBe('final bytes');
    } finally {
      finishPeriodic.resolve();
      expect((await periodic.response).status).toBe(204);
    }
    expect(await (await env.R2_BUCKET.get(periodic.key))?.text()).toBe('periodic bytes');
    expect(await (await env.R2_BUCKET.get(finalKey))?.text()).toBe('final bytes');
  });

  it.each(uploads)('stores a $name body that completes after the provider stops', async spec => {
    const f = await fixture();
    const reading = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const body = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          reading.resolve();
          await release.promise;
          controller.enqueue(new TextEncoder().encode(spec.body));
          controller.close();
        },
      },
      { highWaterMark: 0 }
    );
    const upload = f.upload(spec, body);
    await reading.promise;
    await f.stub.reportProviderGone();
    release.resolve();
    expect((await upload.response).status).toBe(204);
    expect(await (await env.R2_BUCKET.get(upload.key))?.text()).toBe(spec.body);
  });
});
