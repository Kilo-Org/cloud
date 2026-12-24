/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { type UsageScope, type UsageTableRow } from '@/lib/hooks/use-usage-analytics';
import { type UsageRange } from '@/lib/hooks/usage-window';

import { UsageBreakdownView } from './usage-breakdown-screen';
import { type UsageBreakdownDimension } from './usage-table';

const STATES = ['happy', 'org', 'empty', 'loading', 'error'] as const;
type FixtureState = (typeof STATES)[number];

const PERSONAL_SCOPE: UsageScope = { kind: 'personal' };
const ORG_SCOPE: UsageScope = {
  kind: 'organization',
  organizationId: 'org-fixture',
  orgWide: true,
};

const FIXTURE_ERROR = { data: { code: 'INTERNAL_SERVER_ERROR', message: 'Fixture failure' } };

const PERSONAL_ROWS: readonly UsageTableRow[] = [
  {
    datetime: '2026-12-17T00:00:00.000Z',
    dimensions: { model: 'anthropic/claude-sonnet-4' },
    costMicrodollars: 3_200_000,
    requestCount: 8,
    inputTokens: 1_200,
    outputTokens: 300,
    cacheWriteTokens: 0,
    cacheHitTokens: 0,
    errorCount: 0,
  },
  {
    datetime: '2026-12-18T00:00:00.000Z',
    dimensions: { model: 'openai/gpt-5' },
    costMicrodollars: 5_400_000,
    requestCount: 15,
    inputTokens: 2_400,
    outputTokens: 620,
    cacheWriteTokens: 0,
    cacheHitTokens: 0,
    errorCount: 0,
  },
];

const ORG_ROWS: readonly UsageTableRow[] = [
  {
    datetime: '2026-12-18T00:00:00.000Z',
    dimensions: { user: 'user-fixture-1' },
    costMicrodollars: 5_400_000,
    requestCount: 15,
    inputTokens: 2_400,
    outputTokens: 620,
    cacheWriteTokens: 0,
    cacheHitTokens: 0,
    errorCount: 0,
  },
];

const ORG_USER_LABELS = new Map([['user-fixture-1', 'Ada Lovelace']]);

function normalizeState(state: string | undefined): FixtureState {
  return STATES.find(candidate => candidate === state) ?? 'happy';
}

function fixtureScope(active: FixtureState): UsageScope {
  return active === 'org' ? ORG_SCOPE : PERSONAL_SCOPE;
}

function fixtureRows(active: FixtureState): readonly UsageTableRow[] | undefined {
  if (active === 'happy') {
    return PERSONAL_ROWS;
  }
  if (active === 'org') {
    return ORG_ROWS;
  }
  if (active === 'empty') {
    return [];
  }
  return undefined;
}

function fixtureDimension(active: FixtureState): UsageBreakdownDimension {
  if (active === 'org') {
    return 'user';
  }
  if (active === 'happy' || active === 'loading' || active === 'error') {
    return 'model';
  }
  return 'none';
}

/**
 * Development-only renderer for the Detailed Breakdown screen. Each design-gate
 * link selects one still state (`happy`, `org`, `empty`, `loading`, `error`)
 * without touching a backend.
 */
export function UsageBreakdownFixture({ state }: Readonly<{ state?: string }>) {
  const { t } = useTranslation();
  const active = normalizeState(state);
  const scope = fixtureScope(active);
  const [range, setRange] = useState<UsageRange>('30d');
  const [dimension, setDimension] = useState<UsageBreakdownDimension>(() =>
    fixtureDimension(active)
  );
  return (
    <UsageBreakdownView
      scope={scope}
      title={t('usage.breakdown.title')}
      range={range}
      onRangeChange={setRange}
      dimension={dimension}
      onDimensionChange={setDimension}
      rows={fixtureRows(active)}
      error={active === 'error' ? FIXTURE_ERROR : null}
      isFetching={false}
      onRetry={() => undefined}
      onExport={() => undefined}
      userLabels={active === 'org' ? ORG_USER_LABELS : undefined}
    />
  );
}
