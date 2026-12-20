import { Redirect, useLocalSearchParams } from 'expo-router';

import {
  McpGuardrailsFixture,
  mcpGuardrailsFixtureState,
} from '@/components/organization/mcp-guardrails-fixture';

export default function McpGuardrailsFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  return __DEV__ ? (
    <McpGuardrailsFixture state={mcpGuardrailsFixtureState(state)} />
  ) : (
    <Redirect href="/(auth)/login" />
  );
}
