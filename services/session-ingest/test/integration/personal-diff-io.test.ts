import { env, runInDurableObject } from 'cloudflare:test';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { expect, it, vi } from 'vitest';
import migrations from '../../drizzle/migrations';
import { PERSONAL_DIFF_PENDING_MS } from '../../src/dos/SessionIngestDO';
import {
  PERSONAL_DIFF_VERIFICATION_CACHE_TTL_MS,
  personalDiffVersion,
} from '../../src/dos/kilo-sdk-materialization';
import type { Env } from '../../src/env';
import { handleDirectIngestRequest } from '../../src/ingest/direct-ingest';
import { queue } from '../../src/queue-consumer';
import { encodeIngestQueueMessage } from '../../src/ingest/queue-message';
import { INGEST_CHUNK_MAX_ITEMS, MAX_INGEST_ITEM_BYTES } from '../../src/util/ingest-limits';

const sessionId = (variant: string) => `ses_${variant.padEnd(26, '0')}`;
const kiloUserId = 'fixture-personal-diff-owner';

function personalDiffCacheOf(instance: object) {
  return (
    instance as unknown as {
      personalDiffCache: {
        getByteLength(
          ref: { item_data: string; item_data_r2_key: string | null },
          ingestedAt: number,
          version: string
        ): number | undefined;
        currentEpoch(): number;
      };
    }
  ).personalDiffCache;
}

async function migrateSchema(storage: DurableObjectStorage) {
  await migrate(drizzle(storage, { logger: false }), migrations);
}

const policy = vi.hoisted(() => ({ hosted: false, revision: 'first', moveOnPublication: false }));
vi.mock('@kilocode/db/client', () => {
  const select = () => {
    const chain = {
      from: () => chain,
      leftJoin: () => chain,
      where: () => chain,
      // Awaited directly this is the registration lookup; the scoped ingest
      // retirement read continues the same chain with `.for('key share')`, and
      // `queryAccessibleSession` combines branches with `.unionAll(...)`.
      limit: () =>
        Object.assign(Promise.resolve([{ sessionId: sessionId('fixture') }]), {
          for: chain.for,
          unionAll: () =>
            Promise.resolve([
              {
                sourcePriority: 1,
                worktreeId: null,
                organizationId: null,
                sessionManifest: null,
                kiloSessionId: sessionId('fixture'),
                cloudAgentSessionScopeId: null,
              },
            ]),
        }),
      for: async (mode?: string) =>
        mode === 'key share'
          ? []
          : [
              {
                revision: policy.revision,
                cloudAgentSessionId: policy.hosted ? 'hosted' : null,
                cloudAgentSessionScopeId: null,
                cloudAgentWorktreeId: null,
              },
            ],
    };
    return chain;
  };
  const tx = {
    select,
    insert: () => ({
      values: () => ({
        onConflictDoUpdate: async () => {
          if (policy.moveOnPublication) policy.revision = 'moved';
        },
      }),
    }),
    execute: async () => ({
      rows: [
        {
          revision: policy.revision,
          organizationId: null,
          cloudAgentSessionId: policy.hosted ? 'hosted' : null,
          cloudAgentSessionScopeId: null,
          cloudAgentWorktreeId: null,
          authorized: true,
        },
      ],
    }),
  };
  return {
    getWorkerDb: () => ({
      select,
      update: () => ({ set: () => ({ where: async () => {} }) }),
      transaction: (run: (db: typeof tx) => Promise<unknown>) => run(tx),
    }),
  };
});

const bindings: Env = {
  ...env,
  DIRECT_INGEST_MAX_BYTES: '4194304',
};

const file = { file: 'personal.ts', patch: '+export {}', additions: 1, deletions: 0 };

it.each([null, undefined])(
  'stores a live edit and requires an explicit personal binding (%s)',
  async orgId => {
    const id = sessionId(orgId === null ? 'marked' : 'unmarked');
    const stub = env.SESSION_INGEST_DO.getByName(`${kiloUserId}/${id}`);
    const bytes = new TextEncoder().encode(
      JSON.stringify({
        data: [
          { type: 'kilo_meta', data: { platform: 'cli' } },
          { type: 'session_diff', data: [file], orgId },
        ],
      })
    );
    const body = new Response(bytes).body;
    if (body === null) throw new Error('missing fixture body');
    const received = await handleDirectIngestRequest({
      env: bindings,
      body,
      contentLength: String(bytes.byteLength),
      kiloUserId,
      sessionId: id,
      ingestVersion: 1,
      ingestedAt: 1000,
      ingestRequestId: crypto.randomUUID(),
    });
    expect(received.status).toBe(200);
    expect(await stub.readSessionDiff()).toEqual({ kind: 'value', files: [file] });
    expect(await stub.readPersonalSessionDiff()).toEqual(
      orgId === null ? { kind: 'value', files: [file] } : null
    );
  }
);

async function deliverQueued(
  id: string,
  upload?: string,
  ingestedAt = Date.now(),
  processed = true,
  scoped = false
) {
  const r2Key = `ingest/${kiloUserId}/${id}/fixture`;
  if (upload !== undefined) await env.SESSION_INGEST_R2.put(r2Key, upload);
  const ack = vi.fn();
  const retry = vi.fn();
  await queue(
    {
      messages: [
        {
          body: encodeIngestQueueMessage({
            r2Key,
            kiloUserId,
            sessionId: id,
            ingestVersion: 1,
            ingestedAt,
            ...(scoped && { expectedOrganizationId: null }),
          }),
          attempts: 1,
          ack,
          retry,
        },
      ],
    } as never,
    bindings,
    { waitUntil: vi.fn() } as never
  );
  expect(retry).toHaveBeenCalledTimes(processed ? 0 : 1);
  expect(ack).toHaveBeenCalledTimes(processed ? 1 : 0);
}

it('retries an upload whose source disappeared without terminal processing', async () => {
  await deliverQueued(sessionId('unprocessed-missing'), undefined, Date.now(), false);
});

it.each(['direct', 'queued'] as const)(
  'binds %s scoped diff to the personal session without a client claim',
  async route => {
    const id = sessionId(`scoped-${route}`);
    const stub = env.SESSION_INGEST_DO.getByName(`${kiloUserId}/${id}`);
    const wire = JSON.stringify({ data: [{ type: 'session_diff', data: [file] }] });
    if (route === 'queued') {
      await deliverQueued(id, wire, Date.now(), true, true);
    } else {
      const body = new Response(wire).body;
      if (!body) throw new Error('missing fixture body');
      const received = await handleDirectIngestRequest({
        env: bindings,
        body,
        contentLength: String(new TextEncoder().encode(wire).byteLength),
        kiloUserId,
        sessionId: id,
        ingestVersion: 1,
        ingestedAt: Date.now(),
        ingestRequestId: crypto.randomUUID(),
        expectedOrganizationId: null,
      });
      expect(received.status).toBe(200);
    }
    expect(await stub.readPersonalSessionDiff()).toEqual({ kind: 'value', files: [file] });
  }
);

it('does not certify a hosted diff even when the scoped upload is personal', async () => {
  const id = sessionId('scoped-hosted');
  const stub = env.SESSION_INGEST_DO.getByName(`${kiloUserId}/${id}`);
  policy.hosted = true;
  try {
    const received = await stub.ingestScoped(
      [{ type: 'session_diff', data: [file] }],
      kiloUserId,
      id,
      1,
      Date.now(),
      null,
      undefined,
      true
    );
    expect(received.accepted).toBe(true);
    expect(await stub.readPersonalSessionDiff()).toBeNull();
  } finally {
    policy.hosted = false;
  }
});

it('refuses a changed session revision after the scoped publication commits', async () => {
  const id = sessionId('scoped-revision-race');
  const stub = env.SESSION_INGEST_DO.getByName(`${kiloUserId}/${id}`);
  policy.moveOnPublication = true;
  try {
    const received = await stub.ingestScoped(
      [{ type: 'session_diff', data: [file] }],
      kiloUserId,
      id,
      1,
      Date.now(),
      null,
      undefined,
      true
    );
    expect(received).toMatchObject({ accepted: false, reason: 'scope_changed' });
    expect(await stub.readPersonalSessionDiff()).toBeNull();
    expect(await stub.readSessionDiff()).not.toMatchObject({ kind: 'value', files: [file] });
  } finally {
    policy.moveOnPublication = false;
    policy.revision = 'first';
  }
});

it('deletes retired replay records past the SQLite bind limit in chunks', async () => {
  const id = sessionId('retired-chunks');
  const stub = env.SESSION_INGEST_DO.getByName(`${kiloUserId}/${id}`);
  await runInDurableObject(stub, async (instance, state) => {
    await migrateSchema(state.storage);
    for (let index = 0; index < 150; index++) {
      state.storage.sql.exec(
        'INSERT INTO ingest_meta (key, value) VALUES (?, ?)',
        `replayableDiff/items/${kiloUserId}/${id}/session_diff/replayable/${index}`,
        'retired:source'
      );
    }
    state.storage.sql.exec(
      'INSERT INTO ingest_meta (key, value) VALUES (?, ?)',
      'replayCleanupAt',
      String(Date.now() - 1)
    );
    await instance.alarm();
  });
  const remaining = await runInDurableObject(stub, (_instance, state) => [
    ...state.storage.sql.exec<{ count: number }>(
      "SELECT count(*) AS count FROM ingest_meta WHERE key LIKE 'replayableDiff/%'"
    ),
  ]);
  expect(remaining[0]?.count).toBe(0);
});

it('refuses to commit a replay key that cleanup already retired', async () => {
  const id = sessionId('retired-ingest-fence');
  const stub = env.SESSION_INGEST_DO.getByName(`${kiloUserId}/${id}`);
  const key = `items/${kiloUserId}/${id}/session_diff/replayable/retired`;
  await env.SESSION_INGEST_R2.put(key, JSON.stringify([file]));
  await runInDurableObject(stub, async (_instance, state) => {
    await migrateSchema(state.storage);
    state.storage.sql.exec(
      'INSERT INTO ingest_meta (key, value) VALUES (?, ?)',
      `replayableDiff/${key}`,
      'retired:ingest/source'
    );
  });
  await runInDurableObject(stub, async instance => {
    await expect(
      instance.ingestScoped(
        [{ type: 'session_diff', orgId: null, data: [] }],
        kiloUserId,
        id,
        1,
        Date.now(),
        null,
        { session_diff: key },
        { uploadKey: 'upload' }
      )
    ).rejects.toThrow(/retired/);
  });
});

it('rejects a replay reference after cleanup removed its tracking row', async () => {
  const id = sessionId('cleaned-replay-fence');
  const stub = env.SESSION_INGEST_DO.getByName(`${kiloUserId}/${id}`);
  const source = `ingest/${kiloUserId}/${id}/deleted-source`;
  const key = `items/${kiloUserId}/${id}/session_diff/replayable/cleaned`;
  await env.SESSION_INGEST_R2.put(source, 'source');
  const staged = await stub.stageR2Object(
    { kiloUserId, sessionId: id, key, replayableFrom: source },
    new TextEncoder().encode(JSON.stringify([file]))
  );
  expect(staged).toBe(true);
  await env.SESSION_INGEST_R2.delete(source);
  await runInDurableObject(stub, async (instance, state) => {
    state.storage.sql.exec(
      'INSERT OR REPLACE INTO ingest_meta (key, value) VALUES (?, ?)',
      `replayStagedAt/${key}`,
      String(Date.now() - 11 * 60_000)
    );
    state.storage.sql.exec(
      'INSERT OR REPLACE INTO ingest_meta (key, value) VALUES (?, ?)',
      'replayCleanupAt',
      String(Date.now() - 1)
    );
    await instance.alarm();
  });
  expect(await env.SESSION_INGEST_R2.head(key)).toBeNull();
  const tracked = await runInDurableObject(stub, async (_instance, state) => [
    ...state.storage.sql.exec<{ count: number }>(
      "SELECT count(*) AS count FROM ingest_meta WHERE key LIKE 'replayableDiff/%'"
    ),
  ]);
  expect(tracked[0]?.count).toBe(0);
  await runInDurableObject(stub, async instance => {
    await expect(
      instance.ingestScoped(
        [{ type: 'session_diff', orgId: null, data: [] }],
        kiloUserId,
        id,
        1,
        Date.now(),
        null,
        { session_diff: key },
        { uploadKey: 'upload' }
      )
    ).rejects.toThrow(/retired/);
  });
});

it('stops re-arming the sweep for a live diff whose source expired', async () => {
  const id = sessionId('idle-current-expired');
  const stub = env.SESSION_INGEST_DO.getByName(`${kiloUserId}/${id}`);
  const source = `ingest/${kiloUserId}/${id}/expired-source`;
  const key = `items/${kiloUserId}/${id}/session_diff/replayable/current`;
  await env.SESSION_INGEST_R2.put(key, JSON.stringify([file]));
  await runInDurableObject(stub, async (instance, state) => {
    await migrateSchema(state.storage);
    state.storage.sql.exec(
      'INSERT INTO ingest_items (item_id, item_type, item_data, item_data_r2_key) VALUES (?, ?, ?, ?)',
      'session_diff',
      'session_diff',
      '[]',
      key
    );
    state.storage.sql.exec(
      'INSERT INTO ingest_meta (key, value) VALUES (?, ?)',
      `replayableDiff/${key}`,
      source
    );
    state.storage.sql.exec(
      'INSERT INTO ingest_meta (key, value) VALUES (?, ?)',
      `replayStagedAt/${key}`,
      String(Date.now() - 11 * 60_000)
    );
    state.storage.sql.exec(
      'INSERT INTO ingest_meta (key, value) VALUES (?, ?)',
      'replayCleanupAt',
      String(Date.now() - 1)
    );
    await instance.alarm();
  });
  const state = await runInDurableObject(stub, async (_instance, storage) => ({
    record: [
      ...storage.storage.sql.exec<{ value: string | null }>(
        'SELECT value FROM ingest_meta WHERE key = ?',
        `replayableDiff/${key}`
      ),
    ][0]?.value,
    cleanup: [
      ...storage.storage.sql.exec<{ value: string | null }>(
        "SELECT value FROM ingest_meta WHERE key = 'replayCleanupAt'"
      ),
    ][0]?.value,
  }));
  const body = await env.SESSION_INGEST_R2.get(key);
  expect(state.record).toBe(`retired:${source}`);
  expect(state.cleanup).toBeUndefined();
  expect(body).not.toBeNull();
});

it('keeps the sweep armed while a live replay source remains, then reclaims it', async () => {
  const id = sessionId('sweep-rearmed');
  const stub = env.SESSION_INGEST_DO.getByName(`${kiloUserId}/${id}`);
  const source = `ingest/${kiloUserId}/${id}/live-source`;
  const key = `items/${kiloUserId}/${id}/session_diff/replayable/live`;
  await env.SESSION_INGEST_R2.put(source, 'source');
  await env.SESSION_INGEST_R2.put(key, 'staged');
  await runInDurableObject(stub, async (instance, state) => {
    await migrateSchema(state.storage);
    state.storage.sql.exec(
      'INSERT INTO ingest_meta (key, value) VALUES (?, ?)',
      `replayableDiff/${key}`,
      source
    );
    state.storage.sql.exec(
      'INSERT INTO ingest_meta (key, value) VALUES (?, ?)',
      `replayStagedAt/${key}`,
      String(Date.now() - 11 * 60_000)
    );
    state.storage.sql.exec(
      'INSERT INTO ingest_meta (key, value) VALUES (?, ?)',
      'replayCleanupAt',
      String(Date.now() - 1)
    );
    await instance.alarm();

    const armed = [
      ...state.storage.sql.exec<{ value: string | null }>(
        "SELECT value FROM ingest_meta WHERE key = 'replayCleanupAt'"
      ),
    ];
    expect(Number(armed[0]?.value)).toBeGreaterThan(Date.now());

    await env.SESSION_INGEST_R2.delete(source);
    state.storage.sql.exec(
      "UPDATE ingest_meta SET value = ? WHERE key = 'replayCleanupAt'",
      String(Date.now() - 1)
    );
    await instance.alarm();

    const remaining = [
      ...state.storage.sql.exec<{ count: number }>(
        "SELECT count(*) AS count FROM ingest_meta WHERE key LIKE 'replayableDiff/%'"
      ),
    ];
    const staged = [
      ...state.storage.sql.exec<{ count: number }>(
        "SELECT count(*) AS count FROM ingest_meta WHERE key LIKE 'replayStagedAt/%'"
      ),
    ];
    expect(remaining[0]?.count).toBe(0);
    expect(staged[0]?.count).toBe(0);
  });
});

it('does not retire a replay staged inside the materialization grace window', async () => {
  const id = sessionId('sweep-grace');
  const stub = env.SESSION_INGEST_DO.getByName(`${kiloUserId}/${id}`);
  const key = `items/${kiloUserId}/${id}/session_diff/replayable/fresh`;
  await runInDurableObject(stub, async (instance, state) => {
    await migrateSchema(state.storage);
    state.storage.sql.exec(
      'INSERT INTO ingest_meta (key, value) VALUES (?, ?)',
      `replayableDiff/${key}`,
      'ingest/expired-during-materialization'
    );
    state.storage.sql.exec(
      'INSERT INTO ingest_meta (key, value) VALUES (?, ?)',
      `replayStagedAt/${key}`,
      String(Date.now())
    );
    state.storage.sql.exec(
      'INSERT INTO ingest_meta (key, value) VALUES (?, ?)',
      'replayCleanupAt',
      String(Date.now() - 1)
    );
    await instance.alarm();
    const rows = [
      ...state.storage.sql.exec<{ count: number }>(
        "SELECT count(*) AS count FROM ingest_meta WHERE key LIKE 'replayableDiff/%'"
      ),
    ];
    expect(rows[0]?.count).toBe(1);
  });
});

it('retires a replay record whose staging source is gone', async () => {
  const id = sessionId('abandoned-replay');
  const stub = env.SESSION_INGEST_DO.getByName(`${kiloUserId}/${id}`);
  const key = `items/${kiloUserId}/${id}/session_diff/replayable/abandoned`;
  await env.SESSION_INGEST_R2.put(key, 'staged');
  await runInDurableObject(stub, async (instance, state) => {
    await migrateSchema(state.storage);
    state.storage.sql.exec(
      'INSERT INTO ingest_meta (key, value) VALUES (?, ?)',
      `replayableDiff/${key}`,
      'ingest/source-that-expired'
    );
    state.storage.sql.exec(
      'INSERT INTO ingest_meta (key, value) VALUES (?, ?)',
      'replayCleanupAt',
      String(Date.now() - 1)
    );
    await instance.alarm();
  });
  const remaining = await runInDurableObject(stub, (_instance, state) => [
    ...state.storage.sql.exec<{ count: number }>(
      "SELECT count(*) AS count FROM ingest_meta WHERE key LIKE 'replayableDiff/%'"
    ),
  ]);
  expect(remaining[0]?.count).toBe(0);
});

it('certifies a valid upload whose client timestamp is older than the queue delay', async () => {
  const id = sessionId('old-ingested-at');
  const stub = env.SESSION_INGEST_DO.getByName(`${kiloUserId}/${id}`);
  await deliverQueued(
    id,
    JSON.stringify({ data: [{ type: 'session_diff', orgId: null, data: [file] }] }),
    Date.now() - 20 * 60_000
  );
  expect(await stub.readPersonalSessionDiff()).toEqual({ kind: 'value', files: [file] });
});

it('keeps the certified final diff when an upload with more than one diff is delivered again', async () => {
  const id = sessionId('multi-diff-replay');
  const stub = env.SESSION_INGEST_DO.getByName(`${kiloUserId}/${id}`);
  const upload = JSON.stringify({
    data: [
      { type: 'session_diff', orgId: null, data: [{ ...file, file: 'superseded.ts' }] },
      { type: 'session_diff', orgId: null, data: [file] },
    ],
  });
  const ingestedAt = Date.now();
  await deliverQueued(id, upload, ingestedAt);
  expect(await stub.readPersonalSessionDiff()).toEqual({ kind: 'value', files: [file] });
  const clock = vi.spyOn(Date, 'now').mockReturnValue(ingestedAt + PERSONAL_DIFF_PENDING_MS + 1);
  try {
    await deliverQueued(id, upload, ingestedAt);
    expect(await stub.readPersonalSessionDiff()).toEqual({ kind: 'value', files: [file] });
  } finally {
    clock.mockRestore();
  }
});

it('retains the organization fence without publishing a superseded queued diff', async () => {
  const id = sessionId('queued-org-fence');
  const stub = env.SESSION_INGEST_DO.getByName(`${kiloUserId}/${id}`);
  const firstReceivedAt = Date.now();
  await deliverQueued(
    id,
    JSON.stringify({
      data: [
        {
          type: 'session_diff',
          orgId: crypto.randomUUID(),
          data: [{ ...file, file: 'organization.ts' }],
        },
        { type: 'session_diff', orgId: null, data: [file] },
      ],
    }),
    firstReceivedAt
  );
  expect(await stub.readSessionDiff()).toEqual({ kind: 'value', files: [file] });
  const next = { ...file, file: 'next.ts' };
  await deliverQueued(
    id,
    JSON.stringify({ data: [{ type: 'session_diff', orgId: null, data: [next] }] }),
    firstReceivedAt + 1
  );
  expect(await stub.readSessionDiff()).toEqual({ kind: 'value', files: [next] });
  expect(await stub.readPersonalSessionDiff()).toBeNull();
});

it.each(['direct', 'queue'] as const)(
  'does not certify a duplicate root data member (%s)',
  async path => {
    const id = sessionId(`duplicate-${path}`);
    const stub = env.SESSION_INGEST_DO.getByName(`${kiloUserId}/${id}`);
    const diff = JSON.stringify({ type: 'session_diff', data: [file], orgId: null });
    const payload = `{"data":[],"data":[${diff}]}`;
    if (path === 'queue') {
      await deliverQueued(id, payload);
    } else {
      const bytes = new TextEncoder().encode(payload);
      const body = new Response(bytes).body;
      if (!body) throw new Error('missing fixture body');
      const received = await handleDirectIngestRequest({
        env: bindings,
        body,
        contentLength: String(bytes.byteLength),
        kiloUserId,
        sessionId: id,
        ingestVersion: 1,
        ingestedAt: 1000,
        ingestRequestId: crypto.randomUUID(),
      });
      expect(received.status).toBe(200);
    }
    expect(await stub.readSessionDiff()).toEqual({ kind: 'value', files: [file] });
    expect(await stub.readPersonalSessionDiff()).toBeNull();
  }
);

it('keeps superseded diff objects until their staged upload can no longer be replayed', async () => {
  const id = sessionId('retain-replay');
  const stub = env.SESSION_INGEST_DO.getByName(`${kiloUserId}/${id}`);
  const uploadKey = `ingest/${kiloUserId}/${id}/upload`;
  const prefix = `items/${kiloUserId}/${id}/session_diff/replayable`;
  const oldKey = `${prefix}/old`;
  const newerKey = `${prefix}/new`;
  await env.SESSION_INGEST_R2.put(uploadKey, '{}');
  for (const [key, patch] of [
    [oldKey, 'old'],
    [newerKey, 'new'],
  ] as const) {
    const bytes = new TextEncoder().encode(JSON.stringify([{ ...file, patch }]));
    expect(
      await stub.stageR2Object({ kiloUserId, sessionId: id, key, replayableFrom: uploadKey }, bytes)
    ).toBe(true);
    await runInDurableObject(stub, async (instance, state) => {
      const background = vi.spyOn(state, 'waitUntil');
      try {
        await instance.ingest([{ type: 'session_diff', data: [] }], kiloUserId, id, 1, 1000, {
          session_diff: key,
        });
        await Promise.all(background.mock.calls.map(([work]) => work));
      } finally {
        background.mockRestore();
      }
    });
  }
  expect(await env.SESSION_INGEST_R2.head(oldKey)).not.toBeNull();
  await env.SESSION_INGEST_R2.delete(uploadKey);
  await stub.releaseReplayableDiffObjects(uploadKey);
  expect(await env.SESSION_INGEST_R2.head(oldKey)).toBeNull();
  expect(await stub.readSessionDiff()).toEqual({
    kind: 'value',
    files: [{ ...file, patch: 'new' }],
  });
  await runInDurableObject(stub, async (instance, state) => {
    const background = vi.spyOn(state, 'waitUntil');
    const failingDelete = vi
      .spyOn(env.SESSION_INGEST_R2, 'delete')
      .mockRejectedValueOnce(new Error('r2 unavailable'));
    try {
      await instance.ingest([{ type: 'session_diff', data: [file] }], kiloUserId, id, 1, 1001);
      await Promise.all(background.mock.calls.map(([work]) => work));
      expect(await env.SESSION_INGEST_R2.head(newerKey)).not.toBeNull();
    } finally {
      failingDelete.mockRestore();
      background.mockRestore();
    }
    const scheduled = await state.storage.getAlarm();
    if (scheduled === null) throw new Error('cleanup did not schedule a retry');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(scheduled + 1);
    try {
      await instance.alarm();
      expect(await env.SESSION_INGEST_R2.head(newerKey)).toBeNull();
    } finally {
      clock.mockRestore();
    }
  });
});

it('keeps retirement records until the R2 deletion succeeds and refuses reuse', async () => {
  const id = sessionId('retire-durable');
  const stub = env.SESSION_INGEST_DO.getByName(`${kiloUserId}/${id}`);
  const uploadKey = `ingest/${kiloUserId}/${id}/upload`;
  const key = `items/${kiloUserId}/${id}/session_diff/replayable/old`;
  await env.SESSION_INGEST_R2.put(uploadKey, '{}');
  const bytes = new TextEncoder().encode(JSON.stringify([{ ...file, patch: 'old' }]));
  expect(
    await stub.stageR2Object({ kiloUserId, sessionId: id, key, replayableFrom: uploadKey }, bytes)
  ).toBe(true);
  await runInDurableObject(stub, async instance => {
    const failure = vi
      .spyOn(env.SESSION_INGEST_R2, 'delete')
      .mockRejectedValueOnce(new Error('r2 unavailable'));
    try {
      const release = instance.releaseReplayableDiffObjects(uploadKey);
      await expect(release).rejects.toThrow('r2 unavailable');
    } finally {
      failure.mockRestore();
    }
  });
  expect(await env.SESSION_INGEST_R2.head(key)).not.toBeNull();
  await expect(
    stub.stageR2Object(
      { kiloUserId, sessionId: id, key, replayableFrom: uploadKey },
      new TextEncoder().encode('[]')
    )
  ).resolves.toBe(false);
  await env.SESSION_INGEST_R2.delete(uploadKey);
  await stub.releaseReplayableDiffObjects(uploadKey);
  expect(await env.SESSION_INGEST_R2.head(key)).toBeNull();
});

it('refuses to stage after source cleanup starts even if HEAD saw the source', async () => {
  const id = sessionId('retire-during-head');
  const stub = env.SESSION_INGEST_DO.getByName(`${kiloUserId}/${id}`);
  const uploadKey = `ingest/${kiloUserId}/${id}/upload`;
  const key = `items/${kiloUserId}/${id}/session_diff/replayable/diff`;
  await env.SESSION_INGEST_R2.put(uploadKey, '{}');
  const object = await env.SESSION_INGEST_R2.head(uploadKey);
  if (!object) throw new Error('fixture source was not staged');
  await runInDurableObject(stub, async instance => {
    const head = Promise.withResolvers<R2Object>();
    const pause = vi.spyOn(env.SESSION_INGEST_R2, 'head').mockReturnValueOnce(head.promise);
    const staged = instance.stageR2Object(
      { kiloUserId, sessionId: id, key, replayableFrom: uploadKey },
      new TextEncoder().encode('[]')
    );
    await env.SESSION_INGEST_R2.delete(uploadKey);
    const cleanup = instance.releaseReplayableDiffObjects(uploadKey);
    head.resolve(object);
    try {
      expect(await staged).toBe(false);
      await cleanup;
    } finally {
      pause.mockRestore();
    }
  });
  expect(await env.SESSION_INGEST_R2.head(key)).toBeNull();
});

it('publishes a diff from an earlier chunk only after the complete upload', async () => {
  const id = sessionId('complete');
  const stub = env.SESSION_INGEST_DO.getByName(`${kiloUserId}/${id}`);
  const fillers = Array.from({ length: INGEST_CHUNK_MAX_ITEMS }, (_, i) => ({
    type: 'message',
    data: { id: `msg_${i}` },
  }));
  await deliverQueued(
    id,
    JSON.stringify({ data: [{ type: 'session_diff', data: [file], orgId: null }, ...fillers] })
  );
  expect(await stub.readPersonalSessionDiff()).toEqual({ kind: 'value', files: [file] });
});

it('reuses the same offloaded diff object on redelivery', async () => {
  const id = sessionId('redelivery');
  const prefix = `items/${kiloUserId}/${id}/session_diff/`;
  const large = { ...file, patch: 'x'.repeat(MAX_INGEST_ITEM_BYTES) };
  const upload = JSON.stringify({ data: [{ type: 'session_diff', data: [large], orgId: null }] });
  const ingestedAt = Date.now();
  await deliverQueued(id, upload, ingestedAt);
  const keys = (await env.SESSION_INGEST_R2.list({ prefix })).objects.map(object => object.key);
  expect(keys).toHaveLength(1);
  await deliverQueued(id, undefined, ingestedAt);
  const current = (await env.SESSION_INGEST_R2.list({ prefix })).objects.map(object => object.key);
  expect(current).toEqual(keys);
});

it('caches a verified inline personal diff across reads and expires it after the TTL', async () => {
  const id = sessionId('cache-ttl');
  const stub = env.SESSION_INGEST_DO.getByName(`${kiloUserId}/${id}`);
  await stub.ingest(
    [{ type: 'session_diff', orgId: null, data: [file] }],
    kiloUserId,
    id,
    1,
    1000,
    undefined,
    true
  );
  await runInDurableObject(stub, async instance => {
    const digest = vi.spyOn(crypto.subtle, 'digest');
    try {
      expect(await instance.readPersonalSessionDiff()).toEqual({ kind: 'value', files: [file] });
      expect(await instance.readPersonalSessionDiff()).toEqual({ kind: 'value', files: [file] });
      expect(digest).toHaveBeenCalledTimes(1);

      const now = Date.now();
      const clock = vi
        .spyOn(Date, 'now')
        .mockReturnValue(now + PERSONAL_DIFF_VERIFICATION_CACHE_TTL_MS + 1);
      try {
        expect(await instance.readPersonalSessionDiff()).toEqual({ kind: 'value', files: [file] });
        expect(digest).toHaveBeenCalledTimes(2);
      } finally {
        clock.mockRestore();
      }
    } finally {
      digest.mockRestore();
    }
  });
});

it('does not serve a stale cached personal diff on replacement, including a same-timestamp diff', async () => {
  const id = sessionId('cache-replace');
  const stub = env.SESSION_INGEST_DO.getByName(`${kiloUserId}/${id}`);
  const next = { ...file, file: 'next.ts' };
  const originalData = JSON.stringify([file]);
  const originalVersion = await personalDiffVersion(1000, originalData, null);
  await stub.ingest(
    [{ type: 'session_diff', orgId: null, data: [file] }],
    kiloUserId,
    id,
    1,
    1000,
    undefined,
    true
  );
  await runInDurableObject(stub, async instance => {
    const cache = personalDiffCacheOf(instance);
    const originalRef = { item_data: originalData, item_data_r2_key: null };
    expect(await instance.readPersonalSessionDiff()).toEqual({ kind: 'value', files: [file] });
    expect(cache.getByteLength(originalRef, 1000, originalVersion)).toBe(originalData.length);
    await instance.ingest(
      [{ type: 'session_diff', orgId: null, data: [next] }],
      kiloUserId,
      id,
      1,
      1000,
      undefined,
      true
    );
    expect(cache.getByteLength(originalRef, 1000, originalVersion)).toBeUndefined();
    const digest = vi.spyOn(crypto.subtle, 'digest');
    try {
      expect(await instance.readPersonalSessionDiff()).toEqual({
        kind: 'value',
        files: [next],
      });
      expect(digest).toHaveBeenCalledTimes(1);
    } finally {
      digest.mockRestore();
    }
  });
});

it('does not serve a cached personal diff after the stored proof version changes', async () => {
  const id = sessionId('cache-proof');
  const stub = env.SESSION_INGEST_DO.getByName(`${kiloUserId}/${id}`);
  await stub.ingest(
    [{ type: 'session_diff', orgId: null, data: [file] }],
    kiloUserId,
    id,
    1,
    1000,
    undefined,
    true
  );
  expect(await stub.readPersonalSessionDiff()).toEqual({ kind: 'value', files: [file] });
  await runInDurableObject(stub, async (instance, state) => {
    state.storage.sql.exec(
      "UPDATE ingest_meta SET value = ? WHERE key = 'provenPersonalDiffVersion'",
      'changed-proof'
    );
    const digest = vi.spyOn(crypto.subtle, 'digest');
    try {
      // The changed proof reaches readProvenPersonalDiff and recomputes the row proof.
      expect(await instance.readPersonalSessionDiff()).toBeNull();
      expect(digest).toHaveBeenCalledTimes(1);
    } finally {
      digest.mockRestore();
    }
  });
});

it('clears the cached personal diff when the organization fence is written', async () => {
  const id = sessionId('cache-fence');
  const stub = env.SESSION_INGEST_DO.getByName(`${kiloUserId}/${id}`);
  const originalData = JSON.stringify([file]);
  const originalVersion = await personalDiffVersion(1000, originalData, null);
  await stub.ingest(
    [{ type: 'session_diff', orgId: null, data: [file] }],
    kiloUserId,
    id,
    1,
    1000,
    undefined,
    true
  );
  expect(await stub.readPersonalSessionDiff()).toEqual({ kind: 'value', files: [file] });
  await runInDurableObject(stub, async instance => {
    const cache = personalDiffCacheOf(instance);
    const originalRef = { item_data: originalData, item_data_r2_key: null };
    expect(cache.getByteLength(originalRef, 1000, originalVersion)).toBe(originalData.length);
    const epochBeforeFence = cache.currentEpoch();
    await instance.fencePersonalDiffForOrganization();
    expect(cache.currentEpoch()).toBe(epochBeforeFence + 1);
    expect(cache.getByteLength(originalRef, 1000, originalVersion)).toBeUndefined();
    expect(await instance.readPersonalSessionDiff()).toBeNull();
  });
});

it('does not publish verification from a read interrupted by an organization fence', async () => {
  const id = sessionId('cache-fence-inflight');
  const stub = env.SESSION_INGEST_DO.getByName(`${kiloUserId}/${id}`);
  const originalData = JSON.stringify([file]);
  const originalVersion = await personalDiffVersion(1000, originalData, null);
  await stub.ingest(
    [{ type: 'session_diff', orgId: null, data: [file] }],
    kiloUserId,
    id,
    1,
    1000,
    undefined,
    true
  );
  await runInDurableObject(stub, async instance => {
    const cache = personalDiffCacheOf(instance);
    const originalDigest = crypto.subtle.digest.bind(crypto.subtle);
    const delayedRead = vi
      .spyOn(crypto.subtle, 'digest')
      .mockImplementationOnce(async (...args) => {
        await instance.fencePersonalDiffForOrganization();
        return originalDigest(...args);
      });
    try {
      expect(await instance.readPersonalSessionDiff()).toBeNull();
    } finally {
      delayedRead.mockRestore();
    }
    const originalRef = { item_data: originalData, item_data_r2_key: null };
    expect(cache.getByteLength(originalRef, 1000, originalVersion)).toBeUndefined();
  });
});
