import { splitByContiguousPrefix, type ContiguousPrefixSplit } from './array-utils';

type Row = { id: string; complete: boolean };

function makeRows(count: number, complete = true): Row[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `row-${index}`,
    complete,
  }));
}

describe('splitByContiguousPrefix', () => {
  it('splits the longest complete prefix from the remaining tail', () => {
    const rows: Row[] = [
      { id: 'a', complete: true },
      { id: 'b', complete: true },
      { id: 'c', complete: false },
      { id: 'd', complete: true },
    ];

    const result = splitByContiguousPrefix(rows, row => row.complete);

    expect(result.staticItems).toEqual([rows[0], rows[1]]);
    expect(result.dynamicItems).toEqual([rows[2], rows[3]]);
    expect(result.staticItems).not.toBe(rows);
    expect(result.dynamicItems).not.toBe(rows);
  });

  it('treats a missing item as the first incomplete item', () => {
    const rows: (Row | undefined)[] = [
      { id: 'a', complete: true },
      undefined,
      { id: 'c', complete: true },
    ];

    const result = splitByContiguousPrefix(rows, row => row?.complete ?? false);

    expect(result.staticItems).toEqual([rows[0]]);
    expect(result.dynamicItems).toEqual([rows[1], rows[2]]);
  });

  it('handles all-complete and all-incomplete inputs', () => {
    const complete = makeRows(3);
    const completeResult = splitByContiguousPrefix(complete, row => row.complete);
    expect(completeResult.staticItems).toEqual(complete);
    expect(completeResult.dynamicItems).toEqual([]);

    const incomplete = makeRows(3, false);
    const incompleteResult = splitByContiguousPrefix(incomplete, row => row.complete);
    expect(incompleteResult.staticItems).toEqual([]);
    expect(incompleteResult.dynamicItems).toEqual(incomplete);
  });

  it('reuses the previous static prefix without rescanning or copying it', () => {
    const completed = makeRows(100);
    const tail = { id: 'tail', complete: false };
    const initialItems = [...completed, tail];
    let predicateCalls = 0;
    const isComplete = (row: Row) => {
      predicateCalls++;
      return row.complete;
    };

    const initial = splitByContiguousPrefix(initialItems, isComplete);
    expect(predicateCalls).toBe(101);
    expect(initial.staticItems).toEqual(completed);

    // Several streamed tail updates: only the tail row changes each frame.
    let previous: ContiguousPrefixSplit<Row> = initial;
    for (let frame = 0; frame < 5; frame++) {
      const nextTail = { id: 'tail', complete: false };
      const nextItems = [...completed, nextTail];
      predicateCalls = 0;
      const next = splitByContiguousPrefix(nextItems, isComplete, {
        previous,
        changedFrom: completed.length,
      });

      expect(predicateCalls).toBe(1);
      expect(next.staticItems).toBe(previous.staticItems);
      expect(next.staticItems).toBe(initial.staticItems);
      expect(next.dynamicItems).toEqual([nextTail]);
      expect(nextItems).toEqual([...completed, nextTail]);
      previous = next;
    }
  });

  it('skips predicate calls entirely when the change starts past the static prefix', () => {
    const completed = makeRows(3);
    const firstTail = { id: 'tail-1', complete: false };
    const secondTail = { id: 'tail-2', complete: false };
    const initial = splitByContiguousPrefix([...completed, firstTail], row => row.complete);
    const nextItems = [...completed, firstTail, secondTail];
    let predicateCalls = 0;

    const next = splitByContiguousPrefix(
      nextItems,
      row => {
        predicateCalls++;
        return row.complete;
      },
      { previous: initial, changedFrom: completed.length + 1 }
    );

    expect(predicateCalls).toBe(0);
    expect(next.staticItems).toBe(initial.staticItems);
    expect(next.dynamicItems).toEqual([firstTail, secondTail]);
  });

  it('extends the static prefix when the boundary row completes without mutating prior arrays', () => {
    const completed = makeRows(4);
    const completing = { id: 'boundary', complete: false };
    const remaining = { id: 'remaining', complete: false };
    const initialItems = [...completed, completing, remaining];
    const initial = splitByContiguousPrefix(initialItems, row => row.complete);
    const completedSnapshot = initial.staticItems.slice();
    expect(initial.staticItems).toEqual(completed);

    const nowComplete = { id: 'boundary', complete: true };
    const streamedTail = { id: 'remaining', complete: false };
    const nextItems = [...completed, nowComplete, streamedTail];
    let predicateCalls = 0;
    const next = splitByContiguousPrefix(
      nextItems,
      row => {
        predicateCalls++;
        return row.complete;
      },
      { previous: initial, changedFrom: completed.length }
    );

    // The boundary row completes, then the trailing row is checked and stops.
    expect(predicateCalls).toBe(2);
    expect(next.staticItems).not.toBe(initial.staticItems);
    expect(next.staticItems).toEqual([...completed, nowComplete]);
    expect(next.dynamicItems).toEqual([streamedTail]);
    expect(initial.staticItems).toEqual(completedSnapshot);
    expect(initialItems).toEqual([...completed, completing, remaining]);
  });

  it('rescans from scratch when a change lands inside the previous static prefix', () => {
    const completed = makeRows(4);
    const tail = { id: 'tail', complete: false };
    const initialItems = [...completed, tail];
    const initial = splitByContiguousPrefix(initialItems, row => row.complete);

    // A completion regression inside the old prefix must shrink the split.
    const regressed = completed.map((row, index) =>
      index === 1 ? { ...row, complete: false } : row
    );
    let predicateCalls = 0;
    const next = splitByContiguousPrefix(
      [...regressed, tail],
      row => {
        predicateCalls++;
        return row.complete;
      },
      { previous: initial, changedFrom: 1 }
    );

    expect(predicateCalls).toBe(2);
    expect(next.staticItems).toEqual([completed[0]]);
    expect(next.dynamicItems).toEqual([regressed[1], regressed[2], regressed[3], tail]);
    expect(next.staticItems).not.toBe(initial.staticItems);
  });

  it('rescans correctly for a prepended row at the front of the prefix', () => {
    const completed = makeRows(3);
    const tail = { id: 'tail', complete: false };
    const initial = splitByContiguousPrefix([...completed, tail], row => row.complete);

    const prepended = { id: 'prepended', complete: true };
    const nextItems = [prepended, ...completed, { id: 'tail', complete: false }];
    const next = splitByContiguousPrefix(nextItems, row => row.complete, {
      previous: initial,
      changedFrom: 0,
    });

    expect(next.staticItems).toEqual([prepended, ...completed]);
    expect(next.dynamicItems).toEqual([nextItems[nextItems.length - 1]]);
  });
});
