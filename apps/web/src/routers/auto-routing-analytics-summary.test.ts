import { describe, expect, test } from '@jest/globals';
import { readFileSync } from 'node:fs';

import { CATALOG_JSON_PATH } from '@/scripts/mcp-catalog/catalog';
import {
  TASK_FILTER_DESCRIPTION,
  TASK_LABELS_AVAILABLE_SINCE_DESCRIPTION,
  TASK_LABELS_DESCRIPTION,
} from './auto-routing-analytics-schemas';

// The MCP catalog publishes input schemas only, so the summaries carry the
// label caveats and the output field contract, and name the task filters whose
// input descriptions carry their semantics.
describe('autoRoutingAnalytics MCP summaries', () => {
  const catalog = JSON.parse(readFileSync(CATALOG_JSON_PATH, 'utf8')) as Record<
    string,
    | {
        summary?: string;
        inputSchema?: { properties?: Record<string, { description?: string } | undefined> };
      }
    | undefined
  >;

  test.each([
    'autoRoutingAnalytics.getTimeseries',
    'autoRoutingAnalytics.getBreakdown',
    'autoRoutingAnalytics.getTable',
  ])('%s describes task labels, task filters and taskLabelsAvailableSince', path => {
    const summary = catalog[path]?.summary;
    expect(summary).toContain(TASK_LABELS_DESCRIPTION);
    expect(summary).toContain(TASK_LABELS_AVAILABLE_SINCE_DESCRIPTION);
    expect(summary).toContain(
      'taskTypes, subtaskTypes, excludedTaskTypes and excludedSubtaskTypes'
    );
    for (const field of [
      'taskTypes',
      'subtaskTypes',
      'excludedTaskTypes',
      'excludedSubtaskTypes',
    ]) {
      expect(catalog[path]?.inputSchema?.properties?.[field]?.description).toContain(
        TASK_FILTER_DESCRIPTION
      );
    }
  });
});
