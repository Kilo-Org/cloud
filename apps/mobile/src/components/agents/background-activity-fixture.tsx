/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { type BackgroundActivityState } from '@kilocode/cloud-agent-sdk/background-activity';
import { type BackgroundActivityInventory } from '@kilocode/session-ingest-contracts';

import { ScreenHeader } from '@/components/screen-header';

import { BackgroundActivityIndicator } from './background-activity-indicator';

const STATES = ['happy', 'sheet-happy', 'sheet-loading', 'sheet-error', 'inactive'] as const;
type FixtureState = (typeof STATES)[number];

const ROOT_SESSION_ID = 'ses_fixture_root';
const CHILD_SESSION_ID = 'ses_fixture_child';
const GRANDCHILD_SESSION_ID = 'ses_fixture_grandchild';

function normalizeState(state: string | undefined): FixtureState {
  return STATES.find(candidate => candidate === state) ?? 'happy';
}

function fixtureInventory(now: number): BackgroundActivityInventory {
  return {
    sessionID: ROOT_SESSION_ID,
    sessions: [
      { id: ROOT_SESSION_ID },
      { id: CHILD_SESSION_ID, parentID: ROOT_SESSION_ID, title: 'Explore repository' },
      { id: GRANDCHILD_SESSION_ID, parentID: CHILD_SESSION_ID },
    ],
    jobs: [
      {
        id: 'job_fixture_agent',
        kind: 'subagent',
        sessionID: ROOT_SESSION_ID,
        childSessionID: CHILD_SESSION_ID,
        agent: 'explore',
        description: 'Inspect commands',
        status: 'running',
        time: { started: now - 75_000 },
      },
      {
        id: 'job_fixture_shell',
        kind: 'shell',
        sessionID: CHILD_SESSION_ID,
        shellID: 'shell_fixture',
        command: 'pnpm test -- --watch',
        title: 'Run test suite',
        status: 'running',
        time: { started: now - 125_000 },
      },
      {
        id: 'job_fixture_nested_agent',
        kind: 'subagent',
        sessionID: CHILD_SESSION_ID,
        childSessionID: GRANDCHILD_SESSION_ID,
        agent: 'code',
        description: 'Update documentation',
        status: 'running',
        time: { started: now - 35_000 },
      },
    ],
    waits: [{ sessionID: GRANDCHILD_SESSION_ID, kind: 'question' }],
  };
}

function fixtureActivity(active: FixtureState): BackgroundActivityState {
  if (active === 'sheet-loading') {
    return { status: 'loading' };
  }
  if (active === 'sheet-error') {
    return { status: 'unavailable' };
  }
  if (active === 'inactive') {
    return { status: 'inactive' };
  }
  return { status: 'current', inventory: fixtureInventory(Date.now()) };
}

/**
 * Development-only renderer for the background activity indicator. Each
 * design-gate link selects one still state (`happy`, `sheet-happy`,
 * `sheet-loading`, `sheet-error`, `inactive`) without touching a backend.
 */
export function BackgroundActivityFixture({ state }: Readonly<{ state?: string }>) {
  const { t } = useTranslation();
  const active = normalizeState(state);
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('agentChat.backgroundActivity.title')} />
      <View className="pt-2">
        <BackgroundActivityIndicator
          state={fixtureActivity(active)}
          onRetry={() => undefined}
          onOpenChildSession={() => undefined}
          defaultOpen={active.startsWith('sheet-')}
        />
      </View>
    </View>
  );
}
