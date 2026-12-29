/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture data does not ship. */
import { type AgentBoard } from '@kilocode/session-ingest-contracts';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { ScreenHeader } from '@/components/screen-header';

import { AgentBoardRow, AgentBoardSheet, type AgentBoardSheetState } from './agent-board-sheet';

const FIXTURE_STATES = ['loading', 'empty', 'error', 'unread', 'happy'] as const;

export type AgentBoardFixtureState = (typeof FIXTURE_STATES)[number];

export function isAgentBoardFixtureState(
  value: string | undefined
): value is AgentBoardFixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const BOARD: AgentBoard = {
  ownerSessionID: 'ses_designGateAgentBoardRoot0001',
  revision: 7,
  hasMore: true,
  messages: [
    {
      id: 'msg-board-1',
      timestamp: 1,
      from: 'main',
      to: 'ses_designGateAgentBoardChild0001',
      toLabel: 'Researcher',
      type: 'message',
      body: 'I found the failing assertion in the session detail test.',
    },
    {
      id: 'msg-board-2',
      timestamp: 2,
      from: 'ses_designGateAgentBoardChild0001',
      to: 'main',
      fromLabel: 'Researcher',
      type: 'message',
      body: 'The regression reproduces when the sheet is closed after the revision advances.',
    },
    {
      id: 'msg-board-3',
      timestamp: 3,
      from: 'main',
      to: 'ALL',
      type: 'message',
      body: 'Both subagents are done; review their notes before continuing.',
    },
  ],
};

function sheetStateFor(state: AgentBoardFixtureState): AgentBoardSheetState | null {
  if (state === 'loading') {
    return { status: 'loading' };
  }
  if (state === 'empty') {
    return { status: 'empty' };
  }
  if (state === 'error') {
    return { status: 'error' };
  }
  if (state === 'happy') {
    return { status: 'current', board: BOARD };
  }
  return null;
}

const ignoreOpenChildSession = (): void => undefined;
const ignoreAction = (): void => undefined;

/**
 * Development-only presentation for the agent board sheet and its unread row.
 * The design gate opens loading, empty, error, unread, and happy states through
 * `kiloapp:///dev/agent-board-fixture?state=<state>` without a backend.
 */
export function AgentBoardFixture({ state }: Readonly<{ state: AgentBoardFixtureState }>) {
  const { t } = useTranslation();
  const sheetState = sheetStateFor(state);
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('agentChat.board.title')} />
      <AgentBoardRow unread={state === 'unread'} onPress={ignoreAction} />
      {sheetState !== null ? (
        <AgentBoardSheet
          visible
          state={sheetState}
          onClose={ignoreAction}
          onDismiss={ignoreAction}
          onOpenChildSession={ignoreOpenChildSession}
          onRetry={ignoreAction}
        />
      ) : null}
    </View>
  );
}
