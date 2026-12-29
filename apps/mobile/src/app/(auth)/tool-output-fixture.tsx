import { Redirect, useLocalSearchParams } from 'expo-router';
import { z } from 'zod';

import { ToolOutputFixture } from '@/components/agents/tool-output-fixture';

const fixtureParams = z.object({
  open: z.enum(['bash', 'generic', 'bash-error', 'bash-escape-error', 'generic-empty']).optional(),
});

export default function ToolOutputFixtureRoute() {
  const parsed = fixtureParams.safeParse(useLocalSearchParams());
  const open = parsed.success ? parsed.data.open : undefined;
  return __DEV__ ? (
    <ToolOutputFixture key={open ?? 'bash'} open={open} />
  ) : (
    <Redirect href="/(auth)/login" />
  );
}
