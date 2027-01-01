export type CapturedQuery = { text: string; params: unknown[] };

export function readCapturedQuery(call: unknown[]): CapturedQuery {
  const first = call[0];
  let text = '';
  if (typeof first === 'string') {
    text = first;
  } else if (first && typeof first === 'object' && 'text' in first) {
    text = (first as { text?: string }).text ?? '';
  }

  const second = call[1];
  if (second !== undefined) return { text, params: second as unknown[] };
  if (first && typeof first === 'object' && 'values' in first) {
    return { text, params: (first as { values?: unknown[] }).values ?? [] };
  }
  return { text, params: [] };
}

export type PlanNode = {
  'Node Type'?: string;
  'Join Type'?: string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'Function Name'?: string;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Index Recheck'?: number;
  'Heap Fetches'?: number;
  Plans?: PlanNode[];
};

export function collectPlanNodes(value: unknown, nodes: PlanNode[] = []): PlanNode[] {
  if (Array.isArray(value)) {
    for (const item of value) collectPlanNodes(item, nodes);
    return nodes;
  }
  if (value === null || typeof value !== 'object') return nodes;
  const record = value as Record<string, unknown>;
  if (typeof record['Node Type'] === 'string') nodes.push(record as PlanNode);
  for (const [key, child] of Object.entries(record)) {
    if (key !== 'Node Type') collectPlanNodes(child, nodes);
  }
  return nodes;
}
