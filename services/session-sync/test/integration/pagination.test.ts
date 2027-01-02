import { runInDurableObject } from 'cloudflare:test';
import { expect, it, vi } from 'vitest';

import { getSessionSyncDOStub } from '../../src/dos/SessionSyncDO';
import { LIMITS, pageSchema } from '../../src/protocol';
import { batch, client, newSessionID, personal, testEnv } from '../helpers';

it('resumes pagination after a maximum-length Unicode entity ID', async () => {
  const api = client(personal(`unicode-${crypto.randomUUID()}`));
  const id = newSessionID();
  const source = crypto.randomUUID();
  const key = '界'.repeat(LIMITS.idChars);
  await api.register(id, source);
  const applied = await api.apply(
    id,
    batch(source, 0, 1, [
      { op: 'put', kind: 'message', id: key, value: 'first' },
      { op: 'put', kind: 'message', id: '\uffff', value: 'second' },
    ])
  );
  expect(applied.status).toBe(200);
  const first = pageSchema.parse(await (await api.entities(id, { limit: '1' })).json());
  expect(first.entities.map(entity => entity.id)).toEqual([key]);
  if (first.next === null) throw new Error('The remaining entity requires a continuation cursor');
  const result = await api.entities(id, {
    limit: '1',
    cursor: first.next,
    revision: String(first.revision),
  });
  expect(result.status).toBe(200);
  const second = pageSchema.parse(await result.json());
  expect(second.entities.map(entity => entity.id)).toEqual(['\uffff']);
});

it('seeks across kinds and byte-truncated pages without skipping or repeating rows', async () => {
  const api = client(personal(`pages-${crypto.randomUUID()}`));
  const id = newSessionID();
  const source = crypto.randomUUID();
  await api.register(id, source);
  const value = 'x'.repeat(60 * 1024);
  const expected: string[] = [];
  let position = 0;
  for (const kind of ['asset', 'message'] as const) {
    for (let offset = 0; offset < 40; offset += 4) {
      const changes = Array.from({ length: 4 }, (_, index) => {
        const key = String(offset + index).padStart(3, '0');
        expected.push(`${kind}/${key}`);
        return { op: 'put' as const, kind, id: key, value };
      });
      expect((await api.apply(id, batch(source, position, position + 1, changes))).status).toBe(
        200
      );
      position++;
    }
  }
  const seen: string[] = [];
  let cursor: string | undefined;
  let revision: string | undefined;
  let pages = 0;
  do {
    const query: Record<string, string> = { limit: '100' };
    if (cursor) query.cursor = cursor;
    if (revision) query.revision = revision;
    const page = pageSchema.parse(await (await api.entities(id, query)).json());
    expect(page.entities.length).toBeLessThanOrEqual(
      Math.floor(LIMITS.pageBytes / (value.length + 2))
    );
    seen.push(...page.entities.map(entity => `${entity.kind}/${entity.id}`));
    cursor = page.next ?? undefined;
    revision = String(page.revision);
    pages++;
  } while (cursor);
  expect(pages).toBe(3);
  expect(seen).toEqual(expected);
});

it('reads a page with one ordered entity range query', async () => {
  const principal = personal(`pages-single-${crypto.randomUUID()}`);
  const api = client(principal);
  const id = newSessionID();
  const source = crypto.randomUUID();
  expect((await api.register(id, source)).status).toBe(201);
  expect(
    (
      await api.apply(
        id,
        batch(source, 0, 1, [
          { op: 'put', kind: 'message', id: 'msg_1', value: 1 },
          { op: 'put', kind: 'message', id: 'msg_2', value: 2 },
          { op: 'put', kind: 'message', id: 'msg_3', value: 3 },
        ])
      )
    ).status
  ).toBe(200);

  const stub = getSessionSyncDOStub(testEnv, { tenant: principal.tenant, sessionID: id });
  await runInDurableObject(stub, async (instance, state) => {
    const exec = vi.spyOn(state.storage.sql, 'exec');
    try {
      const result = await instance.readEntities({ principal, sessionID: id, limit: 100 });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const page = pageSchema.parse(JSON.parse(await new Response(result.value).text()));
      expect(page.entities.map(entity => entity.id)).toEqual(['msg_1', 'msg_2', 'msg_3']);
      expect(page.next).toBeNull();
      const entityReads = exec.mock.calls
        .map(([statement]) => String(statement))
        .filter(
          statement =>
            /^\s*select\b/i.test(statement) &&
            /\bfrom\s+"?entities"?\b/i.test(statement) &&
            /\border\s+by\b/i.test(statement)
        );
      expect(entityReads).toHaveLength(1);
    } finally {
      exec.mockRestore();
    }
  });
});
