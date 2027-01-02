import { describe, expect, test } from '@jest/globals';
import { readFileSync } from 'node:fs';

import { CATALOG_JSON_PATH } from '@/scripts/mcp-catalog/catalog';
import {
  AutoRoutingTableOutputSchema,
  TASK_FILTER_DESCRIPTION,
  TASK_LABELS_AVAILABLE_SINCE_DESCRIPTION,
  TASK_LABELS_DESCRIPTION,
  UsageSelectionBreakdownSchema,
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

  test('publishes the same Manual estimate and historical limits in the schema and MCP', () => {
    const description = UsageSelectionBreakdownSchema.description;
    expect(description).toContain('`manual` is an estimate of direct requests to the gateway');
    expect(description).toContain('Before coverage begins or when no usable catalog is available');
    expect(description).toContain(
      'Some non-chat requests can be counted and some direct requests can be missed'
    );
    expect(description).toContain('past estimates can change when the catalog changes');
    const summary = catalog['autoRoutingAnalytics.getSummary']?.summary;
    expect(summary).toContain(description);
    for (const text of [description, summary]) {
      expect(text).toContain('The totals equal `usageAnalytics.getSummary` for the same filters.');
      expect(text).toContain('Hours not yet built are read live');
      expect(text).not.toMatch(/\b\d{4}-\d{2}-\d{2}\b/);
      expect(text).not.toMatch(/\b[A-Z]+-\d+\b/);
      expect(text).not.toMatch(/hourly|deleted users|task filter/i);
    }
  });

  test('keeps the routing rebuild qualification on the task-label output', () => {
    const description = AutoRoutingTableOutputSchema.shape.taskLabelsAvailableSince.description;
    expect(description).not.toMatch(/\b[A-Z]+-\d+\b/);
    expect(description).toContain(
      'For task-label reads to include deleted users, routing hours built before the rollup kept their user IDs must be rebuilt.'
    );
  });

  test.each([
    'autoRoutingAnalytics.getTimeseries',
    'autoRoutingAnalytics.getBreakdown',
    'autoRoutingAnalytics.getTable',
  ])('%s describes task labels, task filters and taskLabelsAvailableSince', path => {
    const summary = catalog[path]?.summary;
    expect(summary).toContain(TASK_LABELS_DESCRIPTION);
    expect(summary).toContain(
      'empty or contains only spaces always has the `unknown` task and subtask labels'
    );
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
