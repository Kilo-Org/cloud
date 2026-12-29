/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { Redirect, useLocalSearchParams } from 'expo-router';

import { MaintenanceNoticeView } from '@/components/maintenance/maintenance-notice-screen';
import { type MaintenanceWindow } from '@/lib/maintenance-windows';

const FIXTURE_WINDOWS: readonly MaintenanceWindow[] = [
  {
    id: 'fixture-window-active',
    title: 'Database upgrade',
    body: 'Expect brief reconnect delays while the primary role moves.',
    affected_services: ['Cloud Agent', 'API'],
    audience: 'all',
    starts_at: '2026-12-29 08:00:00+00',
    ends_at: '2026-12-29 12:00:00+00',
  },
  {
    id: 'fixture-window-upcoming',
    title: 'Gateway maintenance',
    body: '',
    affected_services: ['Gateway'],
    audience: 'all',
    starts_at: '2026-12-30 10:00:00+00',
    ends_at: '2026-12-30 11:00:00+00',
  },
];

type FixtureState = 'happy' | 'empty' | 'loading' | 'error';

function fixtureState(state: string | undefined): FixtureState {
  if (state === 'empty' || state === 'loading' || state === 'error') {
    return state;
  }
  return 'happy';
}

function fixtureWindows(active: FixtureState): readonly MaintenanceWindow[] | undefined {
  if (active === 'happy') {
    return FIXTURE_WINDOWS;
  }
  if (active === 'empty') {
    return [];
  }
  return undefined;
}

export default function MaintenanceNoticeFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  const active = fixtureState(state);
  const windows = fixtureWindows(active);
  return (
    <MaintenanceNoticeView
      windows={windows}
      isLoading={active === 'loading'}
      isError={active === 'error'}
      onRetry={() => undefined}
      onDismiss={() => undefined}
    />
  );
}
