import {
  computeVirtualWindowRange,
  resolveModelListScrollWindow,
  type VirtualWindowRange,
} from './model-combobox-options';

export type GroupedVirtualLayoutEntry<TItem> =
  | {
      type: 'heading';
      key: string;
      groupId: string;
      heading: string;
      top: number;
      height: number;
    }
  | {
      type: 'option';
      key: string;
      groupId: string;
      repository: TItem;
      top: number;
      height: number;
    };

export type GroupedVirtualLayout<TEntry> = {
  entries: TEntry[];
  totalHeight: number;
};

export type GroupedVirtualLayoutOptions<TGroup, TItem> = {
  groups: readonly TGroup[];
  getHeading: (group: TGroup) => string | undefined;
  getItems: (group: TGroup) => readonly TItem[];
  headingHeight: number;
  rowHeight: number;
  getGroupId: (group: TGroup) => string;
  getOptionKey: (groupId: string, item: TItem) => string;
  outOfRangeMessage: (index: number) => string;
};

type GroupedLayout<TGroup, TItem> = {
  group: TGroup;
  items: readonly TItem[];
  startIndex: number;
  heading: string | null;
  headingTop: number | null;
  optionsTop: number;
};

function groupedEntryAt<TGroup, TItem>(
  groupLayouts: GroupedLayout<TGroup, TItem>[],
  index: number,
  options: GroupedVirtualLayoutOptions<TGroup, TItem>
): GroupedVirtualLayoutEntry<TItem> {
  for (const layout of groupLayouts) {
    const hasHeading = layout.heading !== null;
    const groupEntryCount = (hasHeading ? 1 : 0) + layout.items.length;
    const localIndex = index - layout.startIndex;
    if (localIndex < 0 || localIndex >= groupEntryCount) continue;

    const groupId = options.getGroupId(layout.group);
    if (layout.heading !== null && layout.headingTop !== null && localIndex === 0) {
      return {
        type: 'heading',
        key: `heading:${groupId}`,
        groupId,
        heading: layout.heading,
        top: layout.headingTop,
        height: options.headingHeight,
      };
    }

    const optionIndex = localIndex - (hasHeading ? 1 : 0);
    const item = layout.items[optionIndex];
    return {
      type: 'option',
      key: options.getOptionKey(groupId, item),
      groupId,
      repository: item,
      top: layout.optionsTop + optionIndex * options.rowHeight,
      height: options.rowHeight,
    };
  }
  throw new RangeError(options.outOfRangeMessage(index));
}

function virtualIndex(property: string, length: number): number {
  if (property === '') return -1;
  const index = Number(property);
  return Number.isInteger(index) && index >= 0 && String(index) === property && index < length
    ? index
    : -1;
}

/**
 * Describe a grouped list without materializing an entry object for every row.
 * The returned `entries` array is a lazy view that only builds entries for the
 * indexes callers actually read.
 */
export function buildGroupedVirtualLayout<TGroup, TItem>(
  options: GroupedVirtualLayoutOptions<TGroup, TItem>
): GroupedVirtualLayout<GroupedVirtualLayoutEntry<TItem>> {
  const groupLayouts: GroupedLayout<TGroup, TItem>[] = [];
  let entryCount = 0;
  let top = 0;
  for (const group of options.groups) {
    const startIndex = entryCount;
    const heading = options.getHeading(group) ?? null;
    const items = options.getItems(group);
    const headingTop = heading !== null ? top : null;
    if (headingTop !== null) {
      top += options.headingHeight;
      entryCount += 1;
    }
    const optionsTop = top;
    top += items.length * options.rowHeight;
    entryCount += items.length;
    groupLayouts.push({ group, items, startIndex, heading, headingTop, optionsTop });
  }

  const entries = new Proxy([] as GroupedVirtualLayoutEntry<TItem>[], {
    get(target, property, receiver) {
      if (property === 'length') return entryCount;
      if (typeof property === 'string') {
        const index = virtualIndex(property, entryCount);
        if (index !== -1) return groupedEntryAt(groupLayouts, index, options);
      }
      return Reflect.get(target, property, receiver);
    },
    has(target, property) {
      if (property === 'length') return true;
      if (typeof property === 'string' && virtualIndex(property, entryCount) !== -1) return true;
      return Reflect.has(target, property);
    },
  });

  return { entries, totalHeight: top };
}

export function computeGroupedLayoutWindow<TEntry extends { top: number; height: number }>(
  layout: GroupedVirtualLayout<TEntry>,
  scrollTop: number,
  viewportHeight: number,
  overscan: number
): VirtualWindowRange {
  return computeVirtualWindowRange(layout.entries, scrollTop, viewportHeight, overscan);
}

export function resolveGroupedLayoutScrollWindow<TEntry extends { top: number; height: number }>(
  layout: GroupedVirtualLayout<TEntry>,
  scrollTop: number,
  viewportHeight: number,
  renderedRange: VirtualWindowRange
): { range: VirtualWindowRange; changed: boolean } {
  return resolveModelListScrollWindow(layout.entries, scrollTop, viewportHeight, 0, renderedRange);
}
