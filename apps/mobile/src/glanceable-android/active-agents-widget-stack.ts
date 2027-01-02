import { type Copy, type SceneChild, tenth } from './active-agents-widget-parts';

export type Phase = 'locked' | 'updating' | 'empty' | 'content';

const PHASES = {
  privacy: 'locked',
  unavailable: 'locked',
  signed_out: 'locked',
  waiting: 'updating',
  empty: 'empty',
  content: 'content',
} as const satisfies Record<Copy['statusKind'], Phase>;

export function phaseOf(copy: Copy): Phase {
  return PHASES[copy.statusKind];
}

/**
 * A vertical band of the design: `top`/`bottom` are its design extent (with
 * every optional block present), `height` what it draws now. `draw` gets the
 * offset from its design position; an absent `draw` omits the block.
 */
export type Block<T = SceneChild> = {
  top: number;
  bottom: number;
  height?: number;
  shrink?: number;
  draw?: (dy: number) => T[];
};

type Edges = { top: number; bottom: number };

/**
 * Lay blocks between two edges. Gaps keep their design size; free height (also
 * the room an omitted block leaves) splits evenly across every gap so it never
 * pools in one hole, and a short cell takes the shortfall from each gap's
 * shrinkable share. `slack` is the free height before it is spread.
 */
export function stack<T = SceneChild>(spec: {
  blocks: Block<T>[];
  design: Edges;
  edges: Edges;
  tailShrink?: number;
}) {
  const { blocks, design, edges } = spec;
  let previousBottom = design.top;
  let natural = 0;
  let presentCount = 0;
  let shrinkable = 0;
  for (const block of blocks) {
    const gap = block.top - previousBottom;
    previousBottom = block.bottom;
    if (block.draw !== undefined) {
      presentCount += 1;
      natural += gap + (block.height ?? block.bottom - block.top);
      shrinkable += block.shrink ?? 0;
    }
  }
  natural += design.bottom - previousBottom;
  shrinkable += spec.tailShrink ?? 0;
  // Tenths absorb float noise, so an exact fit is not read as a shortfall.
  const slack = tenth(edges.bottom - edges.top - natural);
  const gapCount = presentCount + 1;
  const even = slack >= 0 || shrinkable === 0;
  const draw = () => {
    let y = edges.top;
    let previous = design.top;
    const nodes: T[] = [];
    for (const block of blocks) {
      const gap = block.top - previous;
      previous = block.bottom;
      if (block.draw !== undefined) {
        const delta = even ? slack / gapCount : (slack * (block.shrink ?? 0)) / shrinkable;
        y += gap + delta;
        const drawn = block.draw(y - block.top);
        for (const node of drawn) {
          nodes.push(node);
        }
        y += block.height ?? block.bottom - block.top;
      }
    }
    return nodes;
  };
  return { slack, draw };
}

/** The most rows (from `most` down to one) whose layout still fits without shrinking. */
export function fitRows(most: number, layout: (rows: number) => { slack: number }): number {
  let rows = most;
  while (rows > 1 && layout(rows).slack < 0) {
    rows -= 1;
  }
  return rows;
}
