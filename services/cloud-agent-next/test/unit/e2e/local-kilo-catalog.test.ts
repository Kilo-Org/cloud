import { describe, expect, it } from 'vitest';
import { workspaceCatalogPages } from '../../e2e/local-kilo-catalog.js';

describe('workspaceCatalogPages', () => {
  it('follows cursors across pages and yields every record item', async () => {
    const pages = [{ items: [{ id: 'a' }, { id: 'b' }], cursor: 'next' }, { items: [{ id: 'c' }] }];
    const cursors: (string | undefined)[] = [];
    const items: Record<string, unknown>[] = [];
    for await (const item of workspaceCatalogPages(async cursor => {
      cursors.push(cursor);
      return pages[cursors.length - 1];
    })) {
      items.push(item);
    }
    expect(cursors).toEqual([undefined, 'next']);
    expect(items).toEqual([{ id: 'a' }, { id: 'b' }, { id: 'c' }]);
  });

  it('rejects a repeated cursor', async () => {
    const fetchPage = async () => ({ items: [{ id: 'a' }], cursor: 'same' });
    const collect = async () => {
      for await (const _ of workspaceCatalogPages(fetchPage)) {
        // exhaust the iterator
      }
    };
    await expect(collect()).rejects.toThrow('Workspace pagination repeated its cursor');
  });

  it('throws after the pagination bound', async () => {
    let cursor = 0;
    const fetchPage = async () => ({ items: [{ id: String(cursor) }], cursor: String(++cursor) });
    const collect = async () => {
      for await (const _ of workspaceCatalogPages(fetchPage)) {
        // exhaust the iterator
      }
    };
    await expect(collect()).rejects.toThrow(
      'Workspace catalog exceeded the integration pagination bound'
    );
  });
});
