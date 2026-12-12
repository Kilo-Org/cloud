import { describe, expect, it } from '@jest/globals';
import { mergeOrderedSessionPages } from './session-list-merge';

type Row = { id: string; source: 'legacy' | 'hosted'; order: string };

function row(id: string, source: Row['source'], order: string): Row {
  return { id, source, order };
}

describe('mergeOrderedSessionPages', () => {
  it('interleaves both sources by the page order rather than source', () => {
    const rows = [
      row('local-1', 'legacy', '2026-12-09T10:00:00.000Z'),
      row('hosted-1', 'hosted', '2026-12-09T09:00:00.000Z'),
      row('local-2', 'legacy', '2026-12-09T08:00:00.000Z'),
      row('hosted-2', 'hosted', '2026-12-09T11:00:00.000Z'),
    ];
    const first = mergeOrderedSessionPages(rows, value => value.order, { offset: 0, limit: 2 });
    expect(first.page.map(value => value.id)).toEqual(['hosted-2', 'local-1']);
    expect(first.hasMore).toBe(true);

    const second = mergeOrderedSessionPages(rows, value => value.order, { offset: 2, limit: 2 });
    expect(second.page.map(value => value.id)).toEqual(['hosted-1', 'local-2']);
    expect(second.hasMore).toBe(false);
  });

  it('keeps a hosted match beyond the first local page reachable by offset', () => {
    // A hosted search hit older than every local row must still appear on the second page.
    const rows = [
      row('local-1', 'legacy', '2026-12-09T10:00:00.000Z'),
      row('local-2', 'legacy', '2026-12-09T09:00:00.000Z'),
      row('hosted-old', 'hosted', '2026-12-09T08:00:00.000Z'),
    ];
    const first = mergeOrderedSessionPages(rows, value => value.order, { offset: 0, limit: 2 });
    expect(first.page.map(value => value.id)).toEqual(['local-1', 'local-2']);
    const second = mergeOrderedSessionPages(rows, value => value.order, { offset: 2, limit: 2 });
    expect(second.page.map(value => value.id)).toEqual(['hosted-old']);
    expect(second.hasMore).toBe(false);
  });

  it('reports no next page when the merged set ends exactly at the page boundary', () => {
    const rows = [
      row('local-1', 'legacy', '2026-12-09T10:00:00.000Z'),
      row('hosted-1', 'hosted', '2026-12-09T09:00:00.000Z'),
    ];
    expect(mergeOrderedSessionPages(rows, value => value.order, { offset: 0, limit: 2 })).toEqual({
      page: rows,
      hasMore: false,
    });
  });
});
