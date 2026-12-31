/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
/**
 * Development-only states for the existing-chat trigger target: the create
 * form with a chat target and chat ID, the edit form with the chat ID locked,
 * and the searchable recent-chat picker sheet.
 *
 * The committed design-gate links are `kiloapp:///dev/trigger-chat-target-fixture/
 * create`, `.../edit` and `.../picker`; a release build refuses the route.
 */

import { type MobileRouter } from '@kilocode/trpc/mobile';
import { QueryClient, QueryClientProvider, useQueryClient } from '@tanstack/react-query';
import { createTRPCClient, httpLink } from '@trpc/client';
import { Redirect, useLocalSearchParams } from 'expo-router';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { TriggerChatPickerSheet } from '@/components/cloud-triggers/trigger-chat-picker-sheet';
import { TriggerForm } from '@/components/cloud-triggers/trigger-form';
import { ScreenHeader } from '@/components/screen-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import {
  type CloudTriggerChatTarget,
  type CloudTriggerDetail,
  createTriggerDraft,
  defaultPrompt,
  hasTriggerDraftProblems,
  type TriggerDraft,
  triggerDraftFromDetail,
  triggerDraftProblems,
} from '@/lib/cloud-triggers/trigger-draft';
import { availableModelsQueryKey } from '@/lib/hooks/use-available-models';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { TabBarLabelContext } from '@/lib/tab-bar-clearance';
import { TRPCProvider, useTRPC } from '@/lib/trpc';

const FIXTURE_STATES = ['create', 'edit', 'picker'] as const;
type FixtureState = (typeof FIXTURE_STATES)[number];

const FIXTURE_CHAT_ID = 'workspace_00000000-0000-4000-8000-000000000001';

const FIXTURE_CHATS: CloudTriggerChatTarget[] = [
  {
    id: FIXTURE_CHAT_ID,
    title: 'Release notes review',
    workspaceName: 'release-notes',
  },
  {
    id: 'workspace_00000000-0000-4000-8000-000000000002',
    title: 'Billing refactor',
    workspaceName: 'billing-refactor',
  },
];

const FIXTURE_MODELS = [
  { id: 'anthropic/claude-sonnet-4', name: 'Claude Sonnet 4', context_length: 200_000 },
];

function createEditDetail(): CloudTriggerDetail {
  return {
    triggerId: 'nightly-deps',
    namespace: 'user/user-1',
    userId: 'user-1',
    orgId: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    isActive: true,
    targetType: 'cloud_agent_chat',
    cloudAgentSessionId: FIXTURE_CHAT_ID,
    githubRepo: null,
    mode: 'code',
    model: 'anthropic/claude-sonnet-4',
    variant: null,
    promptTemplate: defaultPrompt('webhook'),
    bodySchema: { type: 'object' },
    webhookAuthConfigured: true,
    webhookAuthHeader: 'x-webhook-secret',
    activationMode: 'webhook',
    inboundUrl: 'https://Inbound.example/nightly-deps',
    canEdit: true,
    canEditReason: null,
    canRun: true,
  };
}

function isFixtureState(value: string | undefined): value is FixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

function createFixtureClient() {
  return createTRPCClient<MobileRouter>({
    links: [
      httpLink({
        url: 'http://trigger-chat-target-fixture.invalid/api/trpc',
        fetch: () => {
          throw new Error('Trigger chat target fixture does not allow network reads');
        },
      }),
    ],
  });
}

function createFixtureDraft(): TriggerDraft {
  return {
    ...createTriggerDraft('UTC'),
    name: 'nightly-deps',
    targetType: 'cloud_agent_chat',
    cloudAgentSessionId: FIXTURE_CHAT_ID,
    model: 'anthropic/claude-sonnet-4',
    bodySchemaJson: '{\n  "type": "object"\n}',
  };
}

function TriggerTargetScreen({ state }: Readonly<{ state: Exclude<FixtureState, 'picker'> }>) {
  const { t } = useTranslation();
  const [createDraft, setCreateDraft] = useState<TriggerDraft>(createFixtureDraft);
  const [editDraft, setEditDraft] = useState<TriggerDraft>(() =>
    triggerDraftFromDetail(createEditDetail())
  );
  const isCreate = state === 'create';
  const draft = isCreate ? createDraft : editDraft;
  const setDraft = isCreate ? setCreateDraft : setEditDraft;
  const problems = triggerDraftProblems(draft, {
    mode: isCreate ? 'create' : 'edit',
    authConfigured: !isCreate,
  });
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t(isCreate ? 'cloudAgent.triggers.new' : 'cloudAgent.triggers.title')} />
      <TabScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        <TriggerForm
          mode={isCreate ? 'create' : 'edit'}
          draft={draft}
          problems={problems}
          onDraftChange={next => {
            setDraft(next);
          }}
          authConfigured={!isCreate}
          submitting={false}
          submitLabel={t(isCreate ? 'cloudAgent.triggers.create' : 'common.save')}
          canSubmit={!hasTriggerDraftProblems(problems)}
          onSubmit={() => undefined}
          failure={null}
          onRetry={() => undefined}
          onDismissFailure={() => undefined}
        />
      </TabScreenScrollView>
    </View>
  );
}

function PickerScreen() {
  const { t } = useTranslation();
  const [selectedId, setSelectedId] = useState(FIXTURE_CHAT_ID);
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('cloudAgent.triggers.new')} />
      <TriggerChatPickerSheet
        selectedId={selectedId}
        onSelect={chat => {
          setSelectedId(chat.id);
        }}
        onClose={() => undefined}
      />
    </View>
  );
}

function SeededFixture({ state }: Readonly<{ state: FixtureState }>) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  useState(() => {
    queryClient.setQueryData(availableModelsQueryKey(undefined, 'shared_services'), {
      data: FIXTURE_MODELS,
    });
    queryClient.setQueryData(
      trpc.webhookTriggers.listChatTargets.queryOptions({}).queryKey,
      FIXTURE_CHATS
    );
  });
  return state === 'picker' ? <PickerScreen /> : <TriggerTargetScreen state={state} />;
}

function TriggerChatTargetFixture({ state }: Readonly<{ state: FixtureState }>) {
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: { retry: false, staleTime: Infinity, gcTime: Infinity },
          mutations: { retry: false },
        },
      })
  );
  const trpcClient = useMemo(() => createFixtureClient(), []);
  return (
    <QueryClientProvider client={queryClient}>
      <TRPCProvider trpcClient={trpcClient} queryClient={queryClient}>
        <TabBarLabelContext value={null}>
          <SeededFixture state={state} />
        </TabBarLabelContext>
      </TRPCProvider>
    </QueryClientProvider>
  );
}

export default function DevTriggerChatTargetFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return (
    <TriggerChatTargetFixture
      key={isFixtureState(state) ? state : 'create'}
      state={isFixtureState(state) ? state : 'create'}
    />
  );
}
