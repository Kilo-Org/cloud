import { expect, it } from 'vitest';

import { LIMITS, pageSchema } from '../../src/protocol';
import { batch, client, newSessionID, personal } from '../helpers';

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

it('filters post-publication rows before limit slicing, byte accounting, and cursors', async () => {
  const api = client(personal(`max-revision-${crypto.randomUUID()}`));
  const id = newSessionID();
  const source = crypto.randomUUID();
  await api.register(id, source);
  expect(
    (
      await api.apply(
        id,
        batch(source, 0, 1, [
          { op: 'put', kind: 'message', id: 'a', value: 'published-first' },
          { op: 'put', kind: 'message', id: 'c', value: 'published-last' },
        ])
      )
    ).status
  ).toBe(200);
  expect(
    (
      await api.apply(
        id,
        batch(source, 1, 2, [{ op: 'put', kind: 'message', id: 'b', value: 'published-later' }])
      )
    ).status
  ).toBe(200);

  // Exceed the 2 MiB page budget with published rows, and put one large
  // post-publication row between them. The late row must not consume page budget or shift cursors.
  const large = 'x'.repeat(65_000);
  const publishedIDs = ['a', 'b', 'c'];
  let position = 2;
  for (let offset = 0; offset < 35; offset += 7) {
    const changes = Array.from({ length: 7 }, (_, index) => {
      const key = `d${String(offset + index).padStart(2, '0')}`;
      publishedIDs.push(key);
      return { op: 'put' as const, kind: 'message' as const, id: key, value: large };
    });
    expect((await api.apply(id, batch(source, position, position + 1, changes))).status).toBe(200);
    position++;
  }
  expect(
    (
      await api.apply(
        id,
        batch(source, position, position + 1, [
          { op: 'put', kind: 'message', id: 'd16x', value: large },
        ])
      )
    ).status
  ).toBe(200);
  const revision = String(position + 1);

  const firstResponse = await api.entities(id, {
    limit: '1',
    revision,
    maxRevision: '1',
  });
  expect(firstResponse.status).toBe(200);
  const first = pageSchema.parse(await firstResponse.json());
  expect(first.entities.map(entity => `${entity.kind}/${entity.id}`)).toEqual(['message/a']);
  expect(first.entities.every(entity => entity.revision <= 1)).toBe(true);
  if (first.next === null) throw new Error('The remaining published entity needs a cursor');

  const secondResponse = await api.entities(id, {
    limit: '1',
    cursor: first.next,
    revision,
    maxRevision: '1',
  });
  expect(secondResponse.status).toBe(200);
  const second = pageSchema.parse(await secondResponse.json());
  expect(second.entities.map(entity => `${entity.kind}/${entity.id}`)).toEqual(['message/c']);
  expect(second.entities.every(entity => entity.revision <= 1)).toBe(true);
  expect(second.next).toBeNull();

  const withoutFilter = pageSchema.parse(
    await (await api.entities(id, { limit: '1', revision })).json()
  );
  expect(withoutFilter.entities.map(entity => entity.id)).toEqual(['a']);
  expect(withoutFilter.next).not.toBeNull();

  const byteResponse = await api.entities(id, {
    limit: '100',
    revision,
    maxRevision: '7',
  });
  expect(byteResponse.status).toBe(200);
  const bytePage = pageSchema.parse(await byteResponse.json());
  // a, b, c plus 32 large published rows fill the page; the 33rd large row overflows it.
  expect(bytePage.entities.map(entity => entity.id)).toEqual(publishedIDs.slice(0, 35));
  expect(bytePage.entities.every(entity => entity.revision <= 7)).toBe(true);
  expect(bytePage.entities.some(entity => entity.id === 'd16x')).toBe(false);
  if (bytePage.next === null) throw new Error('The remaining published entities need a cursor');

  const byteNextResponse = await api.entities(id, {
    limit: '100',
    cursor: bytePage.next,
    revision,
    maxRevision: '7',
  });
  expect(byteNextResponse.status).toBe(200);
  const byteNextPage = pageSchema.parse(await byteNextResponse.json());
  expect(byteNextPage.entities.map(entity => entity.id)).toEqual(publishedIDs.slice(35));
  expect(byteNextPage.next).toBeNull();
});

it('validates maxRevision and keeps snapshot revision checks unchanged', async () => {
  const api = client(personal(`max-revision-check-${crypto.randomUUID()}`));
  const id = newSessionID();
  const source = crypto.randomUUID();
  await api.register(id, source);
  expect(
    (await api.apply(id, batch(source, 0, 1, [{ op: 'put', kind: 'message', id: 'a', value: 1 }])))
      .status
  ).toBe(200);

  for (const invalid of ['-1', '1.5', 'not-a-number', '9007199254740992']) {
    const response = await api.entities(id, { maxRevision: invalid });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: 'invalid_request' } });
  }

  const changed = await api.entities(id, { revision: '0', maxRevision: '1' });
  expect(changed.status).toBe(409);
  expect(await changed.json()).toMatchObject({ error: { code: 'revision_changed' } });
});
