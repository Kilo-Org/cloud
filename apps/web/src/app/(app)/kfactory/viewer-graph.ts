import type { KFactoryTaskUnit } from '@/lib/kfactory/tasks';

export const NODE_WIDTH = 208;
export const NODE_HEIGHT = 96;
export const ROW_GAP = 48;
const COLUMN_STEP = NODE_WIDTH + 24;
const ROW_STEP = NODE_HEIGHT + ROW_GAP;
const MAX_COLUMNS = 3;
const PADDING = 16;
const LANE_WIDTH = 12;

type DiagramNode = {
  unit: KFactoryTaskUnit;
  outside: boolean;
  parents: DiagramNode[];
  childCount: number;
  x: number;
  y: number;
};

export type DependencyEdge = { from: DiagramNode; to: DiagramNode; viaX: number | null };

function parentCenter(node: DiagramNode) {
  return node.parents.reduce((sum, parent) => sum + parent.x, 0) / Math.max(1, node.parents.length);
}

function hasDependencyCycle(byId: Map<string, DiagramNode>) {
  const dependents = new Map<string, string[]>();
  const remainingParents = new Map<string, number>();
  for (const node of byId.values()) {
    const parents = new Set(
      node.unit.conditions
        .map(({ workItemId }) => workItemId)
        .filter(workItemId => byId.has(workItemId))
    );
    remainingParents.set(node.unit.id, parents.size);
    for (const parent of parents) {
      const list = dependents.get(parent);
      if (list) list.push(node.unit.id);
      else dependents.set(parent, [node.unit.id]);
    }
  }
  const queue = [...remainingParents].filter(([, count]) => count === 0).map(([id]) => id);
  let visited = 0;
  while (queue.length) {
    const id = queue.pop();
    if (id === undefined) break;
    visited += 1;
    for (const child of dependents.get(id) ?? []) {
      const next = (remainingParents.get(child) ?? 0) - 1;
      remainingParents.set(child, next);
      if (next === 0) queue.push(child);
    }
  }
  return visited !== byId.size;
}

export function layoutDependencies(units: KFactoryTaskUnit[], visibleIds: string[]) {
  const visible = new Set(visibleIds);
  const byId = new Map<string, DiagramNode>();
  for (const unit of units) {
    byId.set(unit.id, {
      unit,
      outside: !visible.has(unit.id),
      parents: [],
      childCount: 0,
      x: 0,
      y: 0,
    });
  }
  if (hasDependencyCycle(byId)) return null;
  for (const node of byId.values()) {
    if (node.outside) continue;
    for (const { workItemId } of node.unit.conditions) {
      const parent = byId.get(workItemId);
      if (!parent || node.parents.includes(parent)) continue;
      node.parents.push(parent);
      parent.childCount++;
    }
  }

  const nodes: DiagramNode[] = [];
  const remaining = new Set(
    [...byId.values()].filter(node => !node.outside || node.childCount > 0)
  );
  let halfWidth = 0;
  let y = PADDING;
  while (remaining.size) {
    const layer = [...remaining].filter(node => node.parents.every(p => !remaining.has(p)));
    if (!layer.length) return null;
    layer.sort((a, b) => parentCenter(a) - parentCenter(b) || a.unit.position - b.unit.position);
    for (let i = 0; i < layer.length; i += MAX_COLUMNS) {
      const row = layer.slice(i, i + MAX_COLUMNS);
      const span = (row.length - 1) * COLUMN_STEP;
      halfWidth = Math.max(halfWidth, (span + NODE_WIDTH) / 2);
      for (const [column, node] of row.entries()) {
        node.x = column * COLUMN_STEP - span / 2;
        node.y = y;
        remaining.delete(node);
        nodes.push(node);
      }
      y += ROW_STEP;
    }
  }

  // Route skipped rows outside the nodes. Only a shared fork or join may share a live lane.
  type Lane = { owner: DiagramNode; end: number };
  const left: Lane[] = [];
  const right: Lane[] = [];
  const edges: DependencyEdge[] = nodes.flatMap(to =>
    to.parents.map(from => ({ from, to, viaX: null }))
  );
  edges.sort((a, b) => a.from.y - b.from.y);
  for (const edge of edges) {
    const { from, to } = edge;
    if (to.y === from.y + ROW_STEP) continue;
    const lanes = from.x + to.x < 0 ? left : right;
    const owner = from.childCount >= to.parents.length ? from : to;
    let lane = lanes.findIndex(route => route.owner === owner || route.end <= from.y);
    if (lane < 0) lane = lanes.length;
    lanes[lane] = { owner, end: Math.max(lanes[lane]?.end ?? 0, to.y) };
    edge.viaX = (lanes === left ? -1 : 1) * (halfWidth + (lane + 1) * LANE_WIDTH);
  }

  return {
    nodes,
    edges,
    width: 2 * (halfWidth + PADDING + Math.max(left.length, right.length) * LANE_WIDTH),
    height: nodes.length ? y - ROW_STEP + NODE_HEIGHT + PADDING : 0,
  };
}
