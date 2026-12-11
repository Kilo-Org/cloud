import { reportCompatHack } from '@kilocode/web-shared/lib/ai-gateway/compat-hack-log';
import {
  CLIENT_SCHEMA_MAX_DEPTH,
  CLIENT_SCHEMA_NODE_BUDGET,
} from '@kilocode/web-shared/lib/ai-gateway/providers/client-schema-budget';
import { isRecord } from '@kilocode/web-shared/lib/ai-gateway/providers/json-schema-traversal';
import type { GatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';

type JsonRefSanitizeStats = { renamed: number; skippedOverBudget: number };

type JsonRefRenameResult = 'renamed' | 'unchanged' | 'over_budget';

/**
 * Renames `$ref` properties to `_ref` in place and reports whether anything changed.
 * The walk is iterative and bounded by the shared client-schema node and depth budgets, and it
 * renames only after it has finished inside both, so an over-budget payload is returned untouched.
 */
function renameJsonRefProperties(value: unknown): JsonRefRenameResult {
  const pending: Array<{ value: unknown; depth: number }> = [{ value, depth: 0 }];
  const refOwners: Array<Record<string, unknown>> = [];
  let visited = 0;
  for (let frame = pending.pop(); frame !== undefined; frame = pending.pop()) {
    if (visited >= CLIENT_SCHEMA_NODE_BUDGET) {
      return 'over_budget';
    }
    visited += 1;
    const current = frame.value;
    let children: readonly unknown[];
    if (Array.isArray(current)) {
      children = current;
    } else if (isRecord(current)) {
      if (Object.hasOwn(current, '$ref')) {
        refOwners.push(current);
      }
      children = Object.values(current);
    } else {
      continue;
    }
    if (children.length > 0 && frame.depth >= CLIENT_SCHEMA_MAX_DEPTH) {
      return 'over_budget';
    }
    if (visited + pending.length + children.length > CLIENT_SCHEMA_NODE_BUDGET) {
      return 'over_budget';
    }
    for (const child of children) {
      pending.push({ value: child, depth: frame.depth + 1 });
    }
  }
  for (const owner of refOwners) {
    const ref = owner.$ref;
    delete owner.$ref;
    owner._ref = ref;
  }
  return refOwners.length > 0 ? 'renamed' : 'unchanged';
}

function sanitizeJsonRefContent(content: string, stats: JsonRefSanitizeStats): string {
  // Content that cannot contain the property this transform targets needs no parse and no
  // re-serialization, which is the common case for replayed tool history.
  if (!content.includes('$ref')) {
    return content;
  }
  try {
    const result: unknown = JSON.parse(content);
    const outcome = renameJsonRefProperties(result);
    if (outcome === 'over_budget') stats.skippedOverBudget += 1;
    if (outcome !== 'renamed') return content;
    stats.renamed += 1;
    return JSON.stringify(result);
  } catch {
    return content;
  }
}

export function sanitizeJsonRefToolResults(request: GatewayRequest) {
  if (request.kind !== 'chat_completions') {
    return;
  }

  const stats: JsonRefSanitizeStats = { renamed: 0, skippedOverBudget: 0 };
  for (const message of request.body.messages) {
    if (message.role !== 'tool') {
      continue;
    }

    if (typeof message.content === 'string') {
      message.content = sanitizeJsonRefContent(message.content, stats);
    } else {
      for (const part of message.content) {
        if (part.type === 'text') {
          part.text = sanitizeJsonRefContent(part.text, stats);
        }
      }
    }
  }

  if (stats.renamed > 0) {
    reportCompatHack('tool-result-json-ref-renamed', {
      model: request.body.model,
      toolResultsRenamed: stats.renamed,
    });
  }
  if (stats.skippedOverBudget > 0) {
    reportCompatHack('tool-result-json-ref-skipped-over-budget', {
      model: request.body.model,
      toolResultsSkipped: stats.skippedOverBudget,
    });
  }
}
