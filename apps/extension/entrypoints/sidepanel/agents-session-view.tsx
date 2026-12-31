/* eslint-disable import/max-dependencies */
/* eslint-disable max-lines -- Cohesive single view component; splitting would reduce clarity */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useAtomValue } from 'jotai';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { JSX } from 'react';
import type {
  KiloSessionId,
  SdkStatusMessageCode,
  SessionManager,
} from '@kilocode/cloud-agent-sdk';
import type { KiloGatewayModelOption } from '@/src/shared/kilo-api-client';
import { AlertTriangle, ArrowLeft, GitPullRequest } from 'lucide-react';
import { MESSAGE_SENT_EVENT, captureEvent } from '@/src/shared/analytics';
import { getKiloApiBaseUrl } from '@/src/shared/kilo-api-url';
import { isGatewayModelId } from '@/src/shared/model-picker-rows';
import { MODEL_PREFERENCES_QUERY_ROOT } from '@/src/shared/side-panel-query-options';
import { displayRepoName } from './agents-format';
import type { SignedInAccount } from '@/src/shared/account-credential';
import { useAccountCredential } from './account-credential-context';
import { useExtensionAgents } from './agents-provider';
import { AgentsMessageList } from './agents-message-list';
import { AgentsComposer } from './agents-composer';
import { AgentsBlockingCards } from './agents-blocking-cards';
import { ContextDonut } from './context-donut';
import { ErrorNotice } from './error-notice';
import { ModelPicker } from './model-picker';
import { useGatewayModels } from './use-gateway-models';
import {
  findCliCatalogModelRef,
  resolveSessionContextWindow,
  selectSessionCostUsd,
  selectSessionModelPicker,
  shouldShowContextMetrics,
} from './agents-session-controls';

const CREDITS_KEYWORDS =
  /(?:insufficient\s*credits|add\s*(?:at\s*least\s*)?\$\d|payment\s*required)/i;

/* Same grace the session list's Offline pill uses: a reconnect blip must not
   flash a connection error over a perfectly healthy transcript. */
const LIVE_CONNECTION_GRACE_MS = 5000;

/*
 * Failures no re-dial can fix: the session is gone, or this sign-in may not
 * read it. Retry would repeat the same answer, so the view offers the way back
 * instead.
 */
const TERMINAL_STATUS_ERROR_CODES = {
  'child-session-not-found': true,
  'not-authorized': true,
} satisfies Partial<Record<SdkStatusMessageCode, true>>;

const isTerminalStatusCode = (code: SdkStatusMessageCode): boolean =>
  code in TERMINAL_STATUS_ERROR_CODES;

const statusIndicatorClass = (type: string): string => {
  if (type === 'error') {
    return 'border-status-red-500/30 bg-status-red-500/10 text-status-red-400';
  }
  if (type === 'warning') {
    return 'border-status-yellow-500/30 bg-status-yellow-500/10 text-status-yellow-300';
  }
  return 'border-border bg-surface-selected text-foreground-muted';
};

const BANNER_ACTION_CLASS =
  'shrink-0 rounded-md border border-border bg-surface-overlay px-3 py-1 type-label text-foreground-on-secondary transition hover:bg-surface-hover outline-none focus-visible:ring-2 focus-visible:ring-brand-primary-ring';

const creditsUrl = (organizationId: string | null): string => {
  const baseUrl = getKiloApiBaseUrl();
  return organizationId === null
    ? `${baseUrl}/credits`
    : `${baseUrl}/organizations/${encodeURIComponent(organizationId)}`;
};

const AddCreditsLink = ({ organizationId }: { organizationId: string | null }): JSX.Element => (
  <a
    className={BANNER_ACTION_CLASS}
    href={creditsUrl(organizationId)}
    rel="noopener noreferrer"
    target="_blank"
  >
    Add credits
  </a>
);

const RetryButton = ({
  disabled,
  onClick,
}: {
  disabled: boolean;
  onClick: () => void;
}): JSX.Element => (
  <button
    className={`${BANNER_ACTION_CLASS} disabled:opacity-50`}
    disabled={disabled}
    onClick={onClick}
    type="button"
  >
    {disabled ? 'Retrying…' : 'Retry'}
  </button>
);

/*
 * Streaming deltas and static message loads are the highest-frequency atom
 * updates in the session view. Keeping those subscriptions in a leaf lets only
 * the transcript re-render, not the header, banners, blocking cards, and
 * composer around it.
 */
const SessionMessageList = memo(function SessionMessageList({
  atoms,
  isStreaming,
}: {
  atoms: SessionManager['atoms'];
  isStreaming: boolean;
}): JSX.Element {
  const staticMessages = useAtomValue(atoms.staticMessages);
  const dynamicMessages = useAtomValue(atoms.dynamicMessages);

  return (
    <AgentsMessageList
      isStreaming={isStreaming}
      messages={staticMessages}
      tailMessages={dynamicMessages}
    />
  );
});

/*
 * Context usage and live cost update independently of the transcript. Reading
 * them in their own leaf keeps those updates out of the parent view while
 * still recomputing the window and max(persisted, live) cost in the donut.
 */
const SessionContextDonut = memo(function SessionContextDonut({
  atoms,
  fetchedTotalCostMicrodollars,
  isLoading,
  modelOptions,
}: {
  atoms: SessionManager['atoms'];
  fetchedTotalCostMicrodollars: number | null | undefined;
  isLoading: boolean;
  modelOptions: readonly KiloGatewayModelOption[];
}): JSX.Element {
  const contextUsage = useAtomValue(atoms.contextUsage);
  const liveCostUsd = useAtomValue(atoms.totalCost);
  const contextWindow = useMemo(
    () => resolveSessionContextWindow(contextUsage, modelOptions),
    [contextUsage, modelOptions]
  );
  const sessionCostUsd = selectSessionCostUsd(fetchedTotalCostMicrodollars, liveCostUsd);
  const showContextMetrics = shouldShowContextMetrics(isLoading, contextUsage);

  if (!showContextMetrics) {
    // Reserve the slot so the title does not reflow when the first reply lands.
    return <span aria-hidden="true" className="size-8 shrink-0" />;
  }

  return (
    <ContextDonut
      contextLength={contextWindow}
      placement="below"
      promptTokens={contextUsage?.contextTokens ?? 0}
      sessionCostUsd={sessionCostUsd}
    />
  );
});

// eslint-disable-next-line max-lines -- Single cohesive view component; splitting would reduce clarity
export const AgentsSessionView = ({
  kiloSessionId,
  onBack,
  initialPrompt,
}: {
  kiloSessionId: string;
  onBack: () => void;
  /** Prompt to auto-send once the session accepts messages (CLI spawn flow). */
  initialPrompt?: string | undefined;
}): JSX.Element => {
  const { manager, organizationId, store, trpcClient, userWebConnection } = useExtensionAgents();
  const { atoms } = manager;
  const isLoading = useAtomValue(atoms.isLoading);
  const isReadOnly = useAtomValue(atoms.isReadOnly);
  const canSend = useAtomValue(atoms.canSend);
  const canInterrupt = useAtomValue(atoms.canInterrupt);
  const isStreaming = useAtomValue(atoms.isStreaming);
  const statusIndicator = useAtomValue(atoms.statusIndicator);
  const error = useAtomValue(atoms.error);
  const failedPrompt = useAtomValue(atoms.failedPrompt);
  const activeQuestion = useAtomValue(atoms.activeQuestion);
  const activePermission = useAtomValue(atoms.activePermission);
  const fetchedSessionData = useAtomValue(atoms.fetchedSessionData);
  const sessionConfig = useAtomValue(atoms.sessionConfig);
  const hasOlderMessages = useAtomValue(atoms.hasOlderMessages);
  const isLoadingOlderMessages = useAtomValue(atoms.isLoadingOlderMessages);
  const olderMessagesError = useAtomValue(atoms.olderMessagesError);
  const activeSessionType = useAtomValue(atoms.activeSessionType);
  const remoteModelState = useAtomValue(atoms.remoteModelState);
  const remoteModelOverride = useAtomValue(atoms.remoteModelOverride);
  const observedModel = useAtomValue(atoms.observedModel);
  const cloudAgentModelOverride = useAtomValue(atoms.cloudAgentModelOverride);
  const activity = useAtomValue(atoms.activity);
  const agentStatus = useAtomValue(atoms.agentStatus);

  const [retryingPrompt, setRetryingPrompt] = useState(false);
  const [retryingSwitch, setRetryingSwitch] = useState(false);
  const [retrySucceeded, setRetrySucceeded] = useState(false);
  /* A retry that re-dialed into the same failure must say so instead of
     offering the identical Retry again. */
  const [retryFailed, setRetryFailed] = useState(false);
  const [liveConnected, setLiveConnected] = useState(() => userWebConnection.isConnected());
  const [showLiveConnectionLost, setShowLiveConnectionLost] = useState(false);
  /*
   * A sent prompt reaches the agent before `isStreaming` flips. Without this
   * the composer just goes dead and the transcript shows nothing happening.
   */
  const [isSending, setIsSending] = useState(false);

  // When a new failedPrompt appears, reset the retry-succeeded flag.
  useEffect(() => {
    setRetrySucceeded(false);
  }, [failedPrompt]);

  useEffect(() => {
    setLiveConnected(userWebConnection.isConnected());
    return userWebConnection.onConnectionChange(setLiveConnected);
  }, [userWebConnection]);

  useEffect(() => {
    if (liveConnected) {
      setShowLiveConnectionLost(false);
      return;
    }
    const timer = setTimeout(() => {
      setShowLiveConnectionLost(true);
    }, LIVE_CONNECTION_GRACE_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [liveConnected]);

  const errorMessage =
    error ?? (statusIndicator?.type === 'error' ? statusIndicator.message : null);

  /* A retry clears every failure atom before it re-dials, so the message going
     null mid-retry says nothing. Only a cleared failure while no retry is in
     flight (the session opened, or the reader dismissed it) drops the verdict. */
  useEffect(() => {
    if (retryingSwitch || errorMessage !== null) {
      return;
    }
    setRetryFailed(false);
  }, [errorMessage, retryingSwitch]);

  // Single session lifecycle: clear error + switch on setup, destroy on cleanup.
  // On id change cleanup runs first (destroy old), then setup reconnects fresh.
  /* eslint-disable capitalized-comments -- multi-line block; sentence continuations like "switcSession" and "mount" are fine */
  // Under StrictMode the first effect's switchSession is async. Cleanup
  // fires before it settles and the default destroy() kills the transport.
  // Defer destroy via setTimeout(0) so a StrictMode re-mount can cancel it
  // before it fires. This keeps exactly one live connection after the double
  // mount and prevents canSend from resolving before the transport is ready.
  /* eslint-enable capitalized-comments */
  const destroyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    // Cancel any pending destroy from a prior StrictMode or id-change cleanup cycle.
    if (destroyTimerRef.current !== null) {
      clearTimeout(destroyTimerRef.current);
      destroyTimerRef.current = null;
    }

    manager.clearError();
    // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- branded ID from untyped hook input
    void manager.switchSession(kiloSessionId as KiloSessionId);

    return () => {
      // Defer destroy so a StrictMode re-mount can cancel it before it fires.
      // If this is a real unmount, the timer fires and tears down the transport.
      destroyTimerRef.current = setTimeout(() => {
        manager.destroy();
        destroyTimerRef.current = null;
      }, 0);
    };
  }, [kiloSessionId, manager]);

  // The agent picked the prompt up, or it failed: stop claiming work.
  useEffect(() => {
    if (isStreaming || error !== null) {
      setIsSending(false);
    }
  }, [isStreaming, error]);

  const submitPrompt = useCallback(
    async (text: string): Promise<boolean> => {
      const rawMode = sessionConfig?.mode ?? '';
      const mode = rawMode === '' ? 'code' : rawMode;
      const model = sessionConfig?.model ?? '';
      const variant = sessionConfig?.variant ?? undefined;
      try {
        const ok = await manager.send({
          payload: {
            mode,
            model,
            prompt: text,
            type: 'prompt',
            ...(variant === undefined ? {} : { variant }),
          },
        });
        if (ok) {
          captureEvent(MESSAGE_SENT_EVENT, { mode: 'agents' });
          setRetrySucceeded(true);
        }
        return ok;
      } catch {
        // Keep failedPrompt row visible — the SDK sets error atom, caller retains card.
        return false;
      }
    },
    [manager, sessionConfig]
  );

  const handleSend = useCallback(
    async (text: string) => {
      setRetrySucceeded(false);
      setIsSending(true);
      const ok = await submitPrompt(text);
      if (!ok) {
        setIsSending(false);
      }
    },
    [submitPrompt]
  );

  const handleStop = useCallback(() => {
    void manager.interrupt();
  }, [manager]);

  // CLI spawn flow: send the initial prompt once the transport accepts sends.
  const initialPromptSentRef = useRef(false);
  useEffect(() => {
    if (initialPrompt === undefined || initialPromptSentRef.current) {
      return;
    }
    if (isLoading || !canSend) {
      return;
    }
    initialPromptSentRef.current = true;
    void handleSend(initialPrompt);
  }, [initialPrompt, isLoading, canSend, handleSend]);

  const handleRetryFailedPrompt = useCallback(async () => {
    if (failedPrompt === null) {
      return;
    }
    setRetryingPrompt(true);
    try {
      if (await submitPrompt(failedPrompt)) {
        manager.clearError();
      }
    } finally {
      setRetryingPrompt(false);
    }
  }, [failedPrompt, manager, submitPrompt]);

  const readOpenFailure = useCallback((): string | null => {
    const atomError = store.get(manager.atoms.error);
    if (atomError !== null) {
      return atomError;
    }
    const indicator = store.get(manager.atoms.statusIndicator);
    return indicator?.type === 'error' ? indicator.message : null;
  }, [manager, store]);

  const handleRetrySwitchSession = useCallback(() => {
    setRetryingSwitch(true);
    void (async () => {
      try {
        // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- branded ID from untyped hook input
        await manager.switchSession(kiloSessionId as KiloSessionId);
        setRetryFailed(readOpenFailure() !== null);
      } finally {
        setRetryingSwitch(false);
      }
    })();
  }, [kiloSessionId, manager, readOpenFailure]);

  const handleDismissError = useCallback(() => {
    manager.clearError();
  }, [manager]);

  const isCreditsError = error !== null && CREDITS_KEYWORDS.test(error);
  const isCreditsStatus =
    statusIndicator !== null &&
    statusIndicator.type === 'error' &&
    CREDITS_KEYWORDS.test(statusIndicator.message);

  const handleAnswerQuestion = useCallback(
    async (requestId: string, answers: string[][]) => {
      await manager.answerQuestion(requestId, answers);
    },
    [manager]
  );

  const handleRejectQuestion = useCallback(
    async (requestId: string) => {
      await manager.rejectQuestion(requestId);
    },
    [manager]
  );

  const handleRespondToPermission = useCallback(
    async (requestId: string, response: 'once' | 'always' | 'reject') => {
      await manager.respondToPermission(requestId, response);
    },
    [manager]
  );

  const handleLoadOlder = useCallback(() => {
    void manager.loadOlderMessages();
  }, [manager]);

  const credential = useAccountCredential();
  const queryClient = useQueryClient();
  const auth = useMemo(
    (): SignedInAccount => ({ email: undefined, identity: credential.identity }),
    [credential.identity]
  );
  const { modelOptions } = useGatewayModels({
    auth,
    organizationId: organizationId ?? undefined,
  });

  const picker = useMemo(
    () =>
      selectSessionModelPicker({
        activeSessionType,
        cloudOverride: cloudAgentModelOverride,
        gatewayModels: modelOptions,
        observedModel,
        remoteModelOverride,
        remoteModelState,
        sessionConfig,
        sessionModel: sessionConfig?.model,
      }),
    [
      activeSessionType,
      cloudAgentModelOverride,
      modelOptions,
      observedModel,
      remoteModelOverride,
      remoteModelState,
      sessionConfig,
    ]
  );
  const { mutate: setLastSelected } = useMutation({
    mutationFn: (input: { model: string }) =>
      // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- tRPC mutation input union
      trpcClient.modelPreferences.setLastSelected.mutate(input as never),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: MODEL_PREFERENCES_QUERY_ROOT }),
  });

  const handleModelChange = useCallback(
    (modelId: string) => {
      if (picker.disabledReason !== undefined) {
        return;
      }
      if (picker.target === 'remote-cli') {
        // The CLI owns this catalog: send its own provider/model, not a gateway id.
        const modelRef = findCliCatalogModelRef(remoteModelState.catalog, modelId);
        if (modelRef !== undefined) {
          manager.setRemoteModelOverride({
            selection: { model: modelRef },
            source: 'cli-catalog',
          });
        }
      } else if (picker.target === 'remote-legacy') {
        manager.setRemoteModelOverride({
          selection: { model: { modelID: modelId, providerID: 'kilo' } },
          source: 'legacy-gateway',
        });
      } else {
        // A model change drops the previous model's variant, as the new-session form does.
        manager.setCloudAgentModelOverride({ model: modelId });
      }
      // Model preferences are keyed by gateway model id; a CLI id would poison them.
      if (isGatewayModelId(modelId)) {
        setLastSelected({ model: modelId });
      }
    },
    [manager, picker.disabledReason, picker.target, remoteModelState.catalog, setLastSelected]
  );

  // Memoized like the browser tab's own donut slot, so the composer sees a stable node.
  const modelPicker = useMemo(() => {
    if (picker.target === null || auth === undefined) {
      return;
    }

    return (
      <>
        <ModelPicker
          auth={auth}
          disabled={
            isReadOnly || picker.disabledReason !== undefined || picker.options.length === 0
          }
          model={picker.selectedId}
          modelOptions={picker.options}
          onModelChange={handleModelChange}
          organizationId={organizationId ?? undefined}
        />
        {picker.disabledReason === undefined ? null : (
          <span className="shrink-0 self-center type-label text-foreground-muted">
            {picker.disabledReason}
          </span>
        )}
      </>
    );
  }, [auth, handleModelChange, isReadOnly, organizationId, picker]);

  const rawTitle = fetchedSessionData?.title ?? '';
  const title = rawTitle === '' ? 'Session' : rawTitle;
  const isTerminalStatusError =
    statusIndicator?.type === 'error' &&
    statusIndicator.code !== undefined &&
    isTerminalStatusCode(statusIndicator.code);
  const composerDisabledReason = ((): string | undefined => {
    if (isReadOnly) {
      return 'This session is read-only: no live agent is attached to it. Open its CLI to continue it, or start a new session.';
    }
    if (canSend) {
      return undefined;
    }
    if (errorMessage !== null) {
      return "Kilo could not reach this session's agent, so messages cannot be sent.";
    }
    if (activity?.type === 'connecting') {
      return 'Connecting to the agent. Messages can be sent when it is ready.';
    }
    if (agentStatus?.type === 'disconnected') {
      return 'The agent is disconnected. Go back and start a new session, or wait for it to reconnect.';
    }
    return 'This session cannot accept messages right now.';
  })();
  const rawRepository = fetchedSessionData?.repository ?? fetchedSessionData?.gitUrl;
  const repository =
    rawRepository === null || rawRepository === undefined || rawRepository === ''
      ? null
      : displayRepoName(rawRepository);
  const gitBranch = fetchedSessionData?.gitBranch;
  const hasRepoInfo = (repository ?? '') !== '' || (gitBranch ?? '') !== '';
  const associatedPr = fetchedSessionData?.associatedPr ?? null;
  const canRetrySwitch =
    !isTerminalStatusError && !retryFailed && (failedPrompt === null || retrySucceeded);
  const retryFailedNote =
    retryFailed && !isTerminalStatusError ? (
      <p className="mt-1 break-words">
        Retrying did not help. Go back to the session list and start a new session.
      </p>
    ) : null;
  const statusActions = ((): JSX.Element | null => {
    if (isCreditsStatus) {
      return <AddCreditsLink organizationId={organizationId} />;
    }
    if (statusIndicator?.type !== 'error') {
      return null;
    }
    return (
      <div className="flex shrink-0 items-center gap-2">
        <button
          className="type-label underline outline-none transition hover:text-foreground focus-visible:ring-2 focus-visible:ring-brand-primary-ring"
          onClick={handleDismissError}
          type="button"
        >
          Dismiss
        </button>
        {isTerminalStatusError ? (
          <button
            className={BANNER_ACTION_CLASS}
            onClick={() => {
              onBack();
            }}
            type="button"
          >
            Back to sessions
          </button>
        ) : null}
        {canRetrySwitch ? (
          <RetryButton disabled={retryingSwitch} onClick={handleRetrySwitchSession} />
        ) : null}
      </div>
    );
  })();
  const errorActions = ((): JSX.Element | null => {
    if (isCreditsError) {
      return <AddCreditsLink organizationId={organizationId} />;
    }
    if (!canRetrySwitch) {
      return null;
    }
    return <RetryButton disabled={retryingSwitch} onClick={handleRetrySwitchSession} />;
  })();

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Header */}
      <div className="shrink-0 border-b border-border px-2 py-2">
        <div className="flex items-center gap-2">
          <button
            aria-label="Back to sessions"
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md outline-none transition hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-brand-primary-ring"
            onClick={onBack}
            type="button"
          >
            <ArrowLeft aria-hidden="true" className="size-4 text-foreground" />
          </button>
          <div className="min-w-0 flex-1">
            <h1 className="truncate type-body font-medium text-foreground">{title}</h1>
            {hasRepoInfo ? (
              <p className="truncate type-label text-foreground-muted">
                {[repository, gitBranch].filter(Boolean).join(' · ')}
              </p>
            ) : null}
          </div>
          {/* The donut sits in the header here, so its popover opens downward. Agent
              sessions never compact, so no compaction handler is passed. */}
          <SessionContextDonut
            atoms={atoms}
            fetchedTotalCostMicrodollars={fetchedSessionData?.totalCostMicrodollars}
            isLoading={isLoading}
            modelOptions={modelOptions}
          />
          {associatedPr === null ? null : (
            <a
              aria-label={`Open pull request #${associatedPr.number}`}
              className="flex h-7 shrink-0 items-center gap-1 rounded-md border border-border bg-surface-overlay px-2 type-label text-foreground-on-secondary transition hover:bg-surface-hover outline-none focus-visible:ring-2 focus-visible:ring-brand-primary-ring"
              href={associatedPr.url}
              rel="noopener noreferrer"
              target="_blank"
              title={associatedPr.title ?? undefined}
            >
              <GitPullRequest aria-hidden="true" className="size-3.5" />
              <span>#{associatedPr.number}</span>
            </a>
          )}
        </div>
      </div>

      {/* Status indicator */}
      {statusIndicator === null ? null : (
        <div
          className={`shrink-0 border-b px-4 py-2 type-label ${statusIndicatorClass(statusIndicator.type)}`}
        >
          <div className="flex items-start justify-between gap-2">
            <span className="min-w-0 break-words">{statusIndicator.message}</span>
            {statusActions}
          </div>
          {statusIndicator.detail === undefined ? null : (
            <p className="mt-1 break-words text-foreground-muted">{statusIndicator.detail}</p>
          )}
          {statusIndicator.type === 'error' ? retryFailedNote : null}
        </div>
      )}

      {showLiveConnectionLost && !isLoading && isReadOnly ? (
        <div className="shrink-0 border-b border-border px-4 py-2">
          <ErrorNotice
            detail="This session stays read-only until the connection is back."
            onRetry={() => {
              userWebConnection.retryConnection();
            }}
            retryable
            title="Kilo can't reach the live agent connection."
          />
        </div>
      ) : null}

      {/* Error atom row */}
      {error === null ? null : (
        <div className="shrink-0 border-b border-status-red-500/30 bg-status-red-500/10 px-4 py-2">
          <div className="flex items-start gap-2">
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-status-red-400" />
            <span className="min-w-0 flex-1 type-label text-status-red-400">{error}</span>
            {errorActions}
          </div>
          {statusIndicator?.type === 'error' ? null : retryFailedNote}
        </div>
      )}

      {/* Failed prompt */}
      {failedPrompt !== null && !retrySucceeded && !isCreditsStatus && !isCreditsError ? (
        <div className="shrink-0 border-b border-status-red-500/30 bg-status-red-500/10 px-4 py-2">
          <div className="flex items-center justify-between gap-2">
            <span className="min-w-0 truncate type-label text-status-red-400">
              Message failed to send.
            </span>
            <RetryButton
              disabled={retryingPrompt}
              onClick={() => {
                void handleRetryFailedPrompt();
              }}
            />
          </div>
        </div>
      ) : null}

      {/* Blocking cards */}
      <AgentsBlockingCards
        activePermission={activePermission}
        activeQuestion={activeQuestion}
        onAnswerQuestion={handleAnswerQuestion}
        onRejectQuestion={handleRejectQuestion}
        onRespondToPermission={handleRespondToPermission}
      />

      {/* Older messages loader */}
      {hasOlderMessages || olderMessagesError ? (
        <div className="shrink-0 border-b border-border px-4 py-2">
          {olderMessagesError ? (
            <div className="flex items-center justify-between gap-2">
              <span className="type-label text-foreground-muted">
                {olderMessagesError.kind === 'retryable'
                  ? 'Failed to load older messages'
                  : 'Could not load older messages'}
              </span>
              {olderMessagesError.kind === 'retryable' ? (
                <button
                  className="h-7 shrink-0 rounded-md border border-border bg-surface-overlay px-2 type-label text-foreground-on-secondary transition hover:bg-surface-hover outline-none focus-visible:ring-2 focus-visible:ring-brand-primary-ring"
                  disabled={isLoadingOlderMessages}
                  onClick={handleLoadOlder}
                  type="button"
                >
                  {isLoadingOlderMessages ? 'Loading…' : 'Retry'}
                </button>
              ) : null}
            </div>
          ) : (
            <button
              className="h-8 w-full rounded-md border border-border bg-surface-overlay type-label text-foreground-on-secondary transition hover:bg-surface-hover outline-none focus-visible:ring-2 focus-visible:ring-brand-primary-ring disabled:cursor-not-allowed disabled:opacity-50"
              disabled={isLoadingOlderMessages}
              onClick={handleLoadOlder}
              type="button"
            >
              {isLoadingOlderMessages ? 'Loading…' : 'Load older messages'}
            </button>
          )}
        </div>
      ) : null}

      {/* Messages or skeleton */}
      {isLoading ? (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="agent-conversation-scrollbar min-h-0 flex-1 overflow-y-auto px-4 py-4">
            <div className="space-y-3">
              {[1, 2, 3, 4].map(idx => (
                <div className="flex justify-start" key={idx}>
                  <div className="max-w-[88%] space-y-1.5 rounded-lg px-3 py-2">
                    <span className="block h-3 w-48 animate-pulse rounded bg-surface-selected" />
                    <span className="block h-3 w-36 animate-pulse rounded bg-surface-selected" />
                  </div>
                </div>
              ))}
            </div>
          </div>
          <AgentsComposer
            canSend={false}
            canInterrupt={false}
            isStreaming={false}
            isLoading
            isReadOnly={false}
            onSend={() => {}}
            onStop={() => {}}
          />
        </div>
      ) : (
        <>
          <SessionMessageList atoms={atoms} isStreaming={isStreaming || isSending} />
          <AgentsComposer
            canSend={canSend}
            canInterrupt={canInterrupt}
            disabledReason={composerDisabledReason}
            isStreaming={isStreaming}
            isLoading={false}
            isReadOnly={isReadOnly}
            modelPicker={modelPicker}
            onSend={handleSend}
            onStop={handleStop}
          />
        </>
      )}
    </div>
  );
};
