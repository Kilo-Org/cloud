import {
  forEachChildSchema,
  isRecord,
} from '@kilocode/web-shared/lib/ai-gateway/providers/json-schema-traversal';
import { CACHE_CONTROL_NODE_BUDGET } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/request-helpers';

/** The node budget shared by the walks over a client-supplied schema. */
export const CLIENT_SCHEMA_NODE_BUDGET = CACHE_CONTROL_NODE_BUDGET;

/** The depth bound shared by the walks over a client-supplied schema. */
export const CLIENT_SCHEMA_MAX_DEPTH = 64;

/** The schema nodes collected by a budget-bounded walk, with each node's parent index. */
export type SchemaNodeCollection = {
  nodes: Record<string, unknown>[];
  parents: number[];
};

/**
 * Walks the client-supplied schema with the shared node and depth bounds,
 * reporting whether it fits. When `collected` is given, every visited node and
 * its parent index are recorded in pre-order.
 */
function walkSchemaWithinBudget(schema: unknown, collected?: SchemaNodeCollection): boolean {
  if (!isRecord(schema)) return true;
  if (collected) {
    collected.nodes.push(schema);
    collected.parents.push(-1);
  }
  const pending: { node: unknown; depth: number; parent: number }[] = [];
  let visited = 1;
  let overBudget = false;
  const enqueueChildren = (node: Record<string, unknown>, depth: number, parent: number) => {
    const childDepth = depth + 1;
    forEachChildSchema(node, child => {
      if (visited + pending.length >= CLIENT_SCHEMA_NODE_BUDGET) overBudget = true;
      else pending.push({ node: child, depth: childDepth, parent });
    });
  };
  enqueueChildren(schema, 0, 0);
  if (overBudget) return false;
  for (let frame = pending.pop(); frame !== undefined; frame = pending.pop()) {
    if (!isRecord(frame.node)) continue;
    if (++visited > CLIENT_SCHEMA_NODE_BUDGET || frame.depth > CLIENT_SCHEMA_MAX_DEPTH)
      return false;
    if (collected) {
      collected.nodes.push(frame.node);
      collected.parents.push(frame.parent);
    }
    const index = collected ? collected.nodes.length - 1 : -1;
    enqueueChildren(frame.node, frame.depth, index);
    if (overBudget) return false;
  }
  return true;
}

/**
 * Reports whether a client-supplied schema fits inside both walk bounds. Each
 * walk that uses these bounds leaves a schema over either of them unchanged
 * rather than partially rewriting it, so its cost stays proportional to the
 * size of the schema it was given.
 */
export function withinSchemaBudget(schema: unknown): boolean {
  return walkSchemaWithinBudget(schema);
}

/**
 * Collects the record nodes of a client-supplied schema in pre-order with each
 * node's parent index, or returns null when either walk bound is exceeded. A
 * non-record root collects nothing.
 */
export function collectSchemaNodesWithinBudget(schema: unknown): SchemaNodeCollection | null {
  const collected: SchemaNodeCollection = { nodes: [], parents: [] };
  return walkSchemaWithinBudget(schema, collected) ? collected : null;
}
