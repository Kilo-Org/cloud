import { type ResolvedSession } from '@kilocode/cloud-agent-sdk';
import { useCallback, useEffect, useState } from 'react';

import { type AgentMode, normalizeAgentMode } from '@/components/agents/mode-normalize';
import { type SessionModelOption } from '@/lib/hooks/use-session-model-options';

type SessionConfigSnapshot = {
  mode?: string | null;
  model?: string | null;
  variant?: string | null;
};

type CloudAgentModelOverrideSnapshot = {
  model: string;
  variant?: string;
} | null;

type ResolveSessionConfigSelectionOptions = {
  activeSessionType: ResolvedSession['type'] | null;
  fetchedData: SessionConfigSnapshot | null;
  sessionConfig: SessionConfigSnapshot | null | undefined;
  modelOptions: SessionModelOption[];
  selectedModel: string;
  selectedVariant: string;
  /** Manager-held cloud-agent pick; wins over session/fetched config on non-remote. */
  cloudAgentModelOverride?: CloudAgentModelOverrideSnapshot;
};

type UseSessionConfigSyncOptions = ResolveSessionConfigSelectionOptions & {
  /** The session this composer is for, so a pick never leaks into another one. */
  sessionId: string;
  /**
   * Mode chosen at spawn, threaded from the route. Seeds the initial mode only:
   * a stored `fetchedData.mode`, a live `sessionConfig.mode`, and a later user
   * pick all win over it.
   */
  spawnedMode?: string;
};

/**
 * Who owns the composer's mode. A mode the person picked outlives the session
 * row that lands after it; the pick names its session, so it never leaks into
 * another.
 */
type ModeChoice =
  | { readonly kind: 'session'; readonly mode: AgentMode }
  | { readonly kind: 'picked'; readonly sessionId: string; readonly mode: AgentMode };

type UseSessionConfigSyncResult = {
  currentMode: AgentMode;
  currentModel: string;
  currentVariant: string;
  setCurrentMode: (mode: AgentMode) => void;
  setCurrentModel: (model: string) => void;
  setCurrentVariant: (variant: string) => void;
};

export function resolveSessionConfigSelection({
  activeSessionType,
  fetchedData,
  sessionConfig,
  modelOptions,
  selectedModel,
  selectedVariant,
  cloudAgentModelOverride = null,
}: ResolveSessionConfigSelectionOptions) {
  if (activeSessionType === 'remote') {
    return { model: selectedModel, variant: selectedVariant };
  }

  // Cloud-agent in-session override must beat stored session config so the
  // sync effect cannot revert a user pick before send.
  if (cloudAgentModelOverride?.model) {
    return {
      model: cloudAgentModelOverride.model,
      variant: cloudAgentModelOverride.variant ?? '',
    };
  }

  // A live sessionConfig snapshot is authoritative for every field: once it
  // exists, a cleared variant or missing model must never revive stale fetched
  // metadata. Fetched metadata is only the fallback when no live config exists.
  const config = sessionConfig ?? fetchedData;
  const configuredModel = config?.model ?? '';
  if (configuredModel) {
    return {
      model: configuredModel,
      variant: config?.variant ?? '',
    };
  }

  if (activeSessionType !== 'cloud-agent' || fetchedData === null) {
    return { model: '', variant: '' };
  }

  const firstModel = modelOptions[0];
  return firstModel
    ? { model: firstModel.id, variant: firstModel.variants[0] ?? '' }
    : { model: '', variant: '' };
}

function resolveInitialMode(
  sessionMode: string | null | undefined,
  spawnedMode: string | undefined
): AgentMode {
  if (sessionMode) {
    return normalizeAgentMode(sessionMode);
  }
  return normalizeAgentMode(spawnedMode);
}

export function useSessionConfigSync({
  activeSessionType,
  fetchedData,
  sessionConfig,
  modelOptions,
  selectedModel,
  selectedVariant,
  cloudAgentModelOverride = null,
  sessionId,
  spawnedMode,
}: UseSessionConfigSyncOptions): UseSessionConfigSyncResult {
  const initialSelection = resolveSessionConfigSelection({
    activeSessionType,
    fetchedData,
    sessionConfig,
    modelOptions,
    selectedModel,
    selectedVariant,
    cloudAgentModelOverride,
  });
  const sessionMode = sessionConfig != null ? sessionConfig.mode : fetchedData?.mode;
  const [modeChoice, setModeChoice] = useState<ModeChoice>(() => ({
    kind: 'session',
    mode: resolveInitialMode(sessionMode, spawnedMode),
  }));
  const [currentModel, setCurrentModel] = useState(initialSelection.model);
  const [currentVariant, setCurrentVariant] = useState(initialSelection.variant);

  useEffect(() => {
    if (sessionMode) {
      /* A row that lands after a pick may not replace it: the pick is the person
         answering, and the row is about the session as it was before they did.
         The pick names its session, so another session's row replaces the seed
         rather than a choice made in a different chat. */
      setModeChoice(held =>
        held.kind === 'picked' && held.sessionId === sessionId
          ? held
          : { kind: 'session', mode: normalizeAgentMode(sessionMode) }
      );
    }
  }, [sessionMode, sessionId]);

  const setCurrentMode = useCallback(
    (mode: AgentMode) => {
      setModeChoice({ kind: 'picked', sessionId, mode });
    },
    [sessionId]
  );

  useEffect(() => {
    const selection = resolveSessionConfigSelection({
      activeSessionType,
      fetchedData,
      sessionConfig,
      modelOptions,
      selectedModel,
      selectedVariant,
      cloudAgentModelOverride,
    });
    const storedModel = (sessionConfig ?? fetchedData)?.model;
    const isAutoSelectingFirstModel =
      activeSessionType === 'cloud-agent' &&
      fetchedData !== null &&
      !storedModel &&
      !cloudAgentModelOverride?.model &&
      selection.model === modelOptions[0]?.id;
    if (isAutoSelectingFirstModel && currentModel) {
      return;
    }
    setCurrentModel(selection.model);
    setCurrentVariant(selection.variant);
  }, [
    activeSessionType,
    sessionConfig,
    fetchedData,
    modelOptions,
    selectedModel,
    selectedVariant,
    cloudAgentModelOverride,
    currentModel,
  ]);

  return {
    currentMode: modeChoice.mode,
    currentModel,
    currentVariant,
    setCurrentMode,
    setCurrentModel,
    setCurrentVariant,
  };
}
