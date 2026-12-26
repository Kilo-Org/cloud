import type { KFactoryTaskUnit } from '@/lib/kfactory/tasks';
import { layoutDependencies, NODE_HEIGHT, NODE_WIDTH } from './viewer-graph';

function unit(id: string, position: number, ...parents: string[]): KFactoryTaskUnit {
  return {
    id,
    position,
    milestoneId: null,
    description: id,
    machineVersion: 1,
    state: 'pending',
    version: 1,
    checklist: [],
    conditions: parents.map(workItemId => ({
      condition: 'builtin:work_item_state',
      workItemId,
      state: 'done',
    })),
  };
}

function layout(units: KFactoryTaskUnit[], visibleIds = units.map(u => u.id)) {
  const result = layoutDependencies(units, visibleIds);
  if (!result) throw new Error('Expected an acyclic graph');
  return result;
}

describe('KFactory dependency layout', () => {
  it('centers a fork and join, regardless of snapshot or selection order', () => {
    const units = [unit('a', 0), unit('b', 1, 'a'), unit('c', 2, 'a'), unit('d', 3, 'b', 'c')];
    const graph = layout(units);
    expect(layout([...units].reverse())).toEqual(graph);
    const [root, left, right, join] = graph.nodes;
    expect(root.x).toBe(join.x);
    expect(left.x).toBeLessThan(root.x);
    expect(right.x).toBeGreaterThan(root.x);
    expect(left.y).toBe(right.y);
    expect(graph.edges.map(({ from, to }) => [from.unit.id, to.unit.id])).toEqual([
      ['a', 'b'],
      ['a', 'c'],
      ['b', 'd'],
      ['c', 'd'],
    ]);
    expect(graph.edges.every(e => e.viaX === null && e.from.y < e.to.y)).toBe(true);
  });

  it('includes only direct outside prerequisites and one edge per distinct pair', () => {
    const selected = unit('selected', 2, 'outside');
    selected.conditions.push({ ...selected.conditions[0], state: 'in-progress' });
    const units = [
      unit('upstream', 0),
      unit('outside', 1, 'upstream'),
      selected,
      unit('downstream', 3, 'selected'),
      unit('unrelated', 4),
    ];
    const graph = layout(units, ['selected']);
    expect(graph.nodes.map(n => [n.unit.id, n.outside])).toEqual([
      ['outside', true],
      ['selected', false],
    ]);
    expect(graph.edges).toHaveLength(1);
    expect(graph.edges[0].from.unit.id).toBe('outside');
    expect(graph.edges[0].to.unit.id).toBe('selected');
  });

  it('routes overlapping shortcuts past intermediate nodes in separate lanes', () => {
    const { edges, width } = layout([
      unit('a', 0),
      unit('b', 1, 'a'),
      unit('c', 2, 'a', 'b'),
      unit('d', 3, 'b', 'c'),
    ]);
    const lanes = edges.flatMap(e => (e.viaX === null ? [] : [e.viaX]));
    expect(new Set(lanes).size).toBe(2);
    expect(lanes.every(x => Math.abs(x) > NODE_WIDTH / 2 && Math.abs(x) < width / 2)).toBe(true);
  });

  it('wraps a 200-unit fan-out and join without overlaps or extra edges between rows', () => {
    const branches = Array.from({ length: 197 }, (_, i) => unit(`b${i}`, i + 1, 'root'));
    const ids = branches.map(branch => branch.id);
    const { nodes, edges, width } = layout([
      unit('root', 0),
      ...branches,
      unit('first-join', 198, ...ids.slice(0, 100)),
      unit('second-join', 199, ...ids.slice(100)),
    ]);
    expect(nodes).toHaveLength(200);
    expect(width).toBeLessThan(4 * NODE_WIDTH);
    expect(edges).toHaveLength(394);
    expect(edges.every(e => e.from.y + NODE_HEIGHT < e.to.y)).toBe(true);
    for (const [index, node] of nodes.entries()) {
      const overlaps = nodes
        .slice(index + 1)
        .some(other => other.y - node.y < NODE_HEIGHT && Math.abs(other.x - node.x) < NODE_WIDTH);
      expect(overlaps).toBe(false);
    }
  });

  it('does not infer edges from positions or create units for missing IDs', () => {
    const units = [unit('a', 0), unit('b', 1, 'absent')];
    expect(layout(units).edges).toEqual([]);
    expect(layout(units, ['b']).nodes).toHaveLength(1);
    expect(layout(units, []).nodes).toEqual([]);
  });

  it('stops if a malformed snapshot contains a cycle', () => {
    expect(layoutDependencies([unit('a', 0, 'b'), unit('b', 1, 'a')], ['a', 'b'])).toBeNull();
  });

  it('stops if a malformed snapshot contains a cycle through outside prerequisites', () => {
    expect(
      layoutDependencies(
        [unit('visible', 0, 'outside'), unit('outside', 1, 'visible')],
        ['visible']
      )
    ).toBeNull();
    expect(
      layoutDependencies([unit('visible', 0), unit('x', 1, 'y'), unit('y', 2, 'x')], ['visible'])
    ).toBeNull();
  });
});
