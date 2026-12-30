import { Redirect, useLocalSearchParams } from 'expo-router';
import { z } from 'zod';

import { PartDetailTransitionFixture } from '@/components/agents/part-detail-transition-fixture';

const fixtureParams = z.object({
  open: z
    .enum([
      'file',
      'missing',
      'edit-diagnostics',
      'write-diagnostics',
      'bash-terminal',
      'generic-terminal',
    ])
    .optional(),
  state: z.enum(['completed', 'running']).optional(),
  media: z.enum(['loaded', 'failed', 'superseded']).optional(),
  toolDetail: z.enum(['loading', 'too-large', 'unavailable', 'error', 'complete']).optional(),
});
const fixturePartIds = {
  file: 'part-detail-transition-file',
  missing: 'missing-part',
  'edit-diagnostics': 'part-detail-transition-edit-diagnostics',
  'write-diagnostics': 'part-detail-transition-write-diagnostics',
  'bash-terminal': 'part-detail-transition-bash-terminal',
  'generic-terminal': 'part-detail-transition-generic-terminal',
};

export default function PartDetailTransitionFixtureRoute() {
  const parsed = fixtureParams.safeParse(useLocalSearchParams());
  const initialPartId =
    parsed.success && parsed.data.open ? fixturePartIds[parsed.data.open] : undefined;
  const state = parsed.success ? parsed.data.state : undefined;
  const media = parsed.success ? parsed.data.media : undefined;
  const toolDetail = parsed.success ? parsed.data.toolDetail : undefined;
  return __DEV__ ? (
    <PartDetailTransitionFixture
      key={`${initialPartId ?? 'chat'}:${state ?? 'completed'}:${media ?? 'none'}:${toolDetail ?? 'none'}`}
      initialPartId={initialPartId}
      state={state}
      media={media}
      toolDetail={toolDetail}
    />
  ) : (
    <Redirect href="/(auth)/login" />
  );
}
