import {
  splitByContiguousPrefix,
  splitByContiguousPrefixIncremental,
  type ContiguousPrefixSplit,
} from './array-utils';

type Row = { id: string; complete: boolean; label?: string };

function row(id: string, complete: boolean, label = id): Row {
  return { id, complete, label };
}

function ids(items: readonly Row[]): string[] {
  return items.map(item => item.id);
}

function expectMatchesPure(
  items: readonly Row[],
  previous: ContiguousPrefixSplit<Row> | null,
  hint: number
): ContiguousPrefixSplit<Row> {
  const pure = splitByContiguousPrefix(items, item => item.complete);
  const actual = splitByContiguousPrefixIncremental(items, item => item.complete, previous, hint);
  expect(ids(actual.staticItems)).toEqual(ids(pure.staticItems));
  expect(ids(actual.dynamicItems)).toEqual(ids(pure.dynamicItems));
  expect(actual.staticItems.map(item => item.label)).toEqual(
    pure.staticItems.map(item => item.label)
  );
  return actual;
}

describe('splitByContiguousPrefix', () => {
  it('keeps the pure contiguous-prefix contract for boundary inputs', () => {
    expect(splitByContiguousPrefix([], () => true)).toEqual({
      staticItems: [],
      dynamicItems: [],
    });

    const allComplete = [row('a', true), row('b', true)];
    expect(splitByContiguousPrefix(allComplete, item => item.complete)).toEqual({
      staticItems: allComplete,
      dynamicItems: [],
    });

    const firstIncomplete = [row('a', false), row('b', true)];
    expect(splitByContiguousPrefix(firstIncomplete, item => item.complete)).toEqual({
      staticItems: [],
      dynamicItems: firstIncomplete,
    });

    const gap = [row('a', true), row('b', false), row('c', true)];
    expect(splitByContiguousPrefix(gap, item => item.complete)).toEqual({
      staticItems: [gap[0]],
      dynamicItems: [gap[1], gap[2]],
    });

    const sparse = [row('a', true), undefined, row('c', true)] as Array<Row | undefined>;
    expect(splitByContiguousPrefix(sparse, item => item?.complete === true)).toEqual({
      staticItems: [sparse[0]],
      dynamicItems: [undefined, sparse[2]],
    });
  });
});

describe('splitByContiguousPrefixIncremental', () => {
  it('matches the pure split and reuses the static prefix when leading rows are proven unchanged', () => {
    const completed = Array.from({ length: 40 }, (_, index) => row(`done-${index}`, true));
    const initial = [...completed, row('tail', false)];
    const first = expectMatchesPure(initial, null, completed.length);
    expect(first.staticItems).toHaveLength(completed.length);

    const nextTail = row('tail', false, 'tail-next');
    const next = [...completed, nextTail];
    const split = expectMatchesPure(next, first, completed.length);
    expect(split.staticItems).toBe(first.staticItems);
    expect(split.dynamicItems).toEqual([nextTail]);
  });

  it('rescans from the start when no unchanged-prefix proof is supplied', () => {
    const completed = [row('a', true), row('b', true)];
    const initial = [...completed, row('tail', false)];
    const first = expectMatchesPure(initial, null, 0);

    const next = [...completed, row('tail', false, 'changed')];
    const split = expectMatchesPure(next, first, 0);
    expect(split.staticItems).not.toBe(first.staticItems);
    expect(split.staticItems).toEqual(completed);
  });

  it('recomputes the correct boundary when a prefix row changes', () => {
    const a = row('a', true, 'a1');
    const b = row('b', true);
    const tail = row('tail', false);
    const first = expectMatchesPure([a, b, tail], null, 0);

    const changedA = row('a', true, 'a2');
    const changed = expectMatchesPure([changedA, b, tail], first, 0);
    expect(changed.staticItems).toEqual([changedA, b]);
    expect(changed.staticItems).not.toBe(first.staticItems);
    expect(changed.dynamicItems).toEqual([tail]);

    const changedB = row('b', true, 'b2');
    const changedInsidePrefix = expectMatchesPure([a, changedB, tail], first, 1);
    expect(changedInsidePrefix.staticItems).toEqual([a, changedB]);
    expect(changedInsidePrefix.staticItems).not.toBe(first.staticItems);
  });

  it('shrinks the prefix when a completed row becomes incomplete', () => {
    const a = row('a', true);
    const b = row('b', true);
    const tail = row('tail', false);
    const first = expectMatchesPure([a, b, tail], null, 0);

    const incompleteB = row('b', false);
    const split = expectMatchesPure([a, incompleteB, tail], first, 1);
    expect(split.staticItems).toEqual([a]);
    expect(split.dynamicItems).toEqual([incompleteB, tail]);
  });

  it('extends the prefix and moves a completed dynamic row into static', () => {
    const a = row('a', true);
    const tail = row('tail', false);
    const first = expectMatchesPure([a, tail], null, 0);

    const completedTail = row('tail', true);
    const split = expectMatchesPure([a, completedTail], first, 1);
    expect(split.staticItems).toEqual([a, completedTail]);
    expect(split.dynamicItems).toEqual([]);
  });

  it('handles insertion, removal, and reordering before or inside the completed prefix', () => {
    const a = row('a', true);
    const b = row('b', true);
    const c = row('c', true);
    const tail = row('tail', false);
    const first = expectMatchesPure([a, b, c, tail], null, 0);

    const inserted = row('inserted', true);
    expectMatchesPure([inserted, a, b, c, tail], first, 0);
    expectMatchesPure([a, b, c, tail], first, 0);

    const removed = expectMatchesPure([a, c, tail], first, 1);
    expect(ids(removed.staticItems)).toEqual(['a', 'c']);

    const reordered = expectMatchesPure([b, a, c, tail], first, 0);
    expect(ids(reordered.staticItems)).toEqual(['b', 'a', 'c']);
  });

  it('handles undefined entries and clamps an oversized unchanged hint', () => {
    const a = row('a', true);
    const b = row('b', true);
    const first = expectMatchesPure([a, b], null, 0);

    const withHole = [a, undefined, b] as Array<Row | undefined>;
    const pure = splitByContiguousPrefix(withHole, item => item?.complete === true);
    const actual = splitByContiguousPrefixIncremental(
      withHole,
      item => item?.complete === true,
      first,
      1
    );
    expect(actual.staticItems).toEqual(pure.staticItems);
    expect(actual.dynamicItems).toEqual(pure.dynamicItems);

    const larger = [a, b, row('c', true)];
    const clamped = expectMatchesPure(larger, first, Number.MAX_SAFE_INTEGER);
    expect(ids(clamped.staticItems)).toEqual(['a', 'b', 'c']);

    const shrunk = expectMatchesPure([a], first, Number.MAX_SAFE_INTEGER);
    expect(ids(shrunk.staticItems)).toEqual(['a']);
    expect(shrunk.dynamicItems).toEqual([]);
  });

  it('skips predicate calls and static-prefix allocation for an unchanged completed prefix', () => {
    const completed = Array.from({ length: 60 }, (_, index) => row(`done-${index}`, true));
    const initial = [...completed, row('tail', false)];
    const isComplete = jest.fn((item: Row) => item.complete);

    const first = splitByContiguousPrefixIncremental(initial, isComplete, null, completed.length);
    expect(isComplete).toHaveBeenCalledTimes(completed.length + 1);

    isComplete.mockClear();
    const next = [...completed, row('tail', false, 'delta')];
    const second = splitByContiguousPrefixIncremental(next, isComplete, first, completed.length);

    expect(isComplete).toHaveBeenCalledTimes(1);
    expect(isComplete).toHaveBeenCalledWith(next[completed.length]);
    expect(second.staticItems).toBe(first.staticItems);
    expect(second.dynamicItems).not.toBe(first.dynamicItems);
    expect(ids(second.staticItems)).toEqual(ids(completed));
  });
});
