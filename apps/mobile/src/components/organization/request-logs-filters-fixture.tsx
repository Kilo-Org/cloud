/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { KILO_AUTO_MODEL_TIERS } from '@kilocode/app-shared/organizations/model-access';
import { useState } from 'react';
import { View } from 'react-native';

import {
  type OrgRequestLogEntry,
  type OrgRequestLogFilters,
} from '@/lib/hooks/use-org-billing-queries';

import {
  clearRequestLogFilters,
  removeRequestLogFilter,
  type RequestLogMember,
  requestLogMemberLabelMap,
} from './request-log-filters';
import { RequestLogFiltersSheetView } from './request-log-filters-sheet';
import { OrganizationRequestLogsView, type RequestLogsBody } from './request-logs-screen';
import { WINDOW_MS } from './request-log-window';

const STATES = [
  'filtered',
  'empty-filtered',
  'sheet-happy',
  'sheet-loading',
  'sheet-error',
] as const;
type FixtureState = (typeof STATES)[number];

const ANCHOR_MS = new Date(2026, 0, 15, 12, 0, 0, 0).getTime();

const FIXTURE_MEMBERS: readonly RequestLogMember[] = [
  { id: 'user-1', name: 'Ada Lovelace', email: 'ada@example.com', status: 'active' },
  { id: 'user-2', name: 'Grace Hopper', email: 'grace@example.com', status: 'active' },
  { id: 'invite-1', email: 'pending@example.com', status: 'invited' },
];

const FIXTURE_ROWS: readonly OrgRequestLogEntry[] = [
  {
    id: '00000000-0000-4000-8000-000000000001',
    created_at: '2026-01-15T11:30:00.000Z',
    user: { id: 'user-1', name: 'Ada Lovelace', email: 'ada@example.com' },
    model: 'anthropic/claude-sonnet-4',
    provider: 'Anthropic',
    user_agent_name: 'Kilo Code',
    cost_microdollars: 1_000_000,
    input_tokens: 1234,
    output_tokens: 567,
    cache_hit_tokens: 0,
    is_user_byok: true,
    has_error: false,
    project_id: 'project-fixture',
    feature: 'code-review',
    latency_ms: 1200,
    generation_time_ms: 900,
  },
  {
    id: '00000000-0000-4000-8000-000000000002',
    created_at: '2026-01-15T11:20:00.000Z',
    user: { id: 'user-2', name: 'Grace Hopper', email: 'grace@example.com' },
    model: 'anthropic/claude-haiku-4',
    provider: 'Anthropic',
    user_agent_name: 'Kilo Code',
    cost_microdollars: 250_000,
    input_tokens: 640,
    output_tokens: 180,
    cache_hit_tokens: 0,
    is_user_byok: false,
    has_error: false,
    project_id: null,
    feature: null,
    latency_ms: null,
    generation_time_ms: null,
  },
];

function normalizeState(state: string | undefined): FixtureState {
  return STATES.find(candidate => candidate === state) ?? 'filtered';
}

function fixtureFilters(active: FixtureState): OrgRequestLogFilters {
  if (active === 'empty-filtered') {
    return { modelPrefix: 'anthropic/', taskType: 'debugging' };
  }
  return {
    userId: 'user-1',
    modelPrefix: 'anthropic/',
    autoModel: KILO_AUTO_MODEL_TIERS.efficient.id,
  };
}

type FixtureMembers = Readonly<{
  members: readonly RequestLogMember[] | undefined;
  isPending: boolean;
  error: unknown;
  isFetching: boolean;
  refetch: () => void;
}>;

const noop = () => undefined;

function fixtureMembers(active: FixtureState): FixtureMembers {
  if (active === 'sheet-loading') {
    return {
      members: undefined,
      isPending: true,
      error: null,
      isFetching: true,
      refetch: noop,
    };
  }
  if (active === 'sheet-error') {
    return {
      members: undefined,
      isPending: false,
      error: { data: { code: 'INTERNAL_SERVER_ERROR', message: 'Fixture failure' } },
      isFetching: false,
      refetch: noop,
    };
  }
  return {
    members: FIXTURE_MEMBERS,
    isPending: false,
    error: null,
    isFetching: false,
    refetch: noop,
  };
}

/**
 * Development-only renderer for the request-log filters and member states.
 * Each design-gate link selects one still state (`filtered`, `empty-filtered`,
 * `sheet-happy`, `sheet-loading`, `sheet-error`) without touching a backend.
 */
export function RequestLogsFiltersFixture({ state }: Readonly<{ state?: string }>) {
  const active = normalizeState(state);
  const [filters, setFilters] = useState<OrgRequestLogFilters>(() => fixtureFilters(active));
  const [sheetOpen, setSheetOpen] = useState(active.startsWith('sheet-'));
  const [windowEndMs, setWindowEndMs] = useState(ANCHOR_MS);
  const memberLabels = requestLogMemberLabelMap(FIXTURE_MEMBERS);
  const members = fixtureMembers(active);
  const body: RequestLogsBody =
    active === 'empty-filtered'
      ? { kind: 'empty' }
      : { kind: 'list', rows: FIXTURE_ROWS, truncated: false };

  return (
    <View className="flex-1 bg-background">
      <OrganizationRequestLogsView
        windowEndMs={windowEndMs}
        anchorMs={ANCHOR_MS}
        filters={filters}
        memberLabels={memberLabels}
        body={body}
        isFetching={false}
        onRetry={noop}
        refreshing={false}
        onRefresh={noop}
        onStepOlder={() => {
          setWindowEndMs(current => Math.max(ANCHOR_MS - WINDOW_MS * 2, current - WINDOW_MS));
        }}
        onStepNewer={() => {
          setWindowEndMs(current => Math.min(ANCHOR_MS, current + WINDOW_MS));
        }}
        onJumpToWindowEnd={next => {
          setWindowEndMs(next);
        }}
        onResetToNow={() => {
          setWindowEndMs(ANCHOR_MS);
        }}
        onOpenFilters={() => {
          setSheetOpen(true);
        }}
        onRemoveFilter={key => {
          setFilters(current => removeRequestLogFilter(current, key));
        }}
        onClearFilters={() => {
          setFilters(clearRequestLogFilters());
        }}
      />
      {sheetOpen ? (
        <RequestLogFiltersSheetView
          visible
          filters={filters}
          members={members}
          onApply={next => {
            setFilters(next);
            setSheetOpen(false);
          }}
          onClose={() => {
            setSheetOpen(false);
          }}
        />
      ) : null}
    </View>
  );
}
