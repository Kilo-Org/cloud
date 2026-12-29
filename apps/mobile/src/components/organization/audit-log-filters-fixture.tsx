/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { type AuditDetail } from '@kilocode/app-shared/organizations';
import { useState } from 'react';

import { type OrgAuditLogEntry } from '@/lib/hooks/use-org-billing-queries';

import { endOfLocalDayIso, type OrgAuditLogFilters, startOfLocalDayIso } from './audit-log-filters';
import { OrganizationAuditLogView } from './audit-log-screen';

const STATES = ['happy', 'filtered', 'sheet', 'empty', 'loading', 'error'] as const;
type FixtureState = (typeof STATES)[number];

function normalizeState(state: string | undefined): FixtureState {
  return STATES.find(candidate => candidate === state) ?? 'happy';
}

function fixtureFilters(active: FixtureState): OrgAuditLogFilters {
  if (active === 'filtered' || active === 'sheet') {
    const startTime = startOfLocalDayIso(new Date(2026, 0, 1));
    const endTime = endOfLocalDayIso(new Date(2026, 0, 31));
    return {
      ...(active === 'filtered' ? { fuzzySearch: 'admin' } : {}),
      action: ['organization.member.change_role'],
      actorEmail: 'owner@example.com',
      ...(startTime === undefined ? {} : { startTime }),
      ...(endTime === undefined ? {} : { endTime }),
    };
  }
  if (active === 'empty') {
    return { fuzzySearch: 'nobody', action: ['organization.user.login'] };
  }
  return {};
}

function fixtureDetails(action: string): AuditDetail | null {
  switch (action) {
    case 'organization.member.change_role': {
      return { id: 'member.role', email: 'member@example.com', previous: 'member', next: 'admin' };
    }
    case 'organization.member.remove': {
      return { id: 'member.removed', email: 'former@example.com' };
    }
    case 'organization.settings.change': {
      return { id: 'setting.name', previous: 'Acme', next: 'Acme Inc' };
    }
    default: {
      return null;
    }
  }
}

function fixtureEntries(active: FixtureState): OrgAuditLogEntry[] {
  if (active === 'empty' || active === 'loading' || active === 'error') {
    return [];
  }
  const [firstAction, secondAction] =
    active === 'happy'
      ? (['organization.member.change_role', 'organization.settings.change'] as const)
      : (['organization.member.change_role', 'organization.member.remove'] as const);
  return [
    {
      id: 'audit-fixture-1',
      action: firstAction,
      actor_id: 'user-fixture-1',
      actor_email: 'owner@example.com',
      actor_name: 'Owner',
      message: 'Fixture audit event',
      details: fixtureDetails(firstAction),
      created_at: '2026-01-15T12:00:00.000Z',
    },
    {
      id: 'audit-fixture-2',
      action: secondAction,
      actor_id: 'user-fixture-2',
      actor_email: 'admin@example.com',
      actor_name: 'Admin',
      message: 'Fixture audit event',
      details: fixtureDetails(secondAction),
      created_at: '2026-01-14T12:00:00.000Z',
    },
  ];
}

/**
 * Development-only renderer for the audit log's search and filter states. Each
 * design-gate link selects one still state (`happy`, `filtered`, `sheet`,
 * `empty`, `loading`, `error`) without touching a backend.
 */
export function AuditLogFiltersFixture({ state }: Readonly<{ state?: string }>) {
  const active = normalizeState(state);
  const [filters, setFilters] = useState<OrgAuditLogFilters>(() => fixtureFilters(active));
  const entries = fixtureEntries(active);
  return (
    <OrganizationAuditLogView
      entries={entries}
      hasMore={false}
      isPending={active === 'loading'}
      isFirstPageError={active === 'error'}
      isFetchNextPageError={false}
      isFetching={false}
      isFetchingNextPage={false}
      onRetry={() => undefined}
      onLoadMore={() => undefined}
      refreshing={false}
      onRefresh={() => undefined}
      filters={filters}
      onFiltersChange={setFilters}
      initialFilterSheetOpen={active === 'sheet'}
    />
  );
}
