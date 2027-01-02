/* eslint-disable max-lines -- the chat screen composes the transcript, composer, header, and its sheet hosts. */
import { type ListRenderItem } from '@shopify/flash-list';
import { type RemoteModelState, type StoredMessage } from '@kilocode/cloud-agent-sdk';
import { type Href, useRouter } from 'expo-router';
import { type ReactNode, useCallback, useMemo, useRef, useState } from 'react';
import { Alert, Pressable, View } from 'react-native';
import { KeyboardAvoidingView } from 'react-native-keyboard-controller';
import { useTranslation } from 'react-i18next';

import { type ChatComposerSendOptions } from '@/components/agents/chat-composer';
import { MessageBubble } from '@/components/agents/message-bubble';
import { SessionContextMetrics } from '@/components/agents/session-context-metrics';
import { getHeaderPillWidth } from '@/components/agents/context-usage-display';
import { MessageDetailsSheet } from '@/components/agents/message-details-sheet';
import { type MessageDeliveryStatement } from '@/components/agents/message-failure-state';
import { PartDetailSheetHost } from '@/components/agents/part-detail-sheet-host';
import { SessionSkeletonMessages } from '@/components/agents/session-detail-skeleton';
import { SessionMessageList } from '@/components/agents/session-message-list';
import { ScreenHeader } from '@/components/screen-header';
import { Wrench } from '@/components/ui/icons';
import { useAvailableModels } from '@/lib/hooks/use-available-models';
import {
  type SessionModelOption,
  useSessionModelOptions,
} from '@/lib/hooks/use-session-model-options';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { useOrganization } from '@/lib/organization-context';
import { useChat, useChatAnswer, useChatPlace, useChatSummary } from '@/lib/chat/use-chat';
import { remoteServerView } from '@/lib/chat/remote-mcp-surface';
import { CHAT_UNAVAILABLE_KEY } from '@/lib/chat/state';
import { asTranscript, liveAnswerMessage } from '@/lib/chat/turns';
import { getChatBackendsHasLoaded, useChatBackends } from '@/lib/chat/backend-store';
import { useTargetSupportsImages } from '@/lib/chat/backend-capabilities';
import { CREDITS_FAILURE_KEY, resolveChatTarget } from '@/lib/chat/backend-target';
import { useLocalModels } from '@/lib/chat/local-models';
import { switchChatModel } from '@/lib/chat/model-switch';
import { useChatModelOptions } from '@/lib/chat/use-chat-model-options';
import { type EffortChoices, effortOfVariant, variantOfEffort } from '@/lib/chat/effort';
import { ICON_TARGET_BOX_CLASS, ICON_TARGET_DP } from '@/lib/a11y/tap-target';
import { useLiveFontScale } from '@/lib/font-scale/system-font-scale-context';
import { cn } from '@/lib/utils';

import { ChatTitle } from './chat-title';
import { ChatComposerArea } from './chat-composer-area';
import { ChatTranscriptFailure } from './chat-transcript-failure';
import { ChatDetailsSheet } from './chat-details-sheet';
import { ChatEmptyState } from './chat-empty-state';
import { useChatDetails } from './chat-details-state';
import { McpSettingsSheet, useMcpSettings } from './mcp-settings-sheet';
import { BackendSettingsControl } from './backend-settings-sheet';
import { useChatMessageActions } from './use-chat-message-actions';
import { useChatAddCredits } from './use-chat-add-credits';
import { useWebSearchSetting } from './web-search-row';

/**
 * One conversation.
 *
 * The transcript, the composer and the bubbles are the ones every other
 * conversation in this app uses. What is different is underneath: the turns
 * come from the harness SDK on the device rather than from a session on a
 * server, so nothing here polls and nothing here reconnects.
 */

// The remote branch is never taken here (`activeSessionType` is null), but the
// hook wants a state of the right shape.
const NO_REMOTE: RemoteModelState = {
  ownerConnectionId: null,
  protocol: 'unknown',
  refresh: 'idle',
};

type ChatScreenProps = {
  /** The session the route named. A model switch moves the chat off it. */
  opened: string;
};

/**
 * The chats a chat was opened from, and the destination its error state's Back
 * names. A chat is also reachable without that list beneath it — a deep link,
 * or a stack where the list itself already left — so Back cannot just pop and
 * inherit whatever route happens to be there.
 */
const CHAT_LIST_HREF: Href = '/(app)/(tabs)/(4_chat)';

/**
 * The `gap-2` the chat header's trailing cluster keeps between its controls, in
 * dp: 0.5rem at the app's 14pt rem.
 */
const HEADER_CONTROL_GAP = 7;

/**
 * The content width this title needs to stay readable: the chat's name in the
 * 18px header style, which paints "Chat" at 33.5 dp. Below about 40 dp the name
 * can only ellipsize into a glyph or two, so that is the point the header
 * reflows. The header's default reserves the 30px list title's width, which is
 * wider than this screen ever paints.
 *
 * The Beta notice beside the name is not part of this minimum. It is a label
 * about the screen and yields before the name does (`ChatTitle` measures the
 * pair and drops the notice when both cannot fit), so a compact row keeps the
 * name whole and the notice gives up its place.
 */
const CHAT_HEADER_TITLE_MIN_WIDTH = 40;

/**
 * The horizontal space the chat header's row loses before its title, in dp: the
 * header's own `px-4` padding (14 a side), and the back control that shares the
 * title's row — its 48 dp target, pulled 14 dp into the gutter by `-ms-4`, plus
 * the row's `gap-1`. The shared row check reserves the widest list gutter alone,
 * which counts the padding but not the back control, so this header declares
 * what it really loses: the check then reflows where the name stops fitting
 * instead of a whole back control too late.
 */
const CHAT_HEADER_CONTENT_INSET = 2 * 14 + (ICON_TARGET_DP - 14) + 3.5;

export function ChatScreen({ opened }: Readonly<ChatScreenProps>) {
  const { t } = useTranslation();
  const router = useRouter();
  const { organizationId } = useOrganization();
  const place = useChatPlace();
  const { state, send, stop, retry, selectTarget } = useChat(place, opened);
  const { summary, rename } = useChatSummary(place, state.sessionId);
  // A chat is listed once its session is written. Until then it has no row to name.
  const title = summary === null || summary.title === '' ? t('common.chat') : summary.title;
  // The sheet's whole model — the Kilo control, the settings-tools group switch
  // and the remote servers — is read here. The header draws its dot from the
  // Kilo view, so the control and the sheet cannot disagree.
  const [mcpOpen, setMcpOpen] = useState(false);
  const backends = useChatBackends();
  const localModels = useLocalModels();
  const mcp = useMcpSettings(place, state.sessionId);
  const colors = useThemeColors();
  // The cluster reserves the width it lays out at: the pill at this font scale,
  // plus the two fixed icon boxes beside it and their gaps. The pill's readings
  // are text and grow with the scale, so the reserve follows it; the boxes do
  // not. A window that cannot hold the title beside the whole cluster drops it
  // onto its own row instead of squeezing the title to a lone character.
  const fontScale = useLiveFontScale();
  const headerActionsWidth =
    getHeaderPillWidth(fontScale) + 2 * (ICON_TARGET_DP + HEADER_CONTROL_GAP);
  // What the tools control is in right now, in the same words the sheet's Kilo
  // row draws. `count` is carried for the available state and ignored by the rest.
  const mcpStatusText = t(mcp.view.statusKey, { count: mcp.view.toolCount });

  const {
    models,
    isLoading: modelsLoading,
    isError: modelsFailed,
    refetch: refetchModels,
  } = useAvailableModels(organizationId ?? undefined);

  const modelOptions = useSessionModelOptions({
    activeSessionType: null,
    observedModel: null,
    remoteModelOverride: null,
    gatewayModels: models,
    gatewayModelsLoading: modelsLoading,
    organizationId: organizationId ?? undefined,
    remoteModelState: NO_REMOTE,
  });
  const availableOptions = useChatModelOptions(modelOptions.options, backends, localModels);
  const availableOptionsById = useMemo(
    () => new Map(availableOptions.map(option => [option.id, option])),
    [availableOptions]
  );
  const modelsById = useMemo(() => new Map(models.map(option => [option.id, option])), [models]);

  // The model the next message goes to. A pending selection is canonical chat
  // state, and otherwise the conversation's own target is used. That keeps the
  // composer aligned with a session move, which clears the selection.
  const selection = state.selection;
  const model = selection === null ? state.model : selection.model;
  const pickedOption = availableOptionsById.get(model);
  const choices: EffortChoices = {
    variants: pickedOption?.variants ?? [],
    efforts: modelsById.get(model)?.variantEfforts,
  };
  const selectedEffort = selection === null ? state.effort : selection.effort;
  const variant = selection?.variant ?? variantOfEffort(choices, selectedEffort);
  // Until the list loads, the chat keeps the effort it was opened with rather
  // than dropping it for a model the screen cannot see yet.
  const effort = pickedOption === undefined ? selectedEffort : effortOfVariant(choices, variant);
  const webSearch = useWebSearchSetting(place, state.sessionId, model);
  const imagesSupported = useTargetSupportsImages(model, organizationId ?? undefined);

  // The picker bridge and a disclosure Alert can hold this screen's earlier
  // callbacks until after the chat moved or the catalog changed, so the target
  // is resolved against the current snapshot and options when it applies. The
  // action callbacks read everything else they need through this same ref so
  // their identities stay stable across streamed deltas.
  const latest = useRef({
    state,
    availableOptionsById,
    modelsById,
    selectTarget,
    t,
    backends,
    send,
    stop,
    retry,
    refetchModels,
    model,
    effort,
  });
  latest.current = {
    state,
    availableOptionsById,
    modelsById,
    selectTarget,
    t,
    backends,
    send,
    stop,
    retry,
    refetchModels,
    model,
    effort,
  };

  const selectModel = useCallback((modelId: string, variantId: string | null) => {
    const current = latest.current;
    const currentModel =
      current.state.selection === null ? current.state.model : current.state.selection.model;
    switchChatModel({
      currentModel,
      nextModel: modelId,
      nextModelName: current.availableOptionsById.get(modelId)?.name ?? modelId,
      t: current.t,
      accept: () => {
        const now = latest.current;
        const option = now.availableOptionsById.get(modelId);
        const nextChoices: EffortChoices = {
          variants: option?.variants ?? [],
          efforts: now.modelsById.get(modelId)?.variantEfforts,
        };
        // A provider pick names no variant, so the chat keeps the effort it is
        // stored with only when the chosen model offers it. Until the list
        // loads, the stored effort is kept rather than guessed away.
        const readVariant = variantId ?? variantOfEffort(nextChoices, now.state.effort);
        const nextEffort =
          option === undefined ? now.state.effort : effortOfVariant(nextChoices, readVariant);
        now.selectTarget({ model: modelId, effort: nextEffort, variant: variantId });
      },
    });
  }, []);

  // The provider control chooses the model this chat sends to, so the choice
  // goes through the same disclosure-protected switch the model picker uses. It
  // picks no thinking variant, so the chat's stored effort resolves the variant
  // the chosen model offers.
  const selectProviderModel = useCallback(
    (modelId: string) => {
      selectModel(modelId, null);
    },
    [selectModel]
  );

  // Where the account buys the credit a refused send needs. Both the failed
  // question and the row above the composer reach it through this one action.
  const addCredits = useChatAddCredits(place);

  // The settled transcript is built only when structural chat state changes;
  // the live answer is isolated in its own subscribing rows below.
  const transcript = useMemo(
    () =>
      asTranscript({
        sessionId: state.sessionId,
        turns: state.turns,
        answering: [],
        asked: state.asked,
        askedImages: state.askedImages,
        askedFrom: state.askedFrom,
        askedAnswer: state.askedAnswer,
        displaced: state.displaced,
        waiting: state.waiting,
      }),
    [
      state.sessionId,
      state.turns,
      state.asked,
      state.askedImages,
      state.askedFrom,
      state.askedAnswer,
      state.displaced,
      state.waiting,
    ]
  );
  const messages = useMemo(
    () =>
      transcript.waiting.length === 0
        ? transcript.base
        : [...transcript.base, ...transcript.waiting],
    [transcript]
  );
  const listItems = useMemo<ChatTranscriptItem[]>(() => {
    if (state.status !== 'working') {
      return messages;
    }
    return [
      ...transcript.base,
      { chatLiveAnswerSessionId: state.sessionId },
      ...transcript.waiting,
    ];
  }, [messages, state.sessionId, state.status, transcript]);
  const keyExtractor = useCallback((item: ChatTranscriptItem) => {
    if (isLiveAnswerItem(item)) {
      return `${item.chatLiveAnswerSessionId}:answering`;
    }
    return item.info.id;
  }, []);
  const actions = useChatMessageActions(state, messages, { retry, addCredits });
  const { actionsFor } = actions;
  const { liveAnswer: detailsLiveAnswer, ...messageDetails } = actions.details;
  const handleCloseDetails = messageDetails.onClose;
  const details = useChatDetails({
    model: state.model === '' ? model : state.model,
    record: state.record,
    modelOptions: availableOptions,
    backends,
    mcp,
    hasMessages: messages.length > 0,
  });

  const renderItem: ListRenderItem<ChatTranscriptItem> = useCallback(
    ({ item }) => {
      if (isLiveAnswerItem(item)) {
        return <LiveChatAnswer sessionId={item.chatLiveAnswerSessionId} actionsFor={actionsFor} />;
      }
      return (
        <MessageBubble
          message={item}
          {...actionsFor(item)}
          resolveRemoteMcpView={remoteServerView}
        />
      );
    },
    [actionsFor]
  );

  // A send takes the transcript position over, so the question and its answer
  // are on screen even when the person had scrolled up to read.
  const [followTailNonce, setFollowTailNonce] = useState(0);

  const handleSend = useCallback((text: string, options?: ChatComposerSendOptions) => {
    const current = latest.current;
    // Before the stored profiles load, every custom target looks deleted. The
    // registry waits for the load and validates the target itself.
    try {
      if (getChatBackendsHasLoaded()) {
        resolveChatTarget(current.model, current.backends);
      }
    } catch (error) {
      Alert.alert(
        current.t('modelChat.backends.title'),
        error instanceof Error ? error.message : current.t('modelChat.backends.invalidTarget'),
        // Android back dismisses the error; the composer keeps the draft.
        undefined,
        { cancelable: true }
      );
      throw error;
    }
    // The question is on screen the moment it is asked, so the composer
    // empties now rather than when the answer lands.
    options?.onOptimisticSend?.();
    setFollowTailNonce(count => count + 1);
    void current.send(
      text,
      { model: current.model, effort: current.effort },
      options?.images ?? []
    );
  }, []);

  const handleStop = useCallback(() => {
    void latest.current.stop();
  }, []);

  const handleRetry = useCallback(() => {
    void latest.current.retry();
  }, []);

  const handleRetryModels = useCallback(() => {
    void latest.current.refetchModels();
  }, []);

  // A chat that settled with a failure and no transcript has nothing to read:
  // the failure is the transcript. The area draws it once, in place of the
  // empty state, so the screen does not show a chat that is ready for a first
  // message beside an error saying there is nothing to open.
  const transcriptFailure =
    state.status === 'idle' && messages.length === 0 ? state.failureKey : null;
  // A chat that is not one this place may read is not one this place can retry
  // into: entering it again settles the same state. Neither is a send the
  // balance refused: a re-send meets the same refusal, so the action that
  // settles it is Add credits, never a Retry.
  const creditsRefused = state.failureKey === CREDITS_FAILURE_KEY;
  const retryable =
    !actions.hasUnanswered && state.failureKey !== CHAT_UNAVAILABLE_KEY && !creditsRefused;
  // A question with no answer states its own failure and carries its own
  // recovery, so the row above the composer does not repeat it. With no
  // question on screen that row is the only place that can state a failure, and
  // the only place that can offer its action.
  const rowFailureKey = actions.hasUnanswered ? null : state.failureKey;

  function renderTranscript() {
    if (state.status === 'opening') {
      // The chat is being reopened. A stored conversation has history that is
      // not on screen yet, so this is a transcript that is loading, not one
      // that is empty: the empty state waits for the open to finish.
      //
      // It is the sessions list's own placeholder — anchored to the bottom and
      // shaped like the bubbles — so the transcript lands where the placeholder
      // stood instead of jumping from the top of the area to the bottom when
      // the open finishes.
      return <SessionSkeletonMessages sessionId={state.sessionId} />;
    }
    if (transcriptFailure !== null) {
      return (
        <ChatTranscriptFailure
          failureKey={transcriptFailure}
          retryable={retryable}
          onRetry={handleRetry}
          onBack={() => {
            // POP_TO keeps the list's scroll position when the chat was opened
            // from it, and puts the list on the stack when it was not.
            router.dismissTo(CHAT_LIST_HREF);
          }}
        />
      );
    }
    if (messages.length === 0) {
      return <ChatEmptyState />;
    }
    // The host lets a folded thinking row open its text in the part sheet.
    return (
      <ChatTranscriptHost sessionId={state.sessionId} messages={messages}>
        <SessionMessageList<ChatTranscriptItem>
          sessionId={state.sessionId}
          items={listItems}
          keyExtractor={keyExtractor}
          getMessageId={item => (isLiveAnswerItem(item) ? null : item.info.id)}
          hasOlderMessages={false}
          isLoadingOlderMessages={false}
          olderMessagesError={null}
          olderMessagesOmittedItemCount={0}
          onLoadOlderMessages={() => undefined}
          renderItem={renderItem}
          followTailNonce={followTailNonce}
        />
      </ChatTranscriptHost>
    );
  }

  function renderBody() {
    return (
      <>
        <View className="flex-1">{renderTranscript()}</View>

        {/* A failure with no transcript owns the screen: there is no chat to
            type into, so the composer would offer a question the state cannot
            take, and sit beside the state's own way out as a second answer to
            the same screen. It returns as soon as the chat has a transcript. */}
        {transcriptFailure === null ? (
          <ChatComposerArea
            sessionId={state.sessionId}
            status={state.status}
            messages={messages}
            failureKey={rowFailureKey}
            retryable={retryable}
            onRetry={handleRetry}
            addCredits={addCredits}
            onSend={handleSend}
            composerControlRef={actions.composerControlRef}
            onStop={handleStop}
            model={model}
            variant={variant}
            onModelSelect={selectModel}
            modelOptions={availableOptions}
            isLoadingModels={modelOptions.isLoading}
            onRetryModels={handleRetryModels}
            attachmentsEnabled={imagesSupported}
            organizationId={organizationId ?? undefined}
            disabled={modelsFailed && availableOptions.length === 0}
          />
        ) : null}
      </>
    );
  }

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader
        title={title}
        titleContent={
          <ChatTitle
            title={title}
            initialValue={summary?.title ?? ''}
            canRename={summary !== null}
            onRename={async name => {
              await rename(state.sessionId, name);
            }}
          />
        }
        headerRight={
          <View className="flex-row items-center gap-2">
            <SessionContextMetrics
              {...details.metrics}
              // A reopened chat resolves before it can report any usage, so the
              // pill keeps its loading bar over the value row until the open
              // finishes. Without it the control paints its ring beside an empty
              // capsule for as long as the chat takes to open.
              loading={state.status === 'opening'}
            />
            <BackendSettingsControl selectedModel={model} onSelectModel={selectProviderModel} />
            <Pressable
              onPress={() => {
                setMcpOpen(true);
              }}
              accessibilityRole="button"
              accessibilityLabel={t('modelChat.mcp.title')}
              // The header control used to draw an unexplained status dot. The
              // state it stood for is named here and drawn in full by the sheet
              // this control opens.
              accessibilityValue={{ text: mcpStatusText }}
              className={cn(ICON_TARGET_BOX_CLASS, 'active:opacity-70')}
            >
              <Wrench size={22} color={colors.foreground} />
            </Pressable>
          </View>
        }
        headerRightWidth={headerActionsWidth}
        titleMinWidth={CHAT_HEADER_TITLE_MIN_WIDTH}
        contentInset={CHAT_HEADER_CONTENT_INSET}
        showBackButton
      />
      <KeyboardAvoidingView className="flex-1" behavior="padding">
        {renderBody()}
      </KeyboardAvoidingView>
      <McpSettingsSheet
        visible={mcpOpen}
        onClose={() => {
          setMcpOpen(false);
        }}
        settings={mcp}
        webSearch={webSearch}
      />
      <ChatMessageDetailsSheet
        sessionId={state.sessionId}
        live={detailsLiveAnswer}
        visible={messageDetails.visible}
        message={messageDetails.message}
        {...(messageDetails.deliveryState === undefined
          ? {}
          : { deliveryState: messageDetails.deliveryState })}
        onClose={handleCloseDetails}
        modelOptions={modelOptions.options}
      />
      <ChatDetailsSheet {...details.sheet} organizationId={organizationId ?? undefined} />
    </View>
  );
}

type LiveAnswerItem = { readonly chatLiveAnswerSessionId: string };
type ChatTranscriptItem = StoredMessage | LiveAnswerItem;

function isLiveAnswerItem(item: ChatTranscriptItem): item is LiveAnswerItem {
  return 'chatLiveAnswerSessionId' in item;
}

function LiveChatAnswer({
  sessionId,
  actionsFor,
}: Readonly<{
  sessionId: string;
  actionsFor: ReturnType<typeof useChatMessageActions>['actionsFor'];
}>) {
  const answering = useChatAnswer(sessionId);
  const message = liveAnswerMessage(sessionId, answering);
  if (message === null) {
    return null;
  }
  return (
    <MessageBubble
      message={message}
      {...actionsFor(message)}
      resolveRemoteMcpView={remoteServerView}
    />
  );
}

function ChatTranscriptHost({
  sessionId,
  messages,
  children,
}: Readonly<{
  sessionId: string;
  messages: StoredMessage[];
  children: ReactNode;
}>) {
  const answering = useChatAnswer(sessionId);
  const liveMessage = liveAnswerMessage(sessionId, answering);
  return (
    <PartDetailSheetHost messages={messages} liveMessage={liveMessage}>
      {children}
    </PartDetailSheetHost>
  );
}

function ChatMessageDetailsSheet({
  sessionId,
  live,
  visible,
  message,
  deliveryState,
  onClose,
  modelOptions,
}: Readonly<{
  sessionId: string;
  live: boolean;
  visible: boolean;
  message: StoredMessage | null;
  deliveryState?: MessageDeliveryStatement;
  onClose: () => void;
  modelOptions: SessionModelOption[];
}>) {
  // The live answer subscribes only while its details are shown, and the same
  // host stays mounted across live and settled messages so dismissal animates.
  const answering = useChatAnswer(sessionId, live);
  const shownMessage = live ? liveAnswerMessage(sessionId, answering) : message;
  return (
    <MessageDetailsSheet
      visible={visible}
      message={shownMessage}
      onClose={onClose}
      modelOptions={modelOptions}
      {...(live || deliveryState === undefined ? {} : { deliveryState })}
    />
  );
}
