/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { KILO_AUTO_MODEL_TIERS } from '@kilocode/app-shared/organizations/model-access';
import { useState } from 'react';

import { WINDOW_MS } from '@/components/organization/request-log-window';
import {
  type PersonalRequestLogEntry,
  type PersonalRequestLogFilterState,
} from '@/lib/hooks/use-personal-request-logs';

import { PersonalRequestLogsView } from './personal-request-logs-screen';

const STATES = ['happy', 'loading', 'empty', 'error', 'filters'] as const;
type FixtureState = (typeof STATES)[number];

const ANCHOR_MS = Date.UTC(2026, 11, 29, 12, 0, 0);

const FIXTURE_ERROR = { data: { code: 'INTERNAL_SERVER_ERROR', message: 'Fixture failure' } };

const EMPTY_FILTERS: PersonalRequestLogFilterState = {
  modelPrefix: '',
  projectId: '',
  autoModel: undefined,
  taskType: undefined,
  subtask: undefined,
};

const FILTERED_STATE: PersonalRequestLogFilterState = {
  modelPrefix: 'anthropic/',
  projectId: 'project-alpha',
  autoModel: KILO_AUTO_MODEL_TIERS.efficient.id,
  taskType: 'implementation',
  subtask: 'feature_development',
};

const FIXTURE_ENTRIES: readonly PersonalRequestLogEntry[] = [
  {
    id: 'log-fixture-1',
    created_at: '2026-12-29T11:45:00.000Z',
    user: { id: 'user-fixture', name: 'Ada Lovelace', email: 'ada@example.com' },
    model: 'anthropic/claude-sonnet-4',
    provider: 'Anthropic',
    user_agent_name: 'Kilo Code',
    cost_microdollars: 1_250_000,
    input_tokens: 12_340,
    output_tokens: 567,
    cache_hit_tokens: 0,
    is_user_byok: true,
    has_error: false,
    project_id: 'project-alpha',
    feature: null,
    latency_ms: 1200,
    generation_time_ms: 800,
  },
  {
    id: 'log-fixture-2',
    created_at: '2026-12-29T11:30:00.000Z',
    user: { id: 'user-fixture', name: 'Ada Lovelace', email: 'ada@example.com' },
    model: 'openai/gpt-5',
    provider: 'OpenAI',
    user_agent_name: 'Kilo Code',
    cost_microdollars: 250_000,
    input_tokens: 2_000,
    output_tokens: 120,
    cache_hit_tokens: 0,
    is_user_byok: false,
    has_error: false,
    project_id: null,
    feature: null,
    latency_ms: 700,
    generation_time_ms: 450,
  },
];

const NO_ROWS: readonly PersonalRequestLogEntry[] = [];

function normalizeState(state: string | undefined): FixtureState {
  return STATES.find(candidate => candidate === state) ?? 'happy';
}

function noopRefetch() {
  return Promise.resolve({ isError: false });
}

/**
 * Development-only renderer for the personal request-log screen. Each
 * design-gate link selects one still state (`happy`, `loading`, `empty`,
 * `error`, `filters`) without touching a backend.
 */
export function PersonalRequestLogsFixture({ state }: Readonly<{ state?: string }>) {
  const active = normalizeState(state);
  const [windowEndMs, setWindowEndMs] = useState(ANCHOR_MS);
  const [filters, setFilters] = useState<PersonalRequestLogFilterState>(
    active === 'filters' ? FILTERED_STATE : EMPTY_FILTERS
  );
  let rows: readonly PersonalRequestLogEntry[] | undefined = FIXTURE_ENTRIES;
  if (active === 'empty') {
    rows = NO_ROWS;
  } else if (active === 'error' || active === 'loading') {
    rows = undefined;
  }
  return (
    <PersonalRequestLogsView
      anchorMs={ANCHOR_MS}
      windowEndMs={windowEndMs}
      onStepOlder={() => {
        setWindowEndMs(current => current - WINDOW_MS);
      }}
      onStepNewer={() => {
        setWindowEndMs(current => Math.min(current + WINDOW_MS, ANCHOR_MS));
      }}
      filters={filters}
      onApplyFilters={setFilters}
      rows={rows}
      error={active === 'error' ? FIXTURE_ERROR : null}
      isFetching={active === 'loading'}
      refetch={noopRefetch}
      initialFiltersOpen={active === 'filters'}
    />
  );
}
