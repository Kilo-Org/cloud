/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its sample data never ships. */
import { useState } from 'react';

import { type PersonalRequestLogEntry } from '@/lib/hooks/use-personal-request-logs';

import { PersonalRequestLogsView } from './personal-request-logs-screen';

const STATES = [
  'happy',
  'detail',
  'empty',
  'loading',
  'error',
  'terminal-error',
  'permission',
] as const;
type FixtureState = (typeof STATES)[number];

const ANCHOR_MS = Date.UTC(2026, 11, 29, 12, 0, 0);

const FIXTURE_ERROR = { data: { code: 'INTERNAL_SERVER_ERROR', message: 'Fixture failure' } };
const FIXTURE_TERMINAL_ERROR = { data: { code: 'BAD_REQUEST', message: 'Fixture refusal' } };
const FIXTURE_PERMISSION_ERROR = { data: { code: 'FORBIDDEN', message: 'Fixture refusal' } };

const ROWS: readonly PersonalRequestLogEntry[] = [
  {
    id: '00000000-0000-4000-8000-000000000001',
    created_at: '2026-12-29T11:42:10.000Z',
    user: {
      id: 'user-fixture',
      name: 'Personal User',
      email: 'personal-fixture@example.com',
    },
    model: 'anthropic/claude-sonnet-4',
    provider: 'Anthropic',
    user_agent_name: 'Kilo Code',
    cost_microdollars: 1_250_000,
    input_tokens: 1234,
    output_tokens: 567,
    cache_hit_tokens: 320,
    is_user_byok: true,
    has_error: false,
    project_id: 'project-fixture',
    feature: 'chat',
    latency_ms: 250,
    generation_time_ms: 1500,
  },
  {
    id: '00000000-0000-4000-8000-000000000002',
    created_at: '2026-12-29T11:18:05.000Z',
    user: {
      id: 'user-fixture',
      name: 'Personal User',
      email: 'personal-fixture@example.com',
    },
    model: 'openai/gpt-5',
    provider: 'OpenAI',
    user_agent_name: 'Kilo Code',
    cost_microdollars: 420_000,
    input_tokens: 840,
    output_tokens: 210,
    cache_hit_tokens: 0,
    is_user_byok: false,
    has_error: true,
    project_id: null,
    feature: null,
    latency_ms: null,
    generation_time_ms: null,
  },
];

function normalizeState(state: string | undefined): FixtureState {
  return STATES.find(candidate => candidate === state) ?? 'happy';
}

function fixtureRows(active: FixtureState): readonly PersonalRequestLogEntry[] | undefined {
  if (active === 'happy' || active === 'detail') {
    return ROWS;
  }
  if (active === 'empty') {
    return [];
  }
  return undefined;
}

function fixtureError(active: FixtureState) {
  if (active === 'error') {
    return FIXTURE_ERROR;
  }
  if (active === 'terminal-error') {
    return FIXTURE_TERMINAL_ERROR;
  }
  if (active === 'permission') {
    return FIXTURE_PERMISSION_ERROR;
  }
  return null;
}

/**
 * Development-only renderer for the personal Request logs screen. Each design
 * gate link selects one still state (`happy`, `detail`, `empty`, `loading`,
 * `error`, `terminal-error`, `permission`) without touching a backend.
 */
export function PersonalRequestLogsFixture({ state }: Readonly<{ state?: string }>) {
  const active = normalizeState(state);
  const [selectedEntry, setSelectedEntry] = useState<PersonalRequestLogEntry | null>(() =>
    active === 'detail' ? (ROWS[0] ?? null) : null
  );

  return (
    <PersonalRequestLogsView
      windowEndMs={ANCHOR_MS}
      anchorMs={ANCHOR_MS}
      onOlder={() => undefined}
      onNewer={() => undefined}
      rows={fixtureRows(active)}
      error={fixtureError(active)}
      isFetching={false}
      onRetry={() => undefined}
      refreshing={false}
      onRefresh={() => undefined}
      selectedEntry={selectedEntry}
      onSelectEntry={setSelectedEntry}
    />
  );
}
