import {
  backgroundActivityInventorySchema,
  type BackgroundActivityInventory,
  type BackgroundJob,
} from '@kilocode/session-ingest-contracts';
import type { CloudAgentApi } from './transport';
import { createDebouncedReader } from './debounced-reader';

export function serializeBackgroundActivityReads(
  read: NonNullable<CloudAgentApi['getBackgroundActivity']>
): NonNullable<CloudAgentApi['getBackgroundActivity']> {
  const pending = new Map<string, Promise<unknown>>();
  return async payload => {
    const { sessionId, signal } = payload;
    while (pending.has(sessionId)) {
      signal?.throwIfAborted();
      await pending.get(sessionId)?.catch(() => undefined);
    }
    signal?.throwIfAborted();
    const request = read(payload);
    pending.set(sessionId, request);
    try {
      const result = await request;
      signal?.throwIfAborted();
      return result;
    } finally {
      if (pending.get(sessionId) === request) pending.delete(sessionId);
    }
  };
}

export type BackgroundActivityState =
  | { status: 'inactive' | 'loading' | 'unavailable' }
  | { status: 'current'; inventory: BackgroundActivityInventory };
export type BackgroundActivityItem = BackgroundJob & {
  waiting: boolean;
  descendant: boolean;
  parentLabel?: string;
};

type BackgroundSession = BackgroundActivityInventory['sessions'][number];

function createWithin(sessions: Map<string, BackgroundSession>) {
  const parent = new Map<string, string>();
  const children = new Map<string, string[]>();
  const all = new Set<string>();
  for (const [id, session] of sessions) {
    all.add(id);
    const parentID = session.parentID;
    if (!parentID) continue;
    parent.set(id, parentID);
    all.add(parentID);
  }
  for (const [id, parentID] of parent) {
    const siblings = children.get(parentID);
    if (siblings) siblings.push(id);
    else children.set(parentID, [id]);
  }

  const state = new Map<string, 1 | 2>();
  const cycleId = new Map<string, number>();
  let nextCycleId = 0;
  for (const start of all) {
    if (state.has(start)) continue;
    const path: string[] = [];
    const index = new Map<string, number>();
    let current: string | undefined = start;
    while (current && !state.has(current)) {
      state.set(current, 1);
      index.set(current, path.length);
      path.push(current);
      current = parent.get(current);
    }
    if (current && state.get(current) === 1) {
      const cycleStart = index.get(current);
      if (cycleStart !== undefined) {
        const id = nextCycleId++;
        for (let i = cycleStart; i < path.length; i++) cycleId.set(path[i], id);
      }
    }
    for (const node of path) state.set(node, 2);
  }
  const cycleNodes = new Set(cycleId.keys());

  const tin = new Map<string, number>();
  const tout = new Map<string, number>();
  let clock = 0;
  for (const root of all) {
    if (parent.has(root) && !cycleNodes.has(root)) continue;
    const stack: Array<{ node: string; exit: boolean }> = [{ node: root, exit: false }];
    while (stack.length) {
      const entry = stack.pop();
      if (!entry) continue;
      const node = entry.node;
      if (entry.exit) {
        tout.set(node, clock);
        continue;
      }
      tin.set(node, ++clock);
      stack.push({ node, exit: true });
      const inheritedCycle = cycleId.get(node);
      const kids = children.get(node);
      if (!kids) continue;
      for (let i = kids.length - 1; i >= 0; i--) {
        const child = kids[i];
        if (cycleNodes.has(child)) continue;
        if (inheritedCycle !== undefined && !cycleId.has(child)) {
          cycleId.set(child, inheritedCycle);
        }
        stack.push({ node: child, exit: false });
      }
    }
  }

  return function within(id: string, ancestor: string): boolean {
    if (!ancestor) return false;
    if (id === ancestor) return true;
    if (cycleNodes.has(ancestor)) return cycleId.get(id) === cycleId.get(ancestor);
    const ancestorTin = tin.get(ancestor);
    const idTin = tin.get(id);
    if (ancestorTin === undefined || idTin === undefined) return false;
    return ancestorTin <= idTin && idTin <= (tout.get(ancestor) ?? -1);
  };
}

export function selectBackgroundActivity(
  inventory: BackgroundActivityInventory
): BackgroundActivityItem[] {
  const sessions = new Map(inventory.sessions.map(session => [session.id, session]));
  const within = createWithin(sessions);
  const jobs = new Map(inventory.jobs.map(job => [job.id, job]));
  const items: BackgroundActivityItem[] = [];
  for (const job of jobs.values()) {
    if (job.status !== 'running' || !within(job.sessionID, inventory.sessionID)) continue;
    const descendant = job.sessionID !== inventory.sessionID;
    const waiting =
      job.kind === 'subagent'
        ? inventory.waits.some(wait => within(wait.sessionID, job.childSessionID))
        : inventory.waits.some(wait => wait.sessionID === job.sessionID);
    items.push({
      ...job,
      waiting,
      descendant,
      ...(descendant
        ? { parentLabel: sessions.get(job.sessionID)?.title ?? 'Descendant agent' }
        : {}),
    });
  }
  return items;
}

function countBackgroundActivity(items: BackgroundActivityItem[]) {
  let agents = 0;
  let shells = 0;
  let waiting = 0;
  for (const item of items) {
    if (item.waiting) waiting++;
    else if (item.kind === 'subagent') agents++;
    else if (item.kind === 'shell') shells++;
  }
  return { agents, shells, waiting };
}

function plural(count: number, noun: string) {
  return `${count} ${count === 1 ? noun : `${noun}s`}`;
}

export function backgroundActivityLabel(
  state: BackgroundActivityState,
  items?: BackgroundActivityItem[]
): string {
  if (state.status === 'unavailable') return 'Background · Status unavailable';
  if (state.status !== 'current') return 'Background · Checking status';
  const { agents, shells, waiting } = countBackgroundActivity(
    items ?? selectBackgroundActivity(state.inventory)
  );
  const labels = ['Background'];
  if (agents) labels.push(`${plural(agents, 'agent')} running`);
  if (shells) labels.push(`${plural(shells, 'shell')} running`);
  if (waiting) labels.push(`${waiting} needs input`);
  return labels.join(' · ');
}

export function backgroundActivitySummary(
  state: BackgroundActivityState,
  items?: BackgroundActivityItem[]
): string {
  if (state.status === 'unavailable') return 'Status unavailable';
  if (state.status !== 'current') return 'Checking status';
  const { agents, shells, waiting } = countBackgroundActivity(
    items ?? selectBackgroundActivity(state.inventory)
  );
  const labels: string[] = [];
  if (agents) labels.push(plural(agents, 'agent'));
  if (shells) labels.push(plural(shells, 'shell'));
  if (waiting) labels.push(`${waiting} needs input`);
  return labels.join(' · ');
}

export function createBackgroundActivityReader(options: {
  sessionID: string;
  read: (signal: AbortSignal) => Promise<unknown>;
  publish: (state: BackgroundActivityState) => void;
}) {
  let shown: BackgroundActivityState['status'] = 'inactive';
  function publish(state: BackgroundActivityState) {
    shown = state.status;
    options.publish(state);
  }
  const reader = createDebouncedReader({
    maxRetries: 2,
    dirtyDelay: 1000,
    read: options.read,
    handleValue(value) {
      if (value === null) {
        publish({ status: 'inactive' });
        return true;
      }
      const inventory = backgroundActivityInventorySchema.parse(value);
      if (inventory.sessionID !== options.sessionID)
        throw new Error('Background inventory session mismatch');
      publish({ status: 'current', inventory });
      return true;
    },
    onError() {
      publish({ status: 'unavailable' });
    },
    onInvalidate() {
      if (shown === 'inactive' || shown === 'unavailable') publish({ status: 'loading' });
    },
    onStop() {
      publish({ status: 'inactive' });
    },
  });
  return {
    start: () => reader.start(),
    invalidate: () => reader.invalidate(),
    retry: () => reader.invalidate(100),
    stop: () => reader.stop(),
  };
}
