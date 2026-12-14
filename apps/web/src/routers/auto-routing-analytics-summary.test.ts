import { describe, expect, test } from '@jest/globals';
import { readFileSync } from 'node:fs';

import { CATALOG_JSON_PATH } from '@/scripts/mcp-catalog/catalog';
import {
  TASK_LABELS_AVAILABLE_SINCE_DESCRIPTION,
  TASK_LABELS_DESCRIPTION,
} from './auto-routing-analytics-schemas';

// The MCP catalog publishes input schemas only, so the summaries carry the
// label caveats and the output field contract.
describe('autoRoutingAnalytics MCP summaries', () => {
  const catalog = JSON.parse(readFileSync(CATALOG_JSON_PATH, 'utf8')) as Record<
    string,
    { summary?: string } | undefined
  >;

  test.each([
    'autoRoutingAnalytics.getTimeseries',
    'autoRoutingAnalytics.getBreakdown',
    'autoRoutingAnalytics.getTable',
  ])('%s describes task labels and taskLabelsAvailableSince', path => {
    const summary = catalog[path]?.summary;
    expect(summary).toContain(TASK_LABELS_DESCRIPTION);
    expect(summary).toContain(TASK_LABELS_AVAILABLE_SINCE_DESCRIPTION);
  });
});
