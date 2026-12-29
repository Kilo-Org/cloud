import { Redirect, useLocalSearchParams } from 'expo-router';

import {
  AgentBoardFixture,
  type AgentBoardFixtureState,
  isAgentBoardFixtureState,
} from '@/components/agents/agent-board-fixture';

export default function AgentBoardFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  const fixtureState: AgentBoardFixtureState = isAgentBoardFixtureState(state) ? state : 'happy';
  return <AgentBoardFixture state={fixtureState} />;
}
