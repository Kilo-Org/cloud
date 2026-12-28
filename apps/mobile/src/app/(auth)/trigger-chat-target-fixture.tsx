/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { useQueryClient } from '@tanstack/react-query';
import { Redirect, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { TriggerChatPickerSheet } from '@/components/cloud-triggers/trigger-chat-picker-sheet';
import { TriggerForm } from '@/components/cloud-triggers/trigger-form';
import { ScreenHeader } from '@/components/screen-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import {
  type CloudTriggerDetail,
  createTriggerDraft,
  type TriggerDraft,
  triggerDraftFromDetail,
  withTriggerTargetType,
} from '@/lib/cloud-triggers/trigger-draft';
import { type TriggerChatTarget } from '@/lib/cloud-triggers/use-trigger-options';
import { availableModelsQueryKey } from '@/lib/hooks/use-available-models';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { useTRPC } from '@/lib/trpc';

const FIXTURE_STATES = ['create', 'create-org', 'edit', 'picker'] as const;
type TriggerChatTargetFixtureState = (typeof FIXTURE_STATES)[number];

const ORGANIZATION_ID = '00000000-0000-4000-8000-000000000001';
const CHAT_ID = 'workspace_00000000-0000-4000-8000-000000000002';
const OTHER_CHAT_ID = 'workspace_00000000-0000-4000-8000-000000000003';

const CHATS = [
  {
    id: CHAT_ID,
    title: 'Investigate the flaky deploy',
    workspaceName: 'kilo/cloud',
  },
  {
    id: OTHER_CHAT_ID,
    title: 'Update the release notes',
    workspaceName: 'kilo/docs',
  },
] as const satisfies readonly TriggerChatTarget[];

const EDIT_DETAIL: CloudTriggerDetail = {
  triggerId: 'nightly-chat',
  namespace: 'user/user-1',
  userId: 'user-1',
  orgId: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  isActive: true,
  targetType: 'cloud_agent_chat',
  cloudAgentSessionId: CHAT_ID,
  githubRepo: null,
  mode: 'code',
  model: 'anthropic/claude-sonnet-4',
  promptTemplate: 'Summarize the latest chat activity.',
  webhookAuthConfigured: false,
  activationMode: 'webhook',
  inboundUrl: 'https://Inbound.example/nightly-chat',
  canEdit: true,
  canEditReason: null,
  canRun: true,
};

function normalizeState(state: string | undefined): TriggerChatTargetFixtureState {
  return FIXTURE_STATES.find(candidate => candidate === state) ?? 'create';
}

function chatDraft(organizationId: string | undefined): TriggerDraft {
  const base = createTriggerDraft('UTC');
  const draft = {
    ...base,
    name: 'nightly-chat',
    model: 'anthropic/claude-sonnet-4',
    prompt: 'Summarize the latest chat activity.',
  };
  return {
    ...withTriggerTargetType(draft, 'cloud_agent_chat', organizationId),
    chatId: CHAT_ID,
  };
}

function initialDraft(state: TriggerChatTargetFixtureState): TriggerDraft {
  if (state === 'edit') {
    return triggerDraftFromDetail(EDIT_DETAIL);
  }
  return chatDraft(state === 'create-org' ? ORGANIZATION_ID : undefined);
}

const noop = () => {
  // The fixture only paints the form; it posts nothing.
};

function TriggerChatTargetFixture({ state }: Readonly<{ state: TriggerChatTargetFixtureState }>) {
  const { t } = useTranslation();
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const organizationId = state === 'create-org' ? ORGANIZATION_ID : undefined;
  const [draft, setDraft] = useState<TriggerDraft>(() => initialDraft(state));
  // Seed before the form mounts: the model catalogue and chat list are fresh,
  // so the fixture reads fixed answers instead of the network.
  useState(() => {
    queryClient.setQueryData(trpc.webhookTriggers.listChatTargets.queryKey({}), [...CHATS]);
    queryClient.setQueryData(availableModelsQueryKey(undefined, 'shared_services'), {
      data: [],
    });
    queryClient.setQueryData(availableModelsQueryKey(organizationId, 'shared_services'), {
      data: [],
    });
    return true;
  });
  const isEdit = state === 'edit';
  const isPicker = state === 'picker';
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={isEdit ? EDIT_DETAIL.triggerId : t('cloudAgent.triggers.new')} />
      <TabScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        <TriggerForm
          mode={isEdit ? 'edit' : 'create'}
          organizationId={organizationId}
          draft={draft}
          problems={{}}
          onDraftChange={setDraft}
          authConfigured={false}
          submitting={false}
          submitLabel={isEdit ? t('common.save') : t('cloudAgent.triggers.create')}
          canSubmit
          onSubmit={noop}
          failure={null}
          onRetry={noop}
          onDismissFailure={noop}
        />
      </TabScreenScrollView>
      {isPicker ? (
        <TriggerChatPickerSheet
          visible
          chats={CHATS}
          isLoading={false}
          isError={false}
          onRetry={noop}
          selectedId={draft.chatId.length === 0 ? null : draft.chatId}
          onSelect={chat => {
            setDraft(current => ({ ...current, chatId: chat.id }));
          }}
          onClose={noop}
        />
      ) : null}
    </View>
  );
}

/**
 * Development-only route for the design gate: the existing-chat trigger target
 * in its personal create, organization create, locked edit and picker states.
 * The development fixture path in `src/app/+native-intent.tsx` maps to it, and
 * a release build refuses the path outright so the fixture is never reachable
 * while signed out.
 */
export default function TriggerChatTargetFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  const fixtureState = normalizeState(state);
  return <TriggerChatTargetFixture key={fixtureState} state={fixtureState} />;
}
