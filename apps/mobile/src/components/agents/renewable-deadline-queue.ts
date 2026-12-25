/**
 * Indexed min-heap of `partId → renewal deadline` for renewable file-part cache
 * entries. Callers normalize a missing or non-finite expiry to `-Infinity`, so
 * a malformed deadline is always the earliest due entry. The heap gives O(1)
 * earliest-deadline reads, O(log R) upserts and removals through each entry's
 * stored index, O(K) traversal of entries due at or before a cutoff, and an
 * O(1) reset that drops stale deadlines with the cache they belong to.
 */
type DeadlineEntry = {
  partId: string;
  deadline: number;
  index: number;
};

export class RenewableDeadlineQueue {
  private readonly entries: DeadlineEntry[] = [];
  private byPartId = new Map<string, DeadlineEntry>();

  clear(): void {
    this.entries.length = 0;
    this.byPartId = new Map();
  }

  set(partId: string, deadline: number): void {
    const existing = this.byPartId.get(partId);
    if (existing !== undefined) {
      if (existing.deadline === deadline) {
        return;
      }
      const previous = existing.deadline;
      existing.deadline = deadline;
      if (deadline < previous) {
        this.siftUp(existing.index);
      } else {
        this.siftDown(existing.index);
      }
      return;
    }
    const entry: DeadlineEntry = { partId, deadline, index: this.entries.length };
    this.entries.push(entry);
    this.byPartId.set(partId, entry);
    this.siftUp(entry.index);
  }

  delete(partId: string): void {
    const entry = this.byPartId.get(partId);
    if (entry === undefined) {
      return;
    }
    this.removeAt(entry.index);
  }

  peekDeadline(): number | undefined {
    return this.entries[0]?.deadline;
  }

  /** Part ids of every entry with a deadline at or before `cutoff`. Traverses
   *  only the subtree rooted at the heap minimum, so it costs O(K) for K due
   *  entries and never visits entries beyond the cutoff. */
  listAtOrBefore(cutoff: number): string[] {
    const due: string[] = [];
    const root = this.entries[0];
    if (root === undefined || root.deadline > cutoff) {
      return due;
    }
    const stack: number[] = [0];
    while (stack.length > 0) {
      const index = stack.pop();
      if (index === undefined) {
        break;
      }
      const entry = this.entries[index];
      if (entry !== undefined && entry.deadline <= cutoff) {
        due.push(entry.partId);
        const left = index * 2 + 1;
        const right = left + 1;
        if (left < this.entries.length) {
          stack.push(left);
        }
        if (right < this.entries.length) {
          stack.push(right);
        }
      }
    }
    return due;
  }

  private removeAt(index: number): void {
    const entry = this.entries[index];
    if (entry === undefined) {
      return;
    }
    this.byPartId.delete(entry.partId);
    const last = this.entries.pop();
    if (last === undefined || index === this.entries.length) {
      return;
    }
    this.entries[index] = last;
    last.index = index;
    if (index > 0) {
      const parent = this.entries[Math.floor((index - 1) / 2)];
      if (parent !== undefined && last.deadline < parent.deadline) {
        this.siftUp(index);
        return;
      }
    }
    this.siftDown(index);
  }

  private siftUp(index: number): void {
    let current = index;
    while (current > 0) {
      const parentIndex = Math.floor((current - 1) / 2);
      const currentEntry = this.entries[current];
      const parentEntry = this.entries[parentIndex];
      if (
        currentEntry === undefined ||
        parentEntry === undefined ||
        currentEntry.deadline >= parentEntry.deadline
      ) {
        return;
      }
      this.swap(current, parentIndex);
      current = parentIndex;
    }
  }

  private siftDown(index: number): void {
    let current = index;
    while (current < this.entries.length) {
      const currentEntry = this.entries[current];
      if (currentEntry === undefined) {
        return;
      }
      const left = current * 2 + 1;
      const right = left + 1;
      let smallest = current;
      let smallestDeadline = currentEntry.deadline;
      const leftEntry = this.entries[left];
      if (leftEntry !== undefined && leftEntry.deadline < smallestDeadline) {
        smallest = left;
        smallestDeadline = leftEntry.deadline;
      }
      const rightEntry = this.entries[right];
      if (rightEntry !== undefined && rightEntry.deadline < smallestDeadline) {
        smallest = right;
      }
      if (smallest === current) {
        return;
      }
      this.swap(current, smallest);
      current = smallest;
    }
  }

  private swap(a: number, b: number): void {
    const entryA = this.entries[a];
    const entryB = this.entries[b];
    if (entryA === undefined || entryB === undefined) {
      return;
    }
    this.entries[a] = entryB;
    this.entries[b] = entryA;
    entryA.index = b;
    entryB.index = a;
  }
}
