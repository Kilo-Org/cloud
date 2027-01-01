/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture labels do not ship. */
import { Redirect, useLocalSearchParams } from 'expo-router';
import { type ToolPart } from '@kilocode/cloud-agent-sdk';
import { View } from 'react-native';

import { SkillToolCard } from '@/components/agents/tool-cards';
import { DetailScreenScrollView } from '@/components/detail-screen';
import { ScreenHeader } from '@/components/screen-header';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

const SKILL_FIXTURE_PARTS: readonly ToolPart[] = [
  {
    id: 'skill-tool-card-fixture-pending',
    sessionID: 'skill-tool-card-fixture',
    messageID: 'skill-tool-card-fixture',
    type: 'tool',
    callID: 'skill-tool-card-fixture-call-pending',
    tool: 'skill',
    state: {
      status: 'pending',
      input: { name: 'pending-skill' },
      raw: '',
    },
  },
  {
    id: 'skill-tool-card-fixture-running',
    sessionID: 'skill-tool-card-fixture',
    messageID: 'skill-tool-card-fixture',
    type: 'tool',
    callID: 'skill-tool-card-fixture-call-running',
    tool: 'skill',
    state: {
      status: 'running',
      input: { name: 'running-skill' },
      metadata: { name: 'running-skill' },
      time: { start: 0 },
    },
  },
  {
    id: 'skill-tool-card-fixture-completed',
    sessionID: 'skill-tool-card-fixture',
    messageID: 'skill-tool-card-fixture',
    type: 'tool',
    callID: 'skill-tool-card-fixture-call-completed',
    tool: 'skill',
    state: {
      status: 'completed',
      input: { name: 'code-quality', argument: 'Private argument' },
      output: 'Skill output that must not appear',
      title: 'State title that must not appear',
      metadata: { name: 'code-quality' },
      time: { start: 0, end: 1 },
    },
  },
  {
    id: 'skill-tool-card-fixture-error',
    sessionID: 'skill-tool-card-fixture',
    messageID: 'skill-tool-card-fixture',
    type: 'tool',
    callID: 'skill-tool-card-fixture-call-error',
    tool: 'skill',
    state: {
      status: 'error',
      input: { name: 'broken-skill' },
      // Blank so SkillToolCard renders its reactive `common.failed` fallback.
      error: '',
      metadata: { name: 'broken-skill' },
      time: { start: 0, end: 1 },
    },
  },
];

function isFixtureState(value: string | undefined): value is ToolPart['state']['status'] {
  return value === 'pending' || value === 'running' || value === 'completed' || value === 'error';
}

export default function SkillToolCardFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  const fixtureState = isFixtureState(state) ? state : undefined;
  const parts = fixtureState
    ? SKILL_FIXTURE_PARTS.filter(part => part.state.status === fixtureState)
    : SKILL_FIXTURE_PARTS;
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title="Skill tool card fixture" />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <View className="gap-3">
          {parts.map(part => (
            <SkillToolCard key={part.id} part={part} />
          ))}
        </View>
      </DetailScreenScrollView>
    </View>
  );
}
