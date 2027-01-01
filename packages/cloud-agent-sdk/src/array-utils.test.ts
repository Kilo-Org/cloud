import {
  splitByContiguousPrefix,
  updateContiguousPrefixSplit,
  type ContiguousPrefixSplit,
} from './array-utils';

type Row = { id: string; complete: boolean };

function fullSplit(items: readonly Row[]): ContiguousPrefixSplit<Row> {
  return splitByContiguousPrefix(items, row => row.complete);
}

function withComplete(id: string): Row {
  return { id, complete: true };
}

function withStreaming(id: string): Row {
  return { id, complete: false };
}

describe('splitByContiguousPrefix', () => {
  it('returns empty halves for empty input', () => {
    expect(splitByContiguousPrefix([], row => (row as Row).complete)).toEqual({
      staticItems: [],
      dynamicItems: [],
    });
  });

  it('splits at the first incomplete row and preserves dynamic order', () => {
    const items = [withComplete('a'), withComplete('b'), withStreaming('c'), withComplete('d')];
    const split = fullSplit(items);

    expect(split.staticItems.map(row => row.id)).toEqual(['a', 'b']);
    expect(split.dynamicItems.map(row => row.id)).toEqual(['c', 'd']);
  });

  it('treats an all-complete list as entirely static', () => {
    const items = [withComplete('a'), withComplete('b')];
    expect(fullSplit(items)).toEqual({ staticItems: items, dynamicItems: [] });
  });

  it('treats an all-streaming list as entirely dynamic', () => {
    const items = [withStreaming('a'), withComplete('b')];
    expect(fullSplit(items)).toEqual({ staticItems: [], dynamicItems: items });
  });
});

describe('updateContiguousPrefixSplit', () => {
  it('matches a full scan and delegates to it when there is no previous split', () => {
    const items = [withComplete('a'), withComplete('b'), withStreaming('c')];
    const split = updateContiguousPrefixSplit(items, row => row.complete, null, 0);
    expect(split).toEqual(fullSplit(items));
  });

  it('reuses the static prefix without evaluating isComplete before the changed tail row', () => {
    const a = withComplete('a');
    const b = withComplete('b');
    const streaming = withStreaming('s');
    const previous = fullSplit([a, b, streaming]);
    const updatedStreaming = withStreaming('s');
    const items = [a, b, updatedStreaming];
    const evaluated: string[] = [];

    const next = updateContiguousPrefixSplit(
      items,
      row => {
        evaluated.push(row.id);
        return row.complete;
      },
      previous,
      2
    );

    expect(evaluated).toEqual(['s']);
    expect(next.staticItems).toBe(previous.staticItems);
    expect(next.dynamicItems).toEqual([updatedStreaming]);
    expect(next).toEqual(fullSplit(items));
  });

  it('does not call isComplete at all when the change is strictly after the static boundary', () => {
    const a = withComplete('a');
    const b = withComplete('b');
    const firstTail = withStreaming('s1');
    const previous = fullSplit([a, b, firstTail, withStreaming('s2')]);
    const updatedTail = withStreaming('s2');
    const items = [a, b, firstTail, updatedTail];
    const evaluated: string[] = [];

    const next = updateContiguousPrefixSplit(
      items,
      row => {
        evaluated.push(row.id);
        return row.complete;
      },
      previous,
      3
    );

    expect(evaluated).toEqual([]);
    expect(next.staticItems).toBe(previous.staticItems);
    expect(next.dynamicItems).toEqual([firstTail, updatedTail]);
    expect(next).toEqual(fullSplit(items));
  });

  it('extends the static prefix when the first streaming row completes', () => {
    const a = withComplete('a');
    const b = withComplete('b');
    const previous = fullSplit([a, b, withStreaming('s')]);
    const completed = withComplete('s');
    const items = [a, b, completed];
    const evaluated: string[] = [];

    const next = updateContiguousPrefixSplit(
      items,
      row => {
        evaluated.push(row.id);
        return row.complete;
      },
      previous,
      2
    );

    expect(evaluated).toEqual(['s']);
    expect(next.staticItems).toEqual([a, b, completed]);
    expect(next.dynamicItems).toEqual([]);
    expect(next).toEqual(fullSplit(items));
  });

  it('rescans only from the earliest changed row when an earlier completed row starts streaming', () => {
    const a = withComplete('a');
    const b = withComplete('b');
    const c = withComplete('c');
    const previous = fullSplit([a, b, c]);
    const changedB = withStreaming('b');
    const items = [a, changedB, c];
    const evaluated: string[] = [];

    const next = updateContiguousPrefixSplit(
      items,
      row => {
        evaluated.push(row.id);
        return row.complete;
      },
      previous,
      1
    );

    expect(evaluated).toEqual(['b']);
    expect(next.staticItems).toEqual([a]);
    expect(next.dynamicItems).toEqual([changedB, c]);
    expect(next).toEqual(fullSplit(items));
  });

  it('uses the updated row when a completed static row changes but remains complete', () => {
    const a = withComplete('a');
    const b = withComplete('b');
    const previous = fullSplit([a, b]);
    const changedB = withComplete('b');
    const items = [a, changedB];

    const next = updateContiguousPrefixSplit(items, row => row.complete, previous, 1);

    expect(next.staticItems).toEqual([a, changedB]);
    expect(next.staticItems[1]).toBe(changedB);
    expect(next.dynamicItems).toEqual([]);
    expect(next).toEqual(fullSplit(items));
  });

  it('handles truncation at and before the previous static boundary', () => {
    const a = withComplete('a');
    const b = withComplete('b');
    const c = withComplete('c');
    const previous = fullSplit([a, b, c]);

    const truncatedTail = updateContiguousPrefixSplit([a, b], row => row.complete, previous, 2);
    expect(truncatedTail.staticItems).toEqual([a, b]);
    expect(truncatedTail.dynamicItems).toEqual([]);
    expect(truncatedTail).toEqual(fullSplit([a, b]));

    const truncatedPrefix = updateContiguousPrefixSplit([a], row => row.complete, previous, 1);
    expect(truncatedPrefix.staticItems).toEqual([a]);
    expect(truncatedPrefix.dynamicItems).toEqual([]);
    expect(truncatedPrefix).toEqual(fullSplit([a]));
  });

  it('handles reordering within the static prefix and within the dynamic tail', () => {
    const a = withComplete('a');
    const b = withComplete('b');
    const s1 = withStreaming('s1');
    const s2 = withStreaming('s2');
    const previous = fullSplit([a, b, s1, s2]);

    const reorderedTail = updateContiguousPrefixSplit(
      [a, b, s2, s1],
      row => row.complete,
      previous,
      3
    );
    expect(reorderedTail.staticItems).toBe(previous.staticItems);
    expect(reorderedTail.dynamicItems).toEqual([s2, s1]);
    expect(reorderedTail).toEqual(fullSplit([a, b, s2, s1]));

    const reorderedPrefix = updateContiguousPrefixSplit(
      [b, a, s1, s2],
      row => row.complete,
      previous,
      0
    );
    expect(reorderedPrefix.staticItems).toEqual([b, a]);
    expect(reorderedPrefix).toEqual(fullSplit([b, a, s1, s2]));
  });

  it('handles a session switch whose rows all differ from the previous split', () => {
    const previous = fullSplit([withComplete('old-1'), withComplete('old-2')]);
    const newRows = [withStreaming('new-1'), withComplete('new-2')];

    const next = updateContiguousPrefixSplit(newRows, row => row.complete, previous, 0);

    expect(next.staticItems).toEqual([]);
    expect(next.dynamicItems).toEqual(newRows);
    expect(next).toEqual(fullSplit(newRows));
  });
});
