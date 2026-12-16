'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { usePostHog } from 'posthog-js/react';
import type { AutoModelPreviewResult } from '@kilocode/auto-routing-contracts';
import { useTRPC } from '@/lib/trpc/utils';
import {
  buildAutoModelPreviewInput,
  canPreviewAutoModel,
  isAutoModelId,
  modelKindOf,
  normalizePreviewModelId,
  normalizePreviewVariant,
  type PreviewModelOption,
} from '@/lib/auto-model-preview/model-utils';
import {
  captureAutoModelPreviewTelemetry,
  type AutoModelPreviewCapture,
  type AutoModelPreviewClickAction,
  type AutoModelPreviewDataSource,
  type AutoModelPreviewSurface,
  type AutoModelPreviewTelemetryPayload,
} from '@/lib/auto-model-preview/telemetry';

export const AUTO_MODEL_PREVIEW_CLIENT_CACHE_TTL_MS = 5 * 60 * 1000;

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (
    typeof error === 'object' &&
    error !== null &&
    'message' in error &&
    typeof error.message === 'string'
  ) {
    return error.message;
  }
  return typeof error === 'string' ? error : 'Preview failed';
}

export interface UseAutoModelPreviewOptions {
  readonly prompt: string;
  readonly model: string | undefined;
  readonly variant?: string | null;
  readonly models?: readonly PreviewModelOption[];
  readonly agent?: string;
  readonly organizationId?: string;
  readonly disabled?: boolean;
  readonly surface: AutoModelPreviewSurface;
  /** Resets per-draft click counters and closes any open preview when switching chats. */
  readonly draftKey?: string;
  /** Optional override for tests. */
  readonly onTelemetry?: (event: AutoModelPreviewTelemetryPayload) => void;
  /** Optional clock override for tests. */
  readonly now?: () => number;
  /** Optional cache TTL override for tests (defaults to 5 minutes). */
  readonly cacheTtlMs?: number;
}

export interface AutoModelPreviewController {
  readonly panelId: string;
  readonly enabled: boolean;
  readonly open: boolean;
  readonly loading: boolean;
  readonly error: string | undefined;
  readonly result: AutoModelPreviewResult | undefined;
  readonly stale: boolean;
  readonly toggle: () => void;
  readonly refresh: () => void;
  readonly close: () => void;
  readonly recordPromptSubmitted: (submittedModel?: string) => void;
}

function modelSelectionKey(model: string | undefined, variant: string | null | undefined): string {
  const normalizedModel = normalizePreviewModelId(model);
  if (!normalizedModel) return '';
  if (isAutoModelId(normalizedModel)) return normalizedModel;
  const normalizedVariant = normalizePreviewVariant(variant);
  return normalizedVariant ? `${normalizedModel}:${normalizedVariant}` : normalizedModel;
}

export function useAutoModelPreview({
  prompt,
  model,
  variant,
  models,
  agent,
  organizationId,
  disabled = false,
  surface,
  draftKey,
  onTelemetry,
  now = Date.now,
  cacheTtlMs = AUTO_MODEL_PREVIEW_CLIENT_CACHE_TTL_MS,
}: UseAutoModelPreviewOptions): AutoModelPreviewController {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const posthog = usePostHog();
  const panelId = useId();

  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [result, setResult] = useState<AutoModelPreviewResult | undefined>(undefined);
  const [previewedPrompt, setPreviewedPrompt] = useState<string | undefined>(undefined);
  const [previewedModel, setPreviewedModel] = useState<string | undefined>(undefined);

  const tokenRef = useRef(0);
  const clicksForDraftRef = useRef(0);
  const clicksTotalRef = useRef(0);
  const previewedDraftRef = useRef(false);
  const previousDraftKeyRef = useRef(draftKey);
  const previousModelRef = useRef(modelSelectionKey(model, variant));

  const latestRef = useRef({
    prompt,
    model,
    variant,
    models,
    agent,
    organizationId,
    disabled,
    surface,
    open,
    loading,
    error,
    result,
    previewedPrompt,
    previewedModel,
    onTelemetry,
    posthog,
    now,
    cacheTtlMs,
  });
  latestRef.current = {
    prompt,
    model,
    variant,
    models,
    agent,
    organizationId,
    disabled,
    surface,
    open,
    loading,
    error,
    result,
    previewedPrompt,
    previewedModel,
    onTelemetry,
    posthog,
    now,
    cacheTtlMs,
  };

  const enabled = canPreviewAutoModel({ text: prompt, disabled });
  const stale = open && !loading && Boolean(result) && previewedPrompt !== prompt.trim();

  const emit = useCallback((payload: AutoModelPreviewTelemetryPayload) => {
    const current = latestRef.current;
    if (current.onTelemetry) {
      current.onTelemetry(payload);
      return;
    }
    const capture: AutoModelPreviewCapture | undefined = current.posthog
      ? (event, properties) => {
          current.posthog?.capture(event, properties);
        }
      : undefined;
    captureAutoModelPreviewTelemetry(capture, payload);
  }, []);

  const close = useCallback(() => {
    tokenRef.current += 1;
    setOpen(false);
    setLoading(false);
    setError(undefined);
  }, []);

  const applySuccess = useCallback(
    (
      nextPrompt: string,
      nextModel: string | undefined,
      nextVariant: string | null | undefined,
      nextResult: AutoModelPreviewResult
    ) => {
      setResult(nextResult);
      setPreviewedPrompt(nextPrompt);
      setPreviewedModel(modelSelectionKey(nextModel, nextVariant));
      previewedDraftRef.current = true;
      setLoading(false);
      setError(undefined);
    },
    []
  );

  const execute = useCallback(
    (opts: { readonly bypassCache: boolean }) => {
      const current = latestRef.current;
      const trimmedPrompt = current.prompt.trim();
      if (
        !trimmedPrompt ||
        !canPreviewAutoModel({ text: current.prompt, disabled: current.disabled })
      ) {
        return undefined;
      }

      const payload = buildAutoModelPreviewInput({
        prompt: trimmedPrompt,
        model: current.model,
        variant: current.variant,
        models: current.models,
        agent: current.agent,
      });
      const requestInput = {
        ...payload,
        ...(current.organizationId ? { organizationId: current.organizationId } : {}),
      };
      const queryOptions = trpc.models.autoModelPreview.queryOptions(requestInput);
      const queryKey = queryOptions.queryKey;
      const state =
        typeof queryClient.getQueryState === 'function'
          ? queryClient.getQueryState<AutoModelPreviewResult>(queryKey)
          : undefined;
      const isFreshCached =
        !opts.bypassCache &&
        state?.status === 'success' &&
        state.data !== undefined &&
        current.now() - state.dataUpdatedAt < current.cacheTtlMs;

      if (isFreshCached && state?.data) {
        tokenRef.current += 1;
        setOpen(true);
        applySuccess(trimmedPrompt, current.model, current.variant, state.data);
        return {
          source: 'cache' as AutoModelPreviewDataSource,
          prompt: trimmedPrompt,
          model: current.model,
          agent: current.agent,
        };
      }

      const isInflight = !opts.bypassCache && state?.fetchStatus === 'fetching';
      const source: AutoModelPreviewDataSource = isInflight ? 'inflight' : 'network';
      const requestId = ++tokenRef.current;
      const started = current.now();
      const modelAtStart = current.model;
      const variantAtStart = current.variant;
      const surfaceAtStart = current.surface;

      setOpen(true);
      setLoading(true);
      setError(undefined);

      void queryClient
        .fetchQuery({
          ...queryOptions,
          staleTime: isInflight ? current.cacheTtlMs : 0,
          gcTime: current.cacheTtlMs,
          retry: false,
        })
        .then(
          next => {
            if (source === 'network') {
              emit({
                kind: 'resolved',
                outcome: 'success',
                durationMs: Math.max(0, latestRef.current.now() - started),
                modelKind: modelKindOf(modelAtStart),
                surface: surfaceAtStart,
                profile: next.profile,
                illustrative: next.illustrative,
              });
            }
            if (requestId !== tokenRef.current) return;
            applySuccess(trimmedPrompt, modelAtStart, variantAtStart, next);
          },
          (err: unknown) => {
            if (source === 'network') {
              emit({
                kind: 'resolved',
                outcome: 'error',
                durationMs: Math.max(0, latestRef.current.now() - started),
                modelKind: modelKindOf(modelAtStart),
                surface: surfaceAtStart,
              });
            }
            if (requestId !== tokenRef.current) return;
            setError(errorMessage(err));
            setLoading(false);
          }
        );

      return {
        source,
        prompt: trimmedPrompt,
        model: current.model,
        agent: current.agent,
      };
    },
    [applySuccess, emit, queryClient, trpc.models.autoModelPreview]
  );

  const emitClick = useCallback(
    (opts: {
      readonly action: AutoModelPreviewClickAction;
      readonly source: AutoModelPreviewDataSource;
      readonly model: string | undefined;
      readonly prompt: string;
      readonly stale: boolean;
      readonly agent: string | undefined;
    }) => {
      emit({
        kind: 'clicked',
        action: opts.action,
        source: opts.source,
        modelKind: modelKindOf(opts.model),
        promptLength: opts.prompt.length,
        clicksForDraft: clicksForDraftRef.current,
        clicksTotal: clicksTotalRef.current,
        stale: opts.stale,
        surface: latestRef.current.surface,
        ...(opts.agent ? { agent: opts.agent } : {}),
      });
    },
    [emit]
  );

  const toggle = useCallback(() => {
    const current = latestRef.current;
    if (!canPreviewAutoModel({ text: current.prompt, disabled: current.disabled })) return;
    const trimmedPrompt = current.prompt.trim();
    const isStale =
      current.open &&
      !current.loading &&
      Boolean(current.result) &&
      current.previewedPrompt !== trimmedPrompt;
    const hasError = Boolean(current.error);

    clicksForDraftRef.current += 1;
    clicksTotalRef.current += 1;

    if (current.open && !isStale && !hasError) {
      close();
      emitClick({
        action: 'close',
        source: 'none',
        model: current.model,
        prompt: trimmedPrompt,
        stale: false,
        agent: current.agent,
      });
      return;
    }

    const action: AutoModelPreviewClickAction =
      current.open && isStale ? 'refresh' : hasError ? 'retry' : 'open';
    const ran = execute({ bypassCache: hasError });
    if (!ran) return;
    emitClick({
      action,
      source: ran.source,
      model: ran.model,
      prompt: ran.prompt,
      stale: isStale,
      agent: ran.agent,
    });
  }, [close, emitClick, execute]);

  const refresh = useCallback(() => {
    const current = latestRef.current;
    if (!canPreviewAutoModel({ text: current.prompt, disabled: current.disabled })) return;
    const isStale =
      current.open &&
      !current.loading &&
      Boolean(current.result) &&
      current.previewedPrompt !== current.prompt.trim();
    clicksForDraftRef.current += 1;
    clicksTotalRef.current += 1;
    const ran = execute({ bypassCache: true });
    if (!ran) return;
    emitClick({
      action: 'retry',
      source: ran.source,
      model: ran.model,
      prompt: ran.prompt,
      stale: isStale,
      agent: ran.agent,
    });
  }, [emitClick, execute]);

  const recordPromptSubmitted = useCallback(
    (submittedModel?: string) => {
      const current = latestRef.current;
      emit({
        kind: 'prompt_submitted',
        previewClicks: clicksForDraftRef.current,
        previewed: previewedDraftRef.current,
        modelKind: modelKindOf(submittedModel ?? current.model),
        surface: current.surface,
      });
      clicksForDraftRef.current = 0;
      previewedDraftRef.current = false;
      close();
    },
    [close, emit]
  );

  // Close open preview whenever the prompt is cleared or the composer becomes disabled.
  useEffect(() => {
    if (!enabled && open) {
      close();
    }
  }, [close, enabled, open]);

  // Reset per-draft state when switching conversations.
  useEffect(() => {
    if (previousDraftKeyRef.current === draftKey) return;
    previousDraftKeyRef.current = draftKey;
    clicksForDraftRef.current = 0;
    previewedDraftRef.current = false;
    close();
  }, [close, draftKey]);

  // Automatically update an open preview when the user switches models or explicit-model variants.
  const currentModelKey = modelSelectionKey(model, variant);
  useEffect(() => {
    const prev = previousModelRef.current;
    previousModelRef.current = currentModelKey;
    if (prev === currentModelKey) return;
    if (!latestRef.current.open || !enabled) return;
    if (!currentModelKey || currentModelKey === latestRef.current.previewedModel) return;
    execute({ bypassCache: false });
  }, [currentModelKey, enabled, execute]);

  return {
    panelId,
    enabled,
    open,
    loading,
    error,
    result,
    stale,
    toggle,
    refresh,
    close,
    recordPromptSubmitted,
  };
}
